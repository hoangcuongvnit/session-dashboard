# session-dashboard

A multi-tool session dashboard plugin for **Google Antigravity** (App & CLI) and **Claude Code** that displays live quota usage, context window fill, workspace/model info, and git branch status while you work.

## What it shows

On **Google Antigravity**, a streamlined, lightweight layout focused on **USAGE** and **INFO / Branch** (no Flow diagram or tool call noise):

- **USAGE**: coloured `% used` meters laid out two to a row with time-until-reset countdowns (`2h30m`, `6d16h`, `*` cached, `reset` once elapsed) for 5-hour & 7-day quota limits (Gemini and Claude/GPT groups) plus context window `ctx` (`tokens/window`).
- **INFO & Branch**: current folder on the rule (`~/…`, tail-preserving on narrow panes), git branch (`⎇` branch, `↑`/`↓` sync, `±` modified, `+` added, `−` deleted, `→` renamed, `?` untracked, `!` conflict, or `✓ clean`), active model, plan badge, and signed-in account.

On **Claude Code**, a single quiet row always visible just above the prompt box (no side pane):

```text
5h 24%  7d 13%  ctx 34%  │  ~$0.42 · 3 tool
```

- `5h` / `7d`: % of the 5-hour and 7-day limits used (green < 50%, yellow < 80%, red above), falling back to Claude Code's cached figures before the first response and to `0%` once a window has reset.
- `ctx`: % of the context window filled.
- `~$…`: the session's estimated cost; `N tool`: tool calls in the current turn.

---

## Antigravity (App & CLI)

Zero external runtime dependencies — runs directly with Node.js (including Antigravity's bundled Node runtime).

### Components bundled

- **`.antigravity-plugin/plugin.json`**: Antigravity plugin manifest (coexists with `.claude-plugin/`).
- **`hooks.json`**: Disabled by default so Antigravity avoids spawning per-tool hook subprocesses.
- **`mcp_config.json` + `scripts/mcp-server.mjs` + `scripts/dashboard-ui.html`**: MCP server & **MCP App** (`ui://session-dashboard/dashboard.html`) with Antigravity `aux_pane` (Side Panel) and `global` (Full Page) entrypoints plus plain-text fallback for CLI/IDE.
- **`skills/dash/SKILL.md`**: `/dash` slash command to open the Side Panel in Antigravity App or print a formatted snapshot in Antigravity CLI.
- **`scripts/statusline.mjs`**: Adaptive Antigravity CLI `statusLine` script (`auto`, `dashboard`, `compact`, `band`, or `full` modes). In `auto` mode, renders a compact 4-line 2-column split dashboard (`USAGE` │ `INFO` + Branch) inside `agy`, degrades cleanly on medium/narrow terminals, and automatically slims down to a 1-line `band` whenever a docked side pane is open. Skips Flow, Tools, transcript parsing, session scans, and customization directory scans for sub-millisecond rendering.
- **`scripts/watch.mjs`**: Event-driven (`fs.watch`), zero-flicker live ANSI companion pane with session switching (`s`), layout switching (`l`), and watcher heartbeat registration.
- **`scripts/agy-dash.mjs` + `scripts/dock.mjs`**: One-command side-by-side launcher (`agy` on the left, 54-column live Dashboard docked on the right).

### Install for Antigravity

From a local clone:

```bash
agy plugin validate .
agy plugin install .
agy plugin list
```

Or directly from GitHub:

```bash
agy plugin install https://github.com/hoangcuongvnit/session-dashboard
```

### Use in Antigravity App

- Type `/dash` in chat, or open **Overview > Plugins > Session Dashboard**, the side panel **`+`** menu, or **Plugins** in the left sidebar (full-page view).
- The panel refreshes automatically every 2 seconds and adapts to Light/Dark themes.

### Use in Antigravity CLI (`agy`)

1. **Always-visible, auto-updating Claude-style CLI UI (Recommended)**:

   ```bash
   # Enable adaptive 2-column live statusLine + install the `agy-dash` split-screen launcher
   node ~/.gemini/config/plugins/session-dashboard/scripts/setup-cli.mjs --apply --mode auto --install-bin
   ```

   - **Plain `agy`**: automatically displays a compact **4-line 2-column dashboard** (`USAGE` │ `INFO` + Branch) right inside the TUI, refreshing in real time on every state change (and degrading cleanly to 2-line / 1-line on narrower terminals).
   - **Side-by-side split screen (`agy-dash`)**: launches `agy` on the left with a **54-column docked realtime Dashboard** on the right (identical to Claude CLI UI), while the bottom `statusLine` automatically collapses to Claude's quiet 1-line `band`.
   - **Inside `tmux`**: starting `agy` automatically docks the live Dashboard pane on the right (press `q` in the pane to dismiss; run `/dash` to reopen; set `SESSION_DASHBOARD_NO_DOCK=1` to disable auto-dock).

2. **Choose a fixed `statusLine` mode** (`auto`, `dashboard`, `compact`, `band`, or `full`):

   ```bash
   # Preview config snippet (does not edit settings.json)
   node ~/.gemini/config/plugins/session-dashboard/scripts/setup-cli.mjs --print --mode auto

   # Apply to ~/.gemini/antigravity-cli/settings.json
   node ~/.gemini/config/plugins/session-dashboard/scripts/setup-cli.mjs --apply --mode dashboard
   ```

   Or set it interactively inside `agy`:

   ```text
   /statusline node ~/.gemini/config/plugins/session-dashboard/scripts/statusline.mjs --mode auto
   ```

3. **Standalone live terminal pane** (for an existing tmux or split terminal):

   ```bash
   node ~/.gemini/config/plugins/session-dashboard/scripts/watch.mjs
   ```

   Keys inside the watcher: `r` refresh now, `s` switch conversation, `l` toggle layout (`auto`/`pane`/`split`), `q` quit.

4. **On-demand snapshot**: run `/dash` inside `agy` (also reopens the docked pane when inside `tmux`).

### Develop & Test (Antigravity)

```bash
agy plugin validate .
node --test scripts/dashboard.test.mjs
```

---

## Claude Code

### Install

At the prompt of a Claude Code terminal session:

```text
/plugin install session-dashboard --marketplace hoangcuongvnit/session-dashboard
```

Answer `y` to add the marketplace, then pick a scope (the user scope makes it load in every session).

From a shell:

```bash
claude plugin install session-dashboard --marketplace hoangcuongvnit/session-dashboard
```

In the desktop app, where `/plugin` does not run: click `+` next to the prompt box, then **Plugins**, **Add marketplace** with `hoangcuongvnit/session-dashboard`, then **Add plugin**.

### Develop & Test (Claude Code)

```bash
claude plugin validate .
claude plugin test .
```
