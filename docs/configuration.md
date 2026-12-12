[← Back to README](../README.md)

# Configuration & Deployment

## Configuration Files & Schema

Stage routing is persisted globally in `${PLUGIN_DATA}/config.json` and optionally overridden per repository in `<repoRoot>/.agent-pilot.json` (legacy `.pi-pilot.json` files are still read as a fallback overlay).

```json
{
  "plan": {
    "engine": "agy",
    "agyModel": "pro",
    "policy": "auto",
    "requireApproval": true,
    "requirePlanReview": true,
    "maxPlanReviewRounds": 3,
    "reviewEngine": "codex",
    "reviewModel": "gpt-5-codex",
    "reviewThinking": "high"
  },
  "tiers": {
    "small":    { "engine": "claude", "model": "sonnet", "thinking": "low" },
    "large":    { "engine": "codex", "model": "gpt-5-codex", "thinking": "high" },
    "research": { "engine": "pi", "model": "provider/research-model" }
  },
  "review": {
    "pmqa":     { "engine": "agy", "agyModel": "inherit", "policy": "required", "requiredForCompletion": true, "maxRounds": 3 },
    "security": { "engine": "codex", "model": "gpt-5-codex", "thinking": "high", "policy": "auto", "requiredForCompletion": true, "maxRounds": 3 }
  },
  "defaults": { "worktree": true, "isolateContext": true }
}
```

## Stage Routing & Options

1. **Stages**: `plan` (planning + Plan Gate policy/reviewer routing), `tiers.small` (fast routine work), `tiers.large` (complex tasks & rework escalation), `tiers.research` (read-only exploration), `review.pmqa` and `review.security` (independent review).
2. **Plan Gate (`plan.*`)**: `policy` (`"auto"` | `"required"` | `"skip"`, default `"auto"`), `requirePlanReview` (default `true`), `requireApproval` (default `true`), `maxPlanReviewRounds` (`1`–`5`, default `3`), and optional dedicated Plan Reviewer (`reviewEngine`, `reviewModel`, `reviewThinking`, `reviewAgyModel` — falls back to `review.pmqa` when omitted). Project overlays may tighten `policy`, `requirePlanReview`, or `requireApproval`, but never weaken them.
3. **Autonomous Tier Selection**: There is no global `defaultTier` setting — `pilot_dispatch` requires an explicit `tier` (`small` | `large` | `research`) chosen autonomously by the controller (or derived from an approved plan's `recommendedTier`), with optional `tierReason` provenance surfaced in `brief.md`, task summaries, and the console. For write-capable tasks, the controller evaluates 5 Kander-inspired dimensions — **Scope**, **Contract**, **State**, **Security**, and **Uncertainty** — choosing `large` if any applies or when uncertain, `small` only when all five are bounded and low-risk, and `research` for standalone `read_only` tasks. Legacy `config.json` / `.agent-pilot.json` files that still contain `"defaultTier"` parse cleanly and drop the key when re-saved.
4. **Per-stage fields**: `engine` (`pi` | `claude` | `codex` | `agy-cli` | `agy`), plus `model` and `thinking` for CLI engines, or `agyModel` (`auto` | `inherit` | `pro` | `flash` | `flash_lite`) for `agy` (`plan` defaults to `"pro"`; all other `agy` stages default to `"inherit"`). Review stages additionally accept `policy` (`auto` | `required` | `skip`), defaulting to `required` for `pmqa` and `auto` for `security`, `requiredForCompletion` (default `true`), and `maxRounds` (`1`–`5`, default `3`, independent per-role failed-round circuit-breaker limit). Setting `requiredForCompletion: false` makes that role **advisory**: it is still evaluated and reported, but it does not block `reviewGate.closed` or `pilot_cleanup`. At least one role must remain required — `pilot_config_set` / `app_save_config` reject a config where both are `false`. Legacy `defaults.maxReviewRounds` is still honored as a fallback for both roles when per-role `maxRounds` is omitted.
5. **Precedence**: `explicit model` > `project .agent-pilot.json` > `global config.json` > `AGENT_PILOT_DEFAULT_MODEL` > adapter auto model (first `pi --list-models` entry, or the CLI default for `claude` / `codex` / `agy-cli`).
6. **Editing**: Click **Config** in the Agent Pilot console — the detected-engine strip shows what is installed, and each stage row renders engine-specific controls — or call `pilot_config_set`.
7. **Mandatory worktree**: `defaults.worktree` is always `true` in-memory; legacy `config.json` / `.agent-pilot.json` files with `worktree: false` are upgraded silently, and `pilot_config_set` / `app_save_config` reject an explicit `defaults.worktree: false`.
8. **`agy-cli` notes**:
   - **Tool profiles (`code`, `read_only`, `custom`)**: `code` passes `--dangerously-skip-permissions`. `read_only` passes `--sandbox` and `--settings` deny rules (`write_file(*)`, `command(*)`, `mcp(*)`, `read_url(*)`, `execute_url(*)`, `toolPermission: "request-review"`, `allowNonWorkspaceAccess: false`); note that `agy` v1.5.28 built-in tools without `RequiredPermissions()` (`search_web`, `invoke_subagent`, `define_subagent`, `schedule`, `generate_image`, `notebook_execution`) are not blocked by `permissions.deny`. `toolProfile="custom"` is rejected (fail-closed because `agy` has no per-tool allowlist flag — use `code` or `read_only`, or run with `pi`/`claude`).
   - **Context isolation**: When `defaults.isolateContext` (or per-run `isolateContext`) is `true`, `agy-cli` passes `--disable-slash-commands` to prevent slash-command/skill expansion; however, `agy` v1.5.28 still loads repository rules (`GEMINI.md`/`AGENTS.md`) and user `hooks.json`/`mcp_config.json`. Prefer `claude` or `pi` when strict allowlisted audits or context isolation on untrusted repositories are required.
   - **Model effort-suffix vs `--effort` conflict**: Several `agy-cli` model IDs (such as `gemini-4-neon-high` or `claude-opus-5-5-medium`) already embed an effort tier suffix. When using an effort-suffixed model ID, omit `thinking` (or leave effort at `Default`) unless overriding deliberately, to avoid passing a conflicting `--effort` flag alongside `--model`.

## AGY Compliance

- `plan` defaults `agyModel` to `"pro"`; keep all other `agy` stages at `"inherit"` unless the user explicitly configured `auto`, `pro`, `flash`, or `flash_lite`.
- Always pass the configured model to `invoke_subagent`. Fixed tiers (`inherit` / `pro` / `flash` / `flash_lite`) are passed verbatim, never upgraded or downgraded.
- `auto` does controller-side complexity routing into `flash_lite` / `flash` / `pro` / `inherit` (resolving to `"pro"` for complex planning) and is never passed literally to `invoke_subagent`; the resolved tier is recorded as `auto-><chosen>` (e.g. `auto->pro`) for audit provenance.
- Never silently switch models on quota/availability errors — ask the user first.

## Environment Variables

| Variable | Description |
| --- | --- |
| `PI_BIN` | Override path to the `pi` binary (defaults to `/opt/homebrew/bin/pi`, `/usr/local/bin/pi`, or `PATH`) |
| `CLAUDE_BIN` | Override path to the `claude` binary |
| `CODEX_BIN` | Override path to the `codex` binary |
| `AGY_CLI_BIN` | Override path to the `agy` CLI binary (defaults to `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, or `PATH`) |
| `AGENT_PILOT_DEFAULT_MODEL` | Default model used when a stage has no configured model (`PI_PILOT_DEFAULT_MODEL` is still honored for `pi`) |
| `AGENT_PILOT_UI_HTML` | Override path to `console.html` for fast UI development (`PI_PILOT_UI_HTML` is still honored) |
| `PLUGIN_DATA` | Data directory injected into `--data_dir=` by Antigravity (tasks, sessions, logs, `config.json`) |

## Plugin Bundle & MCP Registration

`pnpm run deploy` builds the self-contained MCP server (`dist/server.mjs`) and single-file console UI (`dist/console.html`), then installs the plugin bundle into `~/.gemini/config/plugins/agent-pilot/`:

```
~/.gemini/config/plugins/agent-pilot/
├── plugin.json
├── mcp_config.json
├── assets/logo.svg
├── skills/agent-pilot/SKILL.md
├── skills/agent-pilot-plan/SKILL.md
├── skills/agent-pilot-pmqa/SKILL.md
├── skills/agent-pilot-security/SKILL.md
├── dist/server.mjs
├── dist/console.html
└── bin/agent-pilot-mcp        # executable wrapper (node dist/server.mjs)
```

### Workflow Skills

The plugin ships an English `agent-pilot` orchestration `SKILL.md` (engine discovery, stage routing, AGY compliance, self-checks, forbidden-file checks, review trigger whitelists, closure gate, incremental re-reviews, and a 2–3 round circuit breaker) plus dedicated `agent-pilot-plan`, `agent-pilot-pmqa`, and `agent-pilot-security` skills carrying the full per-stage rubrics and prompt templates.

### MCP Server Registration

Antigravity discovers the bundle automatically without a restart. The MCP server is registered as `pilot` in `mcp_config.json`:

```json
{ "mcpServers": { "pilot": { "command": "/bin/sh", "args": ["${PLUGIN_ROOT}/bin/agent-pilot-mcp", "--data_dir=${PLUGIN_DATA}"] } } }
```
