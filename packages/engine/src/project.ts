import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EditError, readBoard, type Board } from '@copperline/kicad-format';
import { Emitter } from './events.js';
import { changeCommits, changedBetween, commit, dirtyDesignFiles, headCommit } from './git.js';
import { HISTORY_FILE, readHistory, writeHistory } from './history.js';
import { applyOps } from './ops.js';
import { decide } from './policy.js';
import { schematicWrites } from './schematic.js';
import { Queue } from './queue.js';
import { watchDesignFiles } from './watcher.js';
import { type Activity, type ActionInput, type Anchor, checkActions, mentionsIn, type Message, type PinPlace, readThreads, type ScreenContext, type Thread, writeThreads } from './threads.js';
import type { Author, Change, EngineEvent, Mode, Op } from './types.js';

export const AGENT_TRAILER = (name: string): string => `Co-Authored-By: ${name} (via Copperline) <noreply@copperline.invalid>`;

export class Project {
  readonly events = new Emitter<EngineEvent>();
  protected readonly queue = new Queue();
  protected changes: Change[];
  protected currentBoard: Board;
  private currentMode: Mode = 'watch';
  private outside: Change | undefined;
  private threadList: Thread[];
  private activity: Activity[] = [];
  private waiters = new Set<() => void>();
  /** The commit the studio last saw or made; anything else at HEAD moved outside the studio. */
  private knownHead = '';

  /**
   * Fills the pours of board text (KiCad, run as a separate program, set by the host). Changes that add a pour or ask
   * for a refill go through it before they are written; without one, such a change is refused.
   */
  zoneFiller: ((text: string) => Promise<string>) | undefined;

  /** Folders inside this one that hold other boards (relative): their files and commits are not this board's. */
  protected exclude: readonly string[] = [];

  protected constructor(readonly dir: string, readonly pcbFile: string, changes: Change[], board: Board, protected readonly clock: () => number) {
    this.changes = changes;
    this.currentBoard = board;
    this.threadList = readThreads(dir);
  }

  static async open(dir: string, clock: () => number = Date.now, opts: { exclude?: readonly string[] } = {}): Promise<Project> {
    const pcbs = readdirSync(dir).filter((f) => f.endsWith('.kicad_pcb'));
    if (pcbs.length !== 1) throw new Error(`expected one .kicad_pcb in ${dir}, found ${pcbs.length}`);
    const pcbFile = pcbs[0]!;
    const commits = await changeCommits(dir);
    const changes = readHistory(dir).map((c) => (commits.has(c.id) ? { ...c, commit: commits.get(c.id)! } : c));
    const p = new this(dir, pcbFile, changes, readBoard(readFileSync(join(dir, pcbFile), 'utf8')), clock);
    p.exclude = opts.exclude ?? [];
    p.knownHead = await headCommit(dir);
    return p;
  }

  board(): Board { return this.currentBoard; }
  mode(): Mode { return this.currentMode; }
  setMode(mode: Mode): void {
    this.currentMode = mode;
    this.events.emit({ type: 'mode', mode });
  }
  /** Newest first. */
  history(): Change[] { return [...this.changes].reverse(); }
  focus(note: string, where: Omit<Extract<EngineEvent, { type: 'focus' }>, 'type' | 'note'> = {}): void {
    this.events.emit({ type: 'focus', note, ...where });
  }

  submit(author: Author, ops: Op[], summary: string, opts: { propose?: boolean; thread?: string; autopilot?: boolean } = {}): Promise<Change> {
    return this.queue.run(() => this.submitNow(author, ops, summary, opts));
  }

  private async submitNow(author: Author, ops: Op[], summary: string, opts: { propose?: boolean; thread?: string; autopilot?: boolean }): Promise<Change> {
    if (author.kind === 'agent' && (/[\r\n<>]/.test(author.name) || !author.name.trim() || author.name.length > 64)) {
      throw new Error('agent name must be one line of at most 64 characters, without < or >');
    }
    await this.syncHead();
    {
      const change: Change = { id: randomUUID().slice(0, 8), author, ops, summary, state: 'proposed', base_commit: await headCommit(this.dir), created_ms: this.clock(),
        ...(opts.thread ? { thread: opts.thread } : {}) };
      if (opts.propose || decide(author, ops, this.currentMode, this.currentBoard, { autopilot: !!opts.autopilot }) === 'propose') {
        // Check the ops fit the board now, so a proposal that can never apply is rejected at once.
        try { applyOps(this.readPcb(), ops); } catch (e) { return this.record({ ...change, state: 'rejected', reason: errorText(e) }); }
        return this.record(change);
      }
      return this.applyChange(change);
    }
  }

  /**
   * The person accepts a proposal, or an agent accepts it for them on their word (`forPerson`). An agent's accept is
   * refused while the person has taken over, and the commit records the agent and the person's words.
   */
  accept(id: string, forPerson?: { agent: string; person_said: string }): Promise<Change> {
    return this.queue.run(async () => {
      if (forPerson) {
        if (!forPerson.person_said.trim()) throw new Error('quote what the person said when they told you to accept it');
        if (this.mode() === 'takeover') throw new Error('the person has taken over, so only they can accept proposals now');
      }
      const done = await this.acceptNow(id, forPerson);
      const text = forPerson ? `${forPerson.agent} accepted it for you: "${forPerson.person_said}"` : undefined;
      this.note({ kind: 'accepted', change: id, ...(text ? { text } : {}), ...(done.thread ? { thread: done.thread } : {}) });
      return done;
    });
  }

  /**
   * Take back an applied change: a new change and commit that reverses only its edits, keeping what came after
   * (a three-way merge of the board file). Refused when later edits overlap it.
   */
  undo(author: Author, id: string): Promise<Change> {
    return this.queue.run(async () => {
      await this.syncHead();
      const target = this.find(id);
      if (target.state !== 'applied' || !target.commit) throw new Error(`change ${id} is not applied, so there is nothing to undo`);
      if (target.undone_by) throw new Error(`change ${id} was already undone by ${target.undone_by}`);
      if ((await dirtyDesignFiles(this.dir, this.exclude)).length) throw new Error('outside edits pending: adopt or discard them first');
      const { git } = await import('./git.js');
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const tmp = mkdtempSync(join(tmpdir(), 'cl-undo-'));
      let text: string;
      try {
        const at = (rev: string) => git(this.dir, 'show', `${rev}:./${this.pcbFile}`).then((t) => t + '\n').catch(() => '');
        const [mine, base, theirs] = [join(tmp, 'now'), join(tmp, 'base'), join(tmp, 'before')];
        writeFileSync(mine, this.readPcb());
        writeFileSync(base, await at(target.commit));
        writeFileSync(theirs, await at(`${target.commit}^`));
        // Reading the merge result back: 0 means clean, a positive count means conflicting hunks.
        try { await git(tmp, 'merge-file', '-q', mine, base, theirs); } catch {
          throw new Error(`cannot undo ${id}: later changes edited the same parts of the board`);
        }
        text = readFileSync(mine, 'utf8');
        if (!this.readPcb().endsWith('\n') && text.endsWith('\n')) text = text.slice(0, -1);
      } finally { rmSync(tmp, { recursive: true, force: true }); }
      try { readBoard(text); } catch (e) { throw new Error(`cannot undo ${id}: ${errorText(e)}`); }
      const change: Change = { id: randomUUID().slice(0, 8), author, ops: [], summary: `Undo: ${target.summary}`, state: 'proposed',
        base_commit: await headCommit(this.dir), created_ms: this.clock(), undoes: id };
      // Mark the old change first, so the mark goes into the same commit as the undo.
      target.undone_by = change.id;
      try {
        const done = await this.applyChange(change, false, text);
        this.events.emit({ type: 'change', change: target });
        return done;
      } catch (e) { delete target.undone_by; throw e; }
    });
  }

  /** The person rejects a proposal. */
  reject(id: string, reason?: string): Promise<Change> {
    return this.queue.run(async () => {
      const done = this.rejectNow(id, reason);
      this.note({ kind: 'rejected', change: id, ...(reason ? { text: reason } : {}), ...(done.thread ? { thread: done.thread } : {}) });
      return done;
    });
  }

  private async acceptNow(id: string, forPerson?: { agent: string; person_said: string }): Promise<Change> {
    await this.syncHead();
    const change = this.find(id);
    if (change.state === 'out_of_date') throw new Error('proposal is out of date');
    if (change.state !== 'proposed') throw new Error(`change ${id} is ${change.state}, not proposed`);
    return this.applyChange(forPerson ? { ...change, accepted_for: forPerson } : change, true);
  }

  private rejectNow(id: string, reason?: string): Change {
    const change = this.find(id);
    if (change.state !== 'proposed' && change.state !== 'out_of_date') throw new Error(`change ${id} is ${change.state}, not proposed`);
    return this.record({ ...change, state: 'rejected', ...(reason ? { reason } : {}) });
  }

  // ---- Threads -------------------------------------------------------------------------------

  threads(): Thread[] { return this.threadList.map((t) => structuredClone(t)); }

  /** Starts a thread. A null anchor is the general conversation. */
  comment(author: Author, anchor: Anchor, text: string, extra: { at?: PinPlace; context?: ScreenContext } = {}): Promise<Thread> {
    return this.queue.run(async () => {
      if (anchor !== null && !/^[a-z]+:\S+$/.test(anchor)) throw new Error(`"${anchor}" is not an address`);
      const part = anchor?.startsWith('part:') ? anchor.slice(5) : undefined;
      const fp = part ? this.currentBoard.footprints.find((f) => f.ref === part) : undefined;
      if (part && !fp) throw new Error(`no part ${part} on the board`);
      if (!text.trim()) throw new Error('message is empty');
      const at = extra.at ?? (fp ? { x_mm: fp.x_mm, y_mm: fp.y_mm } : pointOf(anchor));
      const thread: Thread = { id: randomUUID().slice(0, 8), anchor, ...(at ? { at } : {}), resolved: false, created_ms: this.clock(), messages: [] };
      this.threadList.push(thread);
      return this.postNow(thread, author, text, [], extra.context);
    });
  }

  /** Adds a message. Agent actions with ops become proposals tied to the thread. */
  say(threadId: string, author: Author, text: string, actions: ActionInput[] = [], context?: ScreenContext): Promise<Thread> {
    return this.queue.run(async () => {
      const thread = this.thread(threadId);
      checkActions(actions);
      if (!text.trim() && actions.length === 0) throw new Error('message is empty');
      if (actions.length && author.kind !== 'agent') throw new Error('only the agent offers actions');
      const made = [];
      for (const a of actions) {
        if (!a.ops) { made.push({ label: a.label.trim(), ...(a.action ? { action: a.action, args: a.args ?? {} } : {}) }); continue; }
        const change = await this.submitNow(author, a.ops, a.summary ?? a.label, { propose: true, thread: threadId });
        if (change.state === 'rejected') throw new Error(`action "${a.label}" cannot apply: ${change.reason ?? 'rejected'}`);
        made.push({ label: a.label.trim(), change_id: change.id });
      }
      return this.postNow(thread, author, text, made, context);
    });
  }

  /** The person presses an action button. */
  act(threadId: string, messageId: string, index: number): Promise<Thread> {
    return this.queue.run(async () => {
      const thread = this.thread(threadId);
      const msg = thread.messages.find((m) => m.id === messageId);
      const action = msg?.actions[index];
      if (!msg || !action) throw new Error(`no action ${index} on message ${messageId}`);
      // A view button shows the person something; it answers nothing, so the question stays open.
      if (action.action) {
        this.note({ kind: 'view', thread: threadId, text: `The person pressed "${action.label}"`, data: { action: action.action, args: action.args ?? {} } });
        return thread;
      }
      if (msg.actions.some((a) => a.chosen)) throw new Error('this question is already answered');
      if (action.change_id) {
        await this.acceptNow(action.change_id);
        this.note({ kind: 'accepted', change: action.change_id, thread: threadId, text: action.label });
      }
      // Whatever was picked, the proposals offered beside it are withdrawn.
      for (const other of msg.actions) {
        if (other !== action && other.change_id && this.find(other.change_id).state === 'proposed') this.rejectNow(other.change_id, `chose "${action.label}"`);
      }
      action.chosen = true;
      return action.change_id ? this.saveThread(thread) : this.postNow(thread, { kind: 'person' }, action.label, []);
    });
  }

  resolve(threadId: string, resolved: boolean): Promise<Thread> {
    return this.queue.run(async () => {
      const thread = this.thread(threadId);
      thread.resolved = resolved;
      if (resolved) this.note({ kind: 'resolved', thread: threadId });
      return this.saveThread(thread);
    });
  }

  // ---- Activity for a waiting agent ----------------------------------------------------------

  activitySeq(): number { return this.activity.at(-1)?.seq ?? 0; }

  /** Person activity after `after`; waits up to `timeout_ms` for some if there is none yet. */
  async waitForActivity(after: number, timeout_ms: number): Promise<Activity[]> {
    const pending = () => this.activity.filter((a) => a.seq > after);
    if (pending().length) return pending();
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeout_ms);
      this.waiters.add(done);
    });
    return pending();
  }

  /** Add to the activity feed (the server adds result changes, jobs and what the person looks at). */
  note(a: Omit<Activity, 'seq' | 'at_ms'>): void {
    this.activity.push({ seq: this.activitySeq() + 1, at_ms: this.clock(), ...a });
    if (this.activity.length > 500) this.activity.splice(0, this.activity.length - 500);
    for (const w of [...this.waiters]) w();
  }

  private thread(id: string): Thread {
    const t = this.threadList.find((x) => x.id === id);
    if (!t) throw new Error(`no thread ${id}`);
    return t;
  }

  private postNow(thread: Thread, author: Author, text: string, actions: Message['actions'], context?: ScreenContext): Thread {
    const mentions = mentionsIn(text);
    thread.messages.push({ id: randomUUID().slice(0, 8), author, text: text.trim(), at_ms: this.clock(), actions,
      ...(context && author.kind === 'person' ? { context } : {}), ...(mentions.length ? { mentions } : {}) });
    if (author.kind === 'person') {
      thread.resolved = false;
      this.note({ kind: 'message', thread: thread.id, text: text.trim(), addresses: [`thread:${thread.id}`, ...(thread.anchor ? [thread.anchor] : [])],
        ...(mentions.length ? { mentions } : {}), ...(context ? { data: { context } } : {}) });
    }
    return this.saveThread(thread);
  }

  private saveThread(thread: Thread): Thread {
    writeThreads(this.dir, this.threadList);
    const copy = structuredClone(thread);
    this.events.emit({ type: 'thread', thread: copy });
    return copy;
  }

  /** The edit made outside the studio that is waiting to be adopted, if any. */
  pendingOutside(): Change | undefined { return this.outside; }

  /** Start noticing edits made outside the studio (KiCad, an editor, git). Returns a stop function. */
  watch(): () => void {
    return watchDesignFiles(this.dir, () => { void this.queue.run(() => this.checkOutside()); }, 300, this.exclude);
  }

  /** Look for design files the studio did not write; announce them once as an outside change. */
  async checkOutside(): Promise<Change | undefined> {
    await this.syncHead();
    const dirty = await dirtyDesignFiles(this.dir, this.exclude);
    if (!dirty.length) {
      if (this.outside) {
        // The edit was undone: tell clients the banner can go.
        this.events.emit({ type: 'change', change: { ...this.outside, state: 'rejected', reason: 'the outside edit was undone' } });
        this.outside = undefined;
      }
      return undefined;
    }
    if (!this.outside) {
      this.outside = { id: 'outside-' + randomUUID().slice(0, 6), author: { kind: 'outside' }, ops: [], summary: 'Edited outside the studio',
        state: 'proposed', base_commit: await headCommit(this.dir), created_ms: this.clock() };
      this.events.emit({ type: 'change', change: this.outside });
      this.note({ kind: 'outside_change', change: this.outside.id, text: `Design files changed outside the studio: ${dirty.join(', ')}`, addresses: [`change:${this.outside.id}`] });
    }
    return this.outside;
  }

  /** Commit the outside edits as they are; proposals made against the old version become out of date. */
  adoptOutside(): Promise<Change> {
    return this.queue.run(async () => {
      const dirty = await dirtyDesignFiles(this.dir, this.exclude);
      if (!dirty.length) throw new Error('no outside edits to adopt');
      const change: Change = { ...(this.outside ?? { id: 'outside-' + randomUUID().slice(0, 6), author: { kind: 'outside' } as const, ops: [],
        summary: 'Edited outside the studio', base_commit: await headCommit(this.dir), created_ms: this.clock() }), state: 'applied' };
      this.outside = undefined;
      for (const c of this.changes) {
        if (c.state === 'proposed') {
          Object.assign(c, { state: 'out_of_date', reason: 'the board changed outside the studio' });
          this.events.emit({ type: 'change', change: c });
        }
      }
      this.changes.push(change);
      writeHistory(this.dir, this.changes);
      change.commit = await commit(this.dir, [...dirty, HISTORY_FILE], `${change.summary}\n\nCopperline-Change: ${change.id}`);
      this.knownHead = change.commit;
      this.currentBoard = readBoard(this.readPcb());
      this.events.emit({ type: 'change', change });
      this.events.emit({ type: 'board', board: this.currentBoard });
      return change;
    });
  }

  protected readPcb(): string { return readFileSync(join(this.dir, this.pcbFile), 'utf8'); }

  protected find(id: string): Change {
    const c = this.changes.find((x) => x.id === id);
    if (!c) throw new Error(`no change ${id}`);
    return c;
  }

  /** Store a change (new or updated) in history and announce it. */
  /** A change applied or proposed, on the feed. */
  private noteChange(change: Change): void {
    const who = change.author.kind === 'agent' ? change.author.name : change.author.kind === 'person' ? 'You' : 'Outside';
    this.note({ kind: 'change', change: change.id, text: `${who} ${change.state === 'applied' ? 'applied' : 'proposed'}: ${change.summary}`,
      addresses: [`change:${change.id}`, ...change.ops.flatMap((o) => ('ref' in o ? [`part:${o.ref}`] : 'net' in o ? [`net:${o.net}`] : []))] });
  }

  protected record(change: Change): Change {
    const i = this.changes.findIndex((c) => c.id === change.id);
    const before = i >= 0 ? this.changes[i]!.state : undefined;
    if (i >= 0) this.changes[i] = change; else this.changes.push(change);
    if (change.state !== before && (change.state === 'applied' || change.state === 'proposed')) this.noteChange(change);
    writeHistory(this.dir, this.changes);
    this.events.emit({ type: 'change', change });
    return change;
  }

  /** If HEAD moved outside the studio, re-read the board and outdate open proposals. */
  private async syncHead(): Promise<void> {
    const head = await headCommit(this.dir);
    if (!this.knownHead || head === this.knownHead) { this.knownHead = head; return; }
    const before = this.knownHead;
    this.knownHead = head;
    // Commits that left this board's folder alone (another board of the same repository): nothing to do.
    if (!(await changedBetween(this.dir, before, head, this.exclude))) return;
    const commits = await changeCommits(this.dir);
    for (const c of this.changes) {
      if (c.state === 'proposed') {
        Object.assign(c, { state: 'out_of_date', reason: 'the project changed outside the studio (commit, pull or checkout)' });
        this.events.emit({ type: 'change', change: c });
      }
      if (c.state === 'applied' && commits.has(c.id)) c.commit = commits.get(c.id)!;
    }
    writeHistory(this.dir, this.changes);
    this.currentBoard = readBoard(this.readPcb());
    this.events.emit({ type: 'board', board: this.currentBoard });
  }

  private async applyChange(change: Change, accepting = false, given?: string): Promise<Change> {
    if ((await dirtyDesignFiles(this.dir, this.exclude)).length) throw new Error('outside edits pending: adopt or discard them first');
    let text: string;
    try {
      text = given ?? applyOps(this.readPcb(), change.ops);
      if (given === undefined && change.ops.some((o) => o.kind === 'add_zone' || o.kind === 'fill_zones')) {
        if (!this.zoneFiller) throw new EditError('conflict', 'pours cannot be filled here (no KiCad): the change was not applied');
        try { text = await this.zoneFiller(text); } catch (e) { throw new EditError('conflict', errorText(e)); }
      }
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      if (accepting) {
        this.record({ ...change, state: 'out_of_date', reason: errorText(e) });
        throw new Error(`proposal is out of date: ${errorText(e)}`);
      }
      return this.record({ ...change, state: 'rejected', reason: errorText(e) });
    }
    const oldText = this.readPcb();
    const oldChanges = this.changes.map((c) => ({ ...c }));
    const board = readBoard(text);
    // A drawn schematic follows the board's parts and nets, in the same commit.
    const sch = schematicWrites(this.dir, this.pcbFile, board);
    const schBefore = sch.map(({ file }) => ({ file, text: existsSync(join(this.dir, file)) ? readFileSync(join(this.dir, file), 'utf8') : undefined }));
    writeFileSync(join(this.dir, this.pcbFile), text);
    for (const w of sch) writeFileSync(join(this.dir, w.file), w.text);
    const applied: Change = { ...change, state: 'applied' };
    const i = this.changes.findIndex((c) => c.id === change.id);
    if (i >= 0) this.changes[i] = applied; else this.changes.push(applied);
    writeHistory(this.dir, this.changes);
    const trailers = [`Copperline-Change: ${change.id}`];
    if (change.author.kind === 'agent') trailers.push(AGENT_TRAILER(change.author.name));
    if (change.accepted_for) {
      trailers.push(`Accepted-For-Person-By: ${change.accepted_for.agent}`, `Person-Said: ${change.accepted_for.person_said.replace(/\s+/g, ' ').trim()}`);
    }
    try {
      // The footprint library table goes with the change that added parts from a new library (add_parts writes it).
      const libs = existsSync(join(this.dir, LIB_TABLE)) ? [LIB_TABLE] : [];
      applied.commit = await commit(this.dir, [this.pcbFile, ...sch.map((w) => w.file), HISTORY_FILE, ...libs], `${change.summary}\n\n${trailers.join('\n')}`);
    } catch (e) {
      // Put everything back so the failed edit does not turn into an "outside" edit.
      writeFileSync(join(this.dir, this.pcbFile), oldText);
      for (const b of schBefore) b.text === undefined ? rmSync(join(this.dir, b.file), { force: true }) : writeFileSync(join(this.dir, b.file), b.text);
      this.changes = oldChanges;
      writeHistory(this.dir, this.changes);
      await restoreIndex(this.dir, [this.pcbFile, ...sch.map((w) => w.file), HISTORY_FILE]);
      throw new Error(`git commit failed: ${errorText(e)}`);
    }
    this.knownHead = applied.commit;
    this.currentBoard = board;
    this.events.emit({ type: 'change', change: applied });
    this.events.emit({ type: 'board', board: this.currentBoard });
    this.noteChange(applied);
    return applied;
  }
}

const LIB_TABLE = 'fp-lib-table';

/** Unstage files after a failed commit, and drop history.jsonl again if it was never committed. */
async function restoreIndex(dir: string, files: string[]): Promise<void> {
  const { git } = await import('./git.js');
  for (const f of files) {
    const tracked = await git(dir, 'ls-tree', '--name-only', 'HEAD', '--', f); // in the last commit, not just staged
    await git(dir, 'reset', '-q', '--', f).catch(() => undefined);
    if (!tracked) { const { rmSync } = await import('node:fs'); rmSync(join(dir, f), { force: true }); }
  }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The board point an address names, when it names one directly. */
function pointOf(anchor: Anchor): PinPlace | undefined {
  const m = anchor ? /^point:(-?[\d.]+),(-?[\d.]+)(?:@(\S+))?$/.exec(anchor) : null;
  return m ? { x_mm: Number(m[1]), y_mm: Number(m[2]), ...(m[3] ? { layer: m[3] } : {}) } : undefined;
}
