# session-dashboard

A Claude Code mod that turns the terminal into a small dashboard while you keep chatting as usual.

- **Dashboard pane** (docked beside the transcript in fullscreen, or above the prompt): the signed-in account (name, sign-in kind, email, plan such as Claude Max 5x), how much of the five-hour and seven-day usage limits, of the weekly limit of one model (such as Fable) and of the context window is used, as coloured bars two to a row with the time until each resets, the project's git branch and how many files changed by kind (modified, added, deleted, renamed, untracked, conflict), refreshed every few seconds and after each edit, plus a live list of the current turn's tool calls (a new prompt empties it) with status (running, ok, error, denied), duration and a short detail such as the command or file path.
- **Band above the prompt**: how much of the five-hour limit and of the context window is used, an estimated session cost (an estimate, not the bill), the number of tool calls in the current turn, and the git branch.
- The pane is four titled sections, each opened by a rule with its summary at the right edge: `USAGE`, `FLOW`, `INFO`, `TOOLS`.
- **Flow** (second, under the meters and above the info section): a fixed diagram of the harness's lifecycle for the current turn. Circles are stages: `prompt`, `context`, `model` (followed by the name of the model the session runs, in yellow so it stands out) with its phases (`think`, `write`, `tool use`), `permit` (the permission gate), `auto` (auto mode's classifier), `tool`, `agent`, `compact`, `done` (the turn's end). Diamonds are the classic hook points the harness raises along the way: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubStart`/`SubStop` (SubagentStart/SubagentStop), `PreCompact`, `Stop`. The diagram never changes size: only the marks change, in three colours with one meaning each: dim `○`/`◇` not reached, a filled cyan block for the one stage in progress (the section's rule names it too, such as `turn 4 · tool running`), green `✓`/`◆` done or fired, red `✗` failed; and the counts on the stages (`×3`) change; one trunk joins every stage, and each link takes the colour of the stage it leads to, and the end node says how the turn ended and how long it took.
- **Info** (third, right under the flow): the section's rule carries the current folder (`~/…`, a long path keeps its end). Under it, one row for git: the branch with how far it is ahead or behind, then the changed files counted by kind, each led by its mark (`⎇` the branch, `±` modified, `+` added, `−` deleted, `→` renamed, `?` untracked, `!` conflict), such as `⎇  main ↑2 · ±  1 modified · ?  1 untracked`, or `✓ clean`. Then one row counting what the session has loaded: connected MCP servers, skills, settings hooks in force (user, project, local and policy settings merged), custom agent types the Agent tool offers (built-in ones are not counted) and the MCP servers' tools, such as `8 mcp · 42 skills · 3 hooks · 2 agents · 64 tools`. A fact that does not fit the pane is left out. Git is refreshed every few seconds and after each edit, the counts on every prompt and once a minute.
- Every percentage shown is what is **used**. The time in brackets is how long until that limit resets (`2h30m`); one marked `*` comes from the login's cached figures: the five-hour and seven-day limits before the session's first live reading, a model's own weekly limit always. A pane too narrow for both the notes and the bars keeps the bars.
- **`/dash`** reopens the pane after it was closed, at any terminal width.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install session-dashboard --marketplace hoangcuongvnit/session-dashboard
```

Answer `y` to add the marketplace, then pick a scope (the user scope makes it load in every session).

From a shell:

```
claude plugin install session-dashboard --marketplace hoangcuongvnit/session-dashboard
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `hoangcuongvnit/session-dashboard`, then Add plugin.

## Develop

```
claude plugin validate .
claude plugin test .
```
