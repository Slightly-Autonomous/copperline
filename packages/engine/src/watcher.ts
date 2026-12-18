import { execFileSync } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { relative, resolve } from 'node:path';

const DESIGN = /\.(kicad_pcb|kicad_sch|kicad_pro)$/;
const GIT_REF = (n: string) => n === 'HEAD' || n.startsWith('refs/heads') || n === 'packed-refs';
/** In a hidden folder (.claude/worktrees/…): never a board's files; often another worktree of the same repository. */
const HIDDEN = /(^|\/)\./;

/**
 * Calls onChange (debounced) when a KiCad design file in dir changes, or when the repository's HEAD or a branch
 * moves (a commit, pull or checkout made outside). The repository may be above dir: a board in a subfolder of a
 * repository holding several boards, and the folder may be a linked worktree, whose branches move in the repository it
 * shares. Files in the folders left out (other boards) or in hidden folders are ignored. Returns a stop function.
 */
export function watchDesignFiles(dir: string, onChange: () => void, debounce_ms = 300, exclude: readonly string[] = []): () => void {
  let timer: NodeJS.Timeout | undefined;
  const fire = () => { clearTimeout(timer); timer = setTimeout(onChange, debounce_ms); };
  const skip = (n: string) => exclude.some((e) => n === e || n.startsWith(`${e}/`));
  const watchers: FSWatcher[] = [watch(dir, { recursive: true }, (_event, name) => {
    const n = String(name ?? '');
    if (n.startsWith('.git/')) { if (GIT_REF(n.slice(5))) fire(); return; }
    if (!n || !DESIGN.test(n) || skip(n) || HIDDEN.test(n)) return;
    fire();
  })];
  let gitDirs: string[] = [];
  try {
    gitDirs = execFileSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(Boolean).map((d) => resolve(dir, d));
  } catch { gitDirs = []; }
  // The folder's own git dir (its HEAD), and the shared one where a worktree's branch moves; unless inside dir.
  for (const g of new Set(gitDirs)) {
    if (!relative(dir, g).startsWith('..')) continue;
    watchers.push(watch(g, { recursive: true }, (_event, name) => { if (GIT_REF(String(name ?? ''))) fire(); }));
  }
  return () => {
    clearTimeout(timer);
    for (const w of watchers) w.close();
  };
}
