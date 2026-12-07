# Pi Pilot

**Pi Pilot** is an Antigravity Desktop plugin that turns your local `pi` CLI into an observable, structured coding sub-agent with optional Git worktree isolation, an interactive MCP App desktop console, and a lightweight independent review gate.

## Features

- **Process-level `pi --mode json` orchestration**: Spawns `pi` via `argv` arrays (no shell interpolation), isolates extensions/context by default (`--no-extensions --no-mcp --no-context-files`, or `PI_KANDER_RULES=0` when preserving repo context), and verifies true completion (`stopReason === "stop"` and `agent_settled.aborted === false`) rather than trusting exit code `0` alone.
- **Hybrid Git isolation**: Run single tasks directly in the project directory (`worktree: false`) or spin up isolated `pi-pilot/<taskId>` branches and external worktrees (`worktree: true`) for parallel or high-risk edits, with active-task overlap warnings and frozen `baseCommit` diffs.
- **Interactive Desktop Console (MCP App)**: Opens in both Antigravity's side pane (`aux_pane`) and left sidebar (`global`) with live auto-refresh, `Timeline / Diff / Brief / Review` tabs, clickable changed files (`toggle-aux-pane`), stop/resume controls (including tier escalation), worktree cleanup, one-click `Send to Chat`, and a **Config** settings view.
- **Tiered Model & Orchestration Config**: Map `small`, `large`, `research`, and advisory `review.pmqa` / `review.security` tiers to local `pi` models and thinking levels via the **Config** UI view, `pi_config_set`, or per-project `.pi-pilot.json` overlays.
- **Lightweight Evidence Gate & Workflow Skill**: Includes an English `SKILL.md` guiding planning, self-checks, forbidden-file checks, review trigger whitelists, independent `PMQA` / `Security` rounds (`pi_record_review`), incremental re-reviews, and a 2–3 round circuit breaker.

## Prerequisites

- macOS or Linux
- [Node.js](https://nodejs.org/) >= 22
- [pnpm](https://pnpm.io/)
- Local [`pi` CLI](https://github.com/earendil-works/pi) installed and configured (`pi --list-models` returns at least one available model)
- Antigravity Desktop

## Installation & Deployment

```bash
pnpm install
pnpm run deploy
```

`pnpm run deploy` builds the self-contained MCP server (`dist/server.mjs`) and single-file console UI (`dist/console.html`), then installs the plugin bundle into `~/.gemini/config/plugins/pi-pilot/`. Antigravity discovers it automatically without a restart.

Once installed:
- Open **Pi Pilot** from the side pane `+` menu or the left sidebar.
- Ask Antigravity to plan and dispatch scoped coding or research tasks to `pi`.

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `pi_list_models` | Inspect local `pi` version and available `provider/model` IDs |
| `pi_dispatch` | Freeze baseline, render structured brief, and spawn a `pi` worker |
| `pi_resume` | Resume an existing task in-place via its saved `pi` session |
| `pi_status` | List all tasks or inspect one task's timeline and stderr tail |
| `pi_wait` | Block until asynchronous workers settle or timeout elapses |
| `pi_stop` | Stop a running `pi` worker cleanly (`SIGTERM` -> `SIGKILL` fallback) |
| `pi_diff` | Compute changes since `baseCommit`, check forbidden files, and evaluate review whitelist |
| `pi_record_review` | Record `PMQA` / `Security` review verdicts and track the circuit breaker |
| `pi_cleanup` | Remove an isolated Git worktree (and optionally its branch) |
| `pi_config_get` | Inspect effective tiered model configuration and available `pi` models |
| `pi_config_set` | Update and persist global model tiers, thinking levels, and defaults |
| `pi_console` | Open the interactive Pi Pilot desktop console (with **Config** settings view) |

## Model Configuration

Pi Pilot supports orchestrator-style model tiers persisted globally in `${PLUGIN_DATA}/config.json` and optionally overridden per repository in `<repoRoot>/.pi-pilot.json`:

1. **Tiers**: `small` (fast routine work), `large` (complex tasks & rework escalation), `research` (read-only exploration), plus advisory `review.pmqa` and `review.security` entries.
2. **Precedence**: `explicit model` > `project .pi-pilot.json` > `global config.json` > `PI_PILOT_DEFAULT_MODEL` > first model from `pi --list-models`.
3. **Editing**: Click **Config** in the Pi Pilot desktop console top bar or call `pi_config_set`.

## Environment Variables

| Variable | Description |
| --- | --- |
| `PI_BIN` | Override path to the `pi` binary (defaults to `/opt/homebrew/bin/pi`, `/usr/local/bin/pi`, or `PATH`) |
| `PI_PILOT_DEFAULT_MODEL` | Default `provider/model` used when `pi_dispatch` omits `model` (defaults to the first entry from `pi --list-models`) |
| `PI_PILOT_UI_HTML` | Override path to `console.html` for fast UI development without rebuilding the server |

## Development

```bash
pnpm run typecheck   # Type-check server, tests, and UI
pnpm run build       # Build dist/server.mjs and dist/console.html
pnpm test            # Run unit, git integration, and MCP stdio smoke tests
pnpm run deploy      # Build and install to ~/.gemini/config/plugins/pi-pilot
```

## Disclaimer & License

Released under the [MIT License](./LICENSE).

Pi Pilot is an independent third-party community plugin and is not affiliated with Google, Antigravity, or the `pi` project. Users are responsible for complying with the terms of service of their configured model providers. Its engineering gates (baseline freezing, worktree isolation, review whitelists, and circuit breakers) are inspired by Kander's workflow patterns.
