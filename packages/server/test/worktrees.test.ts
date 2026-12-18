import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type Running } from '../src/server.js';
import { FIXTURE, git } from './helpers.js';

let s: Running | undefined;
afterEach(async () => { await s?.close(); s = undefined; });
const home = () => mkdtempSync(join(tmpdir(), 'cl-home-'));
/** A token, or an app on the studio's shared agent session (as `copperline mcp` connects): its name keeps its board choice apart. */
type Who = string | { app: string };
const post = async (path: string, body: unknown, who: Who) => {
  const token = typeof who === 'string' ? who : s!.agentToken;
  const app: Record<string, string> = typeof who === 'string' ? {} : { 'x-copperline-agent': who.app };
  const r = await fetch(s!.url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...app }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
/** A session of its own (made once a board is open: sessions are made from a board). */
const session = async (name: string, grants: readonly string[]) => (await post('/api/do/create_session', { name, grants }, s!.token)).body.token as string;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A board deep inside a node folder of a machine repository, as lineage lays one out. */
const BOARD_PATH = 'rover/nodes/drive/motor-controller/hw/pcb';
function machineRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cl-rover-'));
  mkdirSync(join(dir, BOARD_PATH), { recursive: true });
  cpSync(FIXTURE, join(dir, BOARD_PATH), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Person');
  git(dir, 'config', 'user.email', 'person@example.invalid');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Initial');
  return dir;
}

describe('opening a git repository at any path', () => {
  it('lets an agent open a repository as a project, with its boards found in any folder, once', async () => {
    const repo = machineRepo();
    s = await startServer({ home: home(), runOnStart: false, checks: [] });
    const a = { app: 'a' };
    const opened = await post('/api/do/open_project', { dir: repo }, a);
    expect(opened.status).toBe(200);
    const id = opened.body.project.id as string;
    expect(opened.body).toMatchObject({ registered: true, project: { name: basename(repo), dir: repo }, boards: [{ id: 'pcb', path: BOARD_PATH }], board: `${id}/pcb` });
    // Its only board is now the agent's.
    expect((await post('/api/read/board_summary', {}, a)).body.project).toBe('TL-SN-002');

    // Again, or by another spelling of the same folder: the same project, not a second one.
    const again = await post('/api/do/open_project', { dir: realpathSync(repo), board: BOARD_PATH }, a);
    expect(again.body).toMatchObject({ registered: false, project: { id }, board: `${id}/pcb` });
    expect((await post('/api/read/list_projects', {}, a)).body.projects).toHaveLength(1);

    // Refused: a relative path, a missing folder, a folder outside git, an agent without apply.
    expect((await post('/api/do/open_project', { dir: 'rover' }, a)).status).toBe(400);
    expect((await post('/api/do/open_project', { dir: join(repo, 'nope') }, a)).status).toBe(404);
    const plain = mkdtempSync(join(tmpdir(), 'cl-plain-'));
    const notGit = await post('/api/do/open_project', { dir: plain }, a);
    expect(notGit.status).toBe(400);
    expect(notGit.body.error).toMatch(/git/);
    expect((await post('/api/do/open_project', { dir: repo }, await session('ro', ['read']))).status).toBe(403);
  }, 60_000);

  it('opens two worktrees of one repository as two projects that keep their branches, history and caches apart', async () => {
    const repo = machineRepo();
    const start = git(repo, 'rev-parse', 'HEAD');
    // One worktree beside the repository, one nested inside it (where Claude Code puts its own).
    const wtA = join(mkdtempSync(join(tmpdir(), 'cl-wt-')), 'rover-a');
    git(repo, 'worktree', 'add', '-q', wtA, '-b', 'work/a');
    const wtB = join(repo, '.claude', 'worktrees', 'b');
    git(repo, 'worktree', 'add', '-q', wtB, '-b', 'work/b');

    s = await startServer({ home: home(), runOnStart: false, checks: [] });
    const a = { app: 'a' };
    const b = { app: 'b' };
    const pa = await post('/api/do/open_project', { dir: wtA }, a);
    const pb = await post('/api/do/open_project', { dir: wtB }, b);
    const pm = await post('/api/do/open_project', { dir: repo }, s.token);
    expect([pa.status, pb.status, pm.status]).toEqual([200, 200, 200]);
    // A worktree is named for its repository and branch.
    expect(pa.body.project.name).toBe(`${basename(repo)} (work/a)`);
    expect(pb.body.project.name).toBe(`${basename(repo)} (work/b)`);
    const [ia, ib, im] = [pa.body.project.id as string, pb.body.project.id as string, pm.body.project.id as string];
    expect(new Set([ia, ib, im]).size).toBe(3);
    // The repository does not count the worktree nested in it as one of its boards.
    expect(pm.body.boards.map((x: { path: string }) => x.path)).toEqual([BOARD_PATH]);

    // Each agent edits its own worktree's board; each change is one commit on that worktree's branch.
    expect((await post('/api/do/set_outline', { w_mm: 61, h_mm: 40, summary: 'A outline' }, a)).status).toBe(200);
    expect((await post('/api/do/set_outline', { w_mm: 62, h_mm: 40, summary: 'B outline' }, b)).status).toBe(200);
    // (Applied at once with autopilot; else the person accepts the proposal.)
    for (const id of [ia, ib]) {
      const proposals = (await post(`/api/p/${id}/pcb/read/state`, {}, s.token)).body.history.filter((c: { state: string }) => c.state === 'proposed');
      for (const c of proposals) expect((await post(`/api/p/${id}/pcb/do/accept`, { id: c.id }, s.token)).status).toBe(200);
    }
    expect(git(wtA, 'log', '-1', '--format=%s')).toBe('A outline');
    expect(git(wtB, 'log', '-1', '--format=%s')).toBe('B outline');
    expect(git(repo, 'rev-parse', 'main')).toBe(start);
    expect(git(wtA, 'rev-parse', 'work/a^')).toBe(start);
    expect(git(wtB, 'rev-parse', 'work/b^')).toBe(start);
    // Nothing the studio keeps (evidence caches) shows as an edit in either worktree.
    expect(git(wtA, 'status', '--porcelain')).toBe('');
    expect(git(wtB, 'status', '--porcelain')).toBe('');

    // Each project's history holds only its own change, and none sees the other's as an outside edit.
    await sleep(1000);
    const state = async (id: string) => (await post(`/api/p/${id}/pcb/read/state`, {}, s!.token)).body;
    const [sa, sb, sm] = [await state(ia), await state(ib), await state(im)];
    expect(sa.history.map((c: { summary: string }) => c.summary)).toEqual(['A outline']);
    expect(sb.history.map((c: { summary: string }) => c.summary)).toEqual(['B outline']);
    expect(sm.history).toEqual([]);
    expect([sa.outside, sb.outside, sm.outside]).toEqual([null, null, null]);
  }, 60_000);

  it('makes a board in a folder of the project the agent names', async () => {
    const repo = machineRepo();
    s = await startServer({ home: home(), runOnStart: false, checks: [] });
    const a = { app: 'a' };
    const id = (await post('/api/do/open_project', { dir: repo }, a)).body.project.id as string;
    const made = await post('/api/do/create_board', { project: id, name: 'Sensor', path: 'rover/nodes/sense/pcb' }, a);
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ board: `${id}/pcb-2`, path: 'rover/nodes/sense/pcb', name: 'Sensor' });
    expect(git(repo, 'log', '-1', '--name-only', '--format=').split('\n').every((f) => f.startsWith('rover/nodes/sense/pcb/'))).toBe(true);
    // Never outside the project, nor where boards are not looked for.
    for (const path of ['../elsewhere', '/tmp/x', 'rover/.hidden/pcb', 'rover/node_modules/pcb']) {
      expect((await post('/api/do/create_board', { project: id, name: 'X', path }, a)).status).toBe(400);
    }
  }, 60_000);
});
