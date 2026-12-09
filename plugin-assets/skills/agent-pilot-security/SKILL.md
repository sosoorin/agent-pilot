---
name: agent-pilot-security
description: >
  Run or brief the Stage 2 Security reviewer for an Agent Pilot task. Use when
  `reviewGate.securityTriggered` is true (policy `required`, PMQA
  `securitySurface: true`, a security-sensitive diff, or an explicit user
  request) and the controller must trace untrusted input across trust
  boundaries end-to-end, produce a concrete exploit chain or state explicitly
  that none exists, and record the verdict with `pilot_record_security`.
  Trigger when closing the Security key of the two-key review gate or when an
  incremental Security re-review is needed after Security-only rework.
---

# Agent Pilot · Stage 2 Security Reviewer

**Role**: Independent, read-only trust-boundary gate. You audit whether untrusted input
can cross a boundary and reach a dangerous sink. You do not re-do PMQA's contract check,
and you do not reopen a PMQA key that already passed.

**Independence & 1 Task = 1 Card**: Always run as a **fresh** reviewer isolated from the coding worker. Never resume the coding session for review. Prefer a different engine than the one that wrote the code. **NEVER use `pilot_dispatch` for Security review** (it would create a separate detached `research` card); always attach the review run to the parent `taskId` via `pilot_run_stage`.

- Stage engine `pi` / `claude` / `codex` →
  `pilot_run_stage(taskId, cwd, stage: "security", prompt: "...")`. Runs a fresh read-only CLI reviewer inside the parent task's `workdir` with an isolated stage session directory while preserving the parent task's engine, model, session, and pre-stage status.
- Stage engine `agy` → optionally call `pilot_run_stage(taskId, cwd, stage: "security", prompt: "...")` first so the Console shows the live Security stage on the parent task card (returns `{ task, run, workdir, agyExecution }`), then run `invoke_subagent("research", Model=<configured agyModel>)` in a clean Antigravity context. When `agyModel === "auto"`, resolve it to a concrete `invoke_subagent` `Model` (`flash_lite` | `flash` | `pro` | `inherit`) based on the complexity of this review (never pass `"auto"` literally), and record `reviewerModel: "auto-><chosen>"` when reporting the round. Recording the verdict via `pilot_record_security` automatically settles any open matching `agy` `security` stage run and links its `runNumber`.

**Language**: Write the review brief in crisp English and answer the user in their
language.

## When Security is mandatory

Security is **mandatory whenever `reviewGate.securityTriggered === true`**, i.e. any of:

1. `review.security.policy === "required"`, OR
2. the latest PMQA round set `securitySurface: true` (see `securitySurfaceReason`), OR
3. `pilot_diff.reviewWhitelist.securitySuggested === true` (auth, crypto, secrets,
   dependency manifests, shell/exec, path handling, network entry points, …), OR
4. the user explicitly requests a security review.

The controller must run this stage rather than bypass it. `pilot_record_security` rejects
`N/A` while any of the above holds.

## Stage 2 Security Rubric

Trace **untrusted inputs across trust boundaries end-to-end**:

1. **Enumerate inputs** — every new or changed entry point that accepts data from outside
   the trust boundary: HTTP handlers, CLI args, file/path inputs, env vars, deserialized
   payloads, webhooks, IPC, third-party responses, template/SQL/shell sinks.
2. **Trace to sink** — for each named input: entry point → validation/sanitization →
   propagation → dangerous sink. Name the files and lines at each hop.
3. **Cover the standard classes** — authn/authz (including missing authorization checks),
   injection (SQL/command/template/header), path traversal and unsafe file writes,
   secrets handling and logging, unsafe deserialization, SSRF / outbound request
   allow-lists, and dependency risk (new or bumped packages).
4. **Produce an exploit chain** — for every credible finding, state the concrete
   end-to-end chain: attacker-controlled input, the boundary crossed, the sink reached,
   and the resulting impact.
5. **Or state none exists explicitly** — when a boundary is safe, say so by naming the
   inputs and boundaries you traced and why the chain cannot complete. "Looks fine" with
   no named inputs is not acceptable evidence.
6. **Scope boundary** — only issues **introduced, aggravated, or newly exposed by this
   change**. Pre-existing unrelated weaknesses may be noted as `nonBlocking` at most.

### Severity tiers

| Severity | Bucket | Verdict |
| --- | --- | --- |
| `blocking` | `findings` | `FAIL` |
| `high` | `findings` | `FAIL` |
| `medium` | `findings` | `FAIL` |
| `low` | `nonBlocking` | `PASS` |
| `recommend` | `nonBlocking` | `PASS` |
| `suggest` | `nonBlocking` | `PASS` |

Rules enforced by the backend:

- A `PASS` may **not** carry `findings`; if any Must-fix item exists, record `FAIL`.
- `nonBlocking` items may only use `low` / `recommend` / `suggest`.
- Use `Security-` finding IDs (e.g. `Security-1`) so rounds correlate across rework.

## Incremental re-review

On rework, re-review **only** `lastReviewedCommit..HEAD`:

- confirm each prior `Security-` Must-fix item is actually closed, citing the fix;
- check the rework introduced no new exposure (new input path, weakened check, new sink);
- record prior resolutions in `dispositions` (`fixed` / `rejected` / `deferred` /
  `waived`) with a `basis`;
- **Security-only fixes do not reopen a passed PMQA.** Keep the PMQA pass intact and
  re-review only the Security key.

## Reviewer brief / prompt template

```text
You are the independent Stage 2 Security reviewer for Agent Pilot task <taskId>.
You are read-only: do not modify files, do not run mutating commands.

Workdir: <workdir>
Task: <title>
Goal: <goal>

Trigger: <policy required | PMQA securitySurface: <reason> | diff whitelist: <reasons>>

Review range: <baseCommit>..HEAD  (diff and patch attached / available via `pilot_diff(taskId, cwd, includePatch: true)`)
Stage 1 PMQA verdict: <verdict> (securitySurface: <true|false>, reason: <reason>)

Rules:
- Enumerate every new/changed untrusted input and trust boundary.
- Trace each one end-to-end: entry point -> validation/sanitization -> sink.
- Cover authn/authz, injection, path traversal, secrets, deserialization, SSRF,
  and dependency risk.
- For each credible issue produce a concrete end-to-end exploit chain; otherwise
  state explicitly that no chain exists for the named inputs and boundaries.
- Only report issues introduced, aggravated, or newly exposed by THIS change.
- Severity: blocking|high|medium => FAIL findings with Security-<n> IDs.
  low|recommend|suggest => PASS with nonBlocking Security-<n> items.

Output:
1. Verdict: PASS | FAIL | N/A
2. Summary: what was traced (name the inputs and boundaries) and the result
3. findings[]: id, severity, location (file:line), description + exploit chain
4. nonBlocking[]: id, severity (low|recommend|suggest), location, description
5. dispositions[] for previously reported Security findings
```

## Recording the round

**Project scoping**: `pilot_record_security` requires `cwd`; the task must belong to the project resolved from `cwd` (the canonical main worktree root of the repository), otherwise the call is rejected.


**Pre-review commit gate**: before recording a `PASS` / `FAIL`, the controller must
commit the worktree cleanly with `pilot_commit(taskId, cwd, message)` (Conventional Commit
message) so `reviewedCommit` matches the audited snapshot; `pilot_record_security` rejects
a `PASS` / `FAIL` while the worktree is dirty. After rework, commit the new snapshot again
before the incremental re-review.

Record the verdict exactly once per round with `pilot_record_security`:

```json
{
  "taskId": "<taskId>",
  "cwd": "<project directory (required) - resolves the owning project>",
  "verdict": "FAIL",
  "summary": "Traced request body -> parseBody -> SQL sink in src/db/query.ts:88; string concat allows injection.",
  "reviewedCommit": "<HEAD sha of the reviewed range>",
  "reviewerEngine": "codex",
  "reviewerModel": "gpt-5-codex",
  "runNumber": 3,
  "findings": [
    { "id": "Security-1", "severity": "blocking", "location": "src/db/query.ts:88", "description": "..." }
  ],
  "nonBlocking": [
    { "id": "Security-2", "severity": "recommend", "location": "src/log.ts:12", "description": "..." }
  ],
  "dispositions": [
    { "findingId": "Security-1", "status": "fixed", "basis": "src/db/query.ts:88 now uses a parameterized query" }
  ]
}
```

The tool returns `{ task, circuitBreakerHit, reviewGate, roleGate }`, where `roleGate`
is `reviewGate.security` (`status`, `closed`, `requiredForCompletion`,
`circuitBreakerHit`, `nextAction`, `roundCount`, `failCount`, `maxRounds`, `latestRound`, …). Round numbers are
per-role ordinals (`1..n` within `Security`). `runNumber` is optional — when omitted, the backend auto-links the latest attached `security` stage run and auto-settles any open matching `agy` `security` stage run.

### `N/A` rules

- `N/A` requires a non-empty `summary` explaining why no security surface applies.
- `N/A` cannot carry `findings` or `nonBlocking` items — record `PASS` instead.
- `N/A` is rejected when `review.security.policy === "required"`, when the latest PMQA
  round set `securitySurface: true`, when the diff whitelist set
  `securitySuggested: true`, or when it would be recorded before a required PMQA round.
- Never attempt to bypass these checks; run the Security stage instead.

- Do not declare completion or run `pilot_cleanup` while `reviewGate.closed === false`.
- Follow `reviewGate.nextAction`; report every `reviewGate.unresolvedItems` entry
  (including retained `waived` / `deferred` risks) in the final summary.
