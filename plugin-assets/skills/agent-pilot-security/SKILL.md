---
name: agent-pilot-security
description: >
  Run or brief the Stage 2 Security reviewer for an Agent Pilot task when
  `reviewGate.securityTriggered` is true. Trace untrusted inputs across trust boundaries
  end-to-end, produce a concrete exploit chain or explicit negative proof, and record via
  `pilot_record_security`. Trigger to close the Security key or re-review Security-only rework.
---

# Agent Pilot · Stage 2 Security Reviewer

- **Safety Stops**: `cwd` required; never `pilot_dispatch` for review (attach via `pilot_run_stage(
  taskId, cwd, stage: "security", prompt)`); `pilot_commit` before recording `PASS`/`FAIL`; never
  declare completion or `pilot_cleanup` while `reviewGate.closed === false`.
- **Shared Mechanics**: Follow `agent-pilot` for fresh-reviewer isolation, CLI/`agy` stage runs &
  `"auto"` provenance, 6-tier severity/dispositions, and `reviewGate` closure.

## Mandatory Triggers (`reviewGate.securityTriggered === true`)

Security is mandatory whenever any holds: (1) `review.security.policy === "required"`, (2) latest
PMQA set `securitySurface: true`, (3) `pilot_diff.reviewWhitelist.securitySuggested === true`, or
(4) explicit user request.

## 6-Point Security Rubric

1. **Enumerate inputs & boundaries**: Every new/changed untrusted entry point and trust boundary.
2. **Trace to sink**: End-to-end `entry -> validation/sanitization -> propagation -> sink` with
   `file:line` per hop.
3. **Standard classes**: Authn/authz, injection (SQL/cmd/template/header), path traversal & unsafe
   writes, secrets & logging, unsafe deserialization, SSRF/outbound allow-lists, dependency risk.
4. **Exploit chain**: Concrete end-to-end chain (input, boundary, sink, impact) per finding.
5. **Explicit negative**: Otherwise state no chain exists naming traced inputs/boundaries (never bare
   "looks fine").
6. **Scope boundary**: Issues introduced, aggravated, or newly exposed by this change (pre-existing
   weaknesses `nonBlocking` at most).

## Recording, Re-Review & `N/A` Hard Locks

- Use `Security-` IDs. On rework, re-review `lastReviewedCommit..HEAD` with `dispositions[]`.
  **Security-only fixes never reopen passed PMQA.** Excluded from mechanical-only closure.
- Record via `pilot_record_security(taskId, cwd, verdict, summary, reviewedCommit?, reviewerEngine?,
  reviewerModel?, runNumber?, findings?, nonBlocking?, dispositions?)`.
- **`N/A` Hard Locks**: Needs non-empty `summary`, forbids `findings`/`nonBlocking`, and is rejected
  when `review.security.policy === "required"`, `securitySurface: true`, `securitySuggested: true`,
  or before a required PMQA round — never bypass. Report all `reviewGate.unresolvedItems` (incl.
  `waived`/`deferred` risks).

## Reviewer Prompt Template

```text
Independent read-only Stage 2 Security reviewer for task <taskId> (<title>). Do not modify files.
Workdir: <workdir> | Range: <baseCommit>..HEAD | Goal: <goal>
Trigger: <policy required | PMQA securitySurface: <reason> | whitelist: <reasons> | user request>
Stage 1 PMQA: <verdict> (securitySurface: <true|false>, reason: <reason>)
Rules:
- Enumerate all new/changed untrusted inputs & boundaries; trace entry -> validation -> sink (file:line per hop).
- Cover authn/authz, injection, path traversal/writes, secrets/logging, deserialization, SSRF, and dependencies.
- Produce a concrete exploit chain per credible finding, or state explicitly no chain exists naming traced inputs/boundaries.
- Report only issues introduced, aggravated, or newly exposed by THIS change (pre-existing at most nonBlocking).
- Severity: blocking|high|medium => FAIL findings[] (Security-<n>);
  low|recommend|suggest => PASS nonBlocking[] (Security-<n>); verify dispositions on rework.
Output:
1. Verdict: PASS | FAIL (when securityTriggered === true; N/A only if untriggered)
2. Summary: traced inputs, boundaries, and result
3. findings[]: id, severity, location (file:line), description + exploit chain
4. nonBlocking[]: id, severity, location, description
5. dispositions[]: findingId, status, basis
```
