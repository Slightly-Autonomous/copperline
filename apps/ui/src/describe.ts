import type { Author, Board, EvidenceView, Op } from './types';

const n = (v: number, d = 2): string => (Math.abs(v) < 0.005 ? '0' : v.toFixed(d).replace(/\.?0+$/, ''));
const signed = (v: number): string => (v > 0 ? '+' : '') + n(v) + ' mm';

/** An op in plain words, relative to the board it applies to when that helps. */
export function describeOp(op: Op, board: Board | null): string {
  switch (op.kind) {
    case 'move_part': {
      const f = board?.footprints.find((x) => x.ref === op.ref);
      if (!f) return `Move ${op.ref} to ${n(op.x_mm)}, ${n(op.y_mm)} mm`;
      const turn = ((op.rot_deg - f.rot_deg) % 360 + 540) % 360 - 180;
      const flip = op.side && (op.side === 'bottom') !== (f.layer === 'B.Cu') ? `, to the ${op.side}` : '';
      return `Move ${op.ref} by ${signed(op.x_mm - f.x_mm)}, ${signed(op.y_mm - f.y_mm)}${turn ? `, turn ${turn > 0 ? '+' : ''}${n(turn, 1)}°` : ''}${flip}`;
    }
    case 'delete_track': {
      const t = board?.tracks.find((x) => x.uuid === op.uuid);
      return t ? `Delete a ${n(Math.hypot(t.x2_mm - t.x1_mm, t.y2_mm - t.y1_mm))} mm track on ${t.net.replace(/^\//, '')}` : 'Delete a track';
    }
    case 'add_track':
      return `Add a ${n(Math.hypot(op.x2_mm - op.x1_mm, op.y2_mm - op.y1_mm))} mm, ${n(op.width_mm)} mm wide track on ${op.net.replace(/^\//, '')} (${op.layer === 'F.Cu' ? 'top' : op.layer === 'B.Cu' ? 'bottom' : op.layer})`;
    case 'set_lock': return `${op.locked ? 'Lock' : 'Unlock'} ${op.ref}`;
    case 'add_via': return `Add a via on ${op.net.replace(/^\//, '')}`;
    case 'delete_via': return 'Delete a via';
    case 'move_ref_text': return op.layer ? `Move ${op.ref}'s reference to ${op.layer}` : `Move ${op.ref}'s reference`;
    case 'set_marks': return `Draw ${op.rects.length} ${op.tag} mark${op.rects.length === 1 ? '' : 's'}`;
    case 'add_part': return `Add ${op.ref}${op.value ? ` (${op.value})` : ''}, ${op.footprint.split(':').pop()}`;
    case 'set_outline': return `Make the outline ${n(op.x1_mm - op.x0_mm, 1)} × ${n(op.y1_mm - op.y0_mm, 1)} mm`;
    case 'add_zone': return `Pour ${op.net.replace(/^\//, '')} on ${op.layers.map((l) => (l === 'F.Cu' ? 'top' : l === 'B.Cu' ? 'bottom' : l)).join(' and ')}`;
    case 'fill_zones': return 'Refill the pours';
    case 'set_pins': return `Rewire ${op.ref} (${Object.keys(op.pins).length} pin${Object.keys(op.pins).length === 1 ? '' : 's'})`;
  }
}

/** Many ops (a layout job's result) in one line: what kind of edits and how many. */
export function opsSummary(ops: Op[]): string {
  const c = (k: Op['kind']) => ops.filter((o) => o.kind === k).length;
  const parts: [number, string, string][] = [[c('add_part'), 'new part', 'new parts'], [c('set_outline'), 'outline', 'outlines'], [c('move_part'), 'part moved', 'parts moved'], [c('add_track'), 'new track', 'new tracks'], [c('add_via'), 'via', 'vias'],
    [c('delete_track') + c('delete_via'), 'removed', 'removed'], [c('move_ref_text'), 'reference', 'references'], [c('set_marks'), 'mark set', 'mark sets'], [c('set_lock'), 'lock', 'locks']];
  return parts.filter(([k]) => k).map(([k, one, many]) => `${k} ${k === 1 ? one : many}`).join(' · ');
}

export const authorTag = (a: Author): string => (a.kind === 'agent' ? 'AI' : a.kind === 'person' ? 'You' : 'Outside');
export const authorLine = (a: Author): string => (a.kind === 'agent' ? `AI · ${a.name}` : a.kind === 'person' ? 'You' : 'You, outside the studio');

export function ago(then_ms: number, now_ms: number): string {
  const s = Math.max(0, (now_ms - then_ms) / 1000);
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export const netName = (net: string): string => net.replace(/^\//, '');

/** The headline number for a check's results cell: the check's own (the agent reads the same words). */
export const headline = (v: EvidenceView): { value: string; unit: string } => v.headline ?? { value: '—', unit: '' };

/** What a verdict looks like on screen: stale or missing evidence is unknown, never pass. */
export function shownVerdict(v: EvidenceView): { word: string; tone: 'ok' | 'bad' | 'dim' } {
  if (v.stale || v.verdict === 'unknown') return { word: 'unknown', tone: 'dim' };
  if (v.verdict === 'pass') return { word: 'pass', tone: 'ok' };
  if (v.verdict === 'needs_bench') return { word: 'needs bench', tone: 'dim' };
  return { word: 'fail', tone: 'bad' };
}

export type TimelineItem =
  | { kind: 'change'; change: import('./types').Change; at_ms: number }
  | { kind: 'thread'; thread: import('./types').Thread; at_ms: number }
  | { kind: 'message'; thread: import('./types').Thread; message: import('./types').Message; at_ms: number };

export type ActivityItem = TimelineItem | { kind: 'work'; agent: string; calls: import('./types').ToolCall[]; changes: import('./types').Change[]; at_ms: number; end_ms: number; running: boolean }
  | { kind: 'job'; job: import('./types').LayoutJob; at_ms: number };

/**
 * The Activity column, oldest first like a chat: changes, messages, and between them each stretch of an agent's
 * tool calls gathered into one piece of work. A message or change in between, another agent, or a long pause
 * starts a new piece.
 */
export function activity(history: import('./types').Change[], threads: import('./types').Thread[], tools: import('./types').ToolCall[] = [], jobs: import('./types').LayoutJob[] = []): ActivityItem[] {
  const out = workAndTimeline(history, threads, tools);
  // Layout jobs: where they ended, or at the end while running.
  for (const job of [...jobs].sort((a, b) => (a.ended_ms ?? Infinity) - (b.ended_ms ?? Infinity))) {
    const at_ms = job.state === 'running' ? Infinity : job.ended_ms ?? job.started_ms;
    const i = out.findIndex((it) => it.at_ms > at_ms);
    out.splice(i < 0 ? out.length : i, 0, { kind: 'job', job, at_ms });
  }
  return out;
}

function workAndTimeline(history: import('./types').Change[], threads: import('./types').Thread[], tools: import('./types').ToolCall[]): ActivityItem[] {
  const base = timeline(history, threads).reverse();
  const calls = [...tools].sort((a, b) => a.started_ms - b.started_ms);
  const out: ActivityItem[] = [];
  let cur: Extract<ActivityItem, { kind: 'work' }> | null = null;
  let i = 0;
  // An edit the working agent made itself is part of its work, not a break in it.
  const own = (it: ActivityItem | undefined): it is Extract<TimelineItem, { kind: 'change' }> =>
    !!cur && it?.kind === 'change' && it.change.author.kind === 'agent' && it.change.author.name === cur.agent;
  for (const c of calls) {
    while (i < base.length && base[i]!.at_ms <= c.started_ms) {
      const it = base[i++]!;
      if (own(it)) { cur!.changes.push(it.change); continue; }
      if (cur) { out.push(cur); cur = null; }
      out.push(it);
    }
    if (cur && (cur.agent !== c.agent || c.started_ms - cur.end_ms > 90_000)) { out.push(cur); cur = null; }
    cur ??= { kind: 'work', agent: c.agent, calls: [], changes: [], at_ms: c.started_ms, end_ms: c.started_ms, running: false };
    cur.calls.push(c);
    cur.end_ms = Math.max(cur.end_ms, c.started_ms + (c.ms ?? 0));
    cur.running ||= c.state === 'running';
  }
  while (cur && i < base.length && own(base[i]) && base[i]!.at_ms <= cur.end_ms + 5000) cur.changes.push((base[i++] as Extract<TimelineItem, { kind: 'change' }>).change);
  if (cur) out.push(cur);
  while (i < base.length) out.push(base[i++]!);
  return out;
}

/** Changes and conversations in one list, newest first. Open proposals are left out: they have their own cards. */
export function timeline(history: import('./types').Change[], threads: import('./types').Thread[]): TimelineItem[] {
  const items: TimelineItem[] = [
    // Choices not taken in a thread stay in the thread, not here.
    ...history.filter((c) => c.state !== 'proposed' && !(c.thread && c.state === 'rejected')).map((c) => ({ kind: 'change' as const, change: c, at_ms: c.created_ms })),
    ...threads.filter((t) => t.anchor !== null && t.messages.length).map((t) => ({ kind: 'thread' as const, thread: t, at_ms: t.messages.at(-1)!.at_ms })),
    // The general conversation reads like a chat: each message is its own entry.
    ...threads.filter((t) => t.anchor === null).flatMap((t) => t.messages.map((m) => ({ kind: 'message' as const, thread: t, message: m, at_ms: m.at_ms }))),
  ];
  return items.sort((a, b) => b.at_ms - a.at_ms);
}
