import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Project } from '../src/project.js';
import type { EngineEvent } from '../src/types.js';
import { git, PCB, tempProject } from './helpers.js';

let dir: string;
let project: Project;
beforeEach(async () => {
  dir = await tempProject();
  project = await Project.open(dir, () => 1_000);
});
const u6 = () => project.board().footprints.find((f) => f.ref === 'U6')!;
const agent = { kind: 'agent', name: 'Claude Code' } as const;
const moveU6 = () => ({ kind: 'move_part', ref: 'U6', x_mm: u6().x_mm + 1, y_mm: u6().y_mm, rot_deg: u6().rot_deg }) as const;

describe('Project', () => {
  it('applies a person move as one commit', async () => {
    const before = u6().x_mm;
    const commits = Number(git(dir, 'rev-list', '--count', 'HEAD'));
    const change = await project.submit({ kind: 'person' }, [moveU6()], 'Move U6 right');
    expect(change.state).toBe('applied');
    expect(Number(git(dir, 'rev-list', '--count', 'HEAD'))).toBe(commits + 1);
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('Move U6 right');
    expect(change.commit).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(u6().x_mm).toBeCloseTo(before + 1, 6);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('keeps an agent move as a proposal until accepted, then credits the agent', async () => {
    const file = readFileSync(join(dir, PCB), 'utf8');
    const change = await project.submit(agent, [moveU6()], 'Give U6 more room');
    expect(change.state).toBe('proposed');
    expect(readFileSync(join(dir, PCB), 'utf8')).toBe(file);
    const accepted = await project.accept(change.id);
    expect(accepted.state).toBe('applied');
    expect(git(dir, 'log', '-1', '--format=%B')).toContain('Co-Authored-By: Claude Code (via Copperline) <noreply@copperline.invalid>');
    expect(git(dir, 'log', '-1', '--format=%an')).toBe('Test Person');
  });

  it('lets an agent accept a proposal for the person on their quoted word, and records both in the commit', async () => {
    const change = await project.submit(agent, [moveU6()], 'Give U6 more room');
    await expect(project.accept(change.id, { agent: 'Claude Code', person_said: '  ' })).rejects.toThrow(/quote what the person said/);
    project.setMode('takeover');
    await expect(project.accept(change.id, { agent: 'Claude Code', person_said: 'Yes' })).rejects.toThrow(/taken over/);
    expect(project.history().find((c) => c.id === change.id)?.state).toBe('proposed');
    project.setMode('watch');
    const accepted = await project.accept(change.id, { agent: 'Claude Code', person_said: 'Yes yes' });
    expect(accepted.state).toBe('applied');
    expect(accepted.accepted_for).toEqual({ agent: 'Claude Code', person_said: 'Yes yes' });
    const body = git(dir, 'log', '-1', '--format=%B');
    expect(body).toContain('Accepted-For-Person-By: Claude Code');
    expect(body).toContain('Person-Said: Yes yes');
  });

  it('applies agent track edits in watch mode and proposes them after Take over', async () => {
    const track = { kind: 'add_track', x1_mm: 120, y1_mm: 120, x2_mm: 121, y2_mm: 120, width_mm: 0.2, layer: 'F.Cu', net: '/GND' } as const;
    expect((await project.submit(agent, [track], 'Add a stub')).state).toBe('applied');
    project.setMode('takeover');
    expect((await project.submit(agent, [track], 'Add another')).state).toBe('proposed');
  });

  it('never applies an agent edit to a locked part', async () => {
    await project.submit({ kind: 'person' }, [{ kind: 'set_lock', ref: 'U6', locked: true }], 'Lock U6');
    expect(u6().locked).toBe(true);
    const pad = u6().pads[0]!;
    const onU6 = project.board().tracks.find((t) => Math.hypot(t.x1_mm - pad.x_mm, t.y1_mm - pad.y_mm) < 0.01 || Math.hypot(t.x2_mm - pad.x_mm, t.y2_mm - pad.y_mm) < 0.01)!;
    const file = readFileSync(join(dir, PCB), 'utf8');
    const change = await project.submit(agent, [{ kind: 'delete_track', uuid: onU6.uuid }], 'Remove a U6 track');
    expect(change.state).toBe('proposed');
    expect(readFileSync(join(dir, PCB), 'utf8')).toBe(file);
  });

  it('rejects without writing anything', async () => {
    const change = await project.submit(agent, [moveU6()], 'Move U6');
    const head = git(dir, 'rev-parse', 'HEAD');
    const rejected = await project.reject(change.id, 'too close to the edge');
    expect(rejected.state).toBe('rejected');
    expect(rejected.reason).toBe('too close to the edge');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('refuses to apply while the board has edits made outside the studio', async () => {
    writeFileSync(join(dir, PCB), readFileSync(join(dir, PCB), 'utf8') + '\n');
    await expect(project.submit({ kind: 'person' }, [moveU6()], 'Move')).rejects.toThrow('outside edits pending');
  });

  it('keeps history across reopening, with commit ids', async () => {
    const a = await project.submit({ kind: 'person' }, [moveU6()], 'Move U6');
    const b = await project.submit(agent, [moveU6()], 'Agent idea');
    const reopened = await Project.open(dir);
    const h = reopened.history();
    expect(h.map((c) => [c.id, c.state])).toEqual([[b.id, 'proposed'], [a.id, 'applied']]);
    expect(h[1]!.commit).toBe(a.commit);
  });

  it('emits change and board events', async () => {
    const events: EngineEvent['type'][] = [];
    project.events.on((e) => events.push(e.type));
    await project.submit({ kind: 'person' }, [moveU6()], 'Move U6');
    expect(events).toEqual(['change', 'board']);
  });
});

describe('undo', () => {
  it('takes back an applied change as a new commit, and the board returns to what it was', async () => {
    const before = u6().x_mm;
    const moved = await project.submit({ kind: 'person' }, [moveU6()], 'Move U6 right');
    const undone = await project.undo({ kind: 'person' }, moved.id);
    expect(undone.state).toBe('applied');
    expect(undone.undoes).toBe(moved.id);
    expect(undone.summary).toBe('Undo: Move U6 right');
    expect(u6().x_mm).toBeCloseTo(before, 6);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    expect(project.history().find((c) => c.id === moved.id)!.undone_by).toBe(undone.id);
  });
  it('undoes an older change while keeping the ones after it', async () => {
    const before = u6().x_mm;
    const moved = await project.submit({ kind: 'person' }, [moveU6()], 'Move U6 right');
    const c7 = project.board().footprints.find((f) => f.ref === 'C7')!;
    await project.submit({ kind: 'person' }, [{ kind: 'move_part', ref: 'C7', x_mm: c7.x_mm, y_mm: c7.y_mm + 1, rot_deg: c7.rot_deg }], 'Move C7 down');
    await project.undo({ kind: 'person' }, moved.id);
    expect(u6().x_mm).toBeCloseTo(before, 6);
    expect(project.board().footprints.find((f) => f.ref === 'C7')!.y_mm).toBeCloseTo(c7.y_mm + 1, 6);
  });
  it('refuses to undo a proposal or a change already undone', async () => {
    const p = await project.submit(agent, [moveU6()], 'Give U6 more room');
    await expect(project.undo({ kind: 'person' }, p.id)).rejects.toThrow(/not applied/);
    const moved = await project.submit({ kind: 'person' }, [moveU6()], 'Move U6 right');
    await project.undo({ kind: 'person' }, moved.id);
    await expect(project.undo({ kind: 'person' }, moved.id)).rejects.toThrow(/already undone/);
  });
});
