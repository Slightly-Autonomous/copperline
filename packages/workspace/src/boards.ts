/**
 * A project's boards, found in its folder rather than stored: any folder holding exactly one .kicad_pcb is a board.
 * So a board added in KiCad, or arriving with a git pull, appears without being registered, and the directory can
 * never disagree with the files.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { readBoard, type Board } from '@copperline/kicad-format';
import { slug } from './store.js';

const run = promisify(execFile);

export interface BoardRef {
  /** Unique within the project, URL-safe: from its folder's name (or its file's, at the root). */
  id: string;
  /** The board file's name without .kicad_pcb. */
  name: string;
  /** Its folder, relative to the project ("" at the root). */
  path: string;
  pcbFile: string;
  /** Folders inside this board's folder that hold other boards, relative to it: not this board's files. */
  exclude: string[];
}

/** Never searched: git's and tools' own folders, footprint libraries, generated output. */
export const SKIP = /^(\.|node_modules$|copperline$|libs?$|libraries$|out$|dist$|build$|fab$|production$|backups?$|.*-backups$|.*\.pretty$|.*\.3dshapes$)/;
/** How far down boards are looked for: deep enough for a node folder in a machine repository. */
export const DEPTH = 8;

export function discoverBoards(projectDir: string): BoardRef[] {
  const found: { path: string; pcbFile: string }[] = [];
  const walk = (rel: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(projectDir, rel)); } catch { return; }
    const pcbs = names.filter((n) => n.endsWith('.kicad_pcb'));
    if (pcbs.length === 1) found.push({ path: rel, pcbFile: pcbs[0]! });
    if (depth >= DEPTH) return;
    for (const n of names.sort()) {
      if (SKIP.test(n)) continue;
      const sub = rel ? `${rel}/${n}` : n;
      try { if (statSync(join(projectDir, sub)).isDirectory()) walk(sub, depth + 1); } catch { /* gone */ }
    }
  };
  walk('', 0);
  const used = new Set<string>();
  return found.sort((a, b) => a.path.localeCompare(b.path)).map((b) => {
    const name = b.pcbFile.replace(/\.kicad_pcb$/, '');
    const base = slug(b.path ? b.path.split('/').pop()! : name);
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    const exclude = found.filter((o) => o.path !== b.path && (b.path === '' || o.path.startsWith(`${b.path}/`))).map((o) => (b.path ? o.path.slice(b.path.length + 1) : o.path));
    return { id, name, path: b.path, pcbFile: b.pcbFile, exclude };
  });
}

export interface BoardSummary {
  parts: number; nets: number; tracks: number; vias: number; copper_layers: number;
  /** The outline's bounding box, when it has one. */
  w_mm?: number; h_mm?: number;
  /** The newest commit that touched the board's folder. */
  last_change?: { summary: string; at_ms: number; author: string };
  /** Set when the board file could not be read. */
  error?: string;
}

const cache = new Map<string, { key: string; summary: BoardSummary; board?: Board }>();

/** What the dashboard shows for a board, read from its files and git. Cached until the board file or HEAD changes. */
export async function boardSummary(projectDir: string, b: BoardRef): Promise<BoardSummary> {
  const dir = join(projectDir, b.path);
  const file = join(dir, b.pcbFile);
  const head = await run('git', ['rev-parse', 'HEAD'], { cwd: dir }).then((r) => r.stdout.trim()).catch(() => '');
  const key = `${existsSync(file) ? statSync(file).mtimeMs : 0}:${head}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.summary;
  let summary: BoardSummary;
  let board: Board | undefined;
  try {
    board = readBoard(readFileSync(file, 'utf8'));
    const xs = board.outline.flatMap((s) => [s.a[0], s.b[0]]);
    const ys = board.outline.flatMap((s) => [s.a[1], s.b[1]]);
    summary = { parts: board.footprints.length, nets: board.nets.length, tracks: board.tracks.length, vias: board.vias.length,
      copper_layers: board.layers.filter((l) => l.name.endsWith('.Cu')).length || 2,
      ...(xs.length ? { w_mm: round(Math.max(...xs) - Math.min(...xs)), h_mm: round(Math.max(...ys) - Math.min(...ys)) } : {}) };
  } catch (e) {
    summary = { parts: 0, nets: 0, tracks: 0, vias: 0, copper_layers: 0, error: e instanceof Error ? e.message : String(e) };
  }
  const log = await run('git', ['log', '-1', '--format=%ct%x00%an%x00%s', '--', '.', ...b.exclude.map((e) => `:(exclude)${e}`)], { cwd: dir }).then((r) => r.stdout.trim()).catch(() => '');
  if (log) {
    const [t, author, subject] = log.split('\0');
    summary.last_change = { summary: subject ?? '', at_ms: Number(t) * 1000, author: author ?? '' };
  }
  cache.set(file, { key, summary, ...(board ? { board } : {}) });
  return summary;
}

const round = (v: number) => Math.round(v * 10) / 10;

/** The board as read for its summary (or freshly), for drawing a thumbnail. */
export function cachedBoard(projectDir: string, b: BoardRef): Board {
  const file = join(projectDir, b.path, b.pcbFile);
  return cache.get(file)?.board ?? readBoard(readFileSync(file, 'utf8'));
}

/** Where a folder sits relative to a project, for messages. */
export const within = (projectDir: string, dir: string): string => relative(projectDir, dir) || '.';
