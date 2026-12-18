import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Evidence, EvidenceView } from './types.js';

/** sha256 over each input's relative path and contents (a missing file hashes as missing). */
export async function hashInputs(dir: string, files: string[]): Promise<string> {
  const h = createHash('sha256');
  // Files outside the project (the check's own workers) are named by their last two path parts, so a moved
  // checkout keeps its evidence; their contents are still hashed.
  const named = files.map((f) => {
    const p = resolve(dir, f);
    const rel = relative(dir, p);
    return { p, name: rel.startsWith('..') || isAbsolute(rel) ? `ext:${p.split(sep).slice(-2).join('/')}` : rel.split(sep).join('/') };
  }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { p, name } of named) {
    h.update(name + '\0');
    h.update(existsSync(p) ? await readFile(p) : Buffer.from('\0missing\0'));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

export const CACHE_DIR = '.copperline-cache';

/**
 * Keep a path out of git without touching the repository's files: a line in its info/exclude. Asks git where that
 * is, since in a linked worktree .git is a file and the list is the repository's own, shared by its worktrees.
 * `rel` is relative to dir; `anywhere` leaves it unanchored (it then matches that name in any folder).
 */
export function excludeFromGit(dir: string, rel: string, anywhere = false): void {
  let prefix: string, file: string;
  try {
    const out = execFileSync('git', ['rev-parse', '--show-prefix', '--git-path', 'info/exclude'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
    prefix = out[0] ?? '';
    file = resolve(dir, out[1] ?? '');
  } catch { return; } // not in a git repository
  const line = anywhere ? rel : `/${prefix}${rel}`;
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (cur.split('\n').includes(line)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/** Evidence kept per project under .copperline-cache/evidence/<check>/<hash>.json (never committed). */
export class EvidenceStore {
  private readonly root: string;
  constructor(private readonly dir: string) {
    this.root = join(dir, CACHE_DIR, 'evidence');
    excludeFromGit(dir, `${CACHE_DIR}/`, true);
  }

  private all(check: string): Evidence[] {
    const d = join(this.root, check);
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')) as Evidence)
      .sort((a, b) => b.ran_ms - a.ran_ms);
  }

  latest(check: string): Evidence | undefined { return this.all(check)[0]; }
  previous(check: string): Evidence | undefined { return this.all(check)[1]; }

  async save(e: Evidence): Promise<void> {
    mkdirSync(join(this.root, e.check), { recursive: true });
    writeFileSync(join(this.root, e.check, `${e.inputs_hash}.json`), JSON.stringify(e, null, 1));
  }

  view(check: string, current_hash: string, title = check): Omit<EvidenceView, 'headline'> {
    const runs = this.all(check);
    const latest = runs[0];
    if (!latest) {
      return { check, title, inputs_hash: '', verdict: 'unknown', metrics: {}, items: [], assumptions: [], ran_ms: 0, duration_ms: 0, stale: true, regressions: [] };
    }
    const prev = runs.slice(1).find((r) => r.verdict === 'pass' && r.inputs_hash !== latest.inputs_hash);
    const regressions = prev ? Object.entries(latest.metrics).filter(([k, m]) => {
      const p = prev.metrics[k];
      if (!p) return false;
      const worse = m.better === 'higher' ? m.value < p.value : m.value > p.value;
      const within = m.limit === undefined || (m.better === 'higher' ? m.value >= m.limit : m.value <= m.limit);
      return worse && within;
    }).map(([k]) => k) : [];
    return { ...latest, title, stale: latest.inputs_hash !== current_hash, regressions };
  }
}
