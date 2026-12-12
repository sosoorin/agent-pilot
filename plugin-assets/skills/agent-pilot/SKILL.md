---
name: agent-pilot
description: >
  Orchestrate multi-CLI coding agents (`pi`, `claude`, `codex`, `agy-cli`, `agy`) via `agent-pilot`
  MCP tools and desktop console with isolated Git worktrees and a two-stage `PMQA` +
  `Security` review gate. Trigger when delegating coding, refactoring, or research work,
  fanning out parallel workers, or mixing engines across stages. Skip for tiny 1-3 line
  edits or pure Q&A.
---

# Agent Pilot: Multi-CLI Orchestration & Two-Key Evidence Gates

- **1 Task = 1 Card**: Single card for `Plan -> Plan Review -> User Approval -> Implement -> PMQA -> Security -> Merge`. Attach
  sub-stages (`pmqa`, `security`, `plan`, `plan_review`, `research`) via `pilot_run_stage`; never `pilot_dispatch` without `taskId`.
- **Project Isolation (`cwd`)**: Canonical **main worktree root** (`git worktree list --porcelain`). Non-empty `cwd` required on all
  20 `pilot_*` task/compare tools; only `pilot_console`, `app_*`, `pilot_list_engines`, `pilot_config_*` take optional `cwd`/`projectId`.
- **Worktree & Language**: Write tasks (`code`/`custom`) require `agent-pilot/<taskId>` across all engines incl. `agy` (`worktree: false`
  rejected). Reply in user's language; write briefs, prompts, contracts, and rework notes in **English**. Never let workers self-accept.

## Engines & Tool Selection

| Engine | Kind | Execution Path | Notes |
| --- | --- | --- | --- |
| `pi` | CLI | `pilot_dispatch(engine: "pi")` | `pilot_list_engines` discovery, thinking `off`..`max` |
| `claude` | CLI | `pilot_dispatch(engine: "claude")` | Effort `low`..`max`, `sonnet`/`opus`/`haiku` |
| `codex` | CLI | `pilot_dispatch(engine: "codex")` | Reasoning `low`..`xhigh`, `gpt-5-codex`/`o3`/`o4-mini` |
| `agy-cli` | CLI | `pilot_dispatch(engine: "agy-cli")` | `agy models` discovery + 12 presets, effort `off`..`max`; rejects `toolProfile="custom"` |
| `agy` | Host | `pilot_dispatch` -> `invoke_subagent` -> `pilot_update_task` | Same worktree, `baseCommit`, `brief.md`, commit, merge |

- **`agy-cli` Guardrails**: Rejects `toolProfile="custom"` (fail-closed; `agy` has no per-tool allowlist flag). `read_only` applies `--sandbox` + `--settings` (`write_file(*)`, `command(*)`, `mcp(*)`, `read_url(*)`, `execute_url(*)`, `toolPermission: "request-review"`, `allowNonWorkspaceAccess: false`), though `agy` v1.5.28 built-in tools without `RequiredPermissions()` (`search_web`, `invoke_subagent`, `define_subagent`, `schedule`, `generate_image`, `notebook_execution`) are not blocked by `permissions.deny`. `isolateContext: true` passes `--disable-slash-commands`, while `agy` v1.5.28 still loads repo rules (`GEMINI.md`/`AGENTS.md`) and user `hooks.json`/`mcp_config.json`; use `claude` or `pi` for strict allowlisted audits or context isolation on untrusted repositories.

| Scenario | Approach | Key Guarantee |
| --- | --- | --- |
| Planned write (`required`, or `auto` + `large`) | `pilot_plan` -> `agent-pilot-plan` -> `pilot_dispatch(taskId, cwd)` | Freezes contract |
| Direct scoped (`auto` + `small`, or `skip`) | `pilot_dispatch(cwd, title, tier, goal, ...)` | Mandatory worktree |
| Standalone exploration / audit | `pilot_dispatch(toolProfile: "read_only", tier: "research")` | In-place read-only |
| Attached stage (`pmqa`/`security`/`plan`/`plan_review`/`research`) | `pilot_run_stage(taskId, cwd, stage, prompt)` | Parent card run |
| Cross-engine bake-off (2–4 candidates) | `pilot_compare` -> `pilot_compare_status` -> `pilot_select_winner` | Isolated worktrees + rubric |
| Host `agy` settlement / Live UI | `pilot_update_task(taskId, cwd, ...)` / `pilot_console` | Status + `model` / UI |

## Step 1: Discover Engines & Stage Routing

1. `pilot_list_engines` (never guess model IDs); `pilot_config_get(cwd)` (`config.json` -> `.agent-pilot.json` -> `.pi-pilot.json`); `pilot_status(cwd)`.
2. Fix missing/wrong routing via `pilot_config_set` or `.agent-pilot.json` — never silently override configured engines.
3. Stage routing `{ engine, model?, thinking?, agyModel? }` (`plan`, `tiers.small|large|research`, `review.pmqa|security`):
   - `plan` defaults `agy`/`"pro"`, `policy` (`auto|required|skip`), `requirePlanReview`, `requireApproval`, `maxPlanReviewRounds` (`1-5`),
     and optional `reviewEngine`/`reviewModel`/`reviewThinking`/`reviewAgyModel` (falling back to `review.pmqa`).
   - Other `agy` stages default `"inherit"`; review roles set `policy`, `requiredForCompletion` (`true`; >=1 required), `maxRounds` (`1-5`, `3` default).

## Step 2: Plan (Stage 0) & Dispatch

1. **5-Dim Tier**: Score **Scope** (>3 files/multi-module/shared), **Contract** (APIs/schemas/state), **State** (concurrency/caching/
   migrations/retries/side effects), **Security** (auth/untrusted input/exec/paths/secrets), **Uncertainty** (unclear cause/fuzzy spec/
   risky refactor). Hard fallback `large` if any applies or uncertain; `small` only if all 5 bounded; standalone `read_only` -> `research`.
2. **Plan Gate (Contract Gate)**: If `plan.policy === "required"` or `"auto"` + `large`, open via `pilot_plan` (pass `taskKind` from
   `feature|bug|refactor|perf|chore|research` and `evidenceRequirement?` when concrete behavioral proof is needed), load **`agent-pilot-plan`**,
   promote via `pilot_dispatch(taskId, cwd)`.
3. **Direct Dispatch** (`read_only`, `"skip"`, `"auto"` + `small`): pass `cwd`, `title`, `tier`, `goal` (+ `tierReason`, `taskKind`, `allowedFiles`,
   `forbiddenFiles`, `contract`, `acceptanceCriteria`, `verificationCommand`, `evidenceRequirement`); `wait: true` blocks CLI (`false` async; `agy`
   returns `{ task, lastRun, workdir, brief, agyExecution }`). `brief.md` embeds `taskKind`-specific `## Execution Discipline` (defaulting to
   `feature`), and `perf` triggers required review.
4. **Native `agy`**: Run `invoke_subagent` strictly in `workdir` on `task.branch`; settle via `pilot_update_task(taskId, cwd, status:
   "completed"|"blocked"|"failed", model: <resolved>, summary, finalResponse?)` (`blocked`/`error` as needed). Optional: `pilot_console`.

## Step 3: Monitor & Wait

- `pilot_wait(cwd, taskIds, timeoutSeconds)` for async CLI fan-out (no tight-loop polling). Validate engine semantics (`pi`: `stopReason === "stop"`
  & `agent_settled.aborted === false`); inspect `pilot_status(cwd, taskId)` (`events`/`stderrTail`) on `failed`/`stopped`. `pilot_stop` aborts cleanly.
- **Blocked (`status === "blocked"`)**: Never treat complete or advance. Surface `reason`, `question`, `options`, `affectedFiles` (prefer
  `ask_question` for discrete `options`), then resume same card via `pilot_resume(taskId, cwd, message)` (`agy`: `invoke_subagent` in
  `workdir` + `pilot_update_task`). Never answer on user's behalf or dispatch a new card.

## Step 4: Controller Self-Check

1. `pilot_diff(taskId, cwd, includePatch: true)`: `forbiddenViolations` empty; edits match scope.
2. Re-run `verificationCommand` and verify `evidenceRequirement` (concrete behavioral proof: repro before/after, identical-condition benchmark for `perf`, or passing contract tests) in `workdir` **after** final edit; `pilot_commit` clean snapshot on `agent-pilot/<taskId>`.

## Step 5: Two-Key Evidence Gate

- **Pre-Review Commit Gate**: `pilot_record_pmqa`/`pilot_record_security` (`PASS`/`FAIL`) reject dirty worktrees; `pilot_commit(taskId, cwd, message)` first.
- **Review Whitelist (`pilot_diff.reviewWhitelist`)**: Untriggered (`required === false`, no security/contract/test-relaxation edits) still
  requires accounting both keys (`pmqa.policy` defaults `required`, so run PMQA or set `auto`/`skip` first; same for `Security` if `required`).
  Tell user `"Review whitelist not triggered; PMQA and Security accounted for (N/A where policy allows, otherwise reviewed)"` + `codeFiles`/`codeLines`.
- **Fresh Isolated Reviewers**: Attach via `pilot_run_stage(taskId, cwd, stage: "pmqa"|"security", prompt)` (CLI isolated session dir; `agy`
  optional `pilot_run_stage` + clean `invoke_subagent("research", Model=<resolved>)` auto-settled by `pilot_record_*`). Never resume worker or
  `pilot_dispatch`. Pass `workdir`, brief (`goal`, `contract`, `acceptanceCriteria`, `evidenceRequirement`, `forbiddenFiles`), `baseCommit..HEAD` diff/patch, Step 4 verification & behavioral evidence.
- **Shared Severity & Dispositions**:
  | Severity | Bucket | Verdict |
  | --- | --- | --- |
  | `blocking` \| `high` \| `medium` | `findings[]` | `FAIL` |
  | `low` \| `recommend` \| `suggest` | `nonBlocking[]` | `PASS` |
  Record prior resolutions in `dispositions[]` (`fixed|rejected|deferred|waived` + `basis`);
  `waived`/`deferred` stay in `reviewGate.unresolvedItems` across `PASS` rounds.
- **Stage 1 · `PMQA`** (`agent-pilot-pmqa`): `PMQA-` IDs; **forbidden from auditing Security** or
  declaring "security verified safe"; emits `securitySurface: true|false` + `securitySurfaceReason`.
- **Stage 2 · `Security`** (`agent-pilot-security`): `Security-` IDs; mandatory when `reviewGate.securityTriggered === true` (`policy === "required"`,
  PMQA `securitySurface: true`, `securitySuggested: true`, or user request). Security-only fixes never reopen passed PMQA.
- **Rounds, `N/A` & Closure Gate**: Per-role 1-based rounds (`roleGate.latestRound`/`failCount`). `N/A` needs non-empty `summary`, forbids
  `findings`/`nonBlocking`, rejected when `required`/`securityTriggered`/pre-PMQA. `reviewGate.closed === true` when all `requiredRoles`
  (`requiredForCompletion: true`; >=1) close; advisory roles (`false`) report in `roleGate` & `unresolvedItems`. Never close/merge/
  `pilot_cleanup` while `closed === false`; follow `reviewGate.nextAction`.

## AGY Compliance Rules

- Default `agyModel`: `"pro"` (`plan`), `"inherit"` elsewhere (`tiers.*`, `review.*`, `plan.reviewAgyModel`); pass fixed tiers (`inherit|pro|flash|flash_lite`) verbatim.
- **`"auto"` Routing** (controller-side only — never pass `"auto"` literally): light/mechanical -> `flash_lite`/`flash`; routine (`small`,
  routine `research`, small/medium PMQA) -> `flash`/`inherit`; heavy/high-risk (`plan`, `large`, complex/concurrency PMQA, every `Security`) ->
  `pro`/`inherit`. Record `"auto-><chosen>"` in `model`/`plannerModel`/`reviewerModel`.
- Never silently switch models on quota/rate-limit errors (report & ask user); never hand `agy` rework to CLI silently.

## Step 6: Rework, Mechanical Closure, Circuit Breaker & Merge

1. **Targeted Rework**: Fix failing role's Must-fix items on authoring engine (`pilot_resume` for CLI/`agy`; settle `agy` via `invoke_subagent`
   in `workdir` + `pilot_update_task`), run Step 4 + `pilot_commit`, then **incremental re-review** on `lastReviewedCommit..HEAD` of failing role.
2. **Mechanical-Only Closure (PMQA only)**: Only for `PMQA` when every open Must-fix is `documentation|dead-code|redundant-test`, fixes alter
   zero runtime behavior/contracts/config/security surfaces and preserve coverage, and all open Must-fix items have `dispositions[].status === "fixed"`
   (never `waived`/`deferred`). After Step 4 + `pilot_commit`, record `PASS` via `pilot_record_pmqa` (omitted or `"agy"` `reviewerEngine`, never
   `"controller"`) and **carry forward `securitySurface: true` + `securitySurfaceReason`** if any prior PMQA round flagged it.
3. **Circuit Breaker**: At `review.<role>.maxRounds` (`maxPmqaRounds`/`maxSecurityRounds`, `1-5`), stop and ask user to escalate, accept risk, or take over.
4. **Merge & Report**: Once `reviewGate.closed === true`, run `pilot_merge(taskId, cwd, strategy: "merge"|"squash"|"ff-only", cleanup: true)`
   (opt-in `push`/`createPr`; never force-push). Report changed files, exact verification commands/exit codes/test counts, concrete behavioral
   evidence (for `evidenceRequirement` / `perf` / `bug`), reviewer engine/model per role/round, per-role verdicts, `N/A` reasons, and all
   `reviewGate.unresolvedItems` (incl. advisory & `waived`/`deferred`).

## Cross-Engine Bake-Off (`pilot_compare`)

1. **Launch (`pilot_compare`)**: Fan out 2–4 isolated `toolProfile: "code"` worktrees across configured engines/models (`pi`, `claude`, `codex`, `agy-cli`, `agy`)
   with 3–6 evaluation rubric criteria (defaults to 4). Stage 0 Plan Gate still applies: `plan.policy === "required"` or `"auto"` with any `tier: "large"`
   (the default) requires an approved same-project `planTaskId` (clones the frozen `PlanRecord` onto every candidate and settles `sourcePlanTask` once
   all launches succeed; rejects `taskKind: "research"` and tier downgrades). Returns `{ compare, candidates, agyCandidates }` immediately (`wait: false`);
   execute any `agyCandidates` in each candidate's `workdir` via `invoke_subagent` + `pilot_update_task`.
2. **Inspect & Judge (`pilot_compare_status`)**: Inspect live diff stats, `forbiddenViolations`, `finalResponsePreview`, and optional unified patches
   (`includePatches: true`), record `judgeNote` entries, or abort an unselected bake-off via `cancel: true`.
3. **Select Winner & Graft (`pilot_select_winner`)**: Promote one non-running candidate into `Commit -> PMQA -> Security -> Merge`; stops running
   losers, captures sanitized `loserSummaries`, and cleans/archives loser worktrees (`cleanupLosers`/`archiveLosers`, default `true`). Optional
   `graftNotes` runs non-blocking rework (`wait: false`) on the winning session (returning `agyResume` if `agy`). Settle any `agy` graft run, then
   complete Step 4 (`pilot_commit`) -> Step 5 (`PMQA` + `Security`) -> Step 6 (`pilot_merge`) on the winning task card.
