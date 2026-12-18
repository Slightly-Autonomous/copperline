import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EvidenceStore, hashInputs } from '../src/cache.js';
import type { Evidence } from '../src/types.js';
import { tempCopy } from './helpers.js';

const ev = (over: Partial<Evidence>): Evidence => ({
  check: 'power', inputs_hash: 'h1', verdict: 'pass', metrics: {}, items: [], assumptions: [], ran_ms: 1, duration_ms: 1, ...over,
});

describe('hashInputs', () => {
  it('changes when an input changes and not when another file does', async () => {
    const dir = tempCopy();
    const files = ['TL-SN-002.kicad_pcb'];
    const a = await hashInputs(dir, files);
    writeFileSync(join(dir, 'notes.txt'), 'unrelated');
    expect(await hashInputs(dir, files)).toBe(a);
    appendFileSync(join(dir, 'TL-SN-002.kicad_pcb'), '\n');
    expect(await hashInputs(dir, files)).not.toBe(a);
  });

  it('gives the same hash when the worker files sit in a moved checkout', async () => {
    const dir = tempCopy();
    const worker = (root: string) => { mkdirSync(join(root, 'workers'), { recursive: true }); const f = join(root, 'workers', 'power.py'); writeFileSync(f, 'print(1)\n'); return f; };
    const a = worker(mkdtempSync(join(tmpdir(), 'checkout-a-')));
    const b = worker(mkdtempSync(join(tmpdir(), 'checkout-b-')));
    expect(await hashInputs(dir, ['TL-SN-002.kicad_pcb', a])).toBe(await hashInputs(dir, ['TL-SN-002.kicad_pcb', b]));
    appendFileSync(b, '# changed\n');
    expect(await hashInputs(dir, ['TL-SN-002.kicad_pcb', a])).not.toBe(await hashInputs(dir, ['TL-SN-002.kicad_pcb', b]));
  });
});

describe('EvidenceStore', () => {
  it('is stale when the inputs changed since the last run', async () => {
    const store = new EvidenceStore(tempCopy());
    await store.save(ev({ inputs_hash: 'h1' }));
    expect(store.view('power', 'h1').stale).toBe(false);
    expect(store.view('power', 'h2').stale).toBe(true);
  });

  it('is unknown and stale when the check never ran', () => {
    const v = new EvidenceStore(tempCopy()).view('drc', 'h1');
    expect(v.verdict).toBe('unknown');
    expect(v.stale).toBe(true);
  });

  it('flags a metric that got worse while still passing', async () => {
    const store = new EvidenceStore(tempCopy());
    const m = (value: number) => ({ margin_v: { value, unit: 'V', limit: 3.2, better: 'higher' as const } });
    await store.save(ev({ inputs_hash: 'h1', ran_ms: 1, metrics: m(3.21) }));
    await store.save(ev({ inputs_hash: 'h2', ran_ms: 2, metrics: m(3.2) }));
    expect(store.view('power', 'h2').regressions).toEqual(['margin_v']);
  });

  it('survives reopening', async () => {
    const dir = tempCopy();
    await new EvidenceStore(dir).save(ev({ inputs_hash: 'h9' }));
    expect(new EvidenceStore(dir).latest('power')?.inputs_hash).toBe('h9');
  });

  // In a git worktree .git is a file, and the exclude list is the repository's own (shared by its worktrees).
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8' });
  const repo = () => { const dir = tempCopy(); git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'i'); return dir; };

  it('keeps its cache out of git in a linked worktree', async () => {
    const wt = join(mkdtempSync(join(tmpdir(), 'cl-wt-')), 'wt');
    git(repo(), 'worktree', 'add', '-q', wt, '-b', 'work/a');
    const store = new EvidenceStore(wt);
    await store.save(ev({ inputs_hash: 'h1' }));
    expect(store.latest('power')?.inputs_hash).toBe('h1');
    expect(git(wt, 'status', '--porcelain')).toBe('');
  });

  it('keeps its cache out of git for a board in a subfolder of the repository', async () => {
    const dir = repo();
    mkdirSync(join(dir, 'boards', 'b'), { recursive: true });
    await new EvidenceStore(join(dir, 'boards', 'b')).save(ev({ inputs_hash: 'h1' }));
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });
});
