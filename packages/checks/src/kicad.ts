import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { filesMatching } from './files.js';
import type { CheckAdapter, CheckResult, EvidenceItem } from './types.js';
import { applyWaivers, loadWaivers, WAIVERS_FILE, type Violation } from './waivers.js';

const run = promisify(execFile);
export const kicadCli = (): string => process.env.KICAD_CLI ?? join(homedir(), 'Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli');

interface KiItem { description: string; pos?: { x: number; y: number } }
interface KiViolation { type: string; severity: string; description: string; items?: KiItem[] }

const one = (dir: string, ext: string): string => {
  const f = filesMatching(dir, (r) => !r.includes('/') && r.endsWith(ext));
  if (f.length !== 1) throw new Error(`expected one ${ext} file, found ${f.length}`);
  return f[0]!;
};
const REF = /\b(?:of|Symbol|Footprint)\s+([A-Z]+[0-9]+)\b/;

async function kicadJson(args: string[]): Promise<Record<string, unknown>> {
  const tmp = mkdtempSync(join(tmpdir(), 'cl-kicad-'));
  const out = join(tmp, 'report.json');
  try {
    await run(kicadCli(), [...args.slice(0, 2), '--format', 'json', '--severity-all', '-o', out, ...args.slice(2)], { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Board text with every pour filled by KiCad: kicad-cli (a separate program; KiCad is GPL and never linked) refills the
 * zones of a scratch copy, with the project's rules beside it, and saves it. The project's own files are not touched.
 */
export async function fillZones(dir: string, pcbFile: string, text: string): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), 'cl-fill-'));
  try {
    const stem = basename(pcbFile, '.kicad_pcb');
    for (const ext of ['.kicad_pro', '.kicad_dru']) if (existsSync(join(dir, stem + ext))) copyFileSync(join(dir, stem + ext), join(tmp, stem + ext));
    const pcb = join(tmp, pcbFile);
    writeFileSync(pcb, text);
    await run(kicadCli(), ['pcb', 'drc', '--refill-zones', '--save-board', '--format', 'json', '-o', join(tmp, 'report.json'), pcb], { maxBuffer: 64 * 1024 * 1024 });
    return readFileSync(pcb, 'utf8');
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`KiCad could not fill the pours: ${(err.stderr ?? err.message).trim().split('\n').pop()}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function summarise(violations: KiViolation[], check: string, dir: string, onBoard: boolean): CheckResult {
  const vs: (Violation & { raw: KiViolation })[] = violations.filter((v) => v.severity !== 'exclusion' && v.severity !== 'ignore')
    .map((v) => ({ type: v.type, severity: v.severity, description: v.description, details: (v.items ?? []).map((i) => i.description), raw: v }));
  const { waived, unwaived } = applyWaivers(vs, loadWaivers(dir, check));
  const item = (v: (typeof vs)[number], severity: EvidenceItem['severity'], note = ''): EvidenceItem => {
    const ref = v.details.map((d) => REF.exec(d)?.[1]).find(Boolean);
    const pos = v.raw.items?.[0]?.pos;
    return { severity, message: `${v.description}${v.details.length ? ` (${v.details.join('; ')})` : ''}${note}`, ...(ref ? { ref } : {}),
      ...(onBoard && pos ? { x_mm: pos.x, y_mm: pos.y } : {}) };
  };
  const errors = vs.filter((v) => v.severity === 'error').length;
  const warnings = vs.filter((v) => v.severity === 'warning').length;
  const unwaivedWarnings = unwaived.filter((v) => v.severity === 'warning').length;
  return {
    verdict: errors === 0 && unwaivedWarnings === 0 ? 'pass' : 'fail',
    metrics: {
      errors: { value: errors, unit: '', limit: 0, better: 'lower' },
      unwaived_warnings: { value: unwaivedWarnings, unit: '', limit: 0, better: 'lower' },
      warnings: { value: warnings, unit: '', better: 'lower' },
    },
    items: [
      ...unwaived.map((v) => item(v as (typeof vs)[number], v.severity === 'error' ? 'error' : 'warning')),
      ...waived.map(([v, w]) => item(v as (typeof vs)[number], 'info', ` — waived: ${w.why}`)),
    ],
    assumptions: [`KiCad ${check.toUpperCase()} with all severities; warnings fail unless waived in ${WAIVERS_FILE}`],
  };
}

const isLib = (r: string): boolean => r.startsWith('libraries/');

/** Nothing to judge yet: unknown, with the reason, never a pass. */
const nothingYet = (why: string): CheckResult => ({ verdict: 'unknown', metrics: {}, items: [{ severity: 'warning', message: why }], assumptions: [] });

export const erc: CheckAdapter = {
  id: 'erc',
  title: 'ERC',
  inputs: async (dir) => filesMatching(dir, (r) => r.endsWith('.kicad_sch') || r === 'sym-lib-table' || (isLib(r) && r.endsWith('.kicad_sym')) || r === WAIVERS_FILE || r.endsWith('.kicad_pro')),
  run: async (dir) => {
    if (!filesMatching(dir, (r) => !r.includes('/') && r.endsWith('.kicad_sch')).length) return nothingYet('No schematic yet: ERC checks the board\'s .kicad_sch once it has one');
    const report = await kicadJson(['sch', 'erc', join(dir, one(dir, '.kicad_sch'))]);
    const sheets = (report.sheets ?? []) as { violations: KiViolation[] }[];
    return summarise(sheets.flatMap((s) => s.violations), 'erc', dir, false);
  },
};

export const drc: CheckAdapter = {
  id: 'drc',
  title: 'DRC',
  inputs: async (dir) => filesMatching(dir, (r) => /\.(kicad_pcb|kicad_sch|kicad_pro|kicad_dru)$/.test(r) || r === 'fp-lib-table' || r === 'sym-lib-table' || (isLib(r) && /\.(kicad_mod|kicad_sym)$/.test(r)) || r === WAIVERS_FILE),
  run: async (dir) => {
    // An outline with nothing on it passes trivially; that says nothing about a board, so it is not a pass.
    if (!/\(footprint\s/.test(readFileSync(join(dir, one(dir, '.kicad_pcb')), 'utf8'))) return nothingYet('Nothing placed yet: DRC has no parts or copper to check');
    const report = await kicadJson(['pcb', 'drc', '--schematic-parity', '--refill-zones', join(dir, one(dir, '.kicad_pcb'))]);
    const list = (k: string): KiViolation[] => (report[k] as KiViolation[] | undefined) ?? [];
    const all = [...list("violations"), ...list("unconnected_items"), ...list("schematic_parity")];
    return summarise(all, 'drc', dir, true);
  },
};
