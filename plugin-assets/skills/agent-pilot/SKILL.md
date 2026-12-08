---
name: agent-pilot
description: >
  Orchestrate multi-CLI coding agents via the `agent-pilot` MCP tools and
  desktop console. Route each workflow stage (planning, worker tiers, PMQA and
  Security review) to any installed engine — `pi`, `claude`, `codex`, or the
  native Antigravity `agy` subagent — dispatch scoped English briefs with
  mandatory Git worktree isolation for write tasks, monitor live streams across engines, run
  controller self-checks, and close with a Kander-inspired two-stage
  `PMQA` + `Security` review evidence gate (explicit N/A accounting, security
  surface triggers, and a hard closure gate). Trigger when delegating coding, refactoring, or research work to a CLI
  worker, fanning out parallel workers, mixing engines (e.g. `agy` planning +
  `claude` coding + `codex` review), or opening the Agent Pilot console. Skip
  for tiny 1-3 line edits or pure Q&A.
---

# Agent Pilot: Multi-CLI Orchestration with Cross-Engine Evidence Gates

**Core Principle**: The Antigravity controller owns planning, baseline freezing, delivery self-check, and independent review. CLI workers (`pi`, `claude`, `codex`) or native `agy` subagents execute inside isolated sessions. Independent review is a two-key evidence gate: `PMQA` verifies the contract and engineering quality, `Security` verifies trust boundaries, and neither key may substitute for the other. Reviewers must be fresh, read-only, and ideally on a *different* engine than the coding worker. Never let a worker mark its own task as accepted.

**Project Isolation (required `cwd`)**: every task belongs to exactly one project — the Git repository (or plain directory) resolved from the required `cwd`. All model-facing `pilot_*` task tools (`pilot_status`, `pilot_resume`, `pilot_wait`, `pilot_stop`, `pilot_diff`, `pilot_record_pmqa`, `pilot_record_security`, `pilot_commit`, `pilot_merge`, `pilot_cleanup`) **require a non-empty `cwd`** and strictly reject tasks from other projects (without leaking their metadata). Tasks, session data, and worktrees are stored per project under `<dataDir>/projects/<projectId>/`; a Git repository is identified by its canonical **main worktree root** (first entry of `git worktree list --porcelain`), so dispatching from a subdirectory or a linked worktree still lands in the same project. Only `pilot_console` and the `app_*` console tools accept optional `cwd`/`projectId` (the bare `pilot_console` entrypoint works and offers an "All Projects" view).

**Language Rule**: Always reply to the user in their language. Write all `pilot_dispatch` briefs, `pilot_resume` rework instructions, and review prompts in crisp **English** for maximum precision.

## Execution Engines

| Engine | Kind | How it runs | Notes |
| --- | --- | --- | --- |
| `pi` | CLI | `pilot_dispatch(engine: "pi")` | Model discovery via `pilot_list_engines`, thinking levels `off`..`max` |
| `claude` | CLI | `pilot_dispatch(engine: "claude")` | Effort `low`..`max`, model presets `sonnet` / `opus` / `haiku` |
| `codex` | CLI | `pilot_dispatch(engine: "codex")` | Reasoning effort `low`..`xhigh`, model presets `gpt-5-codex` / `o3` / `o4-mini` / `gpt-4.1` |
| `agy` | Host | Native `invoke_subagent(...)` by Antigravity | Never spawn through `pilot_dispatch`; it is executed in-process |

## Tool Selection & Isolation Boundary

| Scenario | Approach | Why |
| --- | --- | --- |
| Scoped implementation, bugfix, refactoring, heavy coding | `pilot_dispatch(engine: ...)` | Write-capable tasks always run on a **mandatory** isolated `agent-pilot/<taskId>` worktree; freezes `baseCommit`, tracks live timeline |
| Parallel multi-module changes or high-risk experiments | `pilot_dispatch` (worktree is automatic) | Same mandatory worktree isolation; prevents overlap |
| Codebase exploration / read-only audit | `pilot_dispatch(toolProfile: "read_only")` | Runs **in-place by default** (no worktree); auto-selects the `research` tier and a read-only tool allowlist |
| Tiny 1-3 line edit or pure Q&A | Handle directly without dispatching | Subprocess overhead exceeds value |
| Live dashboard | `pilot_console` | Tasks, engine badges, tool timeline, diffs, stop/resume, per-stage config |

## 6-Step Distilled Workflow

### Step 1: Discover Engines & Load Stage Routing
1. Call `pilot_list_engines` to inspect `pi`, `claude`, `codex`, and `agy`: `installed`, `version`, `supportsThinking`, `supportsModelDiscovery`, and the available `models` / tiers. Never guess model IDs.
2. Call `pilot_config_get(cwd)` to read the **effective** config for the target project. Resolution order is global `config.json` → project `.agent-pilot.json`; when a project has only a legacy `.pi-pilot.json`, that file is used as the fallback overlay.
3. Inspect per-stage routing:
   - `plan` — planning / task decomposition
   - `tiers.small`, `tiers.large`, `tiers.research` — worker tiers
   - `review.pmqa`, `review.security` — independent review stages
   Each stage is a `{ engine, model?, thinking?, agyModel? }` entry. A stage may be routed to `pi`, `claude`, `codex`, or `agy`. The two review stages also carry a `policy`: `auto` (run when triggered), `required` (never `N/A`), or `skip` (explicit `N/A` allowed), `requiredForCompletion` (default `true`; setting `false` makes that role advisory without blocking completion, while at least one role must stay required), and `maxRounds` (`1`–`5`, default `3` — the independent per-role failed-round circuit-breaker limit).
4. Call `pilot_status(cwd: "<project dir>")` to check active tasks of the same project before dispatching. Tasks from other projects are never returned.
5. If routing is missing or wrong, update it with `pilot_config_set` (global) or edit the project `.agent-pilot.json`. Do not silently override configured engines.

### Step 2: Plan & Dispatch
1. Choose the stage engine from config: planning via `agy` (native) or a CLI engine; coding via the tier configured for the task (`small` for routine, `large` for complex/high-risk, `research` for read-only).
2. Define explicit `allowedFiles`, `forbiddenFiles`, `contract`, `acceptanceCriteria`, and `verificationCommand`.
3. For a **CLI** stage, call `pilot_dispatch(engine: <configured engine>)` with:
   - `title`, `cwd`, `tier` (`"small" | "large" | "research"`) or an explicit `model` override
   - `taskKind`: `"feature" | "bug" | "refactor" | "chore" | "research"`
   - `goal`, `allowedFiles`, `forbiddenFiles`, `contract`, `acceptanceCriteria`, `verificationCommand`
   - `worktree` is **mandatory** for write-capable tasks (`code` / `custom`): do not pass `worktree: false` (the server rejects it) — the worker always runs on an isolated `agent-pilot/<taskId>` worktree branched from the repo's current branch
   - `wait`: `true` for sequential work; `false` when fanning out parallel tasks
4. For an **`agy`** stage, execute natively with `invoke_subagent(...)` using the configured `agyModel` (see AGY Compliance Rules). When `agyModel === "auto"`, resolve it yourself to a concrete `invoke_subagent` `Model` (`"flash_lite" | "flash" | "pro" | "inherit"`) per the complexity routing rule under AGY Compliance Rules — never pass `"auto"` literally — and record `reviewerModel: "auto-><chosen>"` (e.g. `"auto->pro"`) in `pilot_record_pmqa` / `pilot_record_security`.
5. Optionally open `pilot_console` so the user can watch live tool calls and engine badges.

### Step 3: Monitor & Wait
- For async fan-out (`wait: false`), block with `pilot_wait(cwd, taskIds, timeoutSeconds)` instead of polling in a tight loop.
- Never trust exit status alone: the runner validates each engine's completion semantics (e.g. pi `stopReason === "stop"` and `agent_settled.aborted === false`). If `status` is `"failed"` or `"stopped"`, inspect `pilot_status(cwd, taskId)` (timeline `events` + `stderrTail`) before deciding to resume or abort.
- **Handle `status === "blocked"` (needs input)**:
  - Never treat `"blocked"` as completed, and never proceed to Step 4 self-check or review while a task is blocked.
  - Immediately surface `task.blocked` to the user: `reason`, `question`, `options`, and `affectedFiles`. Prefer `ask_question` when the block provides clear discrete `options`.
  - Resume the **same** worker session with `pilot_resume(taskId, cwd, message: "<user's decision>")` — do not dispatch a fresh task, and do not answer on the user's behalf.
- `pilot_stop` cleanly terminates a runaway worker (`SIGTERM`, then `SIGKILL` fallback).

### Step 4: Controller Self-Check (Before Review)
Never forward sloppy output into independent review:
1. Call `pilot_diff(taskId, cwd, includePatch: true)` and check:
   - `forbiddenViolations` MUST be empty;
   - all changed files match the intended scope.
2. Run the project's `verificationCommand` (build / typecheck / tests) yourself in the task's `workdir` **after** the final edit. Previous test output is stale.
3. Commit changes cleanly on the `agent-pilot/<taskId>` branch via `pilot_commit(taskId, cwd, message)` before recording any review; never leave stray uncommitted or untracked files for the review gate to consume.

### Step 5: Two-Stage Review Evidence Gate (Kander-inspired)

**Pre-review commit gate**: for worktree-backed tasks, `pilot_record_pmqa` / `pilot_record_security` (`PASS` / `FAIL`) refuse to run while the worktree is dirty. Commit the exact snapshot via `pilot_commit(taskId, cwd, message)` first so each round's `reviewedCommit` matches the audited commit; after rework, commit the new snapshot again before the incremental re-review.

Independent review is a **two-key evidence gate**, not a single pass/fail opinion. `PMQA` (Stage 1) and `Security` (Stage 2) are separately accounted for, and neither may ever be silently skipped.

Start from `pilot_diff.reviewWhitelist`:
- **Not triggered** (`required === false` and no security / external-contract / test-relaxation change): you may skip *running* reviewers, but you must still account for both keys. Record each role as `N/A` with a concrete reason only when the role's policy allows it — since `review.pmqa.policy` defaults to `required`, PMQA must still run, or its policy must be changed to `auto` / `skip` via `pilot_config_set` (or `.agent-pilot.json`), before `PMQA: N/A` can be recorded. A `Security` role with policy `required` likewise must still run. Tell the user explicitly: `"Review whitelist not triggered; PMQA and Security accounted for (N/A where policy allows, otherwise reviewed)"` with `codeFiles` / `codeLines` counts.
- **Triggered**: run Stage 1, then decide Stage 2 from its output and the diff signals.
- Every reviewer is a **fresh, read-only reviewer isolated from the coding worker** — never resume the coding worker for review:
  - **Stage engine is `agy`** → `invoke_subagent("research", Model=<configured agyModel>)` in a clean Antigravity context. When `agyModel === "auto"`, resolve it to a concrete `Model` (`"flash_lite" | "flash" | "pro" | "inherit"`) from the review complexity under AGY Compliance Rules — never pass `"auto"` literally — and record `reviewerModel: "auto-><chosen>"`.
  - **Stage engine is `pi` / `claude` / `codex`** → `pilot_dispatch(engine: <stage engine>, toolProfile: "read_only", worktree: false, ...)`.
- Give every reviewer: `workdir`, the rendered brief (`goal`, `contract`, `acceptanceCriteria`, `forbiddenFiles`), the `baseCommit..HEAD` diff/patch, and the Step 4 verification evidence.
- Record each round with the role-specific tool — `pilot_record_pmqa` for Stage 1 and `pilot_record_security` for Stage 2 — including `reviewerEngine` / `reviewerModel`, so the console can show provenance (e.g. `Round 1 · PMQA · agy (inherit)`).

#### Stage 1 · `PMQA` — rubric in `agent-pilot-pmqa`
The detailed Stage 1 PMQA rubric lives in the dedicated **`agent-pilot-pmqa`** skill. Load it whenever you run or brief the PMQA reviewer.

In short: PMQA verifies **contract compliance, forbidden-file scope, architecture, correctness, regressions, real test coverage, and scope boundary** on issues introduced/aggravated/masked by this change. It is **explicitly forbidden from auditing Security or declaring "security verified safe"**; it only emits `securitySurface: true | false` plus `securitySurfaceReason` naming the untrusted input / trust boundary (required when `true`). Must-fix severities (`blocking` | `high` | `medium`) → `FAIL`; `low` | `recommend` | `suggest` → `nonBlocking` + `PASS`; finding IDs use the `PMQA-` prefix.

#### Stage 2 · `Security` — rubric in `agent-pilot-security`
The detailed Stage 2 Security rubric lives in the dedicated **`agent-pilot-security`** skill. Load it whenever you run or brief the Security reviewer.

Security is **mandatory whenever `reviewGate.securityTriggered === true`**, i.e. any of:
- `review.security.policy === "required"`, OR
- the latest PMQA round set `securitySurface: true`, OR
- `pilot_diff.reviewWhitelist.securitySuggested === true`,

or whenever the user requests it. The Security reviewer traces untrusted inputs across trust boundaries end-to-end and must produce a concrete exploit chain or state explicitly that none exists for the named inputs/boundaries. Finding IDs use the `Security-` prefix.

**Security-only fixes do not reopen a passed PMQA.** When rework only addresses Security findings, run an **incremental Security re-review** on `lastReviewedCommit..HEAD` (confirm prior Security must-fixes are closed and no new exposure was introduced) and keep the PMQA pass intact.

#### Per-Role Rounds
`ReviewRound.round` is a **per-role 1-based ordinal**: rounds are numbered `1..n` independently within `PMQA` and within `Security`. Use `roleGate.latestRound` / `roleGate.failCount` for a role's own count and never compare round numbers across roles. Incremental re-review always compares `lastReviewedCommit..HEAD` for the **same** role only.

#### Two-Key Explicit Accounting
Neither role may disappear from the record:
- If a role is genuinely not triggered/applicable **and not required**, record it explicitly with its own tool: `pilot_record_pmqa(taskId, cwd, verdict: "N/A", summary: "N/A: <concrete reason>")` or `pilot_record_security(taskId, cwd, verdict: "N/A", summary: "N/A: <concrete reason>")`.
- `N/A` requires a non-empty reason and cannot carry `findings` or `nonBlocking` items.
- The backend rejects `Security: N/A` when `securityTriggered === true` or `review.security.policy === "required"`, and when the Security `N/A` predates a required PMQA round — do not attempt to bypass this; run the Security stage instead.

#### Hard Closure Gate
`pilot_record_pmqa`, `pilot_record_security`, `pilot_status`, and `pilot_diff` all return `reviewGate`:
`{ closed, requiredRoles, pmqa, security, securityTriggered, securityTriggerReason, circuitBreakerHit, nextAction, unresolvedItems }`.

Each role gate (`reviewGate.pmqa` / `reviewGate.security`) carries:
`{ role, policy, status, closed, requiredForCompletion, circuitBreakerHit, nextAction, latestRound, lastVerdict, roundCount, failCount, maxRounds, reviewedCommit, summary }`,
where `status` is `pending` | `passed` | `failed` | `na`.

- `requiredRoles` lists the roles with `requiredForCompletion: true`. Overall `closed === true` only when **every** role in `requiredRoles` has `closed === true` (`passed` or `na`), so PMQA and Security close independently.
- **Advisory semantics**: a role configured with `requiredForCompletion: false` is still evaluated and reported through its `roleGate` and through `reviewGate.unresolvedItems`, but it does not block `reviewGate.closed` or `pilot_cleanup`. At least one role must remain required — the backend rejects a config where both are advisory.
- When the gate is closed with an open advisory role, `nextAction` states it explicitly, e.g. `Review gate closed (required: PMQA); advisory Security is pending: Run Stage 2 Security review or record explicit Security N/A with reason`. When both roles are closed it reads `Review gate closed (PMQA + Security accounted for)`.
- The controller MUST NEVER declare completion, deploy, merge, or run `pilot_cleanup` while `reviewGate.closed === false`. Follow `reviewGate.nextAction` instead.
- Never substitute one key for the other: a PMQA `PASS` is not Security evidence, and a Security `PASS` does not satisfy the PMQA contract check.

#### Unresolved Items Summary
The final report to the user MUST list every entry in `reviewGate.unresolvedItems` — including findings from **advisory** roles — all non-blocking `low` / `recommend` / `suggest` findings, and retained/waived risks. It must also state the `N/A` reason recorded for any role that was not applicable. Never report only "review passed".

**AGY Compliance Rules**
- When a stage uses `agy`, the default `agyModel` MUST remain `"inherit"` unless the user explicitly configured `"auto"`, `"pro"`, `"flash"`, or `"flash_lite"` in `pilot_config_get` / `.agent-pilot.json`.
- Always pass the user-configured `Model` value to `invoke_subagent`; never invent a tier or silently upgrade/downgrade a fixed tier.
- **`"auto"` complexity routing (controller-side only)**: `"auto"` is never passed literally to `invoke_subagent`. The controller picks a concrete `Model` from the current stage's complexity:
  - **Light / mechanical** (file lookup, quick search, tiny chores, mechanical checks) → `"flash_lite"` or `"flash"`.
  - **Routine** (standard `small` implementation, routine `research`, small/medium-diff PMQA) → `"flash"` or `"inherit"`.
  - **Heavy / high-risk** (complex planning, cross-module `large` implementation, large or concurrency-sensitive PMQA, and every `Security` trust-boundary audit) → `"pro"` or `"inherit"`.
  - Record the resolved tier for provenance as `reviewerModel: "auto-><chosen>"` (e.g. `"auto->pro"`) in `pilot_record_pmqa` / `pilot_record_security`.
- Fixed tiers (`"inherit"`, `"pro"`, `"flash"`, `"flash_lite"`) MUST be passed verbatim without upgrading or downgrading.
- Never silently switch models when a quota, availability, or rate-limit error occurs — even under `"auto"`, report the failure and ask the user which model to use.

### Step 6: Targeted Rework, Circuit Breaker & Cleanup
1. If a role's latest verdict is `FAIL`, rework only that role's Must-fix items first:
   - If **all** Must-fix items are purely mechanical (`documentation`, `dead-code`, or `redundant-test`), fix them directly (or have the original worker fix them), verify the mechanical evidence yourself, and record a fresh round without re-running the full reviewer.
   - Otherwise rework on the engine that wrote the code:
     - **CLI-authored task** → `pilot_resume(taskId, cwd, message: ...)` with exact `[ID] file:line`, trigger condition, and expected fix, plus a requirement to re-run `verificationCommand` (optionally `tier: "large"` to escalate complex rework).
     - **AGY-authored task** → fix natively in a fresh `agy` subagent on the same configured `Model`; do not hand AGY code to a CLI worker silently.
   - Re-run Step 4 self-check, then run an **incremental re-review** on `lastReviewedCommit..HEAD` of the failing role only (PMQA re-review for PMQA findings via `pilot_record_pmqa`, Security re-review for Security findings via `pilot_record_security`). Never re-audit untouched code, never reopen a passed role for another role's fixes, and never let Security-only fixes reopen a passed PMQA. Record the new round with the same role-specific tool, then re-read `reviewGate`.
2. **Circuit Breaker (per role, configurable 1–5 rounds)**: If `reviewGate.circuitBreakerHit` is true (a role reached its `maxRounds` limit — `maxPmqaRounds` for PMQA or `maxSecurityRounds` for Security, configured via `review.pmqa.maxRounds` / `review.security.maxRounds`), stop immediately and ask the user whether to: escalate to a stronger engine/model (e.g. switch the tier to `large` on `claude` or `codex`), accept with documented risk, or take over manually. Documented acceptance is the only path that may close the gate with an unresolved risk.
3. **Hard closure check before wrap-up**: re-read `reviewGate` from `pilot_status` / `pilot_diff`. Proceed only when `reviewGate.closed === true` (i.e. every role in `reviewGate.requiredRoles` is closed); otherwise follow `reviewGate.nextAction`, and if a role is genuinely not applicable record the explicit `N/A` first. An advisory role (`requiredForCompletion: false`) is reported but does not block closure.
4. **Integrate & cleanup**: once `reviewGate.closed === true`, integrate the branch with `pilot_merge`:
   - **Local integration (default)**: `pilot_merge(taskId, cwd, strategy: "merge" | "squash" | "ff-only", cleanup: true)` merges the task branch into the target branch and removes the worktree + `agent-pilot/<taskId>` branch.
   - **Opt-in remote**: `pilot_merge(taskId, cwd, push: true)` pushes the target branch; `pilot_merge(taskId, cwd, createPr: true, push: true)` opens a GitHub PR. Push / PR creation are strictly opt-in and **never force-push**.
   Then report final changed files, the exact verification commands with exit codes and test counts, reviewer engine/model per role and round, the independent per-role verdicts (`PMQA` + `Security`), and every entry from `reviewGate.unresolvedItems` — including findings from advisory roles.
