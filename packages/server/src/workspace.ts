/**
 * The studio's projects: the workspace store's records joined with the boards found in each project's folder.
 * Making a project or a board writes files and commits them; forgetting a project never touches its files.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import { boardSummary, DEPTH, discoverBoards, SKIP, slug, StoreError, type BoardRef, type BoardSummary, type ProjectRecord, type WorkspaceStore } from '@copperline/workspace';
import { GITIGNORE, initProject } from './library.js';
import { HttpError } from './handlers.js';

const run = promisify(execFile);
const real = (dir: string): string => { try { return realpathSync(dir); } catch { return dir; } };
const gitOut = (dir: string, ...a: string[]): Promise<string | undefined> => run('git', a, { cwd: dir }).then((r) => r.stdout.trim(), () => undefined);

/**
 * A name for a folder: its own, except a linked git worktree, which is named for its repository and branch
 * ("rover (work/a)"), so two worktrees of one repository are told apart on the dashboard.
 */
async function folderName(dir: string): Promise<string> {
  const out = await gitOut(dir, 'rev-parse', '--absolute-git-dir', '--git-common-dir', '--abbrev-ref', 'HEAD');
  const [gitDir, common, branch] = out?.split('\n') ?? [];
  if (!gitDir || !common || real(resolve(dir, common)) === real(gitDir)) return basename(dir);
  const shared = real(resolve(dir, common));
  const repo = basename(shared) === '.git' ? basename(dirname(shared)) : basename(shared).replace(/\.git$/, '');
  const at = branch && branch !== 'HEAD' ? branch : (await gitOut(dir, 'rev-parse', '--short', 'HEAD')) ?? 'detached';
  return `${repo} (${at})`;
}

export interface BoardView extends BoardRef { project: string; summary: BoardSummary; opened_ms?: number }
export interface ProjectView extends Omit<ProjectRecord, 'source' | 'boards_opened'> { dir: string; boards: BoardView[]; missing?: boolean }
export interface Located { rec: ProjectRecord; dir: string; ref: BoardRef; boardDir: string; key: string }

/** "<project>/<board>": how a board is named across the studio (URLs, the event stream, agent sessions). */
export const boardKey = (project: string, board: string): string => `${project}/${board}`;

export class Workspace {
  constructor(readonly store: WorkspaceStore, readonly owner: string, readonly projectsRoot: string) {}

  /** Where a project's files are. Only local projects can be opened by this studio. */
  dirOf(rec: ProjectRecord): string {
    if (rec.source.kind !== 'local') throw new HttpError(409, `${rec.name} lives in ${rec.source.url}: this studio opens local folders only`);
    return rec.source.dir;
  }

  async record(id: string): Promise<ProjectRecord> {
    const rec = await this.store.get(this.owner, id);
    if (!rec) throw new HttpError(404, `no project ${id}: list_projects shows them`);
    return rec;
  }

  boards(rec: ProjectRecord): BoardRef[] {
    const dir = this.dirOf(rec);
    return existsSync(dir) ? discoverBoards(dir) : [];
  }

  /** A board by ids (or the board's folder in the project); without a board id, the project's most recently opened board, or its first. */
  async locate(project: string, board?: string): Promise<Located> {
    const rec = await this.record(project);
    const dir = this.dirOf(rec);
    const boards = this.boards(rec);
    if (!boards.length) throw new HttpError(404, `${rec.name} has no boards yet: create_board makes one`);
    const recent = [...boards].sort((a, b) => (rec.boards_opened?.[b.id] ?? 0) - (rec.boards_opened?.[a.id] ?? 0))[0]!;
    const ref = board ? boards.find((b) => b.id === board) ?? boards.find((b) => b.path === board.replace(/^\.\/|\/+$/g, '')) : recent;
    if (!ref) throw new HttpError(404, `${rec.name} has no board ${board}; its boards: ${boards.map((b) => b.id).join(', ')}`);
    return { rec, dir, ref, boardDir: join(dir, ref.path), key: boardKey(rec.id, ref.id) };
  }

  /** Every project, with its boards and their summaries, for the dashboard and list_projects. */
  async list(): Promise<ProjectView[]> {
    const recs = await this.store.list(this.owner);
    return Promise.all(recs.map(async (rec) => {
      const dir = rec.source.kind === 'local' ? rec.source.dir : '';
      const { source: _s, boards_opened, ...rest } = rec;
      if (!dir || !existsSync(dir)) return { ...rest, dir, boards: [], missing: true };
      const boards = await Promise.all(discoverBoards(dir).map(async (b) => ({ ...b, project: rec.id, summary: await boardSummary(dir, b),
        ...(boards_opened?.[b.id] ? { opened_ms: boards_opened[b.id] } : {}) })));
      return { ...rest, dir, boards };
    }));
  }

  /** The project a folder is, registering it if it is not one yet (copperline serve <folder>). */
  async ensure(dirIn: string): Promise<ProjectRecord> {
    const dir = resolve(dirIn);
    return (await this.find(dir)) ?? this.add(dir);
  }

  /** The project whose files are this folder, however its path is spelled (symlinks, /var and /private/var). */
  async find(dir: string): Promise<ProjectRecord | undefined> {
    const projects = (await this.store.list(this.owner)).filter((p) => p.source.kind === 'local');
    const at = (p: ProjectRecord) => (p.source as { dir: string }).dir;
    return projects.find((p) => at(p) === dir) ?? projects.find((p) => real(at(p)) === real(dir));
  }

  /**
   * A git repository (or a worktree of one) at any path, as a project: the one already registered for that folder,
   * else a new record. Nothing in the folder is written. Two worktrees of one repository are two projects.
   */
  async open(dirIn: string, name?: string, description?: string): Promise<{ rec: ProjectRecord; registered: boolean }> {
    const dir = this.folder(dirIn);
    if ((await gitOut(dir, 'rev-parse', '--is-inside-work-tree')) !== 'true') {
      throw new HttpError(400, `${dir} is not in a git repository: run git init there first, or create_project makes a new one`);
    }
    const have = await this.find(dir);
    if (have) return { rec: have, registered: false };
    return { rec: await this.add(dir, name, description), registered: true };
  }

  /** A folder given by its full path, which must exist. */
  private folder(dirIn: string): string {
    if (!isAbsolute(dirIn)) throw new HttpError(400, `give the folder's full path (${dirIn} is relative)`);
    const dir = resolve(dirIn);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new HttpError(404, `no folder ${dir}`);
    return dir;
  }

  /** Register a folder that exists. Its name: the one given, else the folder's (a worktree's: repository and branch). */
  async add(dirIn: string, name?: string, description?: string): Promise<ProjectRecord> {
    const dir = this.folder(dirIn);
    const twin = await this.find(dir);
    if (twin) throw new HttpError(409, `that folder is already in the workspace as "${twin.name}" (${twin.id})`);
    const named = name ?? await folderName(dir);
    return this.guard(() => this.store.create({ name: named, owner: this.owner, source: { kind: 'local', dir }, ...(description ? { description } : {}) }));
  }

  /** A new project: a git repository in the projects folder, a README, and a first empty board in boards/<name>/. */
  async create(o: { name: string; description?: string; board?: string; w_mm?: number; h_mm?: number }): Promise<{ rec: ProjectRecord; board: Located }> {
    const name = o.name.trim();
    if (!name) throw new HttpError(400, 'a project needs a name');
    mkdirSync(this.projectsRoot, { recursive: true });
    let dir = join(this.projectsRoot, slug(name));
    for (let i = 2; existsSync(dir) && readdirSync(dir).length; i++) dir = join(this.projectsRoot, `${slug(name)}-${i}`);
    mkdirSync(dir, { recursive: true });
    const git = (...a: string[]) => run('git', a, { cwd: dir });
    await git('init', '-q', '-b', 'main');
    const who = await git('config', 'user.name').then(() => [] as string[]).catch(() => ['-c', 'user.name=Copperline', '-c', 'user.email=studio@copperline.invalid']);
    writeFileSync(join(dir, 'README.md'), `# ${name}\n\n${o.description?.trim() ? `${o.description.trim()}\n\n` : ''}Boards are in \`boards/\`, one KiCad project each. Made with Copperline.\n`);
    writeFileSync(join(dir, '.gitignore'), GITIGNORE);
    await git('add', '--', 'README.md', '.gitignore');
    await git(...who, 'commit', '-q', '-m', `New project ${name}`, '--', 'README.md', '.gitignore');
    const rec = await this.guard(() => this.store.create({ name, owner: this.owner, source: { kind: 'local', dir }, ...(o.description ? { description: o.description } : {}) }));
    const board = await this.createBoard(rec.id, o.board ?? name, o.w_mm, o.h_mm);
    return { rec, board };
  }

  /** An empty board (outline only) in a folder of a project (default boards/<name>/), committed to its repository. */
  async createBoard(project: string, name: string, w_mm?: number, h_mm?: number, path?: string): Promise<Located> {
    const rec = await this.record(project);
    const dir = this.dirOf(rec);
    const clean = name.trim();
    if (!clean) throw new HttpError(400, 'a board needs a name');
    const rel = path === undefined ? `boards/${slug(clean)}` : boardFolder(path);
    const folder = join(dir, rel);
    if (existsSync(folder) && readdirSync(folder).length) throw new HttpError(409, `${rec.name} already has ${rel}`);
    await initProject(folder, { name: clean, w_mm: w_mm ?? 50, h_mm: h_mm ?? 40 });
    const ref = discoverBoards(dir).find((b) => b.path === rel);
    if (!ref) throw new HttpError(500, `made ${rel} but cannot find its board`);
    return { rec, dir, ref, boardDir: join(dir, ref.path), key: boardKey(rec.id, ref.id) };
  }

  /** Store errors as HTTP answers. */
  async guard<T>(f: () => Promise<T>): Promise<T> {
    try { return await f(); } catch (e) {
      if (e instanceof StoreError) throw new HttpError(e.code === 'not_found' ? 404 : e.code === 'exists' ? 409 : 400, e.message);
      throw e;
    }
  }
}

/** A folder for a new board, relative to its project: inside it, and where boards are looked for. */
function boardFolder(path: string): string {
  const rel = posix.normalize(path.trim().replace(/\\/g, '/')).replace(/^\.\/|\/+$/g, '');
  const parts = rel.split('/');
  if (!rel || rel === '.' || posix.isAbsolute(rel) || parts.includes('..')) throw new HttpError(400, `path ${path} must be a folder inside the project, such as boards/sensor`);
  const skipped = parts.find((p) => SKIP.test(p));
  if (skipped) throw new HttpError(400, `boards are not looked for in ${skipped}/ (hidden, library or output folders): choose another path`);
  if (parts.length > DEPTH) throw new HttpError(400, `boards are looked for at most ${DEPTH} folders down`);
  return rel;
}
