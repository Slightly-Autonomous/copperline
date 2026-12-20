import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { decl, FEATURES, parseAddress, PERMISSIONS, type Button, type Permission } from '@copperline/agent-api';
import { currentEvidence, exportFab, refreshStock, runChecks, type CheckAdapter, type EvidenceStore, type EvidenceView } from '@copperline/checks';
import type { Board } from '@copperline/kicad-format';
import { migrateAnchor, type Activity, type ActionInput, type Anchor, type Author, type Op, type Project, type ScreenContext, type Thread } from '@copperline/engine';
import type { Jobs } from './jobs.js';
import { ensureLibTable, footprintInfo, partOps, resolveParts, searchFootprints, type PartSpec } from './library.js';
import { delta, deltaText, preview, type Delta } from './preview.js';
import { layoutSettings, netClass, type LayoutJob, type LayoutJobs, type LayoutKind, type LayoutScope } from './layout.js';
import type { PublicSession, Sessions } from './sessions.js';
import type { Snapshots } from './snapshot.js';

export class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** Who is calling: the person (the studio's launch token) or an agent session. */
export type Principal = { kind: 'person' } | { kind: 'agent'; session: PublicSession; name: string };
export interface Ctx { principal: Principal; author: Author; grants: Permission[] }
export type Handler = (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
export type Handlers = Record<string, Handler>;

export interface Deps {
  project: Project;
  dir: string;
  checks: CheckAdapter[];
  store: EvidenceStore;
  sessions: Sessions;
  jobs: Jobs;
  snapshots: Snapshots;
  state: () => Promise<Record<string, unknown>>;
  broadcastEvidence: (views: EvidenceView[]) => void;
  /** The setup lines for a new session's token. */
  setup: (token: string, name: string) => Record<string, string>;
  presence: { seen(name: string, focus?: string): void; list(): unknown[] };
  onListen: (delta: 1 | -1) => void;
  version: string;
  /** An agent is trying these edits on a scratch copy: the person sees them as a ghost. */
  onTrying?: (agent: string, ops: unknown[]) => void;
  layout: LayoutJobs;
  /** Where the board sits in the workspace (project, board, the project's other boards). */
  place?: () => { project: { id: string; name: string }; board: { id: string; name: string; path: string }; boards: { id: string; name: string }[] };
  /** The board's API prefix (download links start with it). Default /api. */
  apiBase?: string;
}

const LIMIT = 20;
const capped = <T>(xs: T[], n = LIMIT): { items: T[]; more?: number } => (xs.length > n ? { items: xs.slice(0, n), more: xs.length - n } : { items: xs });
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const round = (v: number): number => Math.round(v * 1000) / 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LEGACY_ACTIVITY = new Set(['message', 'accepted', 'rejected', 'resolved']);

/** An older-form or address anchor, as an address. */
export function toAnchor(a: unknown): { anchor: Anchor; at?: { x_mm: number; y_mm: number } } {
  if (a === undefined || a === null) return { anchor: null };
  if (typeof a === 'string') {
    if (!parseAddress(a)) throw new HttpError(400, `"${a}" is not an address (part:U6, net:/VSYS, point:106.9,100, finding:drc/<key>…)`);
    return { anchor: a };
  }
  const m = migrateAnchor(a);
  if (m.anchor === null && Object.keys(a as object).length) throw new HttpError(400, 'anchor must be an address, {ref}, {x_mm, y_mm} or {check, item}');
  return m;
}

/** A new pour from add_zone's arguments; the board and project rules fill in what was left out. */
function zoneOp(a: Record<string, unknown>, env?: { board: Board; dir: string }): Op {
  let outline = Array.isArray(a.outline) ? (a.outline as unknown[][]).map((p) => [Number(p[0]), Number(p[1])] as [number, number]) : undefined;
  if (!outline) {
    const segs = env?.board.outline ?? [];
    if (!segs.length) throw new HttpError(400, 'add_zone needs an outline: the board has none to default to');
    const xs = segs.flatMap((q) => [q.a[0], q.b[0]]);
    const ys = segs.flatMap((q) => [q.a[1], q.b[1]]);
    const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    outline = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  }
  const classes = (env ? layoutSettings(env.dir).netclasses : undefined) as Record<string, { clearance?: number }> | undefined;
  const opt = (k: string, d: number): number => (typeof a[k] === 'number' ? (a[k] as number) : d);
  return { kind: 'add_zone', net: String(a.net), layers: (a.layers as unknown[]).map(String), outline,
    clearance_mm: opt('clearance_mm', Math.max(0.3, classes?.Default?.clearance ?? 0)), min_width_mm: opt('min_width_mm', 0.25),
    thermal_gap_mm: opt('thermal_gap_mm', 0.5), thermal_bridge_mm: opt('thermal_bridge_mm', 0.5), connect: a.connect === 'solid' ? 'solid' : 'thermal',
    ...(typeof a.priority === 'number' && a.priority > 0 ? { priority: a.priority } : {}) };
}

/** How far a point is from a pad's copper (0 inside), with the pad's rotation; rounded corners count as square. */
function padGap(p: Board['footprints'][number]['pads'][number], x: number, y: number): number {
  const a = (-p.rot_deg * Math.PI) / 180;
  const dx = x - p.x_mm, dy = y - p.y_mm;
  const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
  if (p.shape === 'circle') return Math.max(0, Math.hypot(lx, ly) - p.w_mm / 2);
  return Math.hypot(Math.max(0, Math.abs(lx) - p.w_mm / 2), Math.max(0, Math.abs(ly) - p.h_mm / 2));
}

/** A new via from add_via's arguments: size and drill from the net's class unless given; never in or against an SMD pad. */
function viaOp(a: Record<string, unknown>, env?: { board: Board; dir: string }): Op {
  const net = String(a.net);
  const cls = env ? netClass(layoutSettings(env.dir), net) : { name: 'Default' } as ReturnType<typeof netClass>;
  const size = typeof a.size_mm === 'number' ? a.size_mm : cls.via_diameter ?? 0.6;
  const drill = typeof a.drill_mm === 'number' ? a.drill_mm : cls.via_drill ?? 0.3;
  if (!(drill < size)) throw new HttpError(400, `a via's drill (${drill} mm) must be smaller than its size (${size} mm)`);
  const x = Number(a.x_mm), y = Number(a.y_mm);
  for (const f of env?.board.footprints ?? []) {
    for (const p of f.pads) {
      if (p.drill_mm || !p.layers.some((l) => l.endsWith('.Cu'))) continue;
      if (padGap(p, x, y) < size / 2 + 0.05 - 1e-9) {
        throw new HttpError(400, `a via at (${x}, ${y}) would be in or against the SMD pad ${f.ref}.${p.number}: vias are tented, never filled; put it beside the pad`);
      }
    }
  }
  return { kind: 'add_via', x_mm: x, y_mm: y, size_mm: size, drill_mm: drill, net };
}

/** A design action and its arguments as engine ops (env: the board and project, for actions with defaults from them). */
export function opsFor(action: string, args: Record<string, unknown>, env?: { board: Board; dir: string }): Op[] {
  const d = decl(action);
  if (!d || d.kind !== 'design' || d.who === 'person') throw new HttpError(400, `${action} is not a design action an agent can offer`);
  const { summary: _s, ...rest } = args;
  switch (action) {
    case 'move_part': return [{ kind: 'move_part', ref: String(rest.ref), x_mm: Number(rest.x_mm), y_mm: Number(rest.y_mm), rot_deg: Number(rest.rot_deg ?? 0),
      ...(rest.side === 'top' || rest.side === 'bottom' ? { side: rest.side } : {}) }];
    case 'add_track': return [{ kind: 'add_track', x1_mm: Number(rest.x1_mm), y1_mm: Number(rest.y1_mm), x2_mm: Number(rest.x2_mm), y2_mm: Number(rest.y2_mm),
      width_mm: Number(rest.width_mm), layer: String(rest.layer), net: String(rest.net) }];
    case 'delete_track': return [{ kind: 'delete_track', uuid: String(rest.uuid) }];
    case 'set_lock': return [{ kind: 'set_lock', ref: String(rest.ref), locked: rest.locked === true }];
    case 'delete_via': return [{ kind: 'delete_via', uuid: String(rest.uuid) }];
    case 'add_via': return [viaOp(rest, env)];
    case 'set_pins': return [{ kind: 'set_pins', ref: String(rest.ref),
      pins: Object.fromEntries(Object.entries((rest.pins ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }];
    case 'add_zone': return [zoneOp(rest, env)];
    case 'fill_zones': return [{ kind: 'fill_zones' }];
  }
  throw new HttpError(400, `${action} has no edit`);
}

/** A reply button, new or older form, as the engine stores it. It may carry only what its sender may do itself. */
function toActionInput(b: Button, ctx: Ctx): ActionInput {
  const kind = b.action ?? (b.move_part ? 'move_part' : b.add_track ? 'add_track' : b.delete_track ? 'delete_track' : b.set_lock ? 'set_lock' : undefined);
  const carried = kind ? decl(kind) : undefined;
  if (carried && ctx.principal.kind === 'agent') {
    const need: Permission = carried.kind === 'design' ? 'propose' : carried.permission;
    if (!ctx.grants.includes(need)) throw new HttpError(403, `${kind} needs the ${need} permission, so a button cannot carry it either`);
  }
  const legacy = b.move_part ? opsFor('move_part', b.move_part) : b.add_track ? opsFor('add_track', b.add_track)
    : b.delete_track ? opsFor('delete_track', b.delete_track) : b.set_lock ? opsFor('set_lock', b.set_lock) : undefined;
  const base = { label: b.label, ...(b.summary ? { summary: b.summary } : {}) };
  if (legacy) return { ...base, ops: legacy };
  if (!b.action) return base;
  const d = decl(b.action);
  if (!d || d.who === 'person') throw new HttpError(400, `no action ${b.action} for a button`);
  if (d.kind === 'design') return { ...base, ops: opsFor(b.action, b.args ?? {}) };
  if (d.kind === 'view') return { ...base, action: b.action, args: b.args ?? {} };
  throw new HttpError(400, `a button can carry a design or view action, not ${b.action} (${d.kind})`);
}

export function makeHandlers(deps: Deps): { handlers: Record<string, Handler>; noteDeltas: (views: EvidenceView[]) => Delta[] } {
  const { project } = deps;
  const board = () => project.board();
  const evidence = () => currentEvidence(deps.dir, deps.checks, deps.store);
  const lastSeen = new Map<string, EvidenceView>();
  const isAgent = (ctx: Ctx) => ctx.principal.kind === 'agent';
  const name = (ctx: Ctx) => (ctx.principal.kind === 'agent' ? ctx.principal.name : 'You');

  const strs = (k: string, v: unknown): Record<string, string[]> => (Array.isArray(v) && v.length ? { [k]: v.map(String) } : {});
  /** A layout job as an agent reads it: everything but the (large) frame it is drawing. */
  const layoutView = (j: LayoutJob) => {
    const { preview: p, ...rest } = j;
    return { address: `job:${j.id}`, ...rest, drawn: p.length, ...(j.change ? { proposal: `change:${j.change}` } : {}) };
  };
  const startLayout = (kind: LayoutKind, ctx: Ctx, scope: LayoutScope, opts: { seed?: number; settings?: Record<string, unknown> } = {}) => {
    if (project.pendingOutside()) throw new HttpError(409, 'outside edits pending: the person must adopt them first');
    try {
      const auto = isAgent(ctx) && ctx.grants.includes('autopilot');
      return { ...layoutView(deps.layout.start(kind, ctx.author, scope, { ...opts, ...(auto ? { autopilot: true } : {}) })),
        note: `Running. The person watches it on the board; it ends as ${auto ? 'an applied change (autopilot)' : 'a proposal'}. Follow it with get_layout_job or wait for the job event.` };
    } catch (e) { throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
  };
  const edit = async (ctx: Ctx, ops: Op[], summary: string) => {
    // Without apply, every agent edit is a proposal; part moves and locks always are (decide()).
    // Autopilot: the person let this agent apply everything it does (decide() still proposes after take-over or on a locked part).
    const auto = isAgent(ctx) && ctx.grants.includes('autopilot');
    const change = await project.submit(ctx.author, ops, summary, auto ? { autopilot: true } : isAgent(ctx) && !ctx.grants.includes('apply') ? { propose: true } : {});
    const note = change.state === 'proposed' ? 'Proposed: waiting for the person to accept or reject it.'
      : change.state === 'applied' ? 'Applied. Checks re-run on their own; you will hear the result as an evidence_delta event.'
        : `Not applied: ${change.reason ?? change.state}`;
    return { ...change, address: `change:${change.id}`, note };
  };

  // ---- reading -------------------------------------------------------------------------------------------
  const partShort = (ref: string): string => {
    const f = board().footprints.find((x) => x.ref === ref)!;
    return `${f.ref} at (${round(f.x_mm)}, ${round(f.y_mm)}) mm, ${f.rot_deg}°, ${f.layer === 'B.Cu' ? 'bottom' : 'top'}${f.locked ? ', locked' : ''}`;
  };
  const tracksAt = (ref: string) => {
    const f = board().footprints.find((x) => x.ref === ref)!;
    const near = (x: number, y: number) => f.pads.some((p) => Math.hypot(p.x_mm - x, p.y_mm - y) < Math.max(p.w_mm, p.h_mm) / 2);
    return board().tracks.filter((t) => near(t.x1_mm, t.y1_mm) || near(t.x2_mm, t.y2_mm));
  };
  const threadStatus = (t: Thread): string => {
    if (t.resolved) return 'resolved';
    const last = t.messages.at(-1);
    return !last || last.author.kind === 'person' ? 'waiting_on_agent' : 'waiting_on_person';
  };
  const resolves = async (address: string): Promise<boolean> => {
    try { await get(address, 'short'); return true; } catch { return false; }
  };
  const threadView = async (t: Thread) => ({ ...t, address: `thread:${t.id}`, status: threadStatus(t), ...(t.anchor && !(await resolves(t.anchor)) ? { gone: true } : {}) });

  async function get(address: string, depth: 'short' | 'full'): Promise<unknown> {
    const a = parseAddress(address);
    if (!a) throw new HttpError(400, `"${address}" is not an address`);
    const b = board();
    const full = depth === 'full';
    switch (a.kind) {
      case 'part': {
        const f = b.footprints.find((x) => x.ref === a.id);
        if (!f) throw new HttpError(404, `no part ${a.id}`);
        const { value, ...rest } = f;
        return full ? { address, ...rest, courtyard: undefined, tracks: tracksAt(f.ref).map((t) => `track:${t.uuid}`), from_design: { value } }
          : { address, text: partShort(f.ref), from_design: { value } };
      }
      case 'pad': {
        const [ref, n] = a.id.split('/');
        const p = b.footprints.find((x) => x.ref === ref)?.pads.find((x) => x.number === n);
        if (!p) throw new HttpError(404, `no pad ${a.id}`);
        return { address, ...p };
      }
      case 'net': {
        if (!b.nets.includes(a.id)) throw new HttpError(404, `no net ${a.id}`);
        const tracks = b.tracks.filter((t) => t.net === a.id);
        const parts = [...new Set(b.footprints.filter((f) => f.pads.some((p) => p.net === a.id)).map((f) => f.ref))];
        const length = tracks.reduce((s, t) => s + Math.hypot(t.x2_mm - t.x1_mm, t.y2_mm - t.y1_mm), 0);
        const widths = [...new Set(tracks.map((t) => t.width_mm))].sort((x, y) => x - y);
        const text = `${a.id}: ${parts.length} parts, ${tracks.length} tracks (${round(length)} mm, widths ${widths.join('/') || '–'} mm), ${b.vias.filter((v) => v.net === a.id).length} vias, ${b.zones.filter((z) => z.net === a.id && !z.keepout).length} pours`;
        return full ? { address, text, parts: parts.map((r) => `part:${r}`), ...capped(tracks.map((t) => `track:${t.uuid}`)) } : { address, text };
      }
      case 'track': case 'via': case 'zone': {
        const x = a.kind === 'track' ? b.tracks.find((t) => t.uuid === a.id) : a.kind === 'via' ? b.vias.find((v) => v.uuid === a.id) : b.zones.find((z) => z.uuid === a.id);
        if (!x) throw new HttpError(404, `no ${a.kind} ${a.id}`);
        return { address, ...x };
      }
      case 'point': {
        const [x, y] = a.id.split(',').map(Number) as [number, number];
        const near = b.footprints.map((f) => ({ f, d: Math.hypot(f.x_mm - x, f.y_mm - y) })).filter(({ d }) => d < 5).sort((p, q) => p.d - q.d);
        return { address, x_mm: x, y_mm: y, ...(a.layer ? { layer: a.layer } : {}), near: near.slice(0, 8).map(({ f, d }) => ({ address: `part:${f.ref}`, distance_mm: round(d) })) };
      }
      case 'check': case 'finding': case 'row': case 'chart': {
        const [check, ...restId] = a.id.split('/');
        const v = (await evidence()).find((e) => e.check === check);
        if (!v) throw new HttpError(404, `no check ${check}`);
        if (a.kind === 'check') return full ? evidenceView(v, true) : { address, text: checkLine(v) };
        if (a.kind === 'finding') {
          const it = v.items.find((i) => i.key === restId.join('/'));
          if (!it) throw new HttpError(404, `no finding ${a.id} in the current ${check} results`);
          return { address, check, ...it, stale: v.stale };
        }
        if (a.kind === 'row') {
          const key = a.id.slice(check!.length + 2);
          const i = v.table?.rows.findIndex((r) => String(r[0]) === key) ?? -1;
          if (!v.table || i < 0) throw new HttpError(404, `no row ${key} in ${check}`);
          return { address, check, columns: v.table.columns, refs: v.table.refs?.[i], nets: v.table.nets?.[i], from_design: { row: v.table.rows[i] } };
        }
        const [panel, mark] = restId;
        const m = v.charts?.flatMap((c) => c.panels[Number(panel)]?.marks ?? []).find((x) => x.label.toLowerCase().includes((mark ?? '').toLowerCase()));
        if (!m) throw new HttpError(404, `no chart mark ${a.id}`);
        return { address, check, ...m };
      }
      case 'change': {
        const c = project.history().find((x) => x.id === a.id) ?? (project.pendingOutside()?.id === a.id ? project.pendingOutside() : undefined);
        if (!c) throw new HttpError(404, `no change ${a.id}`);
        return { address, ...c };
      }
      case 'thread': case 'message': {
        const [tid, mid] = a.id.split('/');
        const t = project.threads().find((x) => x.id === tid);
        if (!t) throw new HttpError(404, `no thread ${tid}`);
        if (a.kind === 'thread') return threadView(t);
        const m = t.messages.find((x) => x.id === mid);
        if (!m) throw new HttpError(404, `no message ${a.id}`);
        return { address, thread: `thread:${tid}`, ...m };
      }
      case 'job': {
        const j = deps.jobs.get(a.id);
        if (!j) throw new HttpError(404, `no job ${a.id}`);
        return { address, ...j };
      }
      case 'view':
        return { address, text: `The ${a.id} view${a.layer ? ` on ${a.layer}` : ''}. Use snapshot to see it.` };
    }
  }

  const checkLine = (v: EvidenceView): string =>
    `${v.title}: ${v.stale ? 'unknown (stale, re-running)' : v.verdict}, ${v.headline.value} ${v.headline.unit}`.trim();
  const evidenceView = (v: EvidenceView, full: boolean, page: { offset?: number; limit?: number } = {}) => {
    const { field, charts, table, items, ...rest } = v;
    const problems = items.filter((i) => full || i.severity !== 'info').map((i) => ({ address: `finding:${v.check}/${i.key}`, ...i }));
    const from = Math.max(0, Math.floor(page.offset ?? 0));
    return {
      ...rest, address: `check:${v.check}`, text: checkLine(v), ...capped(problems.slice(from), Math.max(1, Math.floor(page.limit ?? LIMIT))),
      ...(from ? { offset: from } : {}),
      // Table cells quote the design (values, footprints, notes): rows go under from_design.
      ...(table ? { table: { columns: table.columns, rows: table.rows.length }, ...(full ? { from_design: { table_rows: table.rows } } : {}) } : {}),
      ...(field ? { map: { kind: field.kind, unit: field.unit, min: field.min, max: field.max, note: field.note } } : {}),
      ...(charts?.length ? { charts: charts.length } : {}),
    };
  };

  // ---- the event feed ------------------------------------------------------------------------------------
  const visibleTo = (ctx: Ctx, a: Activity): boolean => {
    if (ctx.principal.kind !== 'agent') return true;
    if (a.kind === 'view' && !ctx.grants.includes('see_my_view')) return false;
    // A message that mentions someone is only for them.
    return !a.mentions?.length || a.mentions.includes(ctx.principal.name.toLowerCase());
  };
  // The feed lives in memory and its numbering restarts with the studio, so the cursors agents hold carry this
  // launch's epoch: a cursor from an earlier launch reads this launch from its start, and none is ever skipped.
  const EPOCH = Date.now() * 1000;
  const toCursor = (seq: number): number => EPOCH + seq;
  const fromCursor = (cursor: number | undefined): number => (cursor !== undefined && cursor >= EPOCH ? cursor - EPOCH : 0);
  const feed = async (ctx: Ctx, after: number, timeout_ms: number, keep: (a: Activity) => boolean) => {
    const end = Date.now() + timeout_ms;
    deps.onListen(1);
    try {
      for (;;) {
        const got = (await project.waitForActivity(after, Math.max(0, end - Date.now()))).filter((a) => a.seq > after);
        const mine = got.filter((a) => visibleTo(ctx, a) && keep(a));
        const next = got.at(-1)?.seq ?? after;
        if (mine.length || Date.now() >= end) return { events: mine, next_after: Math.max(next, after) };
        after = next;
        if (!got.length) await sleep(10);
      }
    } finally { deps.onListen(-1); }
  };

  /** Record how checks moved since we last saw them, for agents listening. */
  const noteDeltas = (views: EvidenceView[]): Delta[] => {
    const out: Delta[] = [];
    for (const v of views) {
      if (v.stale) continue;
      const before = lastSeen.get(v.check);
      lastSeen.set(v.check, v);
      if (!before) continue;
      const d = delta(before, v);
      if (!d) continue;
      out.push(d);
      project.note({ kind: 'evidence_delta', text: deltaText(d), addresses: [`check:${v.check}`, ...d.new_findings.map((f) => `finding:${v.check}/${f.key}`)], data: { ...d } });
    }
    return out;
  };
  void evidence().then((vs) => { for (const v of vs) if (!v.stale) lastSeen.set(v.check, v); });

  const runAndReport = async (only?: string[]) => {
    const views = await runChecks(deps.dir, deps.checks, deps.store, only);
    deps.broadcastEvidence(views);
    noteDeltas(views);
    return views;
  };

  const handlers: Record<string, Handler> = {
    // board
    board_summary: async () => {
      const b = board();
      return {
        project: basename(project.pcbFile, '.kicad_pcb'), mode: project.mode(),
        layers: b.layers.filter((l) => l.name.endsWith('.Cu')).map((l) => l.name),
        parts: b.footprints.map((f) => ({ address: `part:${f.ref}`, ref: f.ref, x_mm: f.x_mm, y_mm: f.y_mm, rot_deg: f.rot_deg, layer: f.layer, locked: f.locked })),
        nets: b.nets, tracks: b.tracks.length, vias: b.vias.length,
        from_design: { values: Object.fromEntries(b.footprints.map((f) => [f.ref, f.value])) },
      };
    },
    get_part: async ({ ref }) => {
      const f = board().footprints.find((x) => x.ref === ref);
      if (!f) throw new HttpError(404, `no part ${String(ref)}`);
      const { value, ...rest } = f;
      return { address: `part:${f.ref}`, ...rest, tracks: tracksAt(f.ref), from_design: { value } };
    },
    get: async ({ address, depth }) => get(String(address), depth === 'full' ? 'full' : 'short'),
    search: async ({ text, limit }) => {
      const q = String(text).toLowerCase();
      const b = board();
      const hits: { address: string; text: string }[] = [];
      for (const f of b.footprints) if (f.ref.toLowerCase().includes(q) || f.value.toLowerCase().includes(q)) hits.push({ address: `part:${f.ref}`, text: partShort(f.ref) });
      for (const n of b.nets) if (n.toLowerCase().includes(q)) hits.push({ address: `net:${n}`, text: n });
      for (const v of await evidence()) for (const i of v.items) if (i.message.toLowerCase().includes(q) || i.ref?.toLowerCase() === q) hits.push({ address: `finding:${v.check}/${i.key}`, text: `${v.title}: ${i.message}` });
      for (const t of project.threads()) if (t.messages.some((m) => m.text.toLowerCase().includes(q))) hits.push({ address: `thread:${t.id}`, text: t.messages[0]?.text ?? '' });
      for (const c of project.history()) if (c.summary.toLowerCase().includes(q)) hits.push({ address: `change:${c.id}`, text: `${c.state}: ${c.summary}` });
      return capped(hits, num(limit) ?? LIMIT);
    },
    state: async () => deps.state(),
    move_part: async (a, ctx) => edit(ctx, opsFor('move_part', a), String(a.summary)),
    add_track: async (a, ctx) => edit(ctx, opsFor('add_track', a), String(a.summary)),
    delete_track: async (a, ctx) => edit(ctx, opsFor('delete_track', a), String(a.summary)),
    set_lock: async (a, ctx) => edit(ctx, opsFor('set_lock', a), str(a.summary) ?? `${a.locked ? 'Lock' : 'Unlock'} ${String(a.ref)}`),
    delete_via: async (a, ctx) => edit(ctx, opsFor('delete_via', a), String(a.summary)),
    add_via: async (a, ctx) => edit(ctx, opsFor('add_via', a, { board: board(), dir: deps.dir }), String(a.summary)),
    set_pins: async (a, ctx) => edit(ctx, opsFor('set_pins', a), String(a.summary)),
    add_zone: async (a, ctx) => edit(ctx, opsFor('add_zone', a, { board: board(), dir: deps.dir }), String(a.summary)),
    fill_zones: async (a, ctx) => edit(ctx, opsFor('fill_zones', a), str(a.summary) ?? 'Refill the pours'),

    // build
    find_footprint: async ({ text, limit }) => {
      const ids = searchFootprints(deps.dir, String(text), num(limit) ?? 20);
      return { footprints: ids.map((id) => ({ id })), ...(ids.length ? {} : { note: 'Nothing matched every word; try fewer or shorter words, e.g. "SOT-23" or "0402".' }) };
    },
    get_footprint: async ({ id }) => {
      try { return footprintInfo(deps.dir, String(id)); } catch (e) { throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
    },
    add_parts: async ({ parts, w_mm, h_mm, summary }, ctx) => {
      const specs = (parts as PartSpec[]);
      const { parts: found, missing } = resolveParts(deps.dir, specs);
      if (missing.length) throw new HttpError(400, `${missing.join('; ')}. Nothing was added; find_footprint finds the right ids.`);
      let ops: Op[];
      try { ops = partOps(board(), found, { ...(num(w_mm) ? { w_mm: num(w_mm) } : {}), ...(num(h_mm) ? { h_mm: num(h_mm) } : {}) }); }
      catch (e) { throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
      const nets = new Set(found.flatMap((p) => Object.values(p.pins)));
      ensureLibTable(deps.dir, found.map((p) => p.footprint));
      return edit(ctx, ops, str(summary) ?? `Add ${found.length} part${found.length === 1 ? '' : 's'} on ${nets.size} net${nets.size === 1 ? '' : 's'}`);
    },
    set_outline: async ({ w_mm, h_mm, summary }, ctx) => {
      const b = board();
      const xs = b.outline.flatMap((q) => [q.a[0], q.b[0]]);
      const ys = b.outline.flatMap((q) => [q.a[1], q.b[1]]);
      const [x0, y0] = xs.length ? [Math.min(...xs), Math.min(...ys)] : [100, 100];
      return edit(ctx, [{ kind: 'set_outline', x0_mm: x0, y0_mm: y0, x1_mm: x0 + Number(w_mm), y1_mm: y0 + Number(h_mm) }], str(summary) ?? `Outline ${Number(w_mm)} × ${Number(h_mm)} mm`);
    },
    undo: async ({ id }, ctx) => {
      try {
        const c = await project.undo(ctx.author, String(id));
        return { ...c, address: `change:${c.id}`, note: 'Undone as a new change. Checks re-run on their own.' };
      } catch (e) { const m = (e as Error).message; throw new HttpError(/^no change /.test(m) ? 404 : 400, m); }
    },

    // checks
    get_evidence: async ({ check, offset, limit }) => {
      const ev = await evidence();
      if (check) {
        const v = ev.find((e) => e.check === check);
        if (!v) throw new HttpError(404, `no check ${String(check)} (checks: ${ev.map((e) => e.check).join(', ')})`);
        return evidenceView(v, true, { ...(num(offset) !== undefined ? { offset: num(offset)! } : {}), ...(num(limit) !== undefined ? { limit: Math.min(num(limit)!, 500) } : {}) });
      }
      return ev.map((v) => evidenceView(v, false));
    },
    run_checks: async ({ only, wait }) => {
      const ids = Array.isArray(only) ? only.map(String) : undefined;
      if (wait === false) {
        const job = deps.jobs.start(`run ${ids?.join(', ') ?? 'all checks'}`, async () => (await runAndReport(ids)).map((v) => checkLine(v)));
        return { job: job.id, address: `job:${job.id}`, note: 'Running. Follow it with get_job, or wait for the job event.' };
      }
      return (await runAndReport(ids)).map((v) => evidenceView(v, false));
    },
    get_job: async ({ job }) => {
      const j = deps.jobs.get(String(job));
      if (!j) throw new HttpError(404, `no job ${String(job)}`);
      return { address: `job:${j.id}`, ...j };
    },

    // history (the person's)
    get_history: async ({ limit }) => project.history().slice(0, num(limit) ?? LIMIT).map((c) => ({ address: `change:${c.id}`, ...c })),
    accept: async ({ id }) => project.accept(String(id)),
    accept_for_person: async ({ id, person_said }, ctx) =>
      project.accept(String(id), { agent: ctx.author.kind === 'agent' ? ctx.author.name : 'agent', person_said: String(person_said) }),
    reject: async ({ id, reason }) => project.reject(String(id), str(reason)),
    adopt_outside: async () => project.adoptOutside(),
    set_mode: async ({ mode }) => { project.setMode(mode === 'takeover' ? 'takeover' : 'watch'); return { mode: project.mode() }; },

    // threads
    get_threads: async ({ all }) => Promise.all(project.threads().filter((t) => all === true || !t.resolved).map(threadView)),
    reply: async ({ thread_id, text, actions }, ctx) =>
      threadView(await project.say(String(thread_id), ctx.author, String(text), ((actions as Button[] | undefined) ?? []).map((b) => toActionInput(b, ctx)))),
    comment: async ({ anchor, text, actions }, ctx) => {
      const { anchor: a, at } = toAnchor(anchor);
      // Check the buttons before anything is written.
      const buttons = ((actions as Button[] | undefined) ?? []).map((b) => toActionInput(b, ctx));
      const t = await project.comment(ctx.author, a, String(text), at ? { at } : {});
      return threadView(buttons.length ? await project.say(t.id, ctx.author, '', buttons) : t);
    },
    ask: async ({ question, choices, anchor, timeout_s }, ctx) => {
      const { anchor: a, at } = toAnchor(anchor);
      const after = project.activitySeq();
      const t = await project.comment(ctx.author, a, String(question), at ? { at } : {});
      await project.say(t.id, ctx.author, '', (choices as string[]).map((label) => ({ label })));
      const { events } = await feed(ctx, after, (num(timeout_s) ?? 30) * 1000, (x) => x.kind === 'message' && x.thread === t.id);
      const answer = events.find((x) => x.thread === t.id)?.text;
      return answer !== undefined ? { answer, thread: `thread:${t.id}` }
        : { pending: true, thread: `thread:${t.id}`, note: 'No answer yet: their reply will come as a message event on this thread.' };
    },
    resolve_thread: async ({ thread_id }) => threadView(await project.resolve(String(thread_id), true)),
    press: async ({ thread_id, message_id, index }) => project.act(String(thread_id), String(message_id), Number(index)),
    person_comment: async ({ anchor, text, context, at }, ctx) => {
      const a = toAnchor(anchor);
      const place = (at as { x_mm: number; y_mm: number } | undefined) ?? a.at;
      return project.comment(ctx.author, a.anchor, String(text), { ...(place ? { at: place } : {}), ...(context ? { context: context as ScreenContext } : {}) });
    },
    person_say: async ({ thread_id, text, context }, ctx) => project.say(String(thread_id), ctx.author, String(text), [], context as ScreenContext | undefined),
    person_resolve: async ({ thread_id, resolved }) => project.resolve(String(thread_id), resolved !== false),

    // feed
    next_events: async ({ after, kinds, timeout_s }, ctx) => {
      const want = Array.isArray(kinds) && kinds.length ? new Set(kinds.map(String)) : undefined;
      const r = await feed(ctx, fromCursor(num(after)), (num(timeout_s) ?? 45) * 1000, (a) => !want || want.has(a.kind));
      const events = r.events.map(({ data, seq, ...a }) => ({ seq: toCursor(seq), ...a, ...(data ? { data } : {}) }));
      return { events, next_after: toCursor(r.next_after), ...(events.length ? {} : { note: 'Nothing yet. Call again to keep listening.' }) };
    },
    wait_for_activity: async ({ after, timeout_s }, ctx) => {
      const r = await feed(ctx, fromCursor(num(after)), (num(timeout_s) ?? 45) * 1000, (a) => LEGACY_ACTIVITY.has(a.kind));
      const activity = r.events.map(({ seq, at_ms, kind, thread, change, text }) => ({ seq: toCursor(seq), at_ms, kind, ...(thread ? { thread } : {}), ...(change ? { change } : {}), ...(text ? { text } : {}) }));
      const ids = new Set(activity.map((a) => a.thread).filter(Boolean));
      const threads = ids.size ? await Promise.all(project.threads().filter((t) => ids.has(t.id)).map(threadView)) : [];
      return { activity, threads, next_after: toCursor(r.next_after), ...(activity.length ? {} : { note: 'Nothing yet. Call again to keep listening.' }) };
    },

    // view
    set_focus: async (a, ctx) => {
      const address = str(a.address);
      if (address && !parseAddress(address)) throw new HttpError(400, `"${address}" is not an address`);
      const finding = address?.startsWith('finding:') ? address.slice(8).split('/') : undefined;
      project.focus(String(a.note ?? '').slice(0, 200), {
        by: name(ctx), ...(address ? { address } : {}),
        ...(address?.startsWith('part:') ? { ref: address.slice(5) } : str(a.ref) ? { ref: str(a.ref)! } : {}),
        ...(finding ? { check: finding[0]!, finding: finding.slice(1).join('/') } : address?.startsWith('check:') ? { check: address.slice(6) } : str(a.check) ? { check: str(a.check)! } : {}),
        ...(num(a.item) !== undefined ? { item: num(a.item)! } : {}),
        ...(num(a.x_mm) !== undefined ? { x_mm: num(a.x_mm)! } : {}), ...(num(a.y_mm) !== undefined ? { y_mm: num(a.y_mm)! } : {}),
      });
      deps.presence.seen(name(ctx), address ?? str(a.note));
      return { ok: true };
    },
    open_check: async ({ check, finding }, ctx) => {
      if (!deps.checks.some((c) => c.id === check)) throw new HttpError(404, `no check ${String(check)}`);
      project.focus(`Opened ${String(check)}`, { by: name(ctx), check: String(check), ...(str(finding) ? { finding: str(finding)! } : {}) });
      return { ok: true };
    },
    set_layer: async ({ layer }, ctx) => { project.focus(`Showing ${String(layer)} copper`, { by: name(ctx), layer: layer as 'all' | 'top' | 'bottom' }); return { ok: true }; },
    select: async ({ addresses }, ctx) => {
      const list = (addresses as string[]).filter((x) => parseAddress(x));
      project.focus(`Selected ${list.join(', ')}`, { by: name(ctx), select: list, ...(list[0] ? { address: list[0] } : {}) });
      return { ok: true };
    },
    report_view: async ({ context }) => {
      const c = context as ScreenContext;
      project.note({ kind: 'view', text: `The person is looking at the ${c.view}${c.drawer ? `, ${c.drawer} results open` : ''}${c.selection.length ? `, with ${c.selection.join(', ')} selected` : ''}`,
        addresses: [...c.selection, ...(c.drawer ? [`check:${c.drawer}`] : [])], data: { context: c } });
      return { ok: true };
    },

    // sight
    snapshot: async (a) => deps.snapshots.take(a as never),
    preview: async ({ actions, only }, ctx) => {
      const ops = (actions as { action: string; args: Record<string, unknown> }[]).flatMap((x) => opsFor(x.action, x.args, { board: board(), dir: deps.dir }));
      if (ctx.principal.kind === 'agent') deps.onTrying?.(ctx.principal.name, ops);
      const ids = Array.isArray(only) && only.length ? only.map(String) : ['drc'];
      const r = await preview(deps.dir, project.pcbFile, ops, deps.checks, await evidence(), ids);
      return { ...r, text: r.deltas.length ? r.deltas.map(deltaText).join('; ') : `No change in ${r.ran.join(', ')}` };
    },

    // layout jobs
    place: async ({ refs, seed, iterations, edge_parts, sides, back_parts, grow }, ctx) => startLayout('place', ctx, { ...strs('refs', refs) }, { ...(num(seed) !== undefined ? { seed: num(seed) } : {}),
      settings: { ...(num(iterations) ? { iterations: num(iterations) } : {}), ...strs('edge_parts', edge_parts), ...strs('back_parts', back_parts),
        ...(sides === 'both' || sides === 'top' ? { sides } : {}), ...(grow === true ? { grow: true } : {}) } }),
    route: async ({ nets, refs, rip_up }, ctx) => startLayout('route', ctx, { ...strs('nets', nets), ...strs('refs', refs), ...(rip_up === true ? { rip_up: true } : {}) }),
    repair_routes: async (_a, ctx) => startLayout('repair', ctx, {}),
    clean_silk: async ({ refs }, ctx) => startLayout('silk', ctx, { ...strs('refs', refs) }),
    draw_marks: async (_a, ctx) => startLayout('marks', ctx, {}),
    get_layout_job: async ({ job }) => {
      if (!job) return deps.layout.list().map(layoutView);
      const j = deps.layout.get(String(job));
      if (!j) throw new HttpError(404, `no layout job ${String(job)}`);
      return layoutView(j);
    },
    stop_layout_job: async ({ job }) => {
      try { return layoutView(deps.layout.stop(String(job))); } catch (e) { throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
    },

    // fab
    export_fab: async ({ force }) => {
      if (project.pendingOutside()) throw new HttpError(409, 'outside edits pending: the person must adopt them before exporting');
      const views = await evidence();
      const shown = (v: EvidenceView): string => (v.stale ? 'unknown' : v.verdict);
      const failing = views.filter((v) => !['pass', 'needs_bench'].includes(shown(v))).map((v) => `${v.title}: ${shown(v)}`);
      if (failing.length && force !== true) throw new HttpError(409, `${failing.length} check(s) not passing: ${failing.join('; ')}. Fix them, or ask the person whether to export anyway.`);
      const commitId = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: deps.dir, encoding: 'utf8' }).trim();
      const r = await exportFab(deps.dir, { commit: commitId, checks: Object.fromEntries(views.map((v) => [v.check, shown(v)])), ...(failing.length ? { exported_with_failing: failing } : {}) });
      return { ...r, download: `${deps.apiBase ?? '/api'}/out/${basename(r.zip)}` };
    },
    refresh_stock: async () => refreshStock(deps.dir),

    // sessions
    whoami: async (_a, ctx) => ({
      name: name(ctx), kind: ctx.principal.kind, ...(ctx.principal.kind === 'agent' ? { session: ctx.principal.session.id } : {}),
      grants: ctx.grants, missing: PERMISSIONS.filter((p) => !ctx.grants.includes(p)), project: basename(project.pcbFile, '.kicad_pcb'), studio: deps.version,
      ...(deps.place ? { board: deps.place() } : {}),
    }),
    list_sessions: async () => ({ sessions: deps.sessions.list(), connected: deps.presence.list() }),
    create_session: async ({ name: n, grants }) => {
      const { session, token } = deps.sessions.create(String(n), Array.isArray(grants) ? grants.map(String) : undefined);
      return { session, token, setup: deps.setup(token, session.name) };
    },
    revoke_session: async ({ id }) => { deps.sessions.revoke(String(id)); return { ok: true }; },
    set_grants: async ({ id, grants }) => deps.sessions.setGrants(String(id), (grants as unknown[]).map(String)),
  };

  // Every declaration has a handler, and nothing undeclared sneaks in.
  // Workspace calls (projects and boards) are the studio's own, not a board's.
  const declared = FEATURES.flatMap((f) => f.decls.filter((d) => d.scope !== 'workspace').map((d) => d.name));
  const missing = declared.filter((n) => !handlers[n]);
  if (missing.length) throw new Error(`missing handler: ${missing.join(', ')}`);
  const extra = Object.keys(handlers).filter((n) => !declared.includes(n));
  if (extra.length) throw new Error(`handler without a declaration: ${extra.join(', ')}`);
  // The refresh loop reports deltas through the same bookkeeping as run_checks.
  return { handlers, noteDeltas };
}
