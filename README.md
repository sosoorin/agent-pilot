# Agent Pilot

**Agent Pilot** is an Antigravity Desktop plugin that turns local coding CLIs into observable, structured sub-agents — and lets you route every workflow stage to a different engine. It orchestrates **`pi`**, **`claude`**, and **`codex`** CLI workers plus the native Antigravity **`agy`** subagent, with per-stage engine/model routing, **Git-repository (project) level task isolation**, mandatory Git worktree isolation for write tasks, an interactive MCP App desktop console, and a Kander-inspired **two-stage `PMQA` + `Security` evidence gate**.

## Supported Engines

| Engine | Kind | Dispatch | Stage controls |
| --- | --- | --- | --- |
| `pi` | CLI | `pilot_dispatch(engine: "pi")` | Model (auto-discovered via `pi --list-models`) + thinking level (`off` … `max`) |
| `claude` | CLI | `pilot_dispatch(engine: "claude")` | Model text/preset (`sonnet`, `opus`, `haiku`) + effort (`low` … `max`) |
| `codex` | CLI | `pilot_dispatch(engine: "codex")` | Model text/preset (`gpt-5-codex`, `o3`, `o4-mini`, `gpt-4.1`) + reasoning effort (`low` … `xhigh`) |
| `agy` | Host | `pilot_dispatch(engine: "agy")` → native `invoke_subagent` → `pilot_update_task` | Subagent tier `auto` / `inherit` / `pro` / `flash` / `flash_lite` (first-class task card + mandatory worktree for write tasks) |

Missing or uninstalled CLIs are reported by `pilot_list_engines` and shown as `not installed` in the console; stages routed to them fail gracefully instead of crashing the server.

## Features

- **Multi-CLI process orchestration**: Spawns each engine via `argv` arrays (no shell interpolation), isolates user-level extensions/context by default, and verifies true completion semantics per engine instead of trusting exit code `0`.
- **Per-stage engine routing**: Route `plan` (default `agy` with `agyModel: "pro"`), `plan_review` (dedicated reviewer or inherits `review.pmqa`), `tiers.small`, `tiers.large`, `tiers.research`, `review.pmqa`, and `review.security` to any of the four engines, each with its own model/effort/tier controls.
- **Kander-inspired Plan Gate (Stage 0)**: `Plan → Plan Review (CARD_REVIEW) → User Approval (Intake Gate) → Implement` on **1 Task = 1 Card**. Under `plan.policy: "auto"` (default), complex/large write tasks require planning, independent read-only Plan Review (`PLAN-` findings + failed-round circuit breaker), and explicit user approval (`pilot_approve_plan` or Console **Plan** tab) before `pilot_dispatch(taskId, cwd)` freezes `plan.md`, creates the isolated worktree, and launches implementation. Under `required`, all write tasks go through the Plan Gate; under `skip` (or `small`/`read_only` under `auto`), direct dispatch records an explicit skipped-plan audit record.
- **Project-level task isolation (Kander-style)**: Every task belongs to one **project** — the Git repository (or plain directory) resolved from a required `cwd`, identified by the canonical **main worktree root** (`git worktree list --porcelain` first entry). Tasks, sessions, and worktrees are stored physically separated per project under `<dataDir>/projects/<projectId>/`, legacy flat layouts migrate automatically on boot, and all model-facing `pilot_*` task tools require `cwd` and strictly reject cross-project task IDs (see [Project Isolation & Storage](#project-isolation--storage)).
- **Mandatory Git worktree isolation**: Every write-capable task (`code` / `custom` tool profile) runs on an isolated `agent-pilot/<taskId>` worktree branched from the repo's current branch; `worktree: false` is rejected. Read-only tasks (`read_only`) run in-place by default. Includes active-task overlap warnings, frozen `baseCommit` diffs, a pre-review `pilot_commit` gate, a review-gated `pilot_merge` (local merge/squash/ff-only + cleanup), and strictly opt-in push / GitHub PR creation that never force-pushes.
- **Task-centric cards (1 Task = 1 Card)**: Every top-level task — whether started in Planning via `pilot_plan` and promoted via `pilot_dispatch(taskId, cwd)`, or dispatched directly via `pilot_dispatch` — lives on one Task card across `Plan → Plan Review → User Approval → Implement → PMQA → Security → Merge` (with a mandatory Git worktree for write execution, frozen `baseCommit`, persisted `brief.md` and `plan.md`). Native `agy` tasks execute in-process inside the returned `workdir`, report lifecycle updates via `pilot_update_task`, rework via `pilot_resume`, and share the exact same `pilot_diff` / `pilot_commit` / review / `pilot_merge` pipeline as CLI tasks. Sub-stages (`pmqa`, `security`, `plan`, `plan_review`, `research`) on an existing task always attach to the parent card via `pilot_run_stage` instead of creating detached `research` cards.
- **Cross-engine independent review**: The reviewer runs on the stage's configured engine — attached to the parent task card via `pilot_run_stage` (a fresh read-only CLI run with an isolated stage session directory for `pi`/`claude`/`codex`, or an optionally live-tracked `agy` `research` subagent whose stage run auto-settles when recorded) — always isolated from the coding session. Every round records `reviewerEngine`, `reviewerModel`, and optional `runNumber`.
- **Two-stage review gate (Kander-inspired)**: `PMQA` (Stage 1: contract, architecture, correctness, regressions, tests) and `Security` (Stage 2: trust boundaries and end-to-end exploit chains) are tracked as **independent per-role gates** with `auto` / `required` / `skip` policies, a per-role `requiredForCompletion` flag, explicit `N/A` accounting, a PMQA-emitted `securitySurface` trigger, per-role rounds, a `reviewGate.nextAction` state machine, and mandatory unresolved-items reporting.
- **Interactive Desktop Console (MCP App)**: Opens in Antigravity's side pane (`aux_pane`) and left sidebar (`global`) with live auto-refresh, a **Project Switcher** (`All Projects` view plus per-project task counts, running/blocked indicators, and the project root path), **Active / Done / Archived / Planning** lifecycle & status filters with a prioritized Active list and a collapsible **Done** drawer rendering settled tasks as compact muted rows, task archive/unarchive (plus batch-archiving settled tasks) and fail-closed guarded permanent delete, engine badges, `Timeline / Diff / Brief / Plan / Review` tabs, clickable changed files, stop/resume controls (including tier escalation), worktree cleanup, one-click `Send to Chat` (including the required `cwd` in the generated hints), and a **Config** view with a detected-engine strip and per-stage routing. The **Plan** tab surfaces the Plan Gate banner, inline Intake Gate approval/revision form (with circuit-breaker override when hit), versioned `PlanSpec` viewer (`v1..vN`), and `CARD_REVIEW` rounds; the **Review** tab splits into independent `PMQA | Security` panels.
- **Workflow Skills**: Ship an English `agent-pilot` orchestration `SKILL.md` (engine discovery, stage routing, AGY compliance, self-checks, forbidden-file checks, review trigger whitelists, closure gate, incremental re-reviews, and a 2–3 round circuit breaker) plus dedicated `agent-pilot-plan`, `agent-pilot-pmqa`, and `agent-pilot-security` skills carrying the full per-stage rubrics and prompt templates.

## Prerequisites

- macOS or Linux
- [Node.js](https://nodejs.org/) >= 22
- [pnpm](https://pnpm.io/)
- At least one usable worker engine:
  - [`pi` CLI](https://github.com/earendil-works/pi) (recommended default worker, `pi --list-models` must return at least one model)
  - `claude` CLI (Claude Code)
  - `codex` CLI (OpenAI Codex)
- Antigravity Desktop (provides the native `agy` engine)

## Installation & Deployment

```bash
pnpm install
pnpm run deploy
```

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

Antigravity discovers it automatically without a restart. The MCP server is registered as `pilot`:

```json
{ "mcpServers": { "pilot": { "command": "/bin/sh", "args": ["${PLUGIN_ROOT}/bin/agent-pilot-mcp", "--data_dir=${PLUGIN_DATA}"] } } }
```

Once installed:
- Open **Agent Pilot** from the side pane `+` menu or the left sidebar.
- Ask Antigravity to plan and dispatch scoped coding or research tasks to any configured engine.

## MCP Tools

All `pilot_*` **task** tools below require a non-empty `cwd` and are strictly project-scoped: the task must belong to the project resolved from `cwd`, and cross-project attempts fail without leaking the other project's metadata. `pilot_list_engines`, `pilot_config_get`, and `pilot_config_set` keep `cwd` optional (global tools), and `pilot_console` / `app_*` keep `cwd` / `projectId` optional so the bare sidebar entrypoint works.

| Tool | Purpose |
| --- | --- |
| `pilot_list_engines` | Inspect `pi`, `claude`, `codex`, and `agy`: install state, version, capabilities, models/tiers |
| `pilot_plan(cwd, title, goal, ...)` | Open a read-only planning task card (`status: "planning"` / `"running"`, default `agyModel: "pro"`) and persist initial `plan.md` |
| `pilot_record_plan(cwd, taskId, ...)` | Record a drafted or revised `PlanSpec` (`v1`, `v2`, ...) on the planning card, sync scope/tier, render `plan.md`, and auto-settle any open `agy` `plan` run |
| `pilot_record_plan_review(cwd, taskId, ...)` | Record an independent read-only `CARD_REVIEW` round (`PASS` / `FAIL`, `PLAN-` findings, dispositions) and auto-settle any open `agy` `plan_review` run |
| `pilot_approve_plan(cwd, taskId, decision, ...)` | Record the user Intake Gate decision (`approve` / `reject`, with documented circuit-breaker override support) before promotion |
| `pilot_dispatch` | Open a new task card (when `plan.policy` allows) or promote an approved `planning` card (`taskId`) onto a mandatory isolated worktree (`1 Task = 1 Card`): freeze `plan.frozenAt` + `baseCommit`, write `brief.md`, and launch CLI or `agy` execution |
| `pilot_resume(cwd, ...)` | Resume an existing task in-place on the same engine (persisted CLI session or a new host-managed `agy` rework run; also answers `blocked` tasks) |
| `pilot_run_stage(cwd, taskId, stage, prompt, ...)` | Attach a read-only sub-stage (`pmqa` / `security` / `plan` / `plan_review` / `research`) to an existing parent task card in its `workdir` (**1 Task = 1 Card**; never creates a detached `research` card) |
| `pilot_update_task(cwd, taskId, ...)` | Report lifecycle transitions (`running` / `blocked` / `completed` / `failed` / `stopped`), `model`, summaries, or timeline `eventMessage` notes for host-managed `agy` tasks and attached stage runs |
| `pilot_status(cwd, taskId?)` | List the project's tasks, or inspect one task's timeline and stderr tail |
| `pilot_wait(cwd, taskIds, ...)` | Block until asynchronous workers settle or the timeout elapses; every `taskId` is ownership-checked before waiting |
| `pilot_stop(cwd, taskId)` | Stop a running CLI worker (`SIGTERM` → `SIGKILL` fallback) or mark a running host-managed `agy` task / stage run as stopped |
| `pilot_diff(cwd, taskId, ...)` | Compute changes since `baseCommit`, check forbidden files, and evaluate the review whitelist |
| `pilot_commit(cwd, taskId, ...)` | Commit worktree changes cleanly on the `agent-pilot/<taskId>` branch before recording a review |
| `pilot_merge(cwd, taskId, ...)` | Review-gated integration: local merge/squash/ff-only with cleanup, or opt-in push + GitHub PR |
| `pilot_record_pmqa(cwd, taskId, ...)` | Record a Stage 1 `PMQA` round (`PASS` / `FAIL` / `N/A`) with `securitySurface` / `securitySurfaceReason`, `reviewerEngine` / `reviewerModel`, optional `runNumber`, findings and dispositions (auto-settles any open matching `agy` `pmqa` stage run); returns `{ task, circuitBreakerHit, reviewGate, roleGate }` where `roleGate` is `reviewGate.pmqa` |
| `pilot_record_security(cwd, taskId, ...)` | Record a Stage 2 `Security` round (`PASS` / `FAIL` / `N/A`) with `reviewerEngine` / `reviewerModel`, optional `runNumber`, findings and dispositions (auto-settles any open matching `agy` `security` stage run); returns `{ task, circuitBreakerHit, reviewGate, roleGate }` where `roleGate` is `reviewGate.security` |
| `pilot_cleanup(cwd, taskId, ...)` | Remove an isolated Git worktree (and optionally its branch) |
| `pilot_config_get` | Inspect effective per-stage routing (global + project overlay) and available engines/models |
| `pilot_config_set` | Update and persist global stage routing, models, effort, and execution defaults |
| `pilot_console` | Open the interactive Agent Pilot desktop console (Project Switcher, `All Projects` view, **Config** view) |

## Project Isolation & Storage

Every task is bound to exactly one **project** — the Git repository (or plain directory) containing the required `cwd`:

- **Main worktree resolution**: a project is identified by the canonical main worktree root — the first `worktree <path>` entry of `git worktree list --porcelain` (falling back to `git rev-parse --show-toplevel`), canonicalized with `fs.realpathSync`. Dispatching from a repository subdirectory or a **linked Git worktree** therefore lands in the same project as the main checkout, while `headCommit` / `branch` / `dirty` still accurately inspect the actual `cwd`.
- **Stable project id**: `projectId` is `<basename-slug>-<12-hex sha256 of the canonical project root>` (e.g. `agent-pilot-8ac1e04b2f19`), so identical roots always map to one project and sibling directories never collide.
- **Physical layout** under `${PLUGIN_DATA}`:

  ```
  <dataDir>/
  ├── projects/
  │   └── <projectId>/
  │       ├── project.json                 # { projectId, projectName, projectRoot, isGitRepo }
  │       ├── tasks/<taskId>/              # task.json, brief.md, events.jsonl, stderr.log, sessions/
  │       └── worktrees/<taskId>/          # isolated agent-pilot/<taskId> Git worktrees
  ├── config.json
  └── tasks/                               # legacy flat layout (auto-migrated on boot)
  ```

- **Boot migration**: on server start, `migrateLegacyTasks()` runs **before** worktree reconciliation and idempotently moves any legacy `<dataDir>/tasks/<taskId>` directories into `projects/<projectId>/tasks/<taskId>` — rewriting `sessionDir` / `sessionFile` paths that lived under the legacy task directory, never moving existing Git worktrees (their backlinks stay intact), skipping symlinks and malformed entries safely, and never overwriting an already-migrated target. Boot never crashes on a single malformed legacy entry; errors are logged instead.
- **Strict tool scoping**: `pilot_status` / `pilot_diff` / review tools resolve `cwd` to the canonical project and reject tasks from other projects (the error never names the other project). `pilot_console` and `app_list_tasks` return `projects[]` summaries (task counts, archived counts, running/blocked indicators, `projectRoot`) and filter tasks by the selected project or the `All Projects` view.
- **Task lifecycle (Active / Done / Archived & guarded delete)**: Settled completed tasks (merged/cleaned worktrees, completed research tasks, or closed review gates) automatically move into a collapsible **Done** drawer in the console sidebar so blocked, running, failed, and pending-closeout tasks stay prioritized at the top. From the console you can switch between `Active`, `Done`, and `Archived` views, archive/unarchive individual tasks or batch-archive settled tasks (`app_archive_task` / `app_archive_completed`), and permanently delete non-running tasks whose worktrees have been cleaned up (`app_delete_task`, fail-closed behind explicit confirmation plus symlink/path-traversal checks).

## Configuration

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

1. **Stages**: `plan` (planning + Plan Gate policy/reviewer routing), `tiers.small` (fast routine work), `tiers.large` (complex tasks & rework escalation), `tiers.research` (read-only exploration), `review.pmqa` and `review.security` (independent review).
2. **Plan Gate (`plan.*`)**: `policy` (`"auto"` | `"required"` | `"skip"`, default `"auto"`), `requirePlanReview` (default `true`), `requireApproval` (default `true`), `maxPlanReviewRounds` (`1`–`5`, default `3`), and optional dedicated Plan Reviewer (`reviewEngine`, `reviewModel`, `reviewThinking`, `reviewAgyModel` — falls back to `review.pmqa` when omitted). Project overlays may tighten `policy`, `requirePlanReview`, or `requireApproval`, but never weaken them.
3. **Autonomous Tier Selection**: There is no global `defaultTier` setting — `pilot_dispatch` requires an explicit `tier` (`small` | `large` | `research`) chosen autonomously by the controller (or derived from an approved plan's `recommendedTier`), with optional `tierReason` provenance surfaced in `brief.md`, task summaries, and the console. For write-capable tasks, the controller evaluates 5 Kander-inspired dimensions — **Scope**, **Contract**, **State**, **Security**, and **Uncertainty** — choosing `large` if any applies or when uncertain, `small` only when all five are bounded and low-risk, and `research` for standalone `read_only` tasks. Legacy `config.json` / `.agent-pilot.json` files that still contain `"defaultTier"` parse cleanly and drop the key when re-saved.
4. **Per-stage fields**: `engine` (`pi` | `claude` | `codex` | `agy`), plus `model` and `thinking` for CLI engines, or `agyModel` (`auto` | `inherit` | `pro` | `flash` | `flash_lite`) for `agy` (`plan` defaults to `"pro"`; all other `agy` stages default to `"inherit"`). Review stages additionally accept `policy` (`auto` | `required` | `skip`), defaulting to `required` for `pmqa` and `auto` for `security`, `requiredForCompletion` (default `true`), and `maxRounds` (`1`–`5`, default `3`, independent per-role failed-round circuit-breaker limit). Setting `requiredForCompletion: false` makes that role **advisory**: it is still evaluated and reported, but it does not block `reviewGate.closed` or `pilot_cleanup`. At least one role must remain required — `pilot_config_set` / `app_save_config` reject a config where both are `false`. Legacy `defaults.maxReviewRounds` is still honored as a fallback for both roles when per-role `maxRounds` is omitted.
5. **Precedence**: `explicit model` > `project .agent-pilot.json` > `global config.json` > `AGENT_PILOT_DEFAULT_MODEL` > adapter auto model (first `pi --list-models` entry, or the CLI default for `claude` / `codex`).
6. **Editing**: Click **Config** in the Agent Pilot console — the detected-engine strip shows what is installed, and each stage row renders engine-specific controls — or call `pilot_config_set`.
7. **Mandatory worktree**: `defaults.worktree` is always `true` in-memory; legacy `config.json` / `.agent-pilot.json` files with `worktree: false` are upgraded silently, and `pilot_config_set` / `app_save_config` reject an explicit `defaults.worktree: false`.

### AGY Compliance

- `plan` defaults `agyModel` to `"pro"`; keep all other `agy` stages at `"inherit"` unless the user explicitly configured `auto`, `pro`, `flash`, or `flash_lite`.
- Always pass the configured model to `invoke_subagent`. Fixed tiers (`inherit` / `pro` / `flash` / `flash_lite`) are passed verbatim, never upgraded or downgraded.
- `auto` does controller-side complexity routing into `flash_lite` / `flash` / `pro` / `inherit` (resolving to `"pro"` for complex planning) and is never passed literally to `invoke_subagent`; the resolved tier is recorded as `auto-><chosen>` (e.g. `auto->pro`) for audit provenance.
- Never silently switch models on quota/availability errors — ask the user first.

## Plan Stage & Gate (Stage 0)

Before implementation begins on complex (`large`) or policy-`required` tasks, Agent Pilot runs a 3-step Plan Gate on the same card (`1 Task = 1 Card`):

1. **Stage 0a · Draft Plan (`pilot_plan` → `pilot_record_plan`)**: Runs in-place with `read_only` tools on the configured `plan` stage (`agyModel: "pro"` by default). Persists versioned `PlanSpec` revisions (`v1`, `v2`, ...) and renders `plan.md`.
2. **Stage 0b · Independent Plan Review (`pilot_run_stage(stage: "plan_review")` → `pilot_record_plan_review`)**: Fresh read-only `CARD_REVIEW` reviewer checks codebase grounding, contract completeness, scope boundaries, architecture/risks, tier/verification, and security boundaries (`PLAN-` IDs, `maxPlanReviewRounds` circuit breaker). Older-version reviews are automatically treated as stale when a new plan revision is recorded.
3. **Stage 0c · User Approval & Freeze (`pilot_approve_plan` / Console Plan tab → `pilot_dispatch(taskId, cwd)`)**: Explicit user confirmation (with optional documented circuit-breaker override) freezes `plan.frozenAt`, creates the isolated `agent-pilot/<taskId>` worktree, writes `brief.md` referencing `Plan v<N>`, and launches implementation.

## Git Workflow

Write-capable tasks run on a mandatory isolated worktree with a full branch → commit → review → merge lifecycle:

1. **Dispatch** — `pilot_dispatch` branches `agent-pilot/<taskId>` from the repo's current branch and records `baseBranch` on the task. The worktree is created inside the owning project's `projects/<projectId>/worktrees/<taskId>/` directory.
2. **Commit** — the worker leaves changes on its branch; the controller runs `pilot_commit(taskId, cwd, message)` to produce a clean, auditable snapshot before review.
3. **Review** — `pilot_record_pmqa` / `pilot_record_security` (`PASS` / `FAIL`) refuse to run on a dirty worktree and auto-record `reviewedCommit` from the branch HEAD.
4. **Merge** — after `reviewGate.closed === true`, `pilot_merge` integrates the branch: local `merge` / `squash` / `ff-only` into the target branch with worktree + branch cleanup (default), or opt-in `push: true` / `createPr: true` (requires `push: true`) for remote push / GitHub PR.
5. **Push / PR** are strictly opt-in and never force-push.

## Two-Stage Review Gate (Kander-inspired)

Independent review is a **two-key evidence gate**. `PMQA` and `Security` are tracked as **independent per-role gates** in `reviewGate`, and neither may be silently skipped.

| Stage | Role | Skill | Finding IDs | Scope |
| --- | --- | --- | --- | --- |
| 1 | `PMQA` | `agent-pilot-pmqa` | `PMQA-` | Contract compliance, forbidden files, architecture, correctness, regressions, real test coverage. **Forbidden from auditing Security** or declaring "security verified safe"; it only emits `securitySurface: true \| false` plus `securitySurfaceReason`. |
| 2 | `Security` | `agent-pilot-security` | `Security-` | Untrusted inputs across trust boundaries and end-to-end exploit chains (authn/authz, injection, path traversal, secrets, deserialization, SSRF, dependency risk). |

**Per-role rounds**: every `ReviewRound` carries a `round` that is a **per-role 1-based ordinal** (`1..n` within `PMQA` or within `Security`). Round numbers are never comparable across roles; use `reviewGate.pmqa.latestRound` / `reviewGate.security.latestRound` for the count inside a role. Legacy persisted tasks are normalized on read.

**Policies** (`review.pmqa.policy` / `review.security.policy`):
- `auto` — stage runs whenever it is triggered (PMQA flag / diff whitelist / required security policy).
- `required` — stage must always produce a verdict and can never be recorded as `N/A`.
- `skip` — stage is optional and may be recorded as `N/A` with a concrete reason.

**Required vs. advisory roles** (`review.<role>.requiredForCompletion`, default `true`):
- `requiredForCompletion: true` — the role is listed in `reviewGate.requiredRoles` and must close (`passed` or `na`) before the gate can close.
- `requiredForCompletion: false` — the role is **advisory**: still evaluated and reported through its `roleGate` and through `reviewGate.unresolvedItems`, but it does not block `reviewGate.closed` or `pilot_cleanup`.
- At least one role must remain required; `pilot_config_set` / `app_save_config` reject a config where both roles are advisory. Project overlays may tighten `false → true` but never weaken it.

**Two-key `PASS | FAIL | N/A` accounting** (per role, via its own tool):
- Record Stage 1 with `pilot_record_pmqa` and Stage 2 with `pilot_record_security`.
- `N/A` requires a non-empty `summary` explaining why the role does not apply and cannot carry `findings` or `nonBlocking` items.
- The backend rejects `Security: N/A` when `securityTriggered === true`, when `review.security.policy === "required"`, or when the Security `N/A` predates a required PMQA round.
- `PMQA` cannot substitute for `Security`, and a `Security` pass does not satisfy the PMQA contract check.

**`securitySurface` trigger**: Stage 2 is mandatory whenever `reviewGate.securityTriggered === true`, which happens when `review.security.policy === "required"`, OR the latest PMQA round set `securitySurface: true`, OR `pilot_diff.reviewWhitelist.securitySuggested === true`, or when the user explicitly requests it. Security-only fixes receive an incremental Security re-review on `lastReviewedCommit..HEAD` and do **not** reopen a passed PMQA.

**`reviewGate` state machine**: `pilot_record_pmqa`, `pilot_record_security`, `pilot_status`, and `pilot_diff` return:

```json
{
  "reviewGate": {
    "closed": false,
    "requiredRoles": ["PMQA", "Security"],
    "pmqa": {
      "role": "PMQA",
      "policy": "required",
      "status": "passed",
      "closed": true,
      "requiredForCompletion": true,
      "circuitBreakerHit": false,
      "nextAction": "PMQA closed (passed)",
      "latestRound": 1,
      "lastVerdict": "PASS",
      "roundCount": 1,
      "failCount": 0,
      "maxRounds": 3,
      "reviewedCommit": "a1b2c3d..."
    },
    "security": {
      "role": "Security",
      "policy": "auto",
      "status": "pending",
      "closed": false,
      "requiredForCompletion": true,
      "circuitBreakerHit": false,
      "nextAction": "Run Stage 2 Security review (diff touches security-sensitive files)",
      "roundCount": 0,
      "failCount": 0,
      "maxRounds": 3
    },
    "securityTriggered": true,
    "securityTriggerReason": "diff touches security-sensitive files",
    "circuitBreakerHit": false,
    "nextAction": "Run Stage 2 Security review (diff touches security-sensitive files)",
    "unresolvedItems": []
  }
}
```

- Each role gate exposes `closed`, `requiredForCompletion`, `circuitBreakerHit`, and its own `nextAction`; `requiredRoles` lists the roles that block completion.
- Overall `closed` becomes `true` only when **every** role in `requiredRoles` has `closed === true` (`passed` or `na`).
- When closed with an open advisory role, `nextAction` reports it: `Review gate closed (required: PMQA); advisory Security is pending: <role nextAction>`. When both roles are closed it reads `Review gate closed (PMQA + Security accounted for)`.
- The controller must not declare completion, deploy, or clean up while `closed === false` — it follows `nextAction` instead.

**Unresolved-items reporting**: every entry in `reviewGate.unresolvedItems` (non-blocking `low` / `recommend` / `suggest` findings, retained or waived risks, **including items from advisory roles**) and every `N/A` reason recorded for either role must appear in the final report.

**Console Review tab**: the Review tab shows a slim gate banner (`Gate closed` / `Gate open`, `Required: ...`, per-role `status` / `rounds` / `fails/maxRounds`, overall `nextAction`, circuit-breaker warning) followed by a persistent `PMQA | Security` sub-tab switcher (`PMQA 1r · 0/3`, `Security 0r · 0/3`). Each panel renders its own gate card (status, policy, `required` / `advisory`, `Closed` / `Open`, `rounds`, `failCount` / `maxRounds`, per-role `nextAction`, and `N/A` reason), role-filtered unresolved items, and role-filtered rounds (`Round N · engine (model)`). The Security panel also shows `securityTriggered` / `securityTriggerReason`; the PMQA panel also shows the latest round's `securitySurface` metadata. Task list cards and the Review tab label (`Review (PMQA N · Sec M)`) display PMQA and Security counts separately as well.

## Environment Variables

| Variable | Description |
| --- | --- |
| `PI_BIN` | Override path to the `pi` binary (defaults to `/opt/homebrew/bin/pi`, `/usr/local/bin/pi`, or `PATH`) |
| `CLAUDE_BIN` | Override path to the `claude` binary |
| `CODEX_BIN` | Override path to the `codex` binary |
| `AGENT_PILOT_DEFAULT_MODEL` | Default model used when a stage has no configured model (`PI_PILOT_DEFAULT_MODEL` is still honored for `pi`) |
| `AGENT_PILOT_UI_HTML` | Override path to `console.html` for fast UI development (`PI_PILOT_UI_HTML` is still honored) |
| `PLUGIN_DATA` | Data directory injected into `--data_dir=` by Antigravity (tasks, sessions, logs, `config.json`) |

## Development

```bash
pnpm run typecheck   # Type-check server, tests, and UI
pnpm run build       # Build dist/server.mjs and dist/console.html
pnpm test            # Run unit, git integration, adapter, and MCP stdio smoke tests
pnpm run deploy      # Build and install to ~/.gemini/config/plugins/agent-pilot
```

## Disclaimer & License

Released under the [MIT License](./LICENSE).

Agent Pilot is an independent third-party community plugin and is not affiliated with Google, Antigravity, Anthropic, OpenAI, or the `pi` project. Users are responsible for complying with the terms of service of their configured model providers. Its engineering gates (baseline freezing, worktree isolation, review whitelists, and circuit breakers) are inspired by Kander's workflow patterns.
