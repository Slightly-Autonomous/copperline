import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decl, type Decl, type Permission } from '@copperline/agent-api';
import type { CheckAdapter } from '@copperline/checks';
import type { Author, Project } from '@copperline/engine';
import { boardSvg, cachedBoard, boardSummary, openStore, type ProjectRecord, type WorkspaceStore } from '@copperline/workspace';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { bearer, localHost, newToken, same } from './auth.js';
import { HttpError, type Ctx, type Principal } from './handlers.js';
import { openBoardHost, type BoardHost, type BoardPlace } from './host.js';
import { Sessions } from './sessions.js';
import { boardKey, Workspace, type Located } from './workspace.js';

export type { Presence, StreamEvent, ToolCall } from './host.js';

export interface ServerOptions {
  /** A project folder to open (and add to the workspace if it is not in it). Without one, the studio opens on its dashboard. */
  dir?: string;
  port?: number;
  /** Where session.json and workspace.json go (default ~/.copperline, or $COPPERLINE_HOME). */
  home?: string;
  /** Where new projects are made (default ~/Copperline, or $COPPERLINE_PROJECTS; <home>/projects when home is given). */
  projectsRoot?: string;
  /** The workspace directory (default: the driver $COPPERLINE_STORE picks, in home). */
  store?: WorkspaceStore;
  /** Built UI to serve at / (default apps/ui/dist). */
  uiDir?: string;
  /** Run stale checks when a board opens (default true). Checks always re-run after an applied change. */
  runOnStart?: boolean;
  checks?: CheckAdapter[];
  /** How many boards stay open at once (default 8); the least recently used idle one closes first. */
  maxOpen?: number;
}
export interface Running {
  url: string; token: string; agentToken: string; sessions: Sessions; workspace: Workspace;
  /** "<project>/<board>" of the folder given to startServer, when one was given. */
  board?: string;
  /** The board of the folder given to startServer (its engine), when one was given. */
  project: Project;
  /** The open host of a board, opening it if need be. */
  host(project: string, board?: string): Promise<BoardHost>;
  close(): Promise<void>;
}
export const STUDIO_VERSION = '0.3.0';
/** Who owns the projects in a local studio. A hosted one uses the signed-in user's id. */
export const LOCAL_OWNER = 'local';

const DEFAULT_UI = fileURLToPath(new URL('../../../apps/ui/dist/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.glb': 'model/gltf-binary' };

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new HttpError(400, 'body is not JSON'); }
}

const send = (res: ServerResponse, status: number, data: unknown, type = 'application/json'): void => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : (data as string | Buffer));
};

/** A name a client gives itself (MCP clientInfo), cleaned for history and git trailers. */
const clientName = (h: string | string[] | undefined): string | undefined => {
  const v = (Array.isArray(h) ? h[0] : h)?.replace(/[\r\n<>@]/g, '').trim().slice(0, 40);
  return v || undefined;
};

/** Setup lines for a session token, one per agent app. */
function setupLines(url: string, token: string, name: string): Record<string, string> {
  const cli = fileURLToPath(new URL('../../cli/dist/cli.js', import.meta.url));
  return {
    claude_code: `claude mcp add copperline-${name} -e COPPERLINE_TOKEN=${token} -- node ${cli} mcp`,
    cursor: JSON.stringify({ mcpServers: { [`copperline-${name}`]: { command: 'node', args: [cli, 'mcp'], env: { COPPERLINE_TOKEN: token } } } }, null, 2),
    codex: `[mcp_servers.copperline-${name}]\ncommand = "node"\nargs = ["${cli}", "mcp"]\nenv = { COPPERLINE_TOKEN = "${token}" }`,
    env: `COPPERLINE_TOKEN=${token}`,
    studio: url,
  };
}

const parseKey = (k: string | undefined): [string, string] | undefined => {
  const m = k ? /^([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(k.trim()) : null;
  return m ? [m[1]!, m[2]!] : undefined;
};

export async function startServer(opts: ServerOptions): Promise<Running> {
  const defaultHome = join(homedir(), '.copperline');
  const home = opts.home ?? process.env.COPPERLINE_HOME ?? defaultHome;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const projectsRoot = opts.projectsRoot ?? process.env.COPPERLINE_PROJECTS ?? (home === defaultHome ? join(homedir(), 'Copperline') : join(home, 'projects'));
  const workspace = new Workspace(opts.store ?? openStore(home), LOCAL_OWNER, projectsRoot);
  const token = newToken();
  const sessions = new Sessions(home);
  // The default agent session: kept across launches so `copperline mcp` without a token of its own keeps working.
  const sessionFile = join(home, 'session.json');
  const previous = existsSync(sessionFile) ? (JSON.parse(readFileSync(sessionFile, 'utf8')) as { agent_token?: string }).agent_token : undefined;
  const agentToken = previous && sessions.byToken(previous) ? previous : sessions.create('agent').token;
  const uiDir = opts.uiDir ?? DEFAULT_UI;
  let url = '';

  // The dashboard's live stream: projects and board summaries changed.
  const workspaceClients = new Set<WebSocket>();
  let wsTimer: NodeJS.Timeout | undefined;
  // The latest record of each project, so open boards show renames without a lookup per call.
  const latest = new Map<string, ProjectRecord>();
  const workspaceChanged = (key?: string): void => {
    void workspace.store.list(workspace.owner).then((rs) => { latest.clear(); for (const r of rs) latest.set(r.id, r); }).catch(() => undefined);
    clearTimeout(wsTimer);
    wsTimer = setTimeout(() => { const m = JSON.stringify({ type: 'workspace', ...(key ? { board: key } : {}) }); for (const c of workspaceClients) c.send(m); }, 250);
  };

  // Open boards, most recently used last.
  const hosts = new Map<string, Promise<BoardHost>>();
  const placeOf = (loc: Located): BoardPlace => ({ project: { id: loc.rec.id, name: loc.rec.name }, board: { id: loc.ref.id, name: loc.ref.name, path: loc.ref.path },
    boards: workspace.boards(loc.rec).map((b) => ({ id: b.id, name: b.name })) });
  const openHost = async (loc: Located): Promise<BoardHost> => {
    const have = hosts.get(loc.key);
    if (have) { hosts.delete(loc.key); hosts.set(loc.key, have); return have; }
    const apiBase = `/api/p/${loc.key}`;
    // Worked out when asked: boards made, and names changed, after this one opened are included.
    const place = (): BoardPlace => placeOf({ ...loc, rec: latest.get(loc.rec.id) ?? loc.rec });
    const opening = openBoardHost({
      dir: loc.boardDir, exclude: loc.ref.exclude, home, sessions, token, version: STUDIO_VERSION, apiBase,
      ...(opts.checks ? { checks: opts.checks } : {}), ...(opts.runOnStart !== undefined ? { runOnStart: opts.runOnStart } : {}),
      pageUrl: () => `${url}/p/${loc.key}`, setup: (t, name) => setupLines(url, t, name),
      place, onBoard: () => workspaceChanged(loc.key),
    });
    hosts.set(loc.key, opening);
    opening.catch(() => hosts.delete(loc.key));
    const host = await opening;
    // Close the least recently used idle boards beyond the limit.
    const max = opts.maxOpen ?? 8;
    for (const [k, p] of [...hosts]) {
      if (hosts.size <= max) break;
      if (k === loc.key || k === defaultKey) continue;
      const h = await p.catch(() => undefined);
      if (h && !h.busy() && !h.clients.size) { hosts.delete(k); await h.close(); }
    }
    return host;
  };
  const hostOf = async (project: string, board?: string): Promise<BoardHost> => openHost(await workspace.locate(project, board));

  // The folder given on the command line: its project, and the board in it (its root board, else its first).
  let defaultKey: string | undefined;
  let first: BoardHost | undefined;
  if (opts.dir) {
    const rec = await workspace.ensure(resolve(opts.dir));
    const boards = workspace.boards(rec);
    const b = boards.find((x) => x.path === '') ?? boards[0];
    if (b) {
      defaultKey = boardKey(rec.id, b.id);
      first = await hostOf(rec.id, b.id);
    }
  }

  // Which board each caller is on: an agent session's choice (use_board), and the board the person has open.
  const chosen = new Map<string, string>();
  let personBoard: string | undefined = defaultKey;

  /** Who sent a request: the person (launch token), an agent session, or nobody. */
  const principal = (req: IncomingMessage): Principal | null => {
    const t = bearer(req);
    if (!t) return null;
    if (same(t, token)) return { kind: 'person' };
    const s = sessions.byToken(t);
    if (!s) return null;
    sessions.seen(s.id);
    // The shared default session takes each client's own name; named sessions keep theirs.
    const name = s.name === 'agent' ? clientName(req.headers['x-copperline-agent']) ?? 'agent' : s.name;
    return { kind: 'agent', session: s, name };
  };
  const ctxOf = (p: Principal): Ctx => {
    const author: Author = p.kind === 'person' ? { kind: 'person' } : { kind: 'agent', name: p.name };
    const grants: Permission[] = p.kind === 'person' ? ['read', 'talk', 'view', 'see_my_view', 'propose', 'apply', 'run', 'network', 'export'] : p.session.grants;
    return { principal: p, author, grants };
  };
  // Per session, and per app on the shared default session (each names itself), so their board choices stay apart.
  const callerKey = (who: Principal): string => (who.kind === 'agent' ? `s:${who.session.id}:${who.name}` : 'person');

  /** The board a call without one in its path goes to. */
  const currentBoard = async (req: IncomingMessage, who: Principal): Promise<BoardHost> => {
    const named = parseKey(String(req.headers['x-copperline-board'] ?? '')) ?? parseKey(chosen.get(callerKey(who))) ?? parseKey(personBoard) ?? parseKey(defaultKey);
    if (named) return hostOf(named[0], named[1]);
    // Nobody has chosen: the most recently opened project's most recently opened board.
    const recent = (await workspace.store.list(workspace.owner))[0];
    if (recent) {
      try { return await hostOf(recent.id); } catch { /* no boards */ }
    }
    throw new HttpError(409, 'no board is open: list_projects, then use_board (or create_project)');
  };

  /** A board's state as the dashboard and list_projects show it. */
  const projectsView = async (who: Principal) => {
    const projects = await workspace.list();
    const open = new Map<string, BoardHost>();
    for (const [k, p] of hosts) { const h = await p.catch(() => undefined); if (h) open.set(k, h); }
    return {
      projects: await Promise.all(projects.map(async (p) => ({ ...p, boards: await Promise.all(p.boards.map(async (b) => {
        const key = boardKey(p.id, b.id);
        const h = open.get(key);
        return { ...b, key, open: !!h, ...(h ? { checks: await h.verdicts().catch(() => ({})) } : {}) };
      })) }))),
      you: chosen.get(callerKey(who)) ?? (who.kind === 'person' ? personBoard : undefined) ?? null,
      person: personBoard ?? null, projects_root: projectsRoot, store: workspace.store.driver,
    };
  };

  /** Workspace calls: the studio's own, not a board's. */
  const workspaceCall = async (d: Decl, args: Record<string, unknown>, who: Principal): Promise<unknown> => {
    const use = async (loc: Located) => {
      chosen.set(callerKey(who), loc.key);
      if (who.kind === 'person') personBoard = loc.key;
      await workspace.store.opened(workspace.owner, loc.rec.id, loc.ref.id).catch(() => undefined);
      const h = await openHost(loc);
      workspaceChanged();
      return { board: loc.key, project: { id: loc.rec.id, name: loc.rec.name }, name: loc.ref.name, path: loc.ref.path, dir: loc.boardDir,
        summary: await boardSummary(loc.dir, loc.ref), checks: await h.verdicts().catch(() => ({})) };
    };
    switch (d.name) {
      case 'list_projects': return projectsView(who);
      case 'use_board': return use(await workspace.locate(String(args.project), typeof args.board === 'string' ? args.board : undefined));
      case 'create_project': {
        const r = await workspace.create({ name: String(args.name), ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.board === 'string' ? { board: args.board } : {}), ...(typeof args.w_mm === 'number' ? { w_mm: args.w_mm } : {}), ...(typeof args.h_mm === 'number' ? { h_mm: args.h_mm } : {}) });
        return { ...(await use(r.board)), project: { id: r.rec.id, name: r.rec.name, dir: workspace.dirOf(r.rec) } };
      }
      case 'create_board': {
        const loc = await workspace.createBoard(String(args.project), String(args.name), typeof args.w_mm === 'number' ? args.w_mm : undefined,
          typeof args.h_mm === 'number' ? args.h_mm : undefined, typeof args.path === 'string' ? args.path : undefined);
        return use(loc);
      }
      case 'open_project': {
        const { rec, registered } = await workspace.open(String(args.dir), typeof args.name === 'string' ? args.name : undefined,
          typeof args.description === 'string' ? args.description : undefined);
        if (registered) workspaceChanged();
        const boards = workspace.boards(rec).map((b) => ({ id: b.id, name: b.name, path: b.path }));
        const project = { id: rec.id, name: rec.name, dir: workspace.dirOf(rec) };
        const board = typeof args.board === 'string' ? args.board : undefined;
        if (!board && !boards.length) return { registered, project, boards, board: null, next: 'it has no boards yet: create_board makes one' };
        return { ...(await use(await workspace.locate(rec.id, board))), registered, project, boards };
      }
      case 'add_project': {
        const rec = await workspace.add(String(args.dir), typeof args.name === 'string' ? args.name : undefined, typeof args.description === 'string' ? args.description : undefined);
        workspaceChanged();
        return { project: { id: rec.id, name: rec.name, dir: workspace.dirOf(rec) }, boards: workspace.boards(rec).map((b) => ({ id: b.id, name: b.name, path: b.path })) };
      }
      case 'update_project': {
        const rec = await workspace.guard(() => workspace.store.update(workspace.owner, String(args.project), {
          ...(typeof args.name === 'string' ? { name: args.name } : {}), ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}) }));
        latest.set(rec.id, rec);
        workspaceChanged();
        return { project: rec };
      }
      case 'remove_project': {
        const id = String(args.project);
        await workspace.guard(() => workspace.store.remove(workspace.owner, id));
        for (const [k, p] of [...hosts]) {
          if (!k.startsWith(`${id}/`) || k === defaultKey) continue;
          hosts.delete(k);
          const h = await p.catch(() => undefined);
          await h?.close();
        }
        for (const [c, k] of [...chosen]) if (k.startsWith(`${id}/`)) chosen.delete(c);
        if (personBoard?.startsWith(`${id}/`) && personBoard !== defaultKey) personBoard = undefined;
        workspaceChanged();
        return { ok: true, kept: 'the files are untouched' };
      }
    }
    throw new HttpError(404, `no workspace call ${d.name}`);
  };

  /** /api/read|do/<name>, with or without a board: every declared capability, checked against who is asking. */
  const call = async (req: IncomingMessage, who: Principal, name: string, how: 'read' | 'do', query: URLSearchParams, board?: [string, string]): Promise<unknown> => {
    const d = decl(name);
    if (!d) throw new HttpError(404, `no ${how === 'read' ? 'read' : 'action'} named ${name}`);
    if ((how === 'read') !== (d.kind === 'read')) throw new HttpError(404, `${name} is ${d.kind === 'read' ? 'a read: GET or POST /api/read/' : 'an action: POST /api/do/'}${name}`);
    if (how === 'do' && req.method !== 'POST') throw new HttpError(405, 'actions are POST');
    const ctx = ctxOf(who);
    if (who.kind === 'agent') {
      if (d.who === 'person') throw new HttpError(403, `${name} is for the person only`);
      if (!ctx.grants.includes(d.permission)) throw new HttpError(403, `${name} needs the ${d.permission} permission; ask the person to grant it in Connect agent`);
    }
    let raw: unknown = {};
    if (req.method === 'POST') raw = await body(req);
    else if (query.get('args')) { try { raw = JSON.parse(query.get('args')!); } catch { throw new HttpError(400, 'args is not JSON'); } }
    const parsed = z.object(d.input).safeParse(raw ?? {});
    if (!parsed.success) throw new HttpError(400, `${name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ')}`);
    const args = parsed.data as Record<string, unknown>;
    if (d.scope === 'workspace') return workspaceCall(d, args, who);
    const host = board ? await hostOf(board[0], board[1]) : await currentBoard(req, who);
    return host.invoke(name, d.kind, args, ctx);
  };

  const routes = async (req: IncomingMessage, res: ServerResponse, who: Principal, path: string, query: URLSearchParams): Promise<void> => {
    let m: RegExpExecArray | null;
    if ((m = /^\/api\/(read|do)\/([a-z_]+)$/.exec(path))) return send(res, 200, await call(req, who, m[2]!, m[1] as 'read' | 'do', query));
    if ((m = /^\/api\/p\/([a-z0-9-]+)\/([a-z0-9-]+)\/(read|do)\/([a-z_]+)$/.exec(path))) {
      return send(res, 200, await call(req, who, m[4]!, m[3] as 'read' | 'do', query, [m[1]!, m[2]!]));
    }
    if (req.method !== 'GET') throw new HttpError(404, `no route ${req.method} ${path}`);
    if (path === '/api/workspace') return send(res, 200, await projectsView(who));
    if ((m = /^\/api\/p\/([a-z0-9-]+)\/([a-z0-9-]+)\/thumb\.svg$/.exec(path))) {
      const loc = await workspace.locate(m[1]!, m[2]!);
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      await boardSummary(loc.dir, loc.ref);
      return void res.end(boardSvg(cachedBoard(loc.dir, loc.ref)));
    }
    if ((m = /^\/api\/p\/([a-z0-9-]+)\/([a-z0-9-]+)(\/.+)$/.exec(path))) {
      const host = await hostOf(m[1]!, m[2]!);
      if (await host.get(m[3]!, who, res)) return;
    } else if ((m = /^\/api(\/(?:schematic\.svg|3d(?:\/.*)?|out\/.+))$/.exec(path))) {
      // The routes from before boards had their own paths: the current board.
      if (await (await currentBoard(req, who)).get(m[1]!, who, res)) return;
    }
    throw new HttpError(404, `no route ${req.method} ${path}`);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      try {
        if (!localHost(req)) throw new HttpError(403, 'studio answers on 127.0.0.1 only');
        if (reqUrl.pathname.startsWith('/api/')) {
          const who = principal(req);
          if (!who) throw new HttpError(401, 'missing, wrong or revoked token');
          return await routes(req, res, who, reqUrl.pathname, reqUrl.searchParams);
        }
        // Static UI. The page itself carries no data; the API behind it needs the token.
        const rel = normalize(reqUrl.pathname).replace(/^(\.\.[/\\])+/, '');
        let file = join(uiDir, rel);
        if (!file.startsWith(uiDir) || !existsSync(file) || statSync(file).isDirectory()) file = join(uiDir, 'index.html');
        if (!existsSync(file)) return send(res, 404, 'UI not built: run pnpm build', 'text/plain');
        return send(res, 200, readFileSync(file), TYPES[extname(file)] ?? 'application/octet-stream');
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 409;
        if (!res.headersSent) send(res, status, { error: e instanceof Error ? e.message : String(e) });
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    // The live stream drives the person's screen: their token only.
    if (reqUrl.pathname !== '/api/events' || !localHost(req) || principal(req)?.kind !== 'person') {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    void (async () => {
      let set: Set<WebSocket>;
      if (reqUrl.searchParams.get('workspace')) set = workspaceClients;
      else {
        try {
          const key = parseKey(reqUrl.searchParams.get('board') ?? undefined);
          const host = key ? await hostOf(key[0], key[1]) : await currentBoard(req, { kind: 'person' });
          // The board the person has open is where their agents work unless they chose another.
          if (key) {
            personBoard = boardKey(key[0], key[1]);
            await workspace.store.opened(workspace.owner, key[0], key[1]).catch(() => undefined);
            workspaceChanged();
          }
          set = host.clients;
        } catch {
          socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        set.add(ws);
        ws.on('close', () => set.delete(ws));
      });
    })();
  });

  await new Promise<void>((done) => server.listen(opts.port ?? 0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(sessionFile, JSON.stringify({ url, token, agent_token: agentToken, ...(opts.dir ? { dir: resolve(opts.dir) } : {}), pid: process.pid }, null, 1), { mode: 0o600 });
  chmodSync(sessionFile, 0o600);

  return {
    url, token, agentToken, sessions, workspace, ...(defaultKey ? { board: defaultKey } : {}),
    get project(): Project {
      if (!first) throw new Error('the studio was started without a board folder');
      return first.project;
    },
    host: hostOf,
    close: async () => {
      clearTimeout(wsTimer);
      for (const c of workspaceClients) c.terminate();
      for (const p of hosts.values()) { const h = await p.catch(() => undefined); await h?.close(); }
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
