[← Back to README](../README.md)

# MCP Tools Reference

## Project-Scoping Rules

All `pilot_*` **task** tools below require a non-empty `cwd` and are strictly project-scoped: the task must belong to the project resolved from `cwd`, and cross-project attempts fail without leaking the other project's metadata. `pilot_list_engines`, `pilot_config_get`, and `pilot_config_set` keep `cwd` optional (global tools), and `pilot_console` / `app_*` keep `cwd` / `projectId` optional so the bare sidebar entrypoint works.

## Engines, Config & Console

| Tool | Purpose |
| --- | --- |
| `pilot_list_engines` | Inspect `pi`, `claude`, `codex`, `agy-cli`, and `agy`: install state, version, capabilities, models/tiers |
| `pilot_config_get` | Inspect effective per-stage routing (global + project overlay) and available engines/models |
| `pilot_config_set` | Update and persist global stage routing, models, effort, and execution defaults |
| `pilot_console` | Open the interactive Agent Pilot desktop console (Project Switcher, `All Projects` view, **Compare** view, **Config** view) |

## Stage 0 Contract Gate

| Tool | Purpose |
| --- | --- |
| `pilot_plan(cwd, title, goal, ...)` | Open a read-only planning task card (`status: "planning"` / `"running"`, default `agyModel: "pro"`, optional `taskKind` incl. `perf` and `evidenceRequirement`) and persist initial `plan.md` |
| `pilot_record_plan(cwd, taskId, ...)` | Record a drafted or revised `PlanSpec` (`v1`, `v2`, ...) with `taskKind` / `evidenceRequirement` on the planning card, sync scope/tier, render `plan.md`, and auto-settle any open `agy` `plan` run |
| `pilot_record_plan_review(cwd, taskId, ...)` | Record an independent read-only Plan Review (Contract Gate) round (`PASS` / `FAIL`, `PLAN-` findings, dispositions) and auto-settle any open `agy` `plan_review` run |
| `pilot_approve_plan(cwd, taskId, decision, ...)` | Record the user approval decision (`approve` / `reject`, with documented circuit-breaker override support) before promotion |

## Execution & Sub-Stages

| Tool | Purpose |
| --- | --- |
| `pilot_dispatch` | Open a new task card (when `plan.policy` allows) or promote an approved `planning` card (`taskId`) onto a mandatory isolated worktree (`1 Task = 1 Card`): freeze `plan.frozenAt` + `baseCommit`, write `brief.md` with `taskKind`-driven execution discipline (`feature` \| `bug` \| `refactor` \| `perf` \| `chore` \| `research`) and optional `evidenceRequirement`, and launch CLI or `agy` execution |
| `pilot_resume(cwd, ...)` | Resume an existing task in-place on the same engine (persisted CLI session or a new host-managed `agy` rework run; also answers `blocked` tasks) |
| `pilot_run_stage(cwd, taskId, stage, prompt, ...)` | Attach a read-only sub-stage (`pmqa` / `security` / `plan` / `plan_review` / `research`) to an existing parent task card in its `workdir` (**1 Task = 1 Card**; never creates a detached `research` card) |
| `pilot_update_task(cwd, taskId, ...)` | Report lifecycle transitions (`running` / `blocked` / `completed` / `failed` / `stopped`), `model`, summaries, or timeline `eventMessage` notes for host-managed `agy` tasks and attached stage runs |
| `pilot_status(cwd, taskId?)` | List the project's tasks, or inspect one task's timeline and stderr tail |
| `pilot_wait(cwd, taskIds, ...)` | Block until asynchronous workers settle or the timeout elapses; every `taskId` is ownership-checked before waiting |
| `pilot_stop(cwd, taskId)` | Stop a running CLI worker (`SIGTERM` → `SIGKILL` fallback) or mark a running host-managed `agy` task / stage run as stopped |

## Git & Integration

| Tool | Purpose |
| --- | --- |
| `pilot_diff(cwd, taskId, ...)` | Compute changes since `baseCommit`, check forbidden files, and evaluate the review whitelist |
| `pilot_commit(cwd, taskId, ...)` | Commit worktree changes cleanly on the `agent-pilot/<taskId>` branch before recording a review |
| `pilot_merge(cwd, taskId, ...)` | Review-gated integration: local merge/squash/ff-only with cleanup, or opt-in push + GitHub PR |
| `pilot_cleanup(cwd, taskId, ...)` | Remove an isolated Git worktree (and optionally its branch) |

## Two-Key Evidence Gate

| Tool | Purpose |
| --- | --- |
| `pilot_record_pmqa(cwd, taskId, ...)` | Record a Stage 1 `PMQA` round (`PASS` / `FAIL` / `N/A`) with `securitySurface` / `securitySurfaceReason`, `reviewerEngine` / `reviewerModel`, optional `runNumber`, findings and dispositions (auto-settles any open matching `agy` `pmqa` stage run); returns `{ task, circuitBreakerHit, reviewGate, roleGate }` where `roleGate` is `reviewGate.pmqa` |
| `pilot_record_security(cwd, taskId, ...)` | Record a Stage 2 `Security` round (`PASS` / `FAIL` / `N/A`) with `reviewerEngine` / `reviewerModel`, optional `runNumber`, findings and dispositions (auto-settles any open matching `agy` `security` stage run); returns `{ task, circuitBreakerHit, reviewGate, roleGate }` where `roleGate` is `reviewGate.security` |

## Cross-Engine Compare (Bake-Off)

All compare tools below require a non-empty `cwd` and enforce project isolation.

| Tool | Purpose |
| --- | --- |
| `pilot_compare(cwd, candidates, title?, planTaskId?, tier?, tierReason?, rubric?, ...)` | Fan out 2–4 isolated `toolProfile: "code"` worktree tasks across configured engines/models with a shared contract and 3–6 evaluation rubric criteria. Optional top-level `tier` (`"small"` \| `"large"`, fallback when a candidate omits `tier`) and `tierReason` (max 300 chars, persisted onto candidate `TaskRecord`s and `brief.md`). Respects Stage 0 Plan Gate (`planTaskId` required when `plan.policy === "required"` or `"auto"` with any resolved candidate `tier: "large"`), clones frozen `PlanRecord` on promotion, and returns `{ compare, candidates, agyCandidates }` (`wait: false` by default) |
| `pilot_compare_status(cwd, compareId?, includePatches?, judgeNote?, cancel?, cancelReason?)` | List project comparisons or inspect one comparison's live diff stats, `forbiddenViolations`, `finalResponsePreview`, and optional unified patches; also records `judgeNote` entries or cancels running candidates (`cancel: true`, rejected after winner selection) |
| `pilot_select_winner(cwd, compareId, winnerTaskId, graftNotes?, cleanupLosers?, archiveLosers?)` | Promote one settled winning candidate into `Commit -> PMQA -> Security -> Merge`, stopping running losers, capturing sanitized `loserSummaries`, and cleaning/archiving loser worktrees/cards. Optional `graftNotes` launches non-blocking rework (`wait: false`) and returns `agyResume` when the winner is `agy` |
