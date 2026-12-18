import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { excludeFromGit } from './cache.js';
import { WORKERS_DIR } from './python.js';

const run = promisify(execFile);
const python = (): string => process.env.COPPERLINE_PYTHON ?? 'python3';
export const OUT_DIR = 'copperline/out';

export interface FabResult { zip: string; files: string[]; parts_placed: number; not_assembled: number }
export interface StockRefresh { parts: number; missing: string[]; checked: string }

async function worker<T>(script: string, dir: string, extra: string[] = [], timeout_ms = 300_000): Promise<T> {
  try {
    const { stdout } = await run(python(), ['-I', join(WORKERS_DIR, 'talos', script), '--project', dir, '--json', ...extra],
      { timeout: timeout_ms, maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split('\n').pop() ?? '') as T;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error((err.stderr?.trim().split('\n').pop() ?? '') || err.message);
  }
}

/** Gerbers, drill, BOM, CPL and a manifest in copperline/out/<board>-<commit7>.zip. Never uploads. */
export async function exportFab(dir: string, manifest: Record<string, unknown>): Promise<FabResult> {
  excludeFromGit(dir, `${OUT_DIR}/`);
  return worker<FabResult>('fab.py', dir, ['--manifest', JSON.stringify(manifest)]);
}

/** Re-reads JLCPCB stock for every LCSC part in sourcing/jlc-parts.csv (network; about 1 s per part). */
export function refreshStock(dir: string): Promise<StockRefresh> {
  return worker<StockRefresh>('stock_refresh.py', dir, [], 600_000);
}
