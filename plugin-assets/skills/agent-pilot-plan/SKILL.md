---
name: agent-pilot-plan
description: >
  Orchestrate Stage 0 Planning, independent read-only Plan Review (`CARD_REVIEW`), and User
  Approval (Intake Gate) before freezing the contract onto an isolated worktree. Trigger when
  `plan.policy` is `required`, when `plan.policy` is `auto` on a `large`/complex write task,
  or when opening a planned task with `pilot_plan`.
---

# Agent Pilot · Stage 0 Plan, Plan Review & Intake Approval

- **Safety Stops**: `cwd` required; never `pilot_dispatch` a separate card for planning/review (`1 Task = 1 Card`); never self-approve;
  promote only via `pilot_dispatch(taskId, cwd)` after `readyForExecution === true`.
- **Shared & Language**: Follow `agent-pilot` for `cwd` scoping, AGY `"auto"` routing/provenance, and `pilot_run_stage`. Write plans,
  contracts, and prompts in crisp English; present summaries and ask approval in the user's language.

## Policy & Config (`pilot_config_get(cwd).config.plan`)

- `engine`/`agyModel` (`agy`/`"pro"` default); `policy` (`"auto"` default | `"required"` | `"skip"`);
  `requirePlanReview` (`true`), `requireApproval` (`true`), `maxPlanReviewRounds` (`1-5`,
  default `3`); `reviewEngine`/`reviewModel`/`reviewThinking`/`reviewAgyModel` -> `review.pmqa`.
- Project `.agent-pilot.json` overlays tighten `policy` (`required > auto > skip`), `requirePlanReview`, and `requireApproval`, never weaken them.

## Stage 0a · Draft Plan & `SELF_REVIEW`

1. Open via `pilot_plan(cwd, title, goal, extraContext?, taskKind?, engine?, model?, thinking?)`
   (`read_only`, `worktree: false`; `agy` defaults `"pro"`, `"auto"` -> `"pro"`).
2. Planner `SELF_REVIEW`: (a) ground paths/symbols in repo (or mark new); (b) `allowedFiles` covers impl + tests & `forbiddenFiles` guards
   lockfiles/scripts/unrelated code; (c) 5-dim `recommendedTier` (`small|large`, hard fallback `large`) + 1-sentence `tierReason`; (d) testable
   `contract`, `acceptanceCriteria`, `verificationCommand`; (e) honest `designDecisions`/`risks`/`openQuestions`.
3. Persist via `pilot_record_plan(cwd, taskId, summary, recommendedTier, tierReason, steps, allowedFiles, forbiddenFiles, contract,
   acceptanceCriteria, verificationCommand?, risks?, openQuestions?, designDecisions?, selfCheckSummary?, plannerEngine?, plannerModel?, runNumber?)`
   (`v1`, `v2`, ...; updates `plan.md`; invalidates prior approval/older reviews; auto-settles active `agy` `plan`).

## Stage 0b · Independent Plan Review (`CARD_REVIEW`)

Run a fresh read-only reviewer via `pilot_run_stage(taskId, cwd, stage: "plan_review", prompt)` (per `agent-pilot`), auditing 6 rubric axes:
(1) **Codebase Grounding**, (2) **Contract & Acceptance Completeness**, (3) **Scope & File Boundaries**, (4) **Architecture & Risk Identification**,
(5) **Tier & Verification Accuracy**, (6) **Security & Trust Boundary Check**.

- Use `PLAN-` IDs (`agent-pilot` severity tiers) via `pilot_record_plan_review(cwd, taskId, verdict,
  summary, findings?, nonBlocking?, dispositions?, reviewerEngine?, reviewerModel?, runNumber?)`
  (`PASS` forbids `findings[]`; `FAIL` requires `findings[]`; `nonBlocking[]` only
  `low|recommend|suggest`).
- On `FAIL`, revise via `pilot_record_plan` (`v2+`) and re-review with `dispositions[]` (older `PASS` stale). At `maxPlanReviewRounds`
  (`circuitBreakerHit`), stop and ask user to revise, escalate, or override (`overrideCircuitBreaker: true` + non-empty `note`).

```text
Independent read-only Plan Reviewer (CARD_REVIEW) for task <taskId> (<title>, Plan v<version>). Do not modify files.
Workdir: <workdir> | Tier: <recommendedTier> — <tierReason>
Summary: <summary> | Steps: <steps>
Allowed: <allowedFiles> | Forbidden: <forbiddenFiles>
Contract: <contract>
Acceptance: <acceptanceCriteria> | Verification: <verificationCommand>
Decisions / Risks / Open questions: <designDecisions / risks / openQuestions>
Rules:
- Audit all 6 rubric axes (grounding, contract/acceptance, scope/boundaries, architecture/risks, tier/verification, security/trust boundaries).
- Verify cited files and symbols directly in <workdir>.
- Severity: blocking|high|medium => FAIL findings[] (PLAN-<n>); low|recommend|suggest => PASS nonBlocking[] (PLAN-<n>); check dispositions for > v1.
Output: Verdict (PASS|FAIL), Summary (2-4 sentences citing verified paths/clauses), findings[], nonBlocking[], dispositions[].
```

## Stage 0c · User Intake Gate & Contract Freeze

1. Present reviewed plan (`summary`, `steps`, `allowedFiles`, `forbiddenFiles`, `contract`,
   `recommendedTier` + `tierReason`, `risks`, `openQuestions`, `planGate.unresolvedItems`).
2. When `plan.requireApproval` is `true`, wait for explicit user approval, then call
   `pilot_approve_plan(cwd, taskId, decision: "approve"|"reject", note?, planVersion?,
   overrideCircuitBreaker?)`.
3. On `"reject"`, revise via `pilot_record_plan` and re-review. On `"approve"` (`readyForExecution ===
   true`), promote via `pilot_dispatch(taskId, cwd, ...)` (`plan.frozenAt`, worktree, `baseCommit`,
   `brief.md`).
