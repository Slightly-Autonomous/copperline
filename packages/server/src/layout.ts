import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKERS_DIR } from '@copperline/checks';
import { readBoard } from '@copperline/kicad-format';
import type { Author, Change, Op } from '@copperline/engine';

/**
 * Layout jobs: place, route, repair, silk, marks. Each runs a Python worker on the board as it is now,
 * streams what it is doing (frames the board draws as ghosts) and ends as one proposal. A job never edits
 * the project; the person accepts or rejects its result like any other change.
 */
export const LAYOUT_KINDS = ['place', 'route', 'repair', 'silk', 'marks'] as const;
export type LayoutKind = (typeof LAYOUT_KINDS)[number];
export const LAYOUT_TITLES: Record<LayoutKind, string> = { place: 'Place', route: 'Route', repair: 'Repair routes', silk: 'Clean silk', marks: 'Draw marks' };
const SCRIPTS: Record<LayoutKind, string[]> = { place: ['place.py'], route: ['route.py'], repair: ['route.py', '--repair'], silk: ['silk.py'], marks: ['marks.py'] };

export interface LayoutScope { refs?: string[]; nets?: string[]; rip_up?: boolean }
export interface LayoutJob {
  id: string;
  kind: LayoutKind;
  title: string;
  by: Author;
  /** Started by an agent with autopilot: its result applies instead of waiting as a proposal. */
  autopilot?: boolean;
  scope: LayoutScope;
  state: 'running' | 'done' | 'failed' | 'stopped';
  started_ms: number;
  ended_ms?: number;
  progress: number;
  note: string;
  score: Record<string, number>;
  /** What the board shows while the job runs: everything it has done so far. */
  preview: Op[];
  summary?: string;
  /** The proposal it ended as. */
  change?: string;
  error?: string;
  failed?: string[];
}

export interface LayoutDeps {
  dir: string;
  pcbFile: () => string;
  submit: (author: Author, ops: Op[], summary: string, opts?: { autopilot?: boolean }) => Promise<Change>;
  /** How a result would move DRC, in a few words ("DRC 0 → 0"), or undefined when it cannot tell. */
  judge?: (ops: Op[]) => Promise<string | undefined>;
  onUpdate: (job: LayoutJob) => void;
  onEnd: (job: LayoutJob) => void;
  clock?: () => number;
  python?: string;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The project's own rules from the .kicad_pro (net classes, minimums) and copperline/layout.json and marks.json. */
/** KiCad's net-class pattern: * any run, ? one character, the rest literal. */
const globMatch = (pattern: string, name: string): boolean =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(name);

/** A net's class and its via, from the project's net classes (layoutSettings): the first matching pattern, else Default. */
export function netClass(settings: Record<string, unknown>, net: string): { name: string; via_diameter?: number; via_drill?: number; clearance?: number; track_width?: number } {
  const classes = (settings.netclasses ?? {}) as Record<string, { name: string; via_diameter?: number; via_drill?: number; clearance?: number; track_width?: number }>;
  const patterns = (settings.patterns ?? []) as { netclass: string; pattern: string }[];
  const name = patterns.find((p) => globMatch(p.pattern, net))?.netclass ?? 'Default';
  return classes[name] ?? classes.Default ?? { name: 'Default' };
}

export function layoutSettings(dir: string): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  const pro = readdirSync(dir).find((f) => f.endsWith('.kicad_pro'));
  if (pro) {
    try {
      const p = JSON.parse(readFileSync(join(dir, pro), 'utf8')) as {
        board?: { design_settings?: { rules?: Record<string, number> } };
        net_settings?: { classes?: { name: string; clearance?: number; track_width?: number; via_diameter?: number; via_drill?: number }[]; netclass_patterns?: { netclass: string; pattern: string }[] };
      };
      const classes = p.net_settings?.classes ?? [];
      const def = classes.find((c) => c.name === 'Default');
      const rules = p.board?.design_settings?.rules ?? {};
      Object.assign(s, {
        netclasses: Object.fromEntries(classes.map((c) => [c.name, c])),
        patterns: p.net_settings?.netclass_patterns ?? [],
        ...(num(def?.clearance) ? { clearance_mm: def!.clearance } : {}),
        ...(num(def?.track_width) ? { track_mm: def!.track_width } : {}),
        ...(num(def?.via_diameter) ? { via_mm: def!.via_diameter } : {}),
        ...(num(def?.via_drill) ? { drill_mm: def!.via_drill } : {}),
        ...(num(rules.min_track_width) ? { min_track_mm: rules.min_track_width } : {}),
        ...(num(rules.min_copper_edge_clearance) ? { edge_mm: rules.min_copper_edge_clearance } : {}),
        ...(num(rules.min_hole_to_hole) ? { hole_to_hole_mm: rules.min_hole_to_hole } : {}),
      });
    } catch { /* a broken project file: the worker's defaults */ }
  }
  for (const [file, key] of [['layout.json', ''], ['marks.json', 'marks']] as const) {
    const f = join(dir, 'copperline', file);
    if (!existsSync(f)) continue;
    try {
      const v = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
      if (key) s[key] = v; else Object.assign(s, v);
    } catch { /* ignored: the job says what it used */ }
  }
  return s;
}

export class LayoutJobs {
  private readonly jobs = new Map<string, LayoutJob>();
  private readonly procs = new Map<string, ChildProcess>();
  private readonly clock: () => number;

  constructor(private readonly deps: LayoutDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  list(): LayoutJob[] { return [...this.jobs.values()].slice(-10); }
  get(id: string): LayoutJob | undefined { return this.jobs.get(id); }
  running(): LayoutJob | undefined { return [...this.jobs.values()].find((j) => j.state === 'running'); }

  /** Start a job. One at a time: two layout jobs on one board would fight. */
  start(kind: LayoutKind, by: Author, scope: LayoutScope = {}, opts: { seed?: number; settings?: Record<string, unknown>; autopilot?: boolean } = {}): LayoutJob {
    const busy = this.running();
    if (busy) throw Object.assign(new Error(`${busy.title} is still running (job ${busy.id}); stop it or wait`), { status: 409 });
    const job: LayoutJob = { id: `L${randomUUID().slice(0, 6)}`, kind, title: LAYOUT_TITLES[kind], by, scope, state: 'running', started_ms: this.clock(), progress: 0, note: 'Starting', score: {}, preview: [], ...(opts.autopilot ? { autopilot: true } : {}) };
    this.jobs.set(job.id, job);
    if (this.jobs.size > 30) this.jobs.delete(this.jobs.keys().next().value!);
    const board = readBoard(readFileSync(join(this.deps.dir, this.deps.pcbFile()), 'utf8'));
    const input = JSON.stringify({ board, scope, settings: { ...layoutSettings(this.deps.dir), ...(opts.settings ?? {}) }, seed: opts.seed ?? 1 });
    const [script, ...args] = SCRIPTS[kind];
    const proc = spawn(this.deps.python ?? process.env.COPPERLINE_PYTHON ?? 'python3', ['-I', join(WORKERS_DIR, 'layout', script!), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.procs.set(job.id, proc);
    proc.stdin!.end(input);
    let buf = '';
    let err = '';
    let result: { ops: Op[]; summary: string; score?: Record<string, number>; failed?: string[] } | undefined;
    let last = 0;
    let timer: NodeJS.Timeout | undefined;
    const update = (force = false): void => {
      const now = this.clock();
      if (!force && now - last < 120) {
        timer ??= setTimeout(() => { timer = undefined; update(true); }, 120);
        return;
      }
      last = now;
      this.deps.onUpdate(job);
    };
    proc.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let m: Record<string, unknown>;
        try { m = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (m.type === 'frame') {
          const ops = Array.isArray(m.ops) ? (m.ops as Op[]) : [];
          job.preview = m.replace ? ops : [...job.preview, ...ops];
          if (num(m.progress) !== undefined) job.progress = m.progress as number;
          if (typeof m.note === 'string' && m.note) job.note = m.note;
          if (m.score && typeof m.score === 'object') job.score = m.score as Record<string, number>;
          update();
        } else if (m.type === 'result') {
          result = { ops: (m.ops as Op[]) ?? [], summary: String(m.summary ?? LAYOUT_TITLES[kind]), score: m.score as Record<string, number>, failed: m.failed as string[] };
        }
      }
    });
    proc.stderr!.setEncoding('utf8').on('data', (c: string) => { err = (err + c).slice(-4000); });
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      this.procs.delete(job.id);
      void this.finish(job, code, result, err);
    });
    proc.on('error', (e) => { err += e.message; });
    this.deps.onUpdate(job);
    return job;
  }

  stop(id: string): LayoutJob {
    const job = this.jobs.get(id);
    if (!job) throw Object.assign(new Error(`no layout job ${id}`), { status: 404 });
    if (job.state !== 'running') return job;
    job.state = 'stopped';
    job.note = 'Stopped';
    this.procs.get(id)?.kill('SIGTERM');
    return job;
  }

  private async finish(job: LayoutJob, code: number | null, result: { ops: Op[]; summary: string; score?: Record<string, number>; failed?: string[] } | undefined, err: string): Promise<void> {
    try {
      if (job.state === 'stopped') {
        job.preview = [];
        return;
      }
      if (code !== 0 || !result) {
        Object.assign(job, { state: 'failed', error: err.trim().split('\n').pop() || `worker exited with ${code}`, preview: [] });
        return;
      }
      if (result.score) job.score = result.score;
      if (result.failed?.length) job.failed = result.failed;
      job.progress = 1;
      if (!result.ops.length) {
        Object.assign(job, { state: 'done', summary: result.summary, preview: [], note: result.summary });
        return;
      }
      job.note = 'Checking the result';
      this.deps.onUpdate(job);
      const verdict = await this.deps.judge?.(result.ops).catch(() => undefined);
      const summary = verdict ? `${result.summary} · ${verdict}` : result.summary;
      const change = await this.deps.submit(job.by, result.ops, summary, job.autopilot ? { autopilot: true } : {});
      Object.assign(job, { state: change.state === 'rejected' ? 'failed' : 'done', summary, change: change.id, note: summary, preview: [],
        ...(change.state === 'rejected' ? { error: change.reason ?? 'the result no longer fits the board' } : {}) });
    } catch (e) {
      Object.assign(job, { state: 'failed', error: e instanceof Error ? e.message : String(e), preview: [] });
    } finally {
      job.ended_ms = this.clock();
      this.deps.onUpdate(job);
      this.deps.onEnd(job);
    }
  }
}
