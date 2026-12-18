import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blankBoard } from '@copperline/kicad-format';
import { describe, expect, it } from 'vitest';
import { boardSummary, boardSvg, cachedBoard, discoverBoards } from '../src/index.js';

function project(layout: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cl-proj-'));
  for (const [path, name] of Object.entries(layout)) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, `${name}.kicad_pcb`), blankBoard(name, 30, 20));
  }
  return dir;
}
const git = (dir: string, ...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });

describe("a project's boards", () => {
  it('are the folders holding one board file, at any depth, skipping libraries, output and hidden folders', () => {
    const dir = project({ '': 'root', 'boards/sensor': 'TL-SN-002', 'hardware/hub/rev-a': 'hub', 'libs/x': 'nope', '.cache/y': 'nope', 'copperline/out': 'nope', 'node_modules/z': 'nope' });
    const boards = discoverBoards(dir);
    expect(boards.map((b) => [b.id, b.name, b.path])).toEqual([['root', 'root', ''], ['sensor', 'TL-SN-002', 'boards/sensor'], ['rev-a', 'hub', 'hardware/hub/rev-a']]);
    // The board at the root leaves out the boards below it.
    expect(boards[0]!.exclude).toEqual(['boards/sensor', 'hardware/hub/rev-a']);
    expect(boards[1]!.exclude).toEqual([]);
  });

  it('are found deep in a machine repository, as far down as a node folder keeps them', () => {
    const dir = project({ 'rover/nodes/drive/motor-controller/hw/rev-b/pcb': 'mc' });
    expect(discoverBoards(dir).map((b) => b.path)).toEqual(['rover/nodes/drive/motor-controller/hw/rev-b/pcb']);
  });

  it('get distinct ids when folders share a name; a folder with two board files is not a board', () => {
    const dir = project({ 'a/board': 'one', 'b/board': 'two', 'c': 'x' });
    writeFileSync(join(dir, 'c', 'y.kicad_pcb'), blankBoard('y', 10, 10));
    expect(discoverBoards(dir).map((b) => b.id)).toEqual(['board', 'board-2']);
  });

  it('are summarised from the file and git for the dashboard, and drawn', async () => {
    const dir = project({ 'boards/a': 'a', 'boards/b': 'b' });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.name=Pat', '-c', 'user.email=p@example.invalid', 'commit', '-q', '-m', 'Both boards');
    writeFileSync(join(dir, 'boards/b/b.kicad_pcb'), blankBoard('b', 31, 20));
    git(dir, '-c', 'user.name=Sam', '-c', 'user.email=s@example.invalid', 'commit', '-q', '-am', 'Wider b');
    const [a, b] = discoverBoards(dir);
    const sa = await boardSummary(dir, a!);
    expect(sa).toMatchObject({ parts: 0, w_mm: 30, h_mm: 20, copper_layers: 2, last_change: { summary: 'Both boards', author: 'Pat' } });
    expect((await boardSummary(dir, b!)).last_change).toMatchObject({ summary: 'Wider b', author: 'Sam' });
    const svg = boardSvg(cachedBoard(dir, a!));
    expect(svg).toMatch(/^<svg [^>]*viewBox="/);
    expect(svg.match(/<line /g)!.length).toBeGreaterThanOrEqual(4); // the outline
  });

  it('a board file that cannot be read is reported, not thrown', async () => {
    const dir = project({ 'x': 'x' });
    writeFileSync(join(dir, 'x', 'x.kicad_pcb'), '(kicad_pcb (oops');
    expect((await boardSummary(dir, discoverBoards(dir)[0]!)).error).toBeTruthy();
  });
});
