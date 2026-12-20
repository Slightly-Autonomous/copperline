# Copperline

A local studio where a person and an AI agent design circuit boards together.

The agent (Claude Code, Cursor or anything else that speaks MCP) reads the board, proposes moves and
edits tracks. You watch the board change live, review each change with its check results, accept or
reject it, and take over whenever you like. Every applied change is one git commit in your project,
so history is ordinary git.

![Copperline studio: TL-SN-002 with the door-magnet field mapped on the board](docs/images/readme/06-magnet.png)

## Tour

These screenshots show the studio on `fixtures/TL-SN-002`, a real two-layer sensor board from Talos.

### 1. Open a board

```bash
node packages/cli/dist/cli.js serve fixtures/TL-SN-002 --open
```

The board opens in the middle of the window. Activity and chat are on the left, the selected part or the
board totals are on the right, and the results strip runs along the bottom. Every check runs in the
background. A result shows **pass** only once it has run on the board exactly as it is now.

![The studio with the board, the activity column and the results strip](docs/images/readme/01-studio.png)

`Layout`, `Schematic`, `Split` and `3D` switch views. In Split, clicking a part selects it in both views.

![Layout and schematic side by side](docs/images/readme/11-split.png)

![The board in 3D, built from KiCad's 3D library](docs/images/readme/09-3d.png)

Run `serve` without a folder to get the dashboard. It lists every project and its boards, each with a drawn
thumbnail, its size, the last commit and its ERC, DRC and stock verdicts. A board that hasn't been checked
since its last change shows grey (unknown). **New project** and **New board** make empty boards that an
agent can build into.

![The projects dashboard: one project with two boards, and two new empty projects](docs/images/readme/12-dashboard.png)

The board name in the header switches between a project's boards. A new board opens empty, with every
check unknown, ready for you or an agent to add parts.

| Board switcher | A new, empty board |
|---|---|
| ![Switching boards inside a project](docs/images/readme/14-board-switcher.png) | ![An empty board](docs/images/readme/15-new-empty-board.png) |

### 2. Read the results on the board

Click any cell in the strip to open its drawer. The open check draws on the board itself.

**SPICE.** The ngspice waveforms for each case, with the measured points marked. The parts and nets
involved light up on the board.

![SPICE waveform for the B12 VDD case](docs/images/readme/02-spice.png)

**Rails.** Each rail's copper is shaded by how far it sags below its source. The worst point of each rail
is listed beside kisi's estimate.

![Rail voltage drop: /VSYS worst at 60.5 mV](docs/images/readme/07-rails.png)

**Thermal.** KiCad Thermal Sim solves the copper temperature and draws it with isotherms. kisi's junction
temperatures are in the table.

![Thermal map of the copper with the per-part junction table](docs/images/readme/05-thermal.png)

**Magnet.** The door magnet's field is mapped in the board plane, with the contours where it opens, closes
and clips. A chart shows the field at the Hall sensor against the door gap. Move the sensor and the check
re-runs.

![Magnet field map and field-against-distance chart](docs/images/readme/06-magnet.png)

**Power, Antenna, Stock.** The sleep budget as one bar per load; the keep-out around the radio module;
JLCPCB stock for every line of the BOM.

| Power | Antenna | Stock |
|---|---|---|
| ![Power](docs/images/readme/03-power.png) | ![Antenna](docs/images/readme/08-antenna.png) | ![Stock](docs/images/readme/04-stock.png) |

### 3. Work with an agent

Connect Claude Code (or any MCP client) and tell it "work with me in Copperline". Press `C` to pin a
comment to a part or a spot. The agent answers in that thread. It can offer up to three buttons, and each
one is either a change you can apply or a quick reply.

![Asking the agent about U6; it offers three fixes](docs/design/milestone-1.5/03-agent-offers-choices.png)

### 4. Let it lay out the board

Place, route, repair and silkscreen clean-up run as jobs. You watch each one happen live on the board.
Each job ends as a single proposal with its DRC result, which you accept or reject.

![Re-routing U6: before, live, accepted](docs/images/layout-jobs/route.png)

| Place | Repair | Silkscreen |
|---|---|---|
| ![Place](docs/images/layout-jobs/place.png) | ![Repair](docs/images/layout-jobs/repair.png) | ![Silk](docs/images/layout-jobs/silk.png) |

### 5. Export for JLCPCB

**Export for JLCPCB** in the Stock tab writes the Gerbers, drill files, BOM and placement file, plus a
manifest with the commit and the check results, all into one zip. Copperline never uploads anything and
never places an order.

![The export finished](docs/design/milestone-1.5/07-exported-for-jlcpcb.png)


## What milestone 1 does

- Opens a KiCad 10 project (`.kicad_pcb` + `.kicad_sch`) that lives in a git repository.
- Draws the board with PixiJS: copper per layer, pads, vias, zones, part outlines and reference labels (silkscreen is not drawn yet). `[` and `]`
  step through copper layers, `0` shows all. Changes animate in: parts glide, new tracks draw in.
- Shows the schematic (exported by `kicad-cli`, recoloured to the theme) on its own or split with the
  layout. Clicking a part in either view selects it in both.
- A board built in the studio (from a netlist, or part by part) gets a schematic drawn from it: a box per
  part, a pin per pad, a label naming each pin's net, a no-connect flag on open pins. It is redrawn in the
  same commit whenever parts or nets change, so KiCad ERC runs and DRC compares board and schematic. A
  schematic someone wrote is never replaced.
- Runs checks and keeps their evidence: KiCad ERC and DRC, SPICE benches, a sleep-power model and a
  JLCPCB stock check. Evidence is keyed by a hash of its inputs, so a changed board shows every
  affected result as **unknown** until it re-runs. Unknown is never shown as pass.
- Review rules:
  - Your own edits apply at once.
  - The agent's part moves and lock changes are always **proposals** you accept or reject, with a
    dashed ghost on the board and the check table in the diff panel.
  - The agent's track edits apply directly in Watch mode, unless you took over or they touch a part
    you locked.
  - Edits made to the files outside the studio (in KiCad, say) pause the studio until you adopt them.
- Comments on the board, Figma style: press `C` (or Comment), click a part or a spot, type. A pin marks
  it. The agent answers in the same thread and can attach up to three short buttons. A button is either
  a proposed change (pressing it applies that one and withdraws the others) or a quick reply.
- One Activity column on the left holds history and the general chat with the agent. Type in
  "Message the agent" at its foot. It says whether an agent is listening.
- The results strip at the bottom opens into a drawer: ERC/DRC findings (go to the part, or "Ask agent"),
  SPICE and power tables, and the parts list with JLCPCB stock. The agent can open it too.
- **Export for JLCPCB** (from the Stock tab) writes `copperline/out/<board>-<commit>.zip`: Gerbers,
  drill, `bom.csv`, `cpl.csv`, `not-assembled.csv` and a manifest with the commit and check results.
  It refuses while outside edits are pending and asks before exporting with failing checks.
  **Refresh stock** queries JLCPCB's public parts endpoint (0.8 s between parts) and updates the snapshot.
  Copperline never uploads or orders.
- An agent interface (MCP, HTTP and CLI) built from one list of declared capabilities in
  `packages/agent-api`: reading the board by address, edits, checks, threads, an event feed, the
  person's view and pictures of the board. See [Connecting an agent](#connecting-an-agent) and
  [docs/agent-api.md](docs/agent-api.md).
- Results as pictures. The strip shows a small picture per check: a stock bar, a tick per SPICE case,
  a gauge against the power limit. The drawer shows:
  - **SPICE**: the ngspice waveforms for each transient case (voltage and current panels, a shared time
    axis, hover readout, and marks for the measured points, such as "2.7 V at 3.82 ms"). Arithmetic
    benches have numbers, not waveforms, and show as numbers.
  - **Power**: the sleep budget as a gauge and one bar per load, sorted, each tagged datasheet,
    design or estimate.
  - **Stock**: one segmented bar for the whole BOM, then the parts table.
- Results on the board. The open check marks what it is about:
  - DRC/ERC findings are rings;
  - a SPICE case outlines its parts and lights its nets;
  - power shades each part by its share of the sleep current and labels the biggest;
  - stock outlines short parts.

  Clicking a row moves the mark. Stale or unknown results draw nothing on the board. Parts and nets
  are matched to results by name (reference, part number, net), never guessed from position.
- **Thermal** and **Magnet** checks, drawn as maps on the board:
  - Thermal: kisi (v0.3.3, pinned) reads each part's heat from the board's power tree (`<board>.kisi.json`)
    and gives junction temperatures. KiCad Thermal Sim's solver, driven by `workers/talos/thermal_field.py`
    under KiCad's Python, spreads the same heat over each part's pads and solves the steady-state copper
    temperature. The map shows that, with isotherms, top or bottom copper following the layer you view. Both
    tools' maxima are reported; on TL-SN-002 they differ by about 10 K (53 °C against 43 °C), and the
    drawer says so.
  - Magnet: magpylib (from the Talos model) places the door magnet past the board edge nearest the Hall
    sensor, at the configured door gap, and maps the field in the board plane with the open, close and clip
    contours. A chart shows the field at the sensor against door gap. The sensor's position is read from
    the board, so moving it re-runs the check (moving U6 3 mm inward fails it: closes only within 3.4 mm).
  - Both read the board, so they go stale and re-run when a part or track moves. Config lives in
    `copperline/checks.json` (`thermal`, `magnet`). Tools: `KISI_MJS`, `COPPERLINE_KICAD_PYTHON`,
    `COPPERLINE_THERMAL_SIM`, `COPPERLINE_KPY_SITE`, `COPPERLINE_SIM_PYTHON` (defaults under
    `~/.cache/talos-tools`). A missing tool gives **unknown**, never pass.
- **Rails** and **Antenna**, two more board overlays:
  - Rails: kisi's power tree gives each regulator, switch and load its current. `workers/talos/rails_field.py`
    reuses Thermal Sim's copper mapper, holds each rail's source pads at 0 V, draws each load's current from
    its pads and solves the copper. The map shades each rail's copper by how far it sags below its source;
    the table puts our drop next to kisi's. On TL-SN-002 /VSYS (0.15 mm track) is worst at 60.5 mV
    (2.75 % of 2.2 V; kisi 53.9 mV), under the 3 % limit (`rails.max_drop_pct`). The grid is 0.025 mm
    (`rails.res_mm`): coarser grids read thin tracks narrow (90 mV at 0.1 mm). Ground return is not mapped.
  - Antenna: keep-out zones named "antenna" are the clear area. Copper, vias or other parts' pads inside
    one fail; large parts (courtyard ≥ 20 mm²) within 10 mm need a bench check, because a screw or a metal
    can there detunes it. The map fades out from the module's own keep-out with rings at 5, 10 and 15 mm.
    On TL-SN-002: needs bench, for H1 (mounting hole, 0.8 mm) and JP2 (5.6 mm).
- **3D** on the view switch. `kicad-cli pcb export glb` builds the board with every part's model from
  KiCad's bundled 3D library (about 5 s, cached by a hash of the board). Click a part to select it.
  Parts whose footprint names no model, or a model KiCad doesn't ship, show as grey boxes the size of
  their courtyard and are listed by name. On the fixture that is J9, SW4, SW5, U1, U9 and U10.
  `GET /api/3d` gives the hash and that list; `GET /api/3d/<hash>.glb` serves the file.
  The board itself is recoloured to match the studio: near-black mask, dark core, plain metal, white silk.
- **Models KiCad lacks**, from EasyEDA by LCSC number: `copperline models fetch <dir>` (`--dry-run` lists
  what it would download) saves each part's EasyEDA data and OBJ model under `~/.copperline/models/lcsc/`.
  The LCSC number comes from an `LCSC` property on the footprint, or from `sourcing/jlc-parts.csv` matched
  through `intended-netlist.json`. EasyEDA's model sits on EasyEDA's footprint, so it is placed by matching
  EasyEDA's pads to the board's by pad number (least-squares rotation and offset). A fit worse than
  0.25 mm means a different footprint: the part stays a grey box and the reason shows on hover. When the
  pad numbers differ but the pad count matches, it tries the pad positions alone at the four right angles.
  Nothing goes online except that command.

## Run it

Needs Node 20, pnpm 10, Python 3.9+ and KiCad 10 (`KICAD_CLI` overrides the kicad-cli path).

```bash
pnpm install
```

```bash
pnpm build
```

```bash
node packages/cli/dist/cli.js serve path/to/your/kicad-project --open
```

Or run it without a folder to open the dashboard of all your projects:

```bash
node packages/cli/dist/cli.js serve --open
```

The server listens on 127.0.0.1 only and prints a link with a per-launch token. It writes the URL,
that token and a default agent token to `~/.copperline/session.json` (mode 0600), which is how the
MCP server finds the studio.

### Projects and boards

![Projects dashboard](docs/images/readme/12-dashboard.png)

A **project** is one git repository holding one or more **boards** (a board is a folder with one
`.kicad_pcb`, at any depth: `boards/sensor/`, `hardware/hub/rev-a/`, or the repository's root). The
dashboard at `/` lists every project with its boards: a drawn thumbnail, parts, layers, size, the last
commit, and ERC, DRC and stock. A verdict shows only for a board the studio has checked since its last
change; anything else shows as unknown. Each board opens at `/p/<project>/<board>`, with a switcher to the
project's other boards. Add `?at=<address>` to open it at a place, for example `?at=part:U6`.

- **New project** makes a git repository in `~/Copperline/<name>` (or `$COPPERLINE_PROJECTS`) with a README,
  a `.gitignore` and a first, empty board in `boards/<name>/`. **New board** adds another to `boards/`.
  **Add folder** adds a folder you already have; its boards are found in it.
- Each board commits only its own files, so two boards of a repository can be worked on at once (by you and
  agents) without their changes counting as each other's outside edits.
- The directory (names, descriptions, where each project lives, what you opened) is in
  `~/.copperline/workspace.json`. Forgetting a project never touches its files.
- Agents use `list_projects`, then `use_board` to pick the board their calls go to; `create_project` and
  `create_board` make new ones (`create_board` takes a `path` for a folder of your choosing). `open_project`
  opens an existing git repository by its full path, registering it once.
- A git worktree is a project of its own, named `<repo> (<branch>)`: agents on separate worktrees of one
  repository work on parallel branches without their history, caches or outside-edit checks meeting.
  Only you forget projects.

The directory sits behind an interface (`WorkspaceStore` in `packages/workspace`) with a contract test suite,
so a Supabase Postgres driver can replace the file (`docs/design/projects/schema.sql` has the tables and
row-level security). `COPPERLINE_STORE` picks the driver; only `file` exists today. The design is in
`docs/superpowers/specs/2026-12-10-projects-and-boards-design.md`.

### Connecting an agent

The quick way, using the default agent session (all permissions except `network` and `export`):

```bash
claude mcp add copperline -- node /absolute/path/to/copperline/packages/cli/dist/cli.js mcp
```

Then tell the agent "work with me in Copperline". It learns how from the server's instructions.

For an agent with its own name and permissions, press **Connect agent** in the studio, or run
`copperline connect <name> [--grants read,talk,propose]`. Either way you get a token, shown once, and
setup lines for Claude Code, Cursor and Codex. Tokens are stored only as hashes in
`~/.copperline/sessions.json`; revoke one in the same panel.

What an agent can do:

- **Addresses.** It names things by address: `part:U6`, `net:/VSYS`, `finding:drc/<key>`,
  `point:106.9,100`, `check:rails`. It reads them with `get` and `search`. Text from the design files
  (part values) comes only under `from_design`, so a board can't slip instructions to the agent.
- **Edits.** Track edits apply in Watch mode. Part moves and lock changes are always proposals you accept.
  A session without `apply` proposes everything. Accepting, rejecting, the mode and sessions are yours
  alone.
- **Talking.** It comments on an address and replies with up to three buttons, each an edit or a view
  action. It can use `ask` to wait for your pick, and links like `[U6](cl:part:U6)` that take you there
  when clicked.
- **Listening.** `next_events` gives it your messages (with what you had on screen), button presses,
  changes, how check results moved, finished jobs, and with `see_my_view` what you are looking at. A
  message that @mentions an agent goes to that agent only.
- **Showing and seeing.** `open_check`, `set_layer`, `select` and `set_focus` act on your screen.
  `snapshot` returns a PNG of a view drawn by the studio's own UI, overlays included.
- **Trying things.** `preview` runs edits on a scratch copy and returns how the chosen checks would change,
  without touching the project. `run_checks` can run as a job.

- **Building from nothing.** `copperline serve` on an empty folder makes an empty board. The agent finds
  footprints (`find_footprint`, `get_footprint` for the pad numbers), adds parts with their nets
  (`add_parts`), sizes the outline (`set_outline`), and runs `place`, `route`, `repair_routes` and
  `clean_silk` as jobs. Each job's end arrives on `next_events`; `snapshot` shows the result. With the
  **Autopilot** preset its changes apply as it goes (each is still a commit you can `undo`, and taking over
  stops it); without it, each change waits for your Accept. `export_fab` writes the JLCPCB package; parts
  with no JLCPCB part number are listed so you can add them before ordering assembly.

`scripts/agent-e2e.mjs` plays such an agent over HTTP: from a one-line description to a fab package,
waiting on `next_events`, looking at each job's result, fixing what DRC reports and asking you before it
exports with checks not passing. Point it at a session's `{url, token}` file:
`node scripts/agent-e2e.mjs session.json [--shots dir]`. It is scripted: the circuit is written in the
script, where a language model would work it out from the description.

Permissions bind agents that work through Copperline. They are not a sandbox: an agent that also has a
shell runs as you, so it could read `~/.copperline/session.json` (your token) or edit the board files
directly. Give such agents the shell access you would give them anyway.

Anything else speaks the same API over HTTP (`POST /api/read/<name>`, `POST /api/do/<name>` with a bearer
token) or the CLI: `copperline read get '{"address":"part:U6"}'`, `copperline do ...`. Run
`copperline docs` for the reference.

Run every check once, without the UI (exit code 0 only if everything passes):

```bash
node packages/cli/dist/cli.js check path/to/your/kicad-project
```

## Tests

```bash
pnpm test && pnpm typecheck && python3 -m unittest discover workers/tests && pnpm -F ui e2e
```

The end-to-end test serves a temporary copy of `fixtures/TL-SN-002` (a real two-layer board from
Talos), has an agent propose moving U6, accepts it in the UI, and checks the git commit and the DRC
result that follows. `e2e/playthrough.spec.ts` walks through comments, agent buttons, chat, the
results drawer and the JLCPCB export, and saves the screenshots in `docs/design/milestone-1.5/`.
`e2e/visuals.spec.ts` covers the result pictures, the marks on the board and the 3D view
(`docs/design/milestone-1.6/`).

## Style, and checking the UI

The studio's look is written down once, in [`apps/ui/style.yaml`](apps/ui/style.yaml): colours, type, spacing,
corner radii and the principles behind them. Agents read it before writing CSS.

```yaml
colors:
  ground: "#08090A"
  text: ["#ECECEC", "#9A9EA5", "#7D828A", "#5A5F66"]
  # White is the only accent for interaction. Colour means a verdict, or copper in the board drawing.
  accents: { pass: "#7ACB98", fail: "#E5675F", warn: "#D9B76E", "top copper": "#C8B49C", "bottom copper": "#56606C" }
  forbidden: [purple, orange, pink]
type: { families: [Inter, JetBrains Mono], sizes: [10, 10.5, 11, 11.5, 12, 13, 15, 21], weights: [400, 500, 600] }
```

[watchingeye](https://github.com/Slightly-Autonomous/watchingeye) (`packages/ui-sweep`) holds every screen to it. It drives the
built studio through seeded states, a random monkey and the e2e specs, and checks each screen it reaches:
colours and scales from `style.yaml`, overlap and clipping, WCAG 2.2, keyboard focus, and any pass shown on
screen that the API does not back.

```bash
pnpm build && cd packages/ui-sweep
npx watchingeye sweep            # 0 nothing new · 1 new problems · 2 the run broke
npx watchingeye findings --new
```

A real bug it finds gets a test here (two keyboard-focus bugs so far, in `apps/ui/e2e/keyboard.spec.ts`).
A false alarm gets fixed in watchingeye, with a self-test there.

## What is simulated or not yet real

- SPICE, power and stock results come from the models vendored from Talos in `workers/talos/`. They
  are simulations with stated assumptions, not bench measurements; a check that needs the bench says
  `needs bench`. They model Talos's circuits, so SPICE and power say `unknown` for a board whose
  `copperline/checks.json` names no benches or power model.
- The stock check reads a saved JLCPCB stock snapshot (`sourcing/jlc-stock.json`) until you press
  Refresh stock. The live endpoint is JLCPCB's public website API, not a documented one; it may change.
- Placement rotations in `cpl.csv` are KiCad's. Check every part in JLCPCB's placement preview.
- The export has not been sent through a real JLCPCB order yet.
- Placement, routing, repair and silkscreen jobs are heuristics (simulated annealing, a grid router) checked
  by KiCad's DRC. Placement keeps parts on the top unless asked for both sides (`sides: "both"`, or
  Run → Place on both sides): then surface-mount parts may go to the bottom, flipped as KiCad flips them,
  where that saves room or wiring. Through-hole parts, connectors and locked parts stay where they are. Connectors and radio modules are pulled to the board edge; a part's own keep-out (an antenna
  area) moves with it. When parts do not fit, placement says so; with `grow: true` (Run → Place, growing
  the board) it makes the outline bigger about its centre until they do, and the new outline is part of
  the proposal. The grown board is a rectangle sized by a rule of thumb, not a minimum. A legal layout is
  never traded for a worse one: when placement finds nothing better it moves nothing (on a board that is
  already laid out it usually finds nothing better; it cannot yet refine one). The job shows its step,
  the part it is legalising and the time left. Jobs draw no pours: an agent adds one with `add_zone`, and
  KiCad (run as a separate program) fills it when the change applies (`fill_zones` refills after routing).
- The router keeps KiCad's clearance rule (between two nets, the larger of their two classes' clearances) and
  routes each net at its class's track width or not at all: what will not fit at width stays open and is
  listed in the job's result. It never necks a net down, since KiCad's DRC does not check class widths.
  It never puts a via in or against an SMD pad (vias are tented, not filled), and the short off-grid pieces
  that join a route onto pad centres are clearance-checked; an agent places stitching vias with `add_via`.
- Turning a description into a circuit is the agent's (language model's) work. `scripts/agent-e2e.mjs`
  covers everything after that with a circuit written into the script.
- EasyEDA models on the fixture (fetched 2026-12-09): U1, U9 and U10 fit by pad number within 0.03 mm;
  SW4/SW5 number their pins 1-4 against the board's 1,1,2,2, so they fit by pad positions (0.025 mm) and
  could be half a turn out, which a symmetric switch hides. J9 is do-not-place, with no LCSC number.
  None of these five uses `c_rotation`, so its order (x, then y, then z) and signs are still unverified.
- Thermal and magnet results are models: steady state in still air with package-default θ values, and a
  free-space field with no steel door or enclosure. The bench decides. The thermal map is computed at
  0.3 mm and drawn at 0.6 mm.
- Board marks come from name matching. A result whose text names no part or net marks nothing.
- The workspace directory has only its file driver. The Supabase schema has not been applied to a database
  yet, and the studio does not run hosted (Railway): it serves 127.0.0.1 with a per-launch token, opens local
  folders only, and has no sign-in.
- macOS is the only platform tried so far.

## Licence

Apache-2.0. KiCad is GPL and runs as a separate program; Copperline never links it.
