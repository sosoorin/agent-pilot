---
name: agent-pilot-plan
description: >
  Orchestrate Stage 0 Kander-inspired Planning, independent read-only Plan
  Review (CARD_REVIEW), and User Approval (Intake Gate) before freezing the
  contract and dispatching implementation on an isolated worktree. Trigger
  whenever `plan.policy` is `required`, when `plan.policy` is `auto` on a
  `large`/complex write task, or whenever starting a planned task with
  `pilot_plan`.
---

# Agent Pilot · Stage 0 Plan, Plan Review & Intake Approval

**Core Principle**: **1 Task = 1 Card.** Planning, Plan Review, User Approval, Implementation, PMQA, Security, and Merge all live on a **single Task card**. Never open a separate `research` or `plan` card for the same task: start with `pilot_plan`, iterate through revisions and reviews on that card, and promote the approved card into an isolated Git worktree with `pilot_dispatch(taskId, cwd)`.

**Language**: Write all plans, review prompts, and contract specifications in crisp **English**; always present summaries and ask for user confirmation in the user's language.

## Policy & Triggering

Check `pilot_config_get(cwd).config.plan`:

| Field | Default | Meaning |
| --- | --- | --- |
| `engine` / `agyModel` | `agy` / `pro` | Planner routing (`pi`, `claude`, `codex`, or `agy`; `plan` defaults to `agyModel: "pro"`). |
| `policy` | `"auto"` | `"required"`: every write task must pass Plan Gate; `"auto"`: `large`/complex write tasks require planning while `small` or `read_only` may dispatch directly; `"skip"`: planning optional. |
| `requirePlanReview` | `true` | Require an independent read-only Plan Review (`PASS`) before execution. |
| `requireApproval` | `true` | Require explicit user confirmation (`pilot_approve_plan` or Console Plan tab) before freezing & dispatching. |
| `maxPlanReviewRounds` | `3` | Circuit-breaker limit (`1`–`5`) for failed Plan Review rounds. |
| `reviewEngine` / `reviewModel` / ... | inherits `review.pmqa` | Optional dedicated engine/model for Plan Review; falls back to `review.pmqa` for cross-engine diversity. |

Note: Project `.agent-pilot.json` overlays can tighten `policy` (`required` > `auto` > `skip`), `requirePlanReview`, or `requireApproval`, but can never weaken them.

---

## Stage 0a · Draft Plan & Planner `SELF_REVIEW`

1. **Open the planning card**:
   Call `pilot_plan(cwd, title, goal, extraContext?, taskKind?, engine?, model?, thinking?)`.
   - Opens one task card in `planning` lifecycle (`worktree: false`, `toolProfile: "read_only"`).
   - For `agy`, execute natively via `invoke_subagent` with the configured `agyModel` (default `"pro"` — pass fixed tiers verbatim; resolve `"auto"` to `"pro"` for complex planning).
   - For CLI engines (`pi` / `claude` / `codex`), the server runs a read-only planning subprocess and settles back to `status: "planning"`.

2. **Planner `SELF_REVIEW` before persisting**:
   Before calling `pilot_record_plan`, the planner must verify:
   - Every referenced file path, module, function, and type exists in the repo (or is explicitly marked as new).
   - `allowedFiles` covers every file required for implementation and tests; `forbiddenFiles` protects lockfiles, deployment scripts, and unrelated modules.
   - `recommendedTier` (`"small"` or `"large"`) accurately applies the 5 dimensions (`Scope`, `Contract`, `State`, `Security`, `Uncertainty` — choose `"large"` if any applies or when uncertain) with a concise 1-sentence `tierReason`.
   - `contract` specifies exact interfaces, types, edge cases, and failure modes; `acceptanceCriteria` are testable; `verificationCommand` builds, typechecks, and runs the tests.
   - `designDecisions`, `risks`, and `openQuestions` surface trade-offs honestly.

3. **Persist the revision**:
   Call `pilot_record_plan(cwd, taskId, summary, recommendedTier, tierReason, steps, allowedFiles, forbiddenFiles, contract, acceptanceCriteria, verificationCommand?, risks?, openQuestions?, designDecisions?, selfCheckSummary?, plannerEngine?, plannerModel?, runNumber?)`.
   - Creates `v1` (or `v2`, `v3`, ...), updates `plan.md`, syncs `allowedFiles` / `forbiddenFiles` / `verificationCommand` / `modelTier` / `tierReason`, invalidates any prior approval, and auto-settles any active `agy` `plan` stage run.

---

## Stage 0b · Independent Read-Only Plan Review (`CARD_REVIEW`)

Always run as a **fresh, read-only reviewer** isolated from the planner (`pilot_run_stage(taskId, cwd, stage: "plan_review", prompt: "...")` for CLI, or live-tracked `agy` `research` subagent whose stage run auto-settles when `pilot_record_plan_review` runs). Never let the planner rubber-stamp its own plan.

### 6-Point Plan Review Rubric

1. **Codebase Grounding** — every cited path, symbol, signature, and configuration key exists in the workspace or is explicitly marked new.
2. **Contract & Acceptance Completeness** — interface contracts, schemas, state transitions, error handling, and `acceptanceCriteria` leave no material ambiguity.
3. **Scope & File Boundaries** — `allowedFiles` includes every implementation and test target without creeping into unrelated modules; `forbiddenFiles` guards sensitive/off-limits files.
4. **Architecture & Risk Identification** — reuses existing helpers and boundaries (no duplicated truth); migrations, concurrency, backward compatibility, and risks are addressed.
5. **Tier & Verification Accuracy** — `recommendedTier` respects the 5-dimension rule (`large` when any applies or uncertain) and `verificationCommand` genuinely validates the change.
6. **Security & Trust Boundary Check** — untrusted inputs, path traversal, auth/authz, command execution, and secret boundaries are accounted for in the plan.

### Severity Tiers & Finding IDs

| Severity | Bucket | Verdict |
| --- | --- | --- |
| `blocking` | `findings` | `FAIL` |
| `high` | `findings` | `FAIL` |
| `medium` | `findings` | `FAIL` |
| `low` | `nonBlocking` | `PASS` |
| `recommend` | `nonBlocking` | `PASS` |
| `suggest` | `nonBlocking` | `PASS` |

- Use `PLAN-` finding IDs (e.g. `PLAN-1`, `PLAN-2`).
- Backend rules: `PASS` cannot carry `findings[]`; `FAIL` must include at least one item in `findings[]`; `nonBlocking[]` only allows `low | recommend | suggest`.
- Record via `pilot_record_plan_review(cwd, taskId, verdict, summary, findings?, nonBlocking?, dispositions?, reviewerEngine?, reviewerModel?, runNumber?)`.

### Reviewer Prompt Template

```text
You are the independent read-only Plan Reviewer (CARD_REVIEW) for Agent Pilot task <taskId>.
Do not modify files or run mutating commands.

Workdir: <workdir>
Task: <title> (Plan v<version>)
Summary: <summary>
Recommended Tier: <recommendedTier> — <tierReason>

Steps:
<steps>

Allowed files: <allowedFiles>
Forbidden files: <forbiddenFiles>
Contract:
<contract>

Acceptance criteria:
<acceptanceCriteria>

Verification command: <verificationCommand>
Design decisions / Risks / Open questions: ...

Rules:
- Audit against the 6-point Plan Review rubric: Codebase Grounding, Contract & Acceptance Completeness, Scope & File Boundaries, Architecture & Risk Identification, Tier & Verification Accuracy, Security & Trust Boundary Check.
- Verify cited files and symbols directly in <workdir>.
- Severity: blocking|high|medium => FAIL findings[] with PLAN-<n> IDs.
  low|recommend|suggest => PASS with nonBlocking[] PLAN-<n> IDs.
- For revisions > v1, verify dispositions for prior PLAN-<n> findings.

Output:
1. Verdict: PASS | FAIL
2. Summary: 2-4 sentences citing verified files/clauses
3. findings[]: id, severity, location, description
4. nonBlocking[]: id, severity, location, description
5. dispositions[]: findingId, status (fixed|rejected|deferred|waived), basis
```

### Incremental Re-Review & Circuit Breaker

- On `FAIL`: revise the plan to resolve every must-fix `PLAN-` finding and call `pilot_record_plan` (`v2`, `v3`, ...), then run an incremental Plan Review on the new version with `dispositions[]`. Older-version `PASS` rounds are automatically treated as stale.
- **Circuit Breaker**: if `planGate.circuitBreakerHit` becomes true (`reviewFailCount >= maxPlanReviewRounds` without a `PASS` on the current version), stop immediately and ask the user whether to revise fundamentally, escalate the planner model, or approve with an explicit override (`overrideCircuitBreaker: true` + non-empty `note`).

---

## Stage 0c · User Intake Gate & Contract Freeze

1. Present the reviewed plan (`summary`, `steps`, `allowedFiles`, `forbiddenFiles`, `contract`, `recommendedTier` + `tierReason`, `risks`, `openQuestions`, and all `planGate.unresolvedItems`) to the user.
2. When `plan.requireApproval` is `true`, wait for explicit confirmation from the user — never call `pilot_approve_plan(..., decision: "approve")` on your own. (The user may also approve or request revisions directly in the Console **Plan** tab.)
3. Record the decision with `pilot_approve_plan(cwd, taskId, decision: "approve" | "reject", note?, overrideCircuitBreaker?)`.
   - On `"reject"`: revise via `pilot_record_plan` and re-run Plan Review before re-requesting approval.
   - On `"approve"`: `planGate.readyForExecution` becomes `true`.
4. **Promote to Execution**:
   Call `pilot_dispatch(taskId, cwd, ...)` passing the SAME `taskId`.
   - Verifies `planGate.readyForExecution === true`.
   - Sets `plan.frozenAt` (plan revisions, reviews, and approvals are now immutable).
   - Creates the mandatory isolated `agent-pilot/<taskId>` Git worktree, freezes `baseCommit`, writes `brief.md` referencing `Plan v<N>`, and starts implementation (`Run #K` on the same card).
