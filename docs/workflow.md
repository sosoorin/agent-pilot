[← Back to README](../README.md)

# Workflow & Engineering Gates

Agent Pilot enforces a task-centric lifecycle across planning, isolated execution, independent review, and integration.

## Task-Centric Model (`1 Task = 1 Card`)

Every top-level task — whether started in Planning via `pilot_plan` and promoted via `pilot_dispatch(taskId, cwd)`, or dispatched directly via `pilot_dispatch` — lives on one Task card across:

`Plan → Plan Review → User Approval → Implement → PMQA → Security → Merge`

- Write-capable execution receives a mandatory isolated Git worktree, frozen `baseCommit`, and persisted `brief.md` and `plan.md`.
- Every `brief.md` embeds deterministic `taskKind`-driven execution discipline (`feature` | `bug` | `refactor` | `perf` | `chore` | `research`, defaulting to `feature`) plus shared minimalism and behavioral-evidence reporting rules, and carries any frozen `evidenceRequirement`.
- Native `agy` tasks execute in-process inside the returned `workdir`, report lifecycle updates via `pilot_update_task`, handle rework via `pilot_resume`, and share the exact same `pilot_diff` / `pilot_commit` / review / `pilot_merge` pipeline as CLI tasks.
- Sub-stages (`pmqa`, `security`, `plan`, `plan_review`, `research`) on an existing task always attach to the parent card via `pilot_run_stage` instead of creating detached `research` cards.

### Cross-Engine Independent Review

Each reviewer runs on the stage's configured engine — attached to the parent task card via `pilot_run_stage` — always isolated from the coding session:

- `pi`, `claude`, `codex`, and `agy-cli` run as fresh read-only CLI invocations with an isolated stage session directory.
- `agy` runs as an optionally live-tracked `research` subagent whose stage run auto-settles when its verdict is recorded.
- Every round records `reviewerEngine`, `reviewerModel`, and optional `runNumber`.

---

## Stage 0: Contract Gate

Before implementation begins on complex (`large`) or policy-`required` tasks, Agent Pilot runs a 3-step Contract Gate on the same card (`1 Task = 1 Card`).

Under `plan.policy`:
- `"auto"` (default): complex/large write tasks require planning, independent read-only Plan Review (`PLAN-` findings + failed-round circuit breaker), and explicit user approval before `pilot_dispatch(taskId, cwd)` launches implementation; `small` or `read_only` tasks dispatched directly record an explicit skipped-plan audit record.
- `"required"`: all write tasks go through the Contract Gate.
- `"skip"`: direct dispatch records an explicit skipped-plan audit record.

### Plan Gate Steps

1. **Stage 0a · Draft Plan (`pilot_plan` → `pilot_record_plan`)**: Runs in-place with `read_only` tools on the configured `plan` stage (`agyModel: "pro"` by default). Persists versioned `PlanSpec` revisions (`v1`, `v2`, ...) including `taskKind` (`feature` | `bug` | `refactor` | `perf` | `chore` | `research`) and optional `evidenceRequirement`, and renders `plan.md`. Omitting `evidenceRequirement` on `v2+` inherits the prior requirement, while passing an empty/whitespace string clears it.
2. **Stage 0b · Independent Plan Review (`pilot_run_stage(stage: "plan_review")` → `pilot_record_plan_review`)**: Fresh read-only reviewer checks codebase grounding, contract & behavioral-evidence completeness (`evidenceRequirement` + `verificationCommand`), scope boundaries, architecture & subtract-before-adding minimalism, tier/verification accuracy, and security boundaries (`PLAN-` IDs, `maxPlanReviewRounds` circuit breaker). Older-version reviews are automatically treated as stale when a new plan revision is recorded.
3. **Stage 0c · User Approval & Freeze (`pilot_approve_plan` / Console Plan tab → `pilot_dispatch(taskId, cwd)`)**: Explicit user confirmation (with optional documented circuit-breaker override) freezes `plan.frozenAt` and the `PlanSpec` contract (including `taskKind` and `evidenceRequirement`), creates the isolated `agent-pilot/<taskId>` worktree, writes `brief.md` referencing `Plan v<N>`, and launches implementation.

---

## Git Workflow

Every write-capable task (`code` / `custom` tool profile) runs on an isolated `agent-pilot/<taskId>` worktree branched from the repo's current branch; `worktree: false` is rejected. Read-only tasks (`read_only`) run in-place by default. The workflow includes active-task overlap warnings and frozen `baseCommit` diffs.

1. **Dispatch** — `pilot_dispatch` branches `agent-pilot/<taskId>` from the repo's current branch and records `baseBranch` on the task. The worktree is created inside the owning project's `projects/<projectId>/worktrees/<taskId>/` directory.
2. **Commit** — The worker leaves changes on its branch; the controller runs `pilot_commit(taskId, cwd, message)` to produce a clean, auditable snapshot before review.
3. **Review** — `pilot_record_pmqa` / `pilot_record_security` (`PASS` / `FAIL`) refuse to run on a dirty worktree and auto-record `reviewedCommit` from the branch HEAD.
4. **Merge** — After `reviewGate.closed === true`, `pilot_merge` integrates the branch: local `merge` / `squash` / `ff-only` into the target branch with worktree + branch cleanup (default), or opt-in `push: true` / `createPr: true` (requires `push: true`) for remote push / GitHub PR.
5. **Push / PR** — Strictly opt-in and never force-pushes.

---

## Two-Key Evidence Gate

Independent review is a **two-key evidence gate**. `PMQA` and `Security` are tracked as **independent per-role gates** in `reviewGate`, and neither may be silently skipped. Tasks with `taskKind` set to `feature`, `bug`, or `perf` always trigger required review in `pilot_diff.reviewWhitelist`.

| Stage | Role | Skill | Finding IDs | Scope |
| --- | --- | --- | --- | --- |
| 1 | `PMQA` | `agent-pilot-pmqa` | `PMQA-` | 8-point rubric: contract compliance, forbidden files, architecture, correctness, regressions, real test coverage & `evidenceRequirement` behavioral proof, realism guardrail, and minimalism/signal-to-noise (minor bloat defaults to `nonBlocking`). **Forbidden from auditing Security** or declaring "security verified safe"; it only emits `securitySurface: true \| false` plus `securitySurfaceReason`. |
| 2 | `Security` | `agent-pilot-security` | `Security-` | Untrusted inputs across trust boundaries and end-to-end exploit chains (authn/authz, injection, path traversal, secrets, deserialization, SSRF, dependency risk). |

### Per-Role Rounds & Policies

- **Per-role rounds**: Every `ReviewRound` carries a `round` that is a **per-role 1-based ordinal** (`1..n` within `PMQA` or within `Security`). Round numbers are never comparable across roles; use `reviewGate.pmqa.latestRound` / `reviewGate.security.latestRound` for the count inside a role. Legacy persisted tasks are normalized on read.
- **Policies** (`review.pmqa.policy` / `review.security.policy`):
  - `auto` — Stage runs whenever it is triggered (PMQA flag / diff whitelist / required security policy).
  - `required` — Stage must always produce a verdict and can never be recorded as `N/A`.
  - `skip` — Stage is optional and may be recorded as `N/A` with a concrete reason.

### Required vs. Advisory Roles

Controlled by `review.<role>.requiredForCompletion` (default `true`):

- `requiredForCompletion: true` — The role is listed in `reviewGate.requiredRoles` and must close (`passed` or `na`) before the gate can close.
- `requiredForCompletion: false` — The role is **advisory**: still evaluated and reported through its `roleGate` and through `reviewGate.unresolvedItems`, but it does not block `reviewGate.closed` or `pilot_cleanup`.
- At least one role must remain required; `pilot_config_set` / `app_save_config` reject a config where both roles are advisory. Project overlays may tighten `false → true` but never weaken it.

### Two-Key `PASS | FAIL | N/A` Accounting

- Record Stage 1 with `pilot_record_pmqa` and Stage 2 with `pilot_record_security`.
- `N/A` requires a non-empty `summary` explaining why the role does not apply and cannot carry `findings` or `nonBlocking` items.
- The backend rejects `Security: N/A` when `securityTriggered === true`, when `review.security.policy === "required"`, or when the Security `N/A` predates a required PMQA round.
- `PMQA` cannot substitute for `Security`, and a `Security` pass does not satisfy the PMQA contract check.

### `securitySurface` Trigger & Incremental Re-Review

Stage 2 is mandatory whenever `reviewGate.securityTriggered === true`, which happens when:
- `review.security.policy === "required"`, OR
- the latest PMQA round set `securitySurface: true`, OR
- `pilot_diff.reviewWhitelist.securitySuggested === true`, OR
- the user explicitly requests it.

Security-only fixes receive an incremental Security re-review on `lastReviewedCommit..HEAD` and do **not** reopen a passed PMQA.

### `reviewGate` State Machine

`pilot_record_pmqa`, `pilot_record_security`, `pilot_status`, and `pilot_diff` return:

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

### Unresolved-Items Reporting & Console Review Tab

Every entry in `reviewGate.unresolvedItems` (non-blocking `low` / `recommend` / `suggest` findings, retained or waived risks, **including items from advisory roles**) and every `N/A` reason recorded for either role must appear in the final report.

See [Desktop Console](./architecture.md#desktop-console) for details on the Console **Review** tab (`PMQA | Security` split panels, gate banner, and unresolved-items view).
