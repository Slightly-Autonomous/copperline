/**
 * One open board: its engine, checks, watchers, layout jobs, snapshots, presence and event stream. The studio keeps
 * one host per board in use; everything here was the whole server when a studio served a single board.
 */
import { createReadStream, existsSync, readFileSync, statSync, watch } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ALL_CHECKS, board3d, CACHE_DIR, fillZones, modelCache, partModels, splitObj, currentEvidence, EvidenceStore, OUT_DIR, runChecks, type CheckAdapter, type EvidenceView } from '@copperline/checks';
import { Project, type EngineEvent } from '@copperline/engine';
import type { WebSocket } from 'ws';
import { HttpError, makeHandlers, type Ctx, type Handlers, type Principal } from './handlers.js';
import { Jobs } from './jobs.js';
import { LayoutJobs, type LayoutJob } from './layout.js';
import { preview } from './preview.js';
import type { Sessions } from './sessions.js';
import { Snapshots } from './snapshot.js';
import { schematicSvg } from './schematic.js';

export interface Presence { name: string; session?: string; last_seen_ms: number; focus?: string }
/** One agent tool call, as the person sees it: running, then done or error. */
export interface ToolCall { id: string; agent: string; name: string; kind: string; target?: string; addresses?: string[]; state: 'running' | 'done' | 'error'; started_ms: number; ms?: number; error?: string }
export type StreamEvent = EngineEvent | { type: 'evidence'; evidence: EvidenceView } | { type: 'listening'; listening: boolean } | { type: 'presence'; agents: Presence[] }
  | { type: 'tool'; call: ToolCall } | { type: 'trying'; agent: string; ops: unknown[]; at_ms: number } | { type: 'layout'; job: LayoutJob };
/** Calls that only wait for news: shown as "listening", not as tool calls. */
const LISTEN_CALLS = new Set(['next_events', 'wait_for_activity', 'whoami']);

/** Where a board sits in the workspace, for its state and whoami. */
export interface BoardPlace { project: { id: string; name: string }; board: { id: string; name: string; path: string }; boards: { id: string; name: string }[] }

export interface HostOptions {
  dir: string;
  /** Folders inside dir that are other boards. */
  exclude?: readonly string[];
  checks?: CheckAdapter[];
  home: string;
  runOnStart?: boolean;
  sessions: Sessions;
  token: string;
  version: string;
  /** This board's API prefix, e.g. /api/p/power-meter/main (URLs the board hands out start with it). */
  apiBase: string;
  /** The page that shows this board (snapshots open it). */
  pageUrl: () => string;
  setup: (token: string, name: string) => Record<string, string>;
  place: () => BoardPlace;
  /** Called when the board changes (for the dashboard). */
  onBoard?: () => void;
}

export interface BoardHost {
  dir: string;
  project: Project;
  clients: Set<WebSocket>;
  /** Run a declared capability on this board (permissions and input already checked). */
  invoke(name: string, kind: string, args: Record<string, unknown>, ctx: Ctx): Promise<unknown>;
  /** This board's GET routes: schematic, 3D, downloads; path relative to the board ("/schematic.svg"). */
  get(path: string, who: Principal, res: ServerResponse): Promise<boolean>;
  /** The latest verdict of each check (stale ones as unknown), for the dashboard. */
  verdicts(): Promise<Record<string, string>>;
  /** A layout job or a check pass is running: do not close. */
  busy(): boolean;
  close(): Promise<void>;
}

const send = (res: ServerResponse, status: number, data: unknown, type = 'application/json'): void => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : (data as string | Buffer));
};

/** What a call is about, in a few words, from its arguments. */
function callTarget(args: Record<string, unknown>): { target?: string; addresses?: string[] } {
  const addresses = [...(typeof args.address === 'string' ? [args.address] : []), ...(typeof args.ref === 'string' ? [`part:${args.ref}`] : []),
    ...(typeof args.anchor === 'string' ? [args.anchor] : []), ...(Array.isArray(args.select) ? args.select.filter((x): x is string => typeof x === 'string') : []),
    // The parts a batch of edits (preview) touches.
    ...(Array.isArray(args.actions) ? args.actions.flatMap((x) => { const r = (x as { args?: { ref?: unknown } })?.args?.ref; return typeof r === 'string' ? [`part:${r}`] : []; }) : [])];
  const first = ['ref', 'address', 'anchor', 'check', 'thread_id', 'text', 'summary', 'layer', 'name', 'uuid'].map((k) => args[k]).find((v) => typeof v === 'string' && v) as string | undefined;
  const target = first ?? (Array.isArray(args.actions) ? `${args.actions.length} edit${args.actions.length === 1 ? '' : 's'}` : undefined);
  return { ...(target ? { target: target.length > 60 ? `${target.slice(0, 57)}…` : target } : {}), ...(addresses.length ? { addresses } : {}) };
}

export async function openBoardHost(o: HostOptions): Promise<BoardHost> {
  const project = await Project.open(o.dir, Date.now, { exclude: o.exclude ?? [] });
  project.zoneFiller = (text) => fillZones(o.dir, project.pcbFile, text);
  const checks = o.checks ?? ALL_CHECKS;
  const store = new EvidenceStore(o.dir);
  const clients = new Set<WebSocket>();
  const broadcast = (e: StreamEvent): void => { const m = JSON.stringify(e); for (const c of clients) c.send(m); };
  project.events.on(broadcast);
  project.events.on((e) => { if (e.type === 'board') o.onBoard?.(); });

  // Set once the handlers exist (they keep the last result of each check to say what moved).
  let noteDeltasLater: (views: EvidenceView[]) => void = () => {};
  // Re-run checks whose inputs changed, one pass at a time; a pass requested while one runs is queued once.
  let running: Promise<void> | undefined;
  let again = false;
  const refresh = (): void => {
    if (running) { again = true; return; }
    running = (async () => {
      do {
        again = false;
        const staleViews = (await currentEvidence(o.dir, checks, store)).filter((v) => v.stale);
        // Tell clients first, so nobody reads the old verdict as current while the check runs.
        for (const v of staleViews) broadcast({ type: 'evidence', evidence: v });
        await Promise.all(staleViews.map(async ({ check: id }) => {
          const [view] = await runChecks(o.dir, checks, store, [id]);
          if (view) { broadcast({ type: 'evidence', evidence: view }); noteDeltasLater([view]); }
        }));
      } while (again);
      o.onBoard?.();
    })().finally(() => { running = undefined; });
  };
  project.events.on((e) => { if (e.type === 'board') refresh(); });
  if (o.runOnStart !== false) refresh();
  const stopWatching = project.watch();
  // Any check input can change outside the studio (a KiCad save, waivers, sourcing files): re-hash
  // and re-run on every such change, so an old verdict never stands for a new input.
  let inputsTimer: NodeJS.Timeout | undefined;
  const IGNORE = /^(\.git|\.copperline-cache|node_modules)(\/|$)|^copperline\/(threads\.json|history\.json|out\/)|\.tmp$/;
  const nested = (n: string) => (o.exclude ?? []).some((e) => n === e || n.startsWith(`${e}/`));
  const inputsWatcher = watch(o.dir, { recursive: true }, (_e, name) => {
    if (!name || IGNORE.test(String(name)) || nested(String(name))) return;
    clearTimeout(inputsTimer);
    inputsTimer = setTimeout(refresh, 400);
  });
  await project.checkOutside();

  // How many agents are waiting on /api/activity right now; the UI shows "listening".
  let waits = 0;
  const setWaits = (d: number): void => {
    const before = waits > 0;
    waits += d;
    if (before !== waits > 0) broadcast({ type: 'listening', listening: waits > 0 });
  };

  // Which agents are around: by the name they work under, with what they last pointed at.
  const present = new Map<string, Presence>();
  const presence = {
    seen: (name: string, focus?: string, session?: string): void => {
      const was = present.get(name);
      present.set(name, { name, last_seen_ms: Date.now(), ...(session ?? was?.session ? { session: session ?? was?.session } : {}), ...(focus ?? was?.focus ? { focus: focus ?? was?.focus } : {}) });
      if (!was || focus) broadcast({ type: 'presence', agents: presence.list() });
    },
    list: (): Presence[] => [...present.values()].filter((p) => Date.now() - p.last_seen_ms < 10 * 60_000).sort((a, b) => b.last_seen_ms - a.last_seen_ms),
  };

  const state = async () => ({
    project: { name: project.pcbFile.replace(/\.kicad_pcb$/, ''), dir: o.dir }, workspace: o.place(),
    mode: project.mode(), board: project.board(), history: project.history(), outside: project.pendingOutside() ?? null,
    threads: project.threads(), listening: waits > 0, agents: presence.list(), tools: tools.slice(-60), layout: layout.list(),
    evidence: await currentEvidence(o.dir, checks, store),
  });

  // The agents' recent tool calls, so a reload shows what they were doing.
  const tools: ToolCall[] = [];
  let callSeq = 0;
  const noteTool = (c: ToolCall): void => {
    const i = tools.findIndex((t) => t.id === c.id);
    if (i >= 0) tools[i] = c; else { tools.push(c); if (tools.length > 200) tools.shift(); }
    broadcast({ type: 'tool', call: c });
  };

  const jobs = new Jobs((job) => project.note({ kind: 'job', text: `${job.what}: ${job.state}${job.error ? ` (${job.error})` : ''}`, addresses: [`job:${job.id}`], data: { job: job.id, state: job.state } }));
  const snapshots = new Snapshots(o.dir, o.pageUrl, o.token);
  const layout = new LayoutJobs({
    dir: o.dir, pcbFile: () => project.pcbFile,
    // A job ends as a proposal, unless the agent that started it has autopilot (then it applies, like its other edits).
    submit: (author, ops, summary, opt) => project.submit(author, ops, summary, opt?.autopilot ? { autopilot: true } : { propose: true }),
    judge: async (ops) => {
      if (!checks.some((c) => c.id === 'drc')) return undefined;
      const r = await preview(o.dir, project.pcbFile, ops, checks, await currentEvidence(o.dir, checks, store), ['drc']);
      const d = r.deltas.find((x) => x.check === 'drc');
      const count = (v: [number | null, number | null] | undefined) => v ? `${v[0] ?? '–'} → ${v[1] ?? '–'}` : undefined;
      return d ? `DRC ${count(Object.values(d.metrics)[0]) ?? `${d.before} → ${d.after}`}` : 'DRC unchanged';
    },
    onUpdate: (job) => broadcast({ type: 'layout', job }),
    onEnd: (job) => project.note({ kind: 'job', text: `${job.title}: ${job.state}${job.summary ? ` (${job.summary})` : ''}${job.error ? ` (${job.error})` : ''}`,
      addresses: [`job:${job.id}`, ...(job.change ? [`change:${job.change}`] : [])], data: { job: job.id, state: job.state, ...(job.change ? { change: job.change } : {}) } }),
  });
  const made = makeHandlers({
    project, dir: o.dir, checks, store, sessions: o.sessions, jobs, snapshots, state,
    broadcastEvidence: (views) => { for (const v of views) broadcast({ type: 'evidence', evidence: v }); },
    setup: o.setup, presence, onListen: setWaits, version: o.version,
    onTrying: (agent, ops) => broadcast({ type: 'trying', agent, ops, at_ms: Date.now() }),
    layout, place: o.place, apiBase: o.apiBase,
  });
  const handlers: Handlers = made.handlers;
  noteDeltasLater = (views) => { made.noteDeltas(views); };

  return {
    dir: o.dir, project, clients,
    invoke: async (name, kind, args, ctx) => {
      const who = ctx.principal;
      // Any call from an agent, listening ones included, shows it as present on this board.
      if (who.kind === 'agent') presence.seen(who.name, undefined, who.session.id);
      if (who.kind !== 'agent' || LISTEN_CALLS.has(name)) return handlers[name]!(args, ctx);
      const started_ms = Date.now();
      const base: ToolCall = { id: `t${++callSeq}`, agent: who.name, name, kind, state: 'running', started_ms, ...callTarget(args) };
      noteTool(base);
      try {
        const out = await handlers[name]!(args, ctx);
        noteTool({ ...base, state: 'done', ms: Date.now() - started_ms });
        return out;
      } catch (e) {
        noteTool({ ...base, state: 'error', ms: Date.now() - started_ms, error: (e as Error).message.slice(0, 200) });
        throw e;
      }
    },
    get: async (path, who, res) => {
      let m: RegExpExecArray | null;
      if (path === '/schematic.svg') { send(res, 200, await schematicSvg(o.dir), 'image/svg+xml'); return true; }
      if ((m = /^\/out\/([\w.-]+\.zip)$/.exec(path))) {
        if (who.kind !== 'person') throw new HttpError(403, 'downloads are for the person');
        const file = join(o.dir, OUT_DIR, m[1]!);
        if (!existsSync(file)) throw new HttpError(404, 'no such export');
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${m[1]}"` });
        res.end(readFileSync(file));
        return true;
      }
      if (path === '/3d') {
        const r = await board3d(o.dir);
        // Parts KiCad has no model for, filled from fetched EasyEDA models where the footprints match.
        const extra = partModels(o.dir, modelCache(o.home), r.missing);
        send(res, 200, { hash: r.hash, models: r.models, missing: r.missing, url: `${o.apiBase}/3d/${r.hash}.glb`,
          parts: extra.placed.map((p) => ({ ...p, url: `${o.apiBase}/3d/models/${p.lcsc}` })), unplaced: extra.unplaced });
        return true;
      }
      if ((m = /^\/3d\/models\/(C\d{1,10})$/.exec(path))) {
        const file = join(modelCache(o.home), m[1]!, 'model.obj');
        if (!existsSync(file)) throw new HttpError(404, 'no such model');
        const { obj, mtl } = splitObj(readFileSync(file, 'utf8'));
        send(res, 200, { obj, mtl });
        return true;
      }
      if ((m = /^\/3d\/([0-9a-f]{16})\.glb$/.exec(path))) {
        const file = join(o.dir, CACHE_DIR, '3d', `${m[1]}.glb`);
        if (!existsSync(file)) throw new HttpError(404, 'no such 3D board');
        res.writeHead(200, { 'content-type': 'model/gltf-binary', 'cache-control': 'private, max-age=31536000, immutable', 'content-length': statSync(file).size });
        createReadStream(file).pipe(res);
        return true;
      }
      return false;
    },
    verdicts: async () => Object.fromEntries((await currentEvidence(o.dir, checks, store)).map((v) => [v.check, v.stale ? 'unknown' : v.verdict])),
    busy: () => !!running || layout.list().some((j) => j.state === 'running'),
    close: async () => {
      await snapshots.close();
      clearTimeout(inputsTimer);
      inputsWatcher.close();
      stopWatching();
      for (const c of clients) c.terminate();
      await running;
    },
  };
}
