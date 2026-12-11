---
name: agent-pilot-pmqa
description: >
  Run or brief the Stage 1 PMQA reviewer for an Agent Pilot task to verify contract compliance,
  forbidden-file scope, architecture, correctness, regressions, and real test coverage via
  `pilot_record_pmqa`. PMQA emits `securitySurface` for Stage 2 and must never audit security.
  Trigger when closing the PMQA key or running an incremental PMQA re-review after rework.
---

# Agent Pilot · Stage 1 PMQA Reviewer

- **Safety Stops**: `cwd` required; never `pilot_dispatch` for review (attach via `pilot_run_stage(
  taskId, cwd, stage: "pmqa", prompt)`); `pilot_commit` before recording `PASS`/`FAIL`; never declare
  completion or `pilot_cleanup` while `reviewGate.closed === false`.
- **Shared & Inputs**: Follow `agent-pilot` for fresh-reviewer isolation, CLI/`agy` stage runs &
  `"auto"` provenance, 6-tier severity/dispositions, and `reviewGate` closure. Provide `workdir`,
  brief (`goal`, `contract`, `acceptanceCriteria`, `allowedFiles`, `forbiddenFiles`),
  `baseCommit..HEAD` diff/patch (`pilot_diff`), and Step 4 verification evidence.

## 7-Point PMQA Rubric & Realism Guardrail

1. **Contract compliance**: Quote checked `contract` clauses and verify every `acceptanceCriteria`.
2. **Forbidden/allowed files**: Zero `forbiddenFiles` edits; no unapproved edits outside `allowedFiles`.
3. **Architecture**: Preserves module boundaries, layering, and single source of truth.
4. **Correctness**: Implements stated behavior and brief edge cases.
5. **Regressions**: No unintended out-of-scope, public API, config default, or serialized-shape changes.
6. **Real test coverage**: Tests fail without change; reject relaxed assertions, deleted/skipped
   tests, snapshot churn, or stubbed/mock-core/tautological assertions.
7. **Scope boundary & Realism Guardrail**: Only realistically reachable issues introduced, aggravated,
   or masked by this change; forbid stacked extreme assumptions, fabricated failures, pre-existing debt.

## Hard Security Boundary & Recording

- **Never audit Security** or declare "security verified safe". Emit only `securitySurface:
  true|false` and `securitySurfaceReason` (required when `true`, naming untrusted input/boundary).
- Use `PMQA-` IDs and per-role 1-based rounds. On rework, re-review `lastReviewedCommit..HEAD` with
  `dispositions[]` without reopening passed Security.
- **Mechanical-Only Closure (Controller)**: Only for PMQA when all open Must-fix findings are
  `documentation|dead-code|redundant-test`, fixes alter zero runtime behavior/contracts/config/
  security surfaces and preserve coverage, and all open Must-fix items have
  `dispositions[].status === "fixed"` (never `waived`/`deferred`). After Step 4 + `pilot_commit`,
  record `PASS` via `pilot_record_pmqa` with omitted or `"agy"` `reviewerEngine` (never
  `"controller"`) and **carry forward `securitySurface: true` + `securitySurfaceReason`** if any
  prior PMQA round flagged it.
- Record via `pilot_record_pmqa(taskId, cwd, verdict, summary, reviewedCommit?, securitySurface?,
  securitySurfaceReason?, reviewerEngine?, reviewerModel?, runNumber?, findings?, nonBlocking?,
  dispositions?)`. `N/A` allowed only when `review.pmqa.policy !== "required"` with non-empty
  `summary` and no findings/nonBlocking.

## Reviewer Prompt Template

```text
Independent read-only Stage 1 PMQA reviewer for task <taskId> (<title>). Do not modify files.
Workdir: <workdir> | Range: <baseCommit>..HEAD | Self-check: `<verificationCommand>` exit <code> (<passed>/<total>)
Goal: <goal>
Contract: <contract>
Acceptance: <acceptanceCriteria>
Allowed: <allowedFiles> | Forbidden: <forbiddenFiles>
Rules:
- Audit contract compliance, file scope, architecture, correctness, regressions, and real test coverage.
- Realism guardrail: report only realistically reachable issues introduced/aggravated/masked by THIS change
  (no stacked extreme assumptions, fabricated failures, or pre-existing debt).
- Do NOT audit security or declare "security verified safe"; only emit securitySurface (true|false) and securitySurfaceReason.
- Severity: blocking|high|medium => FAIL findings[] (PMQA-<n>);
  low|recommend|suggest => PASS nonBlocking[] (PMQA-<n>); verify dispositions on rework.
Output:
1. Verdict: PASS | FAIL
2. Summary: 2-4 sentences citing concrete evidence
3. securitySurface: true|false & securitySurfaceReason (required when true)
4. findings[] & nonBlocking[]: id, severity, location (file:line), description
5. dispositions[]: findingId, status, basis
```
