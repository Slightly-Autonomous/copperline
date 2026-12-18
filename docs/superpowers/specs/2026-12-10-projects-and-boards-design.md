# Projects, boards and the home dashboard

Owner request (2026-12-10): work out what a project is and how its data is stored; a home page that is the
dashboard and directory of projects; projects hold several boards; keep it extendable to Railway (hosting)
and Supabase (database, auth, storage), which come next. Built autonomously overnight, so every call below
is mine unless marked otherwise; the owner can overrule any.

## 1. The objects

- **Workspace**: everything one studio serves. Locally: the person's (one per Copperline home,
  `~/.copperline` or `$COPPERLINE_HOME`). Hosted later: one per Supabase user or team.
- **Project**: a product or effort, such as "Talos sensor node". One git repository (the design spec's
  rule stands: plain files in git that KiCad opens). It holds one or more boards, plus project-wide files
  (`README`, shared footprint libraries, `copperline/project.json`).
- **Board**: one KiCad project (one `.kicad_pcb`, with its `.kicad_sch` and `.kicad_pro`) in a folder of
  the repository. A new project puts boards in `boards/<name>/`; an existing repository keeps its own layout
  (Talos keeps `hardware/<board>/`, a single-board repo has its board at the root). Everything the studio
  keeps about a board (history, threads, evidence, exports) stays in that board's folder, as today.
- Everything already built (changes, proposals, checks, layout jobs, agent sessions' work) is **per board**.
  Agent sessions and their grants are per workspace.

## 2. Where the data lives

Two kinds of data, kept apart on purpose:

| Data | Authority | Local | Hosted (next) |
|---|---|---|---|
| Design files, history, threads, evidence | the git repository | a folder on disk | a git checkout on the server's volume (Railway), pushed to the person's remote |
| The directory: which projects exist, names, descriptions, where each lives, last opened, pinned | the **workspace store** | `<home>/workspace.json` (0600, atomic writes) | Supabase Postgres (`projects` and `board_visits` tables, row-level security by owner; boards themselves are found in the files, not stored) |
| Board summaries for the dashboard (parts, size, check verdicts, last change) | derived from the repository, never stored as truth | computed on request, cached in memory by file times | the same, or cached in a column |
| Thumbnails | derived (an SVG drawn from the board) | drawn on request | the same, or Supabase Storage |

The store holds only what the repository cannot say. Boards are *discovered* by scanning the project's
folder (any folder with exactly one `.kicad_pcb`), so a board added in KiCad or by `git pull` appears
without registering it, and the directory can never disagree with the files.

## 3. The seams for Railway and Supabase

- `WorkspaceStore` (package `@copperline/workspace`): `list`, `get`, `create`, `update`, `remove`
  (forgets the record; never deletes files). Every record carries `owner` (locally `"local"`; the Supabase
  user id later). One driver now, `FileWorkspaceStore`; a **contract test suite** any driver must pass
  (`storeContract`) runs against it, so the Postgres driver is written against the same tests.
  `docs/design/projects/schema.sql` is the Postgres schema with row-level security, ready for Supabase.
- `ProjectSource`: where a project's files are. `{ kind: 'local', dir }` now; `{ kind: 'git', url, branch }`
  is reserved for hosting, where the server clones into its volume. Only `local` is built.
- The store is chosen by `COPPERLINE_STORE` (`file`, the default). Anything else stops with a message
  saying the driver is not built yet, rather than silently falling back.
- Not changed now (a hosted studio needs them, and they are listed in §7): the server answers on
  127.0.0.1 only and the person is whoever holds the per-launch token. Hosting replaces those two with
  Supabase auth (a JWT per request) behind Railway's TLS; the handlers already receive a `Principal`, so
  that is where the user id will come from.

## 4. One studio, many boards

- `copperline serve` with no folder opens the dashboard. `copperline serve <folder>` adds that folder as a
  project if it is not one yet and opens it (what it does today, so nothing breaks).
- The server keeps a **board host** per open board: the engine, checks, watchers, layout jobs and event
  stream that `startServer` builds today for its one folder. Boards open on first use; at most eight stay
  open, the least recently used closing first (never one with a job running).
- API: `/api/p/<project>/<board>/read|do/<name>` names the board. The old `/api/read|do/<name>` still
  works and means the session's current board: the one it chose with `use_board`, or else the board the
  person has open (the default board when nobody has one open). The event stream takes `?board=`.
- Workspace-level reads and actions sit beside the board ones in the agent API: `list_projects`,
  `create_project`, `add_project`, `create_board`, `use_board`. So an agent told "start a new project for a
  USB power meter with two boards" can do it end to end.
- Several boards of one repository share its git history. The engine scopes everything to its board's
  folder: uncommitted edits, commits it did not make (a commit to another board is not an outside edit
  here), undo, and it leaves out boards nested inside its folder.

## 5. The home page

Same theme as the board view: ground #08090A, hairlines, Inter and JetBrains Mono, white the only accent,
pass green and fail red only for verdicts, unknown shown as unknown.

```
Copperline                                             [Search ⌘K]  [Add folder]  [New project]
──────────────────────────────────────────────────────────────────────────────────────────────
Recent    [thumb] sensor-node  2 h   [thumb] power-meter  yesterday   [thumb] e2e  3 d

Projects  4 projects · 7 boards
 Talos        ~/Desktop/talos             3 boards   2 h ago      ›
   [thumb] TL-SN-002   122 parts · 2 layers · 50 × 40 mm   ERC ● DRC ● Stock —   "Clean silk"  2 h
   [thumb] TL-HUB-001  ...
 Power meter  ~/Copperline/power-meter    1 board    yesterday    ›
```

- A project row opens to its boards; a board card opens the board view at `/p/<project>/<board>`.
- The board view gets a breadcrumb (`Copperline / Talos / TL-SN-002`) whose first part goes home, and a
  board switcher for the project's other boards.
- New project: name (and optional description) → `~/Copperline/<name>` (the workspace's projects folder),
  git init, first board in `boards/<name>/`. Add folder: a path on this computer → registered, boards
  discovered. New board: a name in a project → `boards/<name>/`, empty, committed.
- The dashboard updates live (a workspace event stream): a board an agent changes shows its new summary.

## 6. Approaches considered

1. **Project = one repository with many boards** (chosen). Matches how Talos is laid out, keeps the
   "plain files in git" promise, one history per product.
2. Project = a list of independent board repositories. Simpler for the engine (every board its own repo)
   but splits a product's history and does not match existing repositories.
3. Project = a database row owning the files (files in Supabase Storage). Ready for hosting, but drops git
   and KiCad-opens-it, which the design rests on. Rejected.

## 7. Left for the hosted step (not built now)

Postgres driver for `WorkspaceStore` (schema ready); Supabase auth replacing the launch token; binding
beyond 127.0.0.1 behind TLS; `git` project sources cloned onto a Railway volume and pushed back; per-user
workspaces; storage of exports and thumbnails in Supabase Storage; a Dockerfile with KiCad for Railway.

## Built (2026-12-10)

- `@copperline/workspace`: `WorkspaceStore` with the file driver and `test/contract.ts`, the suite every driver
  must pass; board discovery, dashboard summaries and SVG thumbnails.
- Engine: a board in a subfolder keeps to its folder (uncommitted edits, commits made elsewhere, undo, watching),
  less boards nested in it. The footprint library table is committed with the change that needs it.
- Server: board hosts (at most 8 open, the least recently used idle one closes first) inside one studio.
  `/api/p/<project>/<board>/...` per board; `/api/read|do/<name>` goes to the caller's board (an agent's
  `use_board` choice, per session and per app on the shared session; else the person's open board).
  Capabilities `list_projects`, `use_board`, `create_project`, `create_board` (agents and the person),
  `add_project`, `update_project`, `remove_project` (the person only).
- UI: the dashboard at `/` and boards at `/p/<project>/<board>` with a breadcrumb and board switcher.
- CLI: `copperline serve` with no folder opens the dashboard.
- `docs/design/projects/schema.sql`: Postgres tables and row-level security for the Supabase driver.

Calls made without the owner (overnight): one repository per project, boards discovered not stored; new
projects in `~/Copperline/<slug>` (or `$COPPERLINE_PROJECTS`); moving between pages is a full page load (no
client router); a board card shows a verdict only for boards the studio has open and has checked since the last
change; agents may create projects and boards (they need `apply`) but only the person adds or forgets them.

Left for the hosted step: the Postgres driver (run the contract suite against a Supabase project), Supabase
auth turning a JWT into the owner, listening beyond 127.0.0.1 behind TLS on Railway, `git` sources cloned to
a Railway volume, thumbnails in Supabase Storage if drawing on request proves slow, and a Docker image with
KiCad and the Python workers.

## Repositories at any path (2026-12-17, lineage decision 7)

A machine repository keeps a board in a node folder, and each agent works in its own git worktree of it, so a
worktree must open directly as a project. Agents may now `open_project` a git repository by its full path (needs
`apply`; it is registered once, matched by real path); `create_board` takes a `path`; boards are found up to eight
folders down. A linked worktree is named `<repo> (<branch>)`. Worktrees stay apart: the evidence cache's exclude
line goes where git says (`--git-path info/exclude`, since a worktree's `.git` is a file), the watcher also watches
the shared git directory where a worktree's branch moves, and it ignores hidden folders, where nested worktrees live.
Forgetting a project stays the person's.
