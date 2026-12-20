import { addBulk, addParts, addZone, setFootprintSide, setOutline, addTrack, addVia, deleteTrack, deleteVia, moveFootprint, moveRefText, setFootprintLocked, setMarks, setPins } from '@copperline/kicad-format';
import type { Op } from './types.js';

/** Apply ops in order to board text. Throws EditError when an op no longer fits the board. */
export function applyOps(text: string, ops: Op[]): string {
  // Runs of added tracks and vias (a routing result) go in one pass; one parse per op would take minutes on a big board.
  const groups: (Op | Op[])[] = [];
  for (const op of ops) {
    const last = groups[groups.length - 1];
    if (op.kind === 'add_track' || op.kind === 'add_via') Array.isArray(last) ? last.push(op) : groups.push([op]);
    else groups.push(op);
  }
  return groups.reduce<string>((t, g) => {
    if (!Array.isArray(g)) return applyOne(t, g);
    if (g.length === 1) return applyOne(t, g[0]!);
    const strip = <T extends { kind: string }>({ kind: _k, ...rest }: T) => rest;
    return addBulk(t, g.flatMap((o) => (o.kind === 'add_track' ? [strip(o)] : [])), g.flatMap((o) => (o.kind === 'add_via' ? [strip(o)] : [])));
  }, text);
}

function applyOne(text: string, op: Op): string {
  return [op].reduce((t, op) => {
    switch (op.kind) {
      case 'move_part': return moveFootprint(op.side ? setFootprintSide(t, op.ref, op.side) : t, op.ref, op.x_mm, op.y_mm, op.rot_deg);
      case 'delete_track': return deleteTrack(t, op.uuid);
      case 'add_track': {
        const { kind: _k, ...track } = op;
        return addTrack(t, track).text;
      }
      case 'set_lock': return setFootprintLocked(t, op.ref, op.locked);
      case 'add_via': { const { kind: _k, ...v } = op; return addVia(t, v).text; }
      case 'delete_via': return deleteVia(t, op.uuid);
      case 'move_ref_text': return moveRefText(t, op.ref, op.x_mm, op.y_mm, op.layer);
      case 'set_marks': return setMarks(t, op.tag, op.layer, op.rects);
      case 'add_part': return addParts(t, [{ part: { ref: op.ref, footprint: op.footprint, value: op.value, mod: op.mod, pins: op.pins }, x_mm: op.x_mm, y_mm: op.y_mm, rot_deg: op.rot_deg }]);
      case 'set_outline': return setOutline(t, op.x0_mm, op.y0_mm, op.x1_mm, op.y1_mm);
      case 'add_zone': { const { kind: _k, ...z } = op; return addZone(t, z).text; }
      case 'fill_zones': return t; // the project fills pours when it applies the change (Project.zoneFiller)
      case 'set_pins': return setPins(t, op.ref, op.pins);
    }
  }, text);
}

export function describeOp(op: Op): string {
  switch (op.kind) {
    case 'move_part': return `Move ${op.ref} to (${op.x_mm.toFixed(2)}, ${op.y_mm.toFixed(2)}) mm, ${op.rot_deg}°${op.side ? `, ${op.side}` : ''}`;
    case 'delete_track': return `Delete track ${op.uuid.slice(0, 8)}`;
    case 'add_track': return `Add ${op.width_mm} mm track on ${op.layer}, net ${op.net}`;
    case 'set_lock': return `${op.locked ? 'Lock' : 'Unlock'} ${op.ref}`;
    case 'add_via': return `Add via at (${op.x_mm.toFixed(2)}, ${op.y_mm.toFixed(2)}) mm, net ${op.net}`;
    case 'delete_via': return `Delete via ${op.uuid.slice(0, 8)}`;
    case 'move_ref_text': return `Move ${op.ref} reference${op.layer ? ` to ${op.layer}` : ''}`;
    case 'set_marks': return `Draw ${op.rects.length} ${op.tag} mark(s) on ${op.layer}`;
    case 'add_part': return `Add ${op.ref} (${op.value || op.footprint}) at (${op.x_mm.toFixed(2)}, ${op.y_mm.toFixed(2)}) mm`;
    case 'set_outline': return `Set the outline to ${(op.x1_mm - op.x0_mm).toFixed(1)} × ${(op.y1_mm - op.y0_mm).toFixed(1)} mm`;
    case 'add_zone': return `Add a ${op.net} pour on ${op.layers.join(' and ')}`;
    case 'fill_zones': return 'Refill the pours';
    case 'set_pins': return `Rewire ${op.ref}: ${Object.entries(op.pins).map(([k, v]) => `${k} to ${v}`).join(', ')}`;
  }
}
