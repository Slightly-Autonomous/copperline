import { describe, expect, it } from 'vitest';
import { readBoard } from '../src/board.js';
import { addVia, addZone, deleteVia, moveRefText, setMarks, setPins } from '../src/edit.js';
import { fixturePcb } from './fixture.js';

const original = fixturePcb();
const board = readBoard(original);

describe('layout edits', () => {
  it('reads each part reference: where it is printed and on which layer', () => {
    const c7 = board.footprints.find((f) => f.ref === 'C7')!;
    expect(c7.ref_text).toMatchObject({ layer: 'F.SilkS', size_mm: 0.8 });
    expect(Math.hypot(c7.ref_text!.x_mm - c7.x_mm, c7.ref_text!.y_mm - c7.y_mm)).toBeCloseTo(1.675, 3);
  });

  it('adds a via and deletes it again, leaving the file as it was', () => {
    const { text, uuid } = addVia(original, { x_mm: 120, y_mm: 120, size_mm: 0.6, drill_mm: 0.3, net: '/VSYS' });
    const v = readBoard(text).vias.find((x) => x.uuid === uuid)!;
    expect(v).toMatchObject({ x_mm: 120, y_mm: 120, size_mm: 0.6, drill_mm: 0.3, layers: ['F.Cu', 'B.Cu'], net: '/VSYS' });
    expect(deleteVia(text, uuid)).toBe(original);
    expect(() => addVia(original, { x_mm: 1, y_mm: 1, size_mm: 0.6, drill_mm: 0.3, net: 'NOPE' })).toThrow(/unknown net/);
  });

  it('rewires a part\'s pins to other nets, new ones included, changing only those pads\' net lines', () => {
    const u = board.footprints.find((f) => f.pads.length >= 2 && f.pads.every((p) => p.net))!;
    const [a, b] = u.pads;
    const text = setPins(original, u.ref, { [a!.number]: 'SENSE_K', [b!.number]: '/GND' });
    const after = readBoard(text).footprints.find((f) => f.ref === u.ref)!;
    expect(after.pads.filter((p) => p.number === a!.number).every((p) => p.net === 'SENSE_K')).toBe(true);
    expect(after.pads.filter((p) => p.number === b!.number).every((p) => p.net === '/GND')).toBe(true);
    expect(readBoard(text).nets).toContain('SENSE_K');
    expect(text.split('\n').length).toBe(original.split('\n').length);
    expect(setPins(text, u.ref, { [a!.number]: a!.net, [b!.number]: b!.net })).toBe(original);
    expect(() => setPins(original, u.ref, { '999': 'X' })).toThrow(/no pad 999/);
    expect(() => setPins(original, 'NOPE1', { '1': 'X' })).toThrow(/no footprint/);
    expect(() => setPins(original, u.ref, { [a!.number]: '' })).toThrow(/net name/);
  });

  it('adds a copper pour as KiCad writes one, unfilled, touching nothing else in the file', () => {
    const outline: [number, number][] = [[110, 110], [130, 110], [130, 125], [110, 125]];
    const { text, uuid } = addZone(original, { net: '/VSYS', layers: ['F.Cu', 'B.Cu'], outline, clearance_mm: 0.3, min_width_mm: 0.25,
      thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'thermal', priority: 2 });
    const z = readBoard(text).zones.find((x) => x.uuid === uuid)!;
    expect(z).toMatchObject({ net: '/VSYS', layers: ['F.Cu', 'B.Cu'], outline });
    expect(z.keepout).toBeUndefined();
    expect(readBoard(text).zones).toHaveLength(board.zones.length + 1);
    const block = text.slice(text.indexOf(`(uuid "${uuid}")`) - 200, text.indexOf(`(uuid "${uuid}")`) + 600);
    expect(block).toContain('(priority 2)');
    expect(block).toContain('(clearance 0.3)');
    expect(block).not.toContain('(connect_pads yes');
    expect(block).not.toContain('filled_polygon');
    // Only lines added.
    const kept = original.split('\n');
    expect(text.split('\n').filter((l) => !kept.includes(l)).length).toBeGreaterThan(0);
    expect(kept.every((l) => text.includes(l))).toBe(true);
    const solid = addZone(original, { net: '/VSYS', layers: ['F.Cu'], outline, clearance_mm: 0.3, min_width_mm: 0.25, thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'solid' });
    expect(solid.text).toContain('(connect_pads yes');
    expect(() => addZone(original, { net: 'NOPE', layers: ['F.Cu'], outline, clearance_mm: 0.3, min_width_mm: 0.25, thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'thermal' })).toThrow(/unknown net/);
    expect(() => addZone(original, { net: '/VSYS', layers: ['F.SilkS'], outline, clearance_mm: 0.3, min_width_mm: 0.25, thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'thermal' })).toThrow(/copper layer/);
    expect(() => addZone(original, { net: '/VSYS', layers: ['F.Cu'], outline: outline.slice(0, 2), clearance_mm: 0.3, min_width_mm: 0.25, thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'thermal' })).toThrow(/three points/);
  });

  it('moves a reference to a board position and onto the fab layer', () => {
    const u6 = board.footprints.find((f) => f.ref === 'U6')!;
    const text = moveRefText(original, 'U6', u6.x_mm + 2, u6.y_mm - 3);
    const r = readBoard(text).footprints.find((f) => f.ref === 'U6')!.ref_text!;
    expect(r.x_mm).toBeCloseTo(u6.x_mm + 2, 4);
    expect(r.y_mm).toBeCloseTo(u6.y_mm - 3, 4);
    expect(readBoard(moveRefText(original, 'U6', u6.x_mm, u6.y_mm, 'F.Fab')).footprints.find((f) => f.ref === 'U6')!.ref_text!.layer).toBe('F.Fab');
  });

  it('replaces every drawing with a tag, so marks can be redrawn without piling up', () => {
    const once = setMarks(original, 'test_marks', 'Eco1.User', [{ x0_mm: 110, y0_mm: 110, x1_mm: 115, y1_mm: 114, label: 'VENT' }]);
    expect(readBoard(once).marks.filter((m) => m.tag === 'test_marks')).toEqual([{ tag: 'test_marks', layer: 'Eco1.User', x0_mm: 110, y0_mm: 110, x1_mm: 115, y1_mm: 114, label: 'VENT' }]);
    const twice = setMarks(once, 'test_marks', 'Eco1.User', [{ x0_mm: 100, y0_mm: 100, x1_mm: 101, y1_mm: 101 }]);
    expect(readBoard(twice).marks.filter((m) => m.tag === 'test_marks')).toHaveLength(1);
    expect(setMarks(twice, 'test_marks', 'Eco1.User', [])).toBe(original);
  });
});

describe('bulk add', () => {
  it('adds many tracks and vias in one pass, the same as adding them one by one', async () => {
    const { addBulk, addTrack: one } = await import('../src/edit.js');
    const tracks = Array.from({ length: 50 }, (_, i) => ({ x1_mm: 110 + i * 0.1, y1_mm: 110, x2_mm: 110 + i * 0.1, y2_mm: 111, width_mm: 0.2, layer: 'F.Cu', net: '/VSYS', uuid: `t${i}` }));
    const bulk = addBulk(original, tracks, [{ x_mm: 130, y_mm: 130, size_mm: 0.6, drill_mm: 0.3, net: '/VSYS', uuid: 'v0' }]);
    const b = readBoard(bulk);
    expect(b.tracks.filter((t) => t.uuid.startsWith('t'))).toHaveLength(50);
    expect(b.vias.find((v) => v.uuid === 'v0')).toBeTruthy();
    expect(readBoard(tracks.reduce((t, x) => one(t, x).text, original)).tracks.length).toBe(b.tracks.length);
    expect(() => addBulk(original, [{ ...tracks[0]!, layer: 'In9.Cu' }], [])).toThrow(/copper layer/);
  });
});
