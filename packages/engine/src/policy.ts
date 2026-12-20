import type { Board, Footprint } from '@copperline/kicad-format';
import type { Author, Mode, Op } from './types.js';

const onPad = (fp: Footprint, x: number, y: number): boolean =>
  fp.pads.some((p) => Math.abs(p.x_mm - x) <= Math.max(p.w_mm, p.h_mm) / 2 && Math.abs(p.y_mm - y) <= Math.max(p.w_mm, p.h_mm) / 2);

/** Whether an op touches a part the person locked (in the studio or in KiCad). */
export function touchesLocked(op: Op, board: Board): boolean {
  const locked = board.footprints.filter((f) => f.locked);
  switch (op.kind) {
    case 'move_part':
    case 'set_lock':
      return locked.some((f) => f.ref === op.ref);
    case 'delete_track': {
      const t = board.tracks.find((x) => x.uuid === op.uuid);
      return !!t && locked.some((f) => onPad(f, t.x1_mm, t.y1_mm) || onPad(f, t.x2_mm, t.y2_mm));
    }
    case 'add_track':
      return locked.some((f) => onPad(f, op.x1_mm, op.y1_mm) || onPad(f, op.x2_mm, op.y2_mm));
    case 'add_via':
      return locked.some((f) => onPad(f, op.x_mm, op.y_mm));
    case 'delete_via': {
      const v = board.vias.find((x) => x.uuid === op.uuid);
      return !!v && locked.some((f) => onPad(f, v.x_mm, v.y_mm));
    }
    case 'move_ref_text':
    case 'set_pins':
      return locked.some((f) => f.ref === op.ref);
    case 'set_marks':
    case 'add_part':
    case 'set_outline':
    case 'add_zone':
    case 'fill_zones':
      return false;
  }
}

/**
 * The auto-apply policy for milestone 1: the person's edits apply; the agent's part moves, lock changes, new
 * pours and rewired pins are always proposals; its track edits apply in Watch unless the person took over or they touch a locked part.
 */
export function decide(author: Author, ops: Op[], mode: Mode, board: Board, opts: { autopilot?: boolean } = {}): 'apply' | 'propose' {
  if (author.kind !== 'agent') return 'apply';
  if (mode === 'takeover') return 'propose';
  if (ops.some((op) => touchesLocked(op, board))) return 'propose';
  // Autopilot: the person let this agent apply everything it does (every change is still a commit they can undo).
  if (opts.autopilot) return 'apply';
  if (ops.some((op) => op.kind === 'add_part' || op.kind === 'set_outline' || op.kind === 'add_zone' || op.kind === 'set_pins')) return 'propose';
  if (ops.some((op) => op.kind === 'move_part' || op.kind === 'set_lock' || op.kind === 'move_ref_text' || op.kind === 'set_marks')) return 'propose';
  if (ops.some((op) => touchesLocked(op, board))) return 'propose';
  return 'apply';
}
