---
name: dash
description: >-
  Open or display the live Session Dashboard showing account quota limits
  (5h/7d), context window usage, workspace/model info, and git branch status.
  Use when the user invokes /dash or asks to view the session dashboard or
  configure the CLI status line.
---

# Session Dashboard (`/dash`)

## Open or Render the Dashboard

1. Call the `session_dashboard` MCP tool on the `session-dashboard_dashboard`
   server with `{ "refreshQuota": true }` (and pass the current workspace path
   as `cwd` if known):
   - **Antigravity App**: Calling `session_dashboard` opens or updates the live
     interactive **Session Dashboard** tab in the Side Panel (`aux_pane`), where
     it refreshes automatically every 2 seconds. Confirm briefly that the pane
     is open.
   - **Antigravity CLI / IDE**: If running inside `tmux`, calling
     `session_dashboard` also reopens the live docked right-hand pane if it was
     closed. Present the plain-text dashboard returned by `session_dashboard`
     inside a fenced code block so its alignment and bars stay intact.

## Live Claude-Style CLI UI (Always-Visible & Realtime)

If the user is on **Antigravity CLI (`agy`)** and wants an always-visible,
auto-updating, multi-column dashboard like Claude CLI UI:

- **One-command setup** (enables adaptive `statusLine` + installs `agy-dash`
  split-screen launcher into `~/.local/bin`):
  ```bash
  node ~/.gemini/config/plugins/session-dashboard/scripts/setup-cli.mjs --apply --mode auto --install-bin
  ```
  - In `--mode auto`, plain `agy` renders a **compact 2-column split dashboard**
    (`USAGE` on the left, `INFO` + `Branch` on the right, ~4 lines) right below
    the prompt and automatically shrinks to a 1-line status band whenever the
    right-hand docked pane is open.
  - Other modes: `dashboard`, `compact` (2 lines), `band` (1 line), `full`.
- **True side-by-side split screen** (`agy` on left + 54-col docked realtime
  dashboard pane on right, matching Claude CLI UI):
  ```bash
  agy-dash
  # or without installing the shim:
  node ~/.gemini/config/plugins/session-dashboard/scripts/agy-dash.mjs
  ```
- **Standalone live terminal pane** (for an existing tmux or terminal split):
  ```bash
  node ~/.gemini/config/plugins/session-dashboard/scripts/watch.mjs
  ```
