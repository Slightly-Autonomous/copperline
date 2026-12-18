import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveFootprint } from '@copperline/kicad-format';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Project } from '../src/project.js';
import { watchDesignFiles } from '../src/watcher.js';
import type { Change } from '../src/types.js';
import { git, PCB, tempProject } from './helpers.js';

let dir: string;
let project: Project;
let stop: () => void;
beforeEach(async () => {
  dir = await tempProject();
  project = await Project.open(dir);
  stop = project.watch();
});
afterEach(() => stop());

const nextOutside = (): Promise<Change> =>
  new Promise((resolve) => {
    const off = project.events.on((e) => {
      if (e.type === 'change' && e.change.author.kind === 'outside') { off(); resolve(e.change); }
    });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const editInKiCad = () => {
  const file = join(dir, PCB);
  writeFileSync(file, moveFootprint(readFileSync(file, 'utf8'), 'C7', 150, 130, 0));
};

describe('outside changes', () => {
  it('notices a board edited outside the studio', async () => {
    const seen = nextOutside();
    editInKiCad();
    const change = await Promise.race([seen, sleep(2000).then(() => undefined)]);
    expect(change?.state).toBe('proposed');
    expect(change?.summary).toBe('Edited outside the studio');
    expect(project.pendingOutside()?.id).toBe(change?.id);
  });

  it('adopting the edit commits it and makes pending proposals out of date', async () => {
    const agent = { kind: 'agent', name: 'agent' } as const;
    const u6 = project.board().footprints.find((f) => f.ref === 'U6')!;
    const proposal = await project.submit(agent, [{ kind: 'move_part', ref: 'U6', x_mm: u6.x_mm + 1, y_mm: u6.y_mm, rot_deg: u6.rot_deg }], 'Move U6');
    const seen = nextOutside();
    editInKiCad();
    await seen;
    const adopted = await project.adoptOutside();
    expect(adopted.state).toBe('applied');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('Edited outside the studio');
    expect(project.board().footprints.find((f) => f.ref === 'C7')!.x_mm).toBe(150);
    expect(project.history().find((c) => c.id === proposal.id)!.state).toBe('out_of_date');
    await expect(project.accept(proposal.id)).rejects.toThrow('proposal is out of date');
    expect(project.pendingOutside()).toBeUndefined();
  });

  it("does not report the studio's own writes as outside edits", async () => {
    let outside = 0;
    project.events.on((e) => { if (e.type === 'change' && e.change.author.kind === 'outside') outside++; });
    const u6 = project.board().footprints.find((f) => f.ref === 'U6')!;
    await project.submit({ kind: 'person' }, [{ kind: 'move_part', ref: 'U6', x_mm: u6.x_mm + 1, y_mm: u6.y_mm, rot_deg: u6.rot_deg }], 'Move U6');
    await sleep(1000);
    expect(outside).toBe(0);
  });
});

describe('watching a repository with worktrees', () => {
  const fired = (dir: string) => {
    let n = 0;
    const stop = watchDesignFiles(dir, () => { n++; }, 50);
    return { count: () => n, stop };
  };

  it('notices a commit made in a linked worktree (its branch moves in the shared repository)', async () => {
    const wt = join(mkdtempSync(join(tmpdir(), 'cl-wt-')), 'wt');
    git(dir, 'worktree', 'add', '-q', wt, '-b', 'work/a');
    await sleep(300);
    const w = fired(wt);
    await sleep(300);
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'made in a terminal');
    await sleep(1500);
    w.stop();
    expect(w.count()).toBeGreaterThan(0);
  });

  it('ignores design files in a worktree nested inside it', async () => {
    const wt = join(dir, '.claude', 'worktrees', 'b');
    git(dir, 'worktree', 'add', '-q', wt, '-b', 'work/b');
    await sleep(500);
    const w = fired(dir);
    await sleep(300);
    mkdirSync(join(wt, 'x'), { recursive: true });
    writeFileSync(join(wt, 'x', 'new.kicad_pcb'), '(kicad_pcb)\n');
    writeFileSync(join(wt, PCB), readFileSync(join(wt, PCB), 'utf8') + '\n');
    await sleep(1000);
    w.stop();
    expect(w.count()).toBe(0);
  });
});

