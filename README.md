# Agent Pilot

**Agent Pilot** is an Antigravity Desktop plugin that turns local coding CLIs (**`pi`**, **`claude`**, **`codex`**, **`agy-cli`**) and the native Antigravity **`agy`** subagent into observable, structured workers — letting you route every workflow stage to a different engine with Git worktree isolation, a desktop console, a Stage 0 Contract Gate, and a Two-Key Evidence Gate.

## Supported Engines

| Engine | Kind | Dispatch | Stage controls |
| --- | --- | --- | --- |
| `pi` | CLI | `pilot_dispatch(engine: "pi")` | Model (auto-discovered via `pi --list-models`) + thinking level (`off` … `max`) |
| `claude` | CLI | `pilot_dispatch(engine: "claude")` | Model text/preset (`sonnet`, `opus`, `haiku`) + effort (`low` … `max`) |
| `codex` | CLI | `pilot_dispatch(engine: "codex")` | Model text/preset (`gpt-5-codex`, `o3`, `o4-mini`, `gpt-4.1`) + reasoning effort (`low` … `xhigh`) |
| `agy-cli` | CLI | `pilot_dispatch(engine: "agy-cli")` | Model discovery via `agy models` (12-model fallback) + effort (`off` … `max`) |
| `agy` | Host | `pilot_dispatch(engine: "agy")` → `invoke_subagent` → `pilot_update_task` | Subagent tier `auto` / `inherit` / `pro` / `flash` / `flash_lite` |

Missing or uninstalled CLIs are reported by `pilot_list_engines` and fail gracefully instead of crashing the server.

## Key Features

- **Per-stage engine routing**: Route `plan`, `plan_review`, `tiers.small`, `tiers.large`, `tiers.research`, `review.pmqa`, and `review.security` independently ([Configuration](./docs/configuration.md)).
- **1 Task = 1 Card + Stage 0 Contract Gate**: Track planning, independent Plan Review, user approval, `taskKind`-driven execution discipline (incl. `perf`), `evidenceRequirement` checks, and reviews on a single task card ([Workflow & Gates](./docs/workflow.md#stage-0-contract-gate)).
- **Project & Git worktree isolation**: Physically isolate tasks per Git repository and run write-capable tasks on dedicated `agent-pilot/<taskId>` worktrees ([Architecture & Storage](./docs/architecture.md#project-isolation--storage)).
- **Two-Key Evidence Gate (`PMQA` + `Security`)**: Enforce independent per-role review gates (`PASS | FAIL | N/A`), behavioral-evidence & minimalism checks, `securitySurface` triggers, and circuit breakers before merge ([Two-Key Evidence Gate](./docs/workflow.md#two-key-evidence-gate)).
- **Cross-Engine Compare (Bake-Off)**: Fan out 2–4 isolated worktree candidates across engines/models with a shared contract and evaluation rubric, record judge notes, graft improvements, and promote one winner through `Commit -> PMQA -> Security -> Merge` ([Cross-Engine Compare](./docs/mcp-tools.md#cross-engine-compare-bake-off)).
- **Interactive Desktop Console**: Monitor timelines, diffs, plans, Cross-Engine Compare bake-offs, split `PMQA | Security` reviews, and stage routing from Antigravity's side pane or sidebar ([Desktop Console](./docs/architecture.md#desktop-console)).
- **Bundled Workflow Skills**: Ships `agent-pilot`, `agent-pilot-plan`, `agent-pilot-pmqa`, and `agent-pilot-security` skills with full rubrics and prompts ([Plugin Bundle](./docs/configuration.md#plugin-bundle--mcp-registration)).

## Workflow at a Glance

```text
Contract Gate (Stage 0) ──▶ Worktree Dispatch ──▶ Commit ──▶ Two-Key Evidence Gate (PMQA + Security) ──▶ Merge
```

Complex (`large`) or policy-`required` tasks go through `pilot_plan` → `pilot_record_plan_review` → `pilot_approve_plan` before `pilot_dispatch` freezes `plan.md` onto an isolated worktree; generated `brief.md` embeds `taskKind`-specific execution discipline (`feature` | `bug` | `refactor` | `perf` | `chore` | `research`) and optional `evidenceRequirement`, and `pilot_commit` snapshots changes for independent `PMQA` and `Security` reviews before `pilot_merge` integrates and cleans up. See [Workflow & Engineering Gates](./docs/workflow.md).

## Prerequisites

- macOS or Linux, [Node.js](https://nodejs.org/) >= 22, and [pnpm](https://pnpm.io/)
- Antigravity Desktop (provides the native `agy` engine)
- At least one CLI worker (optional if using `agy` only): [`pi`](https://github.com/earendil-works/pi), `claude` (Claude Code), `codex` (OpenAI Codex), or `agy` (Antigravity CLI, `agy-cli`)

## Installation & Deployment

```bash
pnpm install
pnpm run deploy
```

This builds `dist/server.mjs` and `dist/console.html` and installs the plugin bundle (registered as MCP server `pilot`) into `~/.gemini/config/plugins/agent-pilot/`, where Antigravity discovers it automatically without a restart. Open **Agent Pilot** from the side pane `+` menu or left sidebar, then ask Antigravity to plan and dispatch tasks. See [Plugin Bundle & MCP Registration](./docs/configuration.md#plugin-bundle--mcp-registration).

## Configuration

Stage routing lives in `${PLUGIN_DATA}/config.json` with optional per-repo overrides in `<repoRoot>/.agent-pilot.json`, editable via the Console **Config** tab or `pilot_config_set`. Full schema, autonomous tier selection, AGY compliance rules, and environment variables are documented in [Configuration & Deployment](./docs/configuration.md).

## Documentation

| Guide | Covers |
| --- | --- |
| [Workflow & Engineering Gates](./docs/workflow.md) | `1 Task = 1 Card`, Stage 0 Contract Gate, `taskKind` discipline, Git worktree lifecycle, Two-Key Evidence Gate (`PMQA` + `Security`) |
| [Configuration & Deployment](./docs/configuration.md) | `config.json` schema, tier selection, AGY rules, env vars, plugin bundle layout & skills |
| [MCP Tools Reference](./docs/mcp-tools.md) | Project-scoping rules and all 24 `pilot_*` MCP tools |
| [Architecture, Storage & Console](./docs/architecture.md) | Process orchestration, `<dataDir>` isolation & migration, task lifecycle, Desktop Console UI |

## Development

```bash
pnpm run typecheck   # Type-check server, tests, and UI (with strict indexed access)
pnpm run lint        # Run type-aware ESLint + React hooks + shell-safety rules
pnpm run guardrails  # Verify module DAG, no escape hatches, test integrity, and UI design tokens
pnpm run design:lint # Validate DESIGN.md specification compliance
pnpm run build       # Build dist/server.mjs and dist/console.html
pnpm test            # Run unit, git integration, adapter, and MCP stdio smoke tests
pnpm run test:e2e    # Run multi-CLI lifecycle E2E and Playwright Console UI E2E
pnpm run check       # Run the full verification pipeline end-to-end
pnpm run deploy      # Build and install to ~/.gemini/config/plugins/agent-pilot
```

## Disclaimer & License

Released under the [MIT License](./LICENSE).

Agent Pilot is an independent third-party community plugin and is not affiliated with Google, Antigravity, Anthropic, OpenAI, or the `pi` project. Users are responsible for complying with the terms of service of their configured model providers. Its engineering gates (baseline freezing, worktree isolation, review whitelists, and circuit breakers) are inspired by Kander's workflow patterns, and its `taskKind`-driven execution discipline, minimalism checks, and behavioral-evidence standards draw inspiration from `pstack`.
