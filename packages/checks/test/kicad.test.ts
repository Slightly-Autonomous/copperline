import { describe, expect, it } from 'vitest';
import { EvidenceStore } from '../src/cache.js';
import { join } from 'node:path';
import { drc, erc, fillZones } from '../src/kicad.js';
import { runChecks } from '../src/runner.js';
import { tempCopy } from './helpers.js';

describe('KiCad checks', () => {
  it('passes DRC on the fixture with its warnings waived', async () => {
    const dir = tempCopy();
    const [v] = await runChecks(dir, [drc], new EvidenceStore(dir));
    expect(v!.verdict).toBe('pass');
    expect(v!.metrics.errors!.value).toBe(0);
    expect(v!.metrics.unwaived_warnings!.value).toBe(0);
    expect(v!.metrics.warnings!.value).toBe(4);
    expect(v!.items.find((i) => i.ref === 'U1')).toBeDefined();
    expect(v!.stale).toBe(false);
  });

  it('judges new copper against the pour as KiCad would refill it, not the fill saved before the edit', async () => {
    const dir = tempCopy();
    const { readFileSync, writeFileSync, readdirSync } = await import('node:fs');
    const { addTrack } = await import('@copperline/kicad-format');
    const pcb = dir + '/' + readdirSync(dir).find((f) => f.endsWith('.kicad_pcb'));
    // A V3V3 track across open B.Cu, where the saved GND fill still covers it.
    const { text } = addTrack(readFileSync(pcb, 'utf8'), { x1_mm: 116, y1_mm: 134.2, x2_mm: 117, y2_mm: 134.2, width_mm: 0.25, layer: 'B.Cu', net: '/V3V3' });
    writeFileSync(pcb, text);
    const [v] = await runChecks(dir, [drc], new EvidenceStore(dir));
    expect(v!.items.filter((i) => /zone/i.test(i.message) && i.severity === 'error')).toEqual([]);
  });

  it('fills a new pour with KiCad as a separate program and keeps the rest of the board', async () => {
    const dir = tempCopy();
    const { readFileSync, readdirSync } = await import('node:fs');
    const { addZone, readBoard } = await import('@copperline/kicad-format');
    const pcbFile = readdirSync(dir).find((f) => f.endsWith('.kicad_pcb'))!;
    const before = readFileSync(join(dir, pcbFile), 'utf8');
    const { text, uuid } = addZone(before, { net: '/VSYS', layers: ['F.Cu'], outline: [[150, 140], [160, 140], [160, 150], [150, 150]],
      clearance_mm: 0.3, min_width_mm: 0.25, thermal_gap_mm: 0.5, thermal_bridge_mm: 0.5, connect: 'thermal', priority: 5 });
    expect(text.slice(text.indexOf(uuid)).split('\n\t(zone')[0]).not.toContain('filled_polygon');
    const filled = await fillZones(dir, pcbFile, text);
    const block = filled.slice(filled.indexOf(uuid)).split('\n\t(zone')[0]!;
    expect(block).toContain('filled_polygon');
    const [b0, b1] = [readBoard(text), readBoard(filled)];
    expect(b1.footprints.length).toBe(b0.footprints.length);
    expect(b1.tracks.length).toBe(b0.tracks.length);
    expect(b1.zones.find((z) => z.uuid === uuid)).toMatchObject({ net: '/VSYS' });
    // The project's own file is not touched: the caller decides what to write.
    expect(readFileSync(join(dir, pcbFile), 'utf8')).toBe(before);
  });

  it('fails DRC when a waiver is missing', async () => {
    const dir = tempCopy();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(dir + '/copperline/waivers.json', '{"waivers":[]}');
    const [v] = await runChecks(dir, [drc], new EvidenceStore(dir));
    expect(v!.verdict).toBe('fail');
    expect(v!.metrics.unwaived_warnings!.value).toBe(4);
  });

  it('passes ERC with the LIS2DW12 strap waived', async () => {
    const dir = tempCopy();
    const [v] = await runChecks(dir, [erc], new EvidenceStore(dir));
    expect(v!.verdict).toBe('pass');
    expect(v!.metrics.warnings!.value).toBe(1);
  });

  it('is unknown, never pass, on a board with nothing placed, and says why', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync((await import('node:os')).tmpdir() + '/cl-blank-');
    writeFileSync(dir + '/main.kicad_pcb', '(kicad_pcb (version 20240108) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (gr_rect (start 0 0) (end 50 40) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts")))\n');
    const [d, e] = await runChecks(dir, [drc, erc], new EvidenceStore(dir));
    expect(d!.verdict).toBe('unknown');
    expect(d!.items.map((i) => i.message)).toEqual([expect.stringMatching(/nothing placed/i)]);
    expect(e!.verdict).toBe('unknown');
    expect(e!.items.map((i) => i.message)).toEqual([expect.stringMatching(/no schematic yet/i)]);
    expect(e!.items[0]!.message).not.toMatch(/expected one|found 0/);
  });

  it('is unknown, never pass, when kicad-cli is missing', async () => {
    const dir = tempCopy();
    const old = process.env.KICAD_CLI;
    process.env.KICAD_CLI = '/nonexistent/kicad-cli';
    try {
      const [v] = await runChecks(dir, [drc], new EvidenceStore(dir));
      expect(v!.verdict).toBe('unknown');
      expect(v!.items).toHaveLength(1);
      expect(v!.items[0]!.severity).toBe('error');
    } finally {
      if (old === undefined) delete process.env.KICAD_CLI; else process.env.KICAD_CLI = old;
    }
  });
});
