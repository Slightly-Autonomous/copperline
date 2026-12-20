/** Minimal-diff edits to .kicad_pcb text: splice changed s-expressions in place, never reformat the file. */
import { randomUUID } from 'node:crypto';
import { readBoard, rotate, type Mark, type Track, type Via } from './board.js';
import { arg, atomValue, child, children, head, parse, quote, type SList } from './sexpr.js';

export class EditError extends Error {
  constructor(public readonly code: 'not_found' | 'bad_layer' | 'bad_net' | 'conflict' | 'bad_shape', message: string) {
    super(message);
    this.name = 'EditError';
  }
}

interface Splice { start: number; end: number; text: string }
const apply = (text: string, splices: Splice[]): string =>
  [...splices].sort((a, b) => b.start - a.start).reduce((t, s) => t.slice(0, s.start) + s.text + t.slice(s.end), text);

/** KiCad-style number: plain decimal, at most 6 places, no trailing zeros. */
export const fmt = (v: number): string => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? '0' : String(r);
};
const normFp = (a: number): number => { let x = ((a % 360) + 360) % 360; if (x > 180) x -= 360; return x; };
const norm360 = (a: number): number => ((a % 360) + 360) % 360;

function findFootprint(root: SList, ref: string): SList {
  const fp = children(root, 'footprint').find((f) => children(f, 'property').some((p) => atomValue(p.items[1]!) === 'Reference' && atomValue(p.items[2]!) === ref));
  if (!fp) throw new EditError('not_found', `no footprint ${ref}`);
  return fp;
}
const nums = (l: SList): number[] => l.items.slice(1).map((x) => Number(atomValue(x)));

export function moveFootprint(text: string, ref: string, x_mm: number, y_mm: number, rot_deg: number): string {
  const fp = findFootprint(parse(text), ref);
  const atNode = child(fp, 'at');
  if (!atNode) throw new EditError('not_found', `${ref} has no position`);
  const [, , oldRot = 0] = nums(atNode);
  const rot = normFp(rot_deg);
  const splices: Splice[] = [{ start: atNode.start, end: atNode.end, text: `(at ${fmt(x_mm)} ${fmt(y_mm)}${rot ? ' ' + fmt(rot) : ''})` }];
  const delta = rot - oldRot;
  if (Math.abs(norm360(delta)) > 1e-9) {
    for (const item of fp.items) {
      if (item.kind !== 'list') continue;
      const h = head(item);
      if (h !== 'pad' && h !== 'property' && h !== 'fp_text') continue;
      const a = child(item, 'at');
      if (!a) continue;
      const [ax = 0, ay = 0, aRot = 0] = nums(a);
      const newRot = norm360(aRot + delta);
      const keepZero = h !== 'pad'; // KiCad omits a zero pad angle but writes it for text
      splices.push({ start: a.start, end: a.end, text: `(at ${fmt(ax)} ${fmt(ay)}${newRot || keepZero ? ' ' + fmt(newRot) : ''})` });
    }
  }
  // The footprint's own zones (an antenna keep-out) are stored in board coordinates: carry them along.
  const [ox = 0, oy = 0] = nums(atNode);
  for (const xy of zonePoints(fp)) {
    const [bx = 0, by = 0] = nums(xy);
    const local = rotate([bx - ox, by - oy], -oldRot);
    const [nx, ny] = rotate(local, rot);
    splices.push({ start: xy.start, end: xy.end, text: `(xy ${fmt(x_mm + nx)} ${fmt(y_mm + ny)})` });
  }
  return apply(text, splices);
}

const POINT_LISTS = new Set(['at', 'start', 'end', 'mid', 'center', 'xy', 'offset']);
const ANGLED = new Set(['pad', 'property', 'fp_text', 'fp_text_box']);
const otherSide = (l: string): string => (/^F\./.test(l) ? `B.${l.slice(2)}` : /^B\./.test(l) ? `F.${l.slice(2)}` : l);

/**
 * Put a part on the other side of the board, as KiCad's Flip (left/right) does: it stays where it is, mirrored
 * left-right about its origin. Its layers swap sides; in its own coordinates every y changes sign and every angle a
 * becomes 180 - a (the part's too); its text is mirrored to read from the back. Zones it owns (board coordinates)
 * mirror about its origin. Its 3D model is left alone: KiCad places a model on the part's side itself.
 */
export function flipFootprint(text: string, ref: string): string {
  const fp = findFootprint(parse(text), ref);
  const atNode = child(fp, 'at');
  if (!atNode) throw new EditError('not_found', `${ref} has no position`);
  const [ox = 0, oy = 0, rot = 0] = nums(atNode);
  const r = normFp(180 - rot);
  const splices: Splice[] = [{ start: atNode.start, end: atNode.end, text: `(at ${fmt(ox)} ${fmt(oy)}${r ? ' ' + fmt(r) : ''})` }];
  const walk = (l: SList, parent: string | undefined, inZone: boolean): void => {
    const h = head(l);
    if (h === 'model') return;
    if (h === 'layer' || h === 'layers') {
      for (const a of l.items.slice(1)) {
        if (a.kind !== 'atom') continue;
        const v = atomValue(a);
        if (otherSide(v) !== v) splices.push({ start: a.start, end: a.end, text: quote(otherSide(v)) });
      }
      return;
    }
    if (h && POINT_LISTS.has(h) && l.items.slice(1).every((a) => a.kind === 'atom')) {
      const [x = 0, y = 0, ang] = nums(l);
      if (inZone) { splices.push({ start: l.start, end: l.end, text: `(${h} ${fmt(2 * ox - x)} ${fmt(y)})` }); return; }
      if (h === 'at' && parent && ANGLED.has(parent)) {
        const a = norm360(180 - (ang ?? 0));
        const keepZero = parent !== 'pad';
        splices.push({ start: l.start, end: l.end, text: `(at ${fmt(x)} ${fmt(-y)}${a || keepZero ? ' ' + fmt(a) : ''})` });
      } else {
        splices.push({ start: l.start, end: l.end, text: `(${h} ${fmt(x)} ${fmt(-y)}${ang !== undefined ? ' ' + fmt(ang) : ''})` });
      }
      return;
    }
    if (h === 'effects' && parent && ANGLED.has(parent) && parent !== 'pad') {
      const j = child(l, 'justify');
      if (j) {
        const mirror = j.items.find((a) => a.kind === 'atom' && atomValue(a) === 'mirror');
        if (mirror && j.items.length === 2) {
          const from = text.lastIndexOf('\n', j.start);
          splices.push({ start: from, end: j.end, text: '' });
        } else if (mirror) {
          splices.push({ start: text.lastIndexOf(' ', mirror.start), end: mirror.end, text: '' });
        } else {
          splices.push({ start: j.end - 1, end: j.end - 1, text: ' mirror' });
        }
      } else {
        const font = child(l, 'font') ?? l;
        const indent = text.slice(text.lastIndexOf('\n', font.start) + 1, font.start);
        splices.push({ start: font.end, end: font.end, text: `\n${indent}(justify mirror)` });
      }
    }
    for (const c of l.items) if (c.kind === 'list') walk(c, h, inZone || h === 'zone');
  };
  for (const c of fp.items) if (c.kind === 'list' && c !== atNode) walk(c, 'footprint', head(c) === 'zone');
  return apply(text, splices);
}

/** Put a part on the given side ('top' or 'bottom'), flipping it if it is on the other one. */
export function setFootprintSide(text: string, ref: string, side: 'top' | 'bottom'): string {
  const fp = findFootprint(parse(text), ref);
  const back = arg(fp, 'layer') === 'B.Cu';
  return back === (side === 'bottom') ? text : flipFootprint(text, ref);
}

/** Every outline point of the zones inside a footprint. */
export function zonePoints(fp: SList): SList[] {
  return children(fp, 'zone').flatMap((z) => [...children(z, 'polygon'), ...children(z, 'filled_polygon')])
    .flatMap((poly) => children(poly, 'pts')).flatMap((pts) => children(pts, 'xy'));
}

export function setFootprintLocked(text: string, ref: string, locked: boolean): string {
  const fp = findFootprint(parse(text), ref);
  const node = child(fp, 'locked');
  const bare = fp.items.find((x) => x.kind === 'atom' && x.text === 'locked');
  const isLocked = (node && arg(fp, 'locked') !== 'no') || !!bare;
  if (isLocked === locked) return text;
  if (locked) {
    const lineEnd = text.indexOf('\n', fp.start);
    const indent = /\n(\s*)\(/.exec(text.slice(lineEnd, fp.end))?.[1] ?? '\t\t';
    return apply(text, [{ start: lineEnd, end: lineEnd, text: `\n${indent}(locked yes)` }]);
  }
  const target = node ?? bare!;
  let start = target.start;
  while (start > 0 && /[ \t]/.test(text[start - 1]!)) start--;
  if (text[start - 1] === '\n') start--;
  else if (text[start - 1] === ' ') start--;
  return apply(text, [{ start, end: target.end, text: '' }]);
}

/**
 * Rewire a part's pins (an ECO): pins maps pad numbers to net names, new nets included. Only the net line of each
 * pad changes (every pad with that number); tracks and vias are left as they are, so DRC shows what no longer fits.
 */
export function setPins(text: string, ref: string, pins: Record<string, string>): string {
  const fp = findFootprint(parse(text), ref);
  const pads = children(fp, 'pad');
  const splices: Splice[] = [];
  for (const [num, net] of Object.entries(pins)) {
    if (typeof net !== 'string' || !net.trim()) throw new EditError('bad_net', `pad ${num} of ${ref}: a net name is needed`);
    const mine = pads.filter((p) => atomValue(p.items[1]!) === num);
    if (!mine.length) throw new EditError('not_found', `${ref} has no pad ${num}`);
    for (const p of mine) {
      const n = child(p, 'net');
      if (n) splices.push({ start: n.start, end: n.end, text: `(net ${quote(net)})` });
      else {
        const after = child(p, 'layers') ?? child(p, 'size') ?? child(p, 'at')!;
        const indent = /\n(\s*)\($/.exec(text.slice(0, after.start + 1))?.[1] ?? '\t\t\t';
        splices.push({ start: after.end, end: after.end, text: `\n${indent}(net ${quote(net)})` });
      }
    }
  }
  return apply(text, splices);
}

export function deleteTrack(text: string, uuid: string): string {
  const seg = children(parse(text), 'segment').find((s) => arg(s, 'uuid') === uuid);
  if (!seg) throw new EditError('not_found', `track not found: ${uuid}`);
  let start = seg.start;
  while (start > 0 && /[ \t]/.test(text[start - 1]!)) start--;
  if (text[start - 1] === '\n') start--;
  return apply(text, [{ start, end: seg.end, text: '' }]);
}

export function addTrack(text: string, t: Omit<Track, 'uuid'> & { uuid?: string }): { text: string; uuid: string } {
  const board = readBoard(text);
  if (!board.layers.some((l) => l.name === t.layer && l.name.endsWith('.Cu'))) throw new EditError('bad_layer', `not a copper layer: ${t.layer}`);
  if (!board.nets.includes(t.net)) throw new EditError('bad_net', `unknown net: ${t.net}`);
  const uuid = t.uuid ?? randomUUID();
  const root = parse(text);
  const segs = children(root, 'segment');
  const block = [
    '\t(segment', `\t\t(start ${fmt(t.x1_mm)} ${fmt(t.y1_mm)})`, `\t\t(end ${fmt(t.x2_mm)} ${fmt(t.y2_mm)})`,
    `\t\t(width ${fmt(t.width_mm)})`, `\t\t(layer ${quote(t.layer)})`, `\t\t(net ${quote(t.net)})`, `\t\t(uuid ${quote(uuid)})`, '\t)',
  ].join('\n');
  const at = segs.length ? segs[segs.length - 1]!.end : root.end - 1;
  return { text: apply(text, [{ start: at, end: at, text: (segs.length ? '\n' : '') + block + (segs.length ? '' : '\n') }]), uuid };
}

/** Remove a node with the whitespace and line break before it, the exact inverse of `insertAfter`. */
function removal(text: string, node: { start: number; end: number }): Splice {
  let start = node.start;
  while (start > 0 && /[ \t]/.test(text[start - 1]!)) start--;
  if (text[start - 1] === '\n') start--;
  return { start, end: node.end, text: '' };
}
/** Insert top-level blocks after the last node of a kind (or the last top-level item). */
function insertAfter(root: SList, kinds: string[], blocks: string[]): Splice {
  const items = root.items.filter((x): x is SList => x.kind === 'list');
  const same = items.filter((x) => kinds.includes(head(x) ?? ''));
  const at = (same.length ? same[same.length - 1]! : items[items.length - 1]!).end;
  return { start: at, end: at, text: blocks.map((b) => '\n' + b).join('') };
}

export function addVia(text: string, v: Omit<Via, 'uuid' | 'layers'> & { uuid?: string; layers?: string[] }): { text: string; uuid: string } {
  const board = readBoard(text);
  if (!board.nets.includes(v.net)) throw new EditError('bad_net', `unknown net: ${v.net}`);
  const uuid = v.uuid ?? randomUUID();
  const layers = v.layers ?? ['F.Cu', 'B.Cu'];
  const block = ['\t(via', `\t\t(at ${fmt(v.x_mm)} ${fmt(v.y_mm)})`, `\t\t(size ${fmt(v.size_mm)})`, `\t\t(drill ${fmt(v.drill_mm)})`,
    `\t\t(layers ${layers.map(quote).join(' ')})`, `\t\t(net ${quote(v.net)})`, `\t\t(uuid ${quote(uuid)})`, '\t)'].join('\n');
  return { text: apply(text, [insertAfter(parse(text), ['via', 'segment'], [block])]), uuid };
}

export function deleteVia(text: string, uuid: string): string {
  const via = children(parse(text), 'via').find((s) => arg(s, 'uuid') === uuid);
  if (!via) throw new EditError('not_found', `via not found: ${uuid}`);
  return apply(text, [removal(text, via)]);
}

/** A copper pour as add_zone writes it. connect: thermal reliefs to pads, or solid copper into them. */
export interface NewZone {
  net: string; layers: string[]; outline: [number, number][]; clearance_mm: number; min_width_mm: number;
  thermal_gap_mm: number; thermal_bridge_mm: number; connect: 'thermal' | 'solid'; priority?: number; uuid?: string;
}

/** Add a copper pour, unfilled (KiCad fills it: see fillZones in @copperline/checks). Only lines are added. */
export function addZone(text: string, z: NewZone): { text: string; uuid: string } {
  const board = readBoard(text);
  if (!board.nets.includes(z.net)) throw new EditError('bad_net', `unknown net: ${z.net}`);
  for (const l of z.layers) if (!board.layers.some((x) => x.name === l && l.endsWith('.Cu'))) throw new EditError('bad_layer', `not a copper layer: ${l}`);
  if (!z.layers.length) throw new EditError('bad_layer', 'a pour needs at least one copper layer');
  if (z.outline.length < 3) throw new EditError('bad_shape', 'a pour outline needs at least three points');
  const uuid = z.uuid ?? randomUUID();
  const layer = z.layers.length === 1 ? `\t\t(layer ${quote(z.layers[0]!)})` : `\t\t(layers ${z.layers.map(quote).join(' ')})`;
  const block = [
    '\t(zone', `\t\t(net ${quote(z.net)})`, layer, `\t\t(uuid ${quote(uuid)})`, '\t\t(hatch edge 0.5)',
    ...(z.priority ? [`\t\t(priority ${Math.round(z.priority)})`] : []),
    `\t\t(connect_pads${z.connect === 'solid' ? ' yes' : ''}`, `\t\t\t(clearance ${fmt(z.clearance_mm)})`, '\t\t)',
    `\t\t(min_thickness ${fmt(z.min_width_mm)})`,
    '\t\t(fill yes', `\t\t\t(thermal_gap ${fmt(z.thermal_gap_mm)})`, `\t\t\t(thermal_bridge_width ${fmt(z.thermal_bridge_mm)})`, '\t\t\t(island_removal_mode 0)', '\t\t)',
    '\t\t(polygon', '\t\t\t(pts', `\t\t\t\t${z.outline.map(([x, y]) => `(xy ${fmt(x)} ${fmt(y)})`).join(' ')}`, '\t\t\t)', '\t\t)',
    '\t)',
  ].join('\n');
  return { text: apply(text, [insertAfter(parse(text), ['zone', 'via', 'segment'], [block])]), uuid };
}

/** Put a part's reference at a board position, optionally on another layer (e.g. F.Fab when there is no room on the silkscreen). */
export function moveRefText(text: string, ref: string, x_mm: number, y_mm: number, layer?: string): string {
  const fp = findFootprint(parse(text), ref);
  const prop = children(fp, 'property').find((p) => atomValue(p.items[1]!) === 'Reference');
  const a = prop && child(prop, 'at');
  const fat = child(fp, 'at');
  if (!prop || !a || !fat) throw new EditError('not_found', `${ref} has no reference text`);
  const [fx = 0, fy = 0, frot = 0] = nums(fat);
  const [, , rot = 0] = nums(a);
  const [lx, ly] = rotate([x_mm - fx, y_mm - fy], -frot);
  const splices: Splice[] = [{ start: a.start, end: a.end, text: `(at ${fmt(lx)} ${fmt(ly)} ${fmt(rot)})` }];
  const l = child(prop, 'layer');
  if (layer && l) splices.push({ start: l.start, end: l.end, text: `(layer ${quote(layer)})` });
  return apply(text, splices);
}

/** Replace every drawing in the group named `tag` with these rectangles (and their labels). Empty removes the group. */
export function setMarks(text: string, tag: string, layer: string, rects: Omit<Mark, 'tag' | 'layer'>[]): string {
  const root = parse(text);
  const old = children(root, 'group').filter((g) => atomValue(g.items[1]!) === tag);
  const members = new Set(old.flatMap((g) => strings(child(g, 'members'))));
  const splices = [...old, ...root.items.filter((x): x is SList => x.kind === 'list' && /^gr_/.test(head(x) ?? '') && members.has(arg(x, 'uuid') ?? ''))]
    .map((n) => removal(text, n));
  if (rects.length) {
    const ids: string[] = [];
    const blocks = rects.flatMap((r) => {
      const id = randomUUID();
      ids.push(id);
      const out = [['\t(gr_rect', `\t\t(start ${fmt(r.x0_mm)} ${fmt(r.y0_mm)})`, `\t\t(end ${fmt(r.x1_mm)} ${fmt(r.y1_mm)})`,
        '\t\t(stroke\n\t\t\t(width 0.1)\n\t\t\t(type default)\n\t\t)', '\t\t(fill no)', `\t\t(layer ${quote(layer)})`, `\t\t(uuid ${quote(id)})`, '\t)'].join('\n')];
      if (r.label) {
        const tid = randomUUID();
        ids.push(tid);
        out.push([`\t(gr_text ${quote(r.label)}`, `\t\t(at ${fmt((r.x0_mm + r.x1_mm) / 2)} ${fmt((r.y0_mm + r.y1_mm) / 2)} 0)`, `\t\t(layer ${quote(layer)})`,
          `\t\t(uuid ${quote(tid)})`, '\t\t(effects\n\t\t\t(font\n\t\t\t\t(size 0.8 0.8)\n\t\t\t\t(thickness 0.12)\n\t\t\t)\n\t\t)', '\t)'].join('\n'));
      }
      return out;
    });
    blocks.push([`\t(group ${quote(tag)}`, `\t\t(uuid ${quote(randomUUID())})`, `\t\t(members ${ids.map(quote).join(' ')})`, '\t)'].join('\n'));
    const at = root.items.filter((x): x is SList => x.kind === 'list').pop()!.end;
    splices.push({ start: at, end: at, text: blocks.map((b) => '\n' + b).join('') });
  }
  return apply(text, splices);
}
const strings = (l: SList | undefined): string[] => (l ? l.items.slice(1).map(atomValue) : []);

/** Add tracks and vias in one pass (a routing result): one parse, one splice each, checked against the board once. */
export function addBulk(text: string, tracks: (Omit<Track, 'uuid'> & { uuid?: string })[], vias: (Omit<Via, 'uuid' | 'layers'> & { uuid?: string; layers?: string[] })[]): string {
  const board = readBoard(text);
  const copper = new Set(board.layers.filter((l) => l.name.endsWith('.Cu')).map((l) => l.name));
  const nets = new Set(board.nets);
  for (const t of tracks) {
    if (!copper.has(t.layer)) throw new EditError('bad_layer', `not a copper layer: ${t.layer}`);
    if (!nets.has(t.net)) throw new EditError('bad_net', `unknown net: ${t.net}`);
  }
  for (const v of vias) if (!nets.has(v.net)) throw new EditError('bad_net', `unknown net: ${v.net}`);
  const root = parse(text);
  const segBlocks = tracks.map((t) => ['\t(segment', `\t\t(start ${fmt(t.x1_mm)} ${fmt(t.y1_mm)})`, `\t\t(end ${fmt(t.x2_mm)} ${fmt(t.y2_mm)})`,
    `\t\t(width ${fmt(t.width_mm)})`, `\t\t(layer ${quote(t.layer)})`, `\t\t(net ${quote(t.net)})`, `\t\t(uuid ${quote(t.uuid ?? randomUUID())})`, '\t)'].join('\n'));
  const viaBlocks = vias.map((v) => ['\t(via', `\t\t(at ${fmt(v.x_mm)} ${fmt(v.y_mm)})`, `\t\t(size ${fmt(v.size_mm)})`, `\t\t(drill ${fmt(v.drill_mm)})`,
    `\t\t(layers ${(v.layers ?? ['F.Cu', 'B.Cu']).map(quote).join(' ')})`, `\t\t(net ${quote(v.net)})`, `\t\t(uuid ${quote(v.uuid ?? randomUUID())})`, '\t)'].join('\n'));
  const splices: Splice[] = [];
  if (segBlocks.length) splices.push(insertAfter(root, ['segment'], segBlocks));
  if (viaBlocks.length) splices.push(insertAfter(root, ['via', 'segment'], viaBlocks));
  // Both may land after the last segment: vias go after the new tracks.
  if (splices.length === 2 && splices[0]!.start === splices[1]!.start) return apply(text, [{ ...splices[0]!, text: splices[0]!.text + splices[1]!.text }]);
  return apply(text, splices);
}
