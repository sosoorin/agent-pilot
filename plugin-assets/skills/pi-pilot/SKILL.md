---
name: pi-pilot
description: >
  Orchestrate local `pi` CLI coding workers via the `pi-pilot` MCP tools and
  desktop console: plan and freeze baseline, dispatch scoped English briefs
  (with optional Git worktree isolation), monitor live JSON tool streams,
  run self-checks, and close with an independent read-only PMQA/Security review
  gate. Trigger when delegating coding/refactoring/research tasks to `pi`,
  running parallel `pi` workers, or opening the Pi Pilot console. Skip for
  tiny 1-3 line edits or pure Q&A.
---

# Pi Pilot: Orchestrate `pi` Workers with Lightweight Evidence Gates

**Core Principle**: The Antigravity controller owns planning, baseline freezing, delivery self-check, and independent review; `pi` executes inside an isolated CLI session; an independent read-only reviewer verifies contracts and code quality. Never let `pi` mark its own task as accepted.

**Language Rule**: Always reply to the user in the user's language. Write all `pi_dispatch` briefs, `pi_resume` rework instructions, and `research` subagent review prompts in crisp **English** for maximum precision.

## Tool Selection & Isolation Boundary

| Scenario | Approach | Why |
| --- | --- | --- |
| Scoped implementation, bugfix, refactoring, or heavy coding | `pi_dispatch` (`worktree: false` default) | Offloads execution to `pi`, freezes `baseCommit`, tracks live timeline |
| Parallel multi-module changes or high-risk experiments | `pi_dispatch` with `worktree: true` | Isolates branch `pi-pilot/<taskId>` & external worktree; prevents overlap |
| Tiny 1-3 line edit or pure Q&A | Handle directly without `pi` | Subprocess overhead exceeds value |
| Open interactive desktop dashboard | `pi_console` | Shows live tasks, tool timeline, clickable file diffs, stop/resume |

## 6-Step Distilled Workflow

### Step 1: Plan & Freeze Scope
1. Run `pi_config_get(cwd)` and `pi_list_models` to inspect configured tier defaults (`small`, `large`, `research`, `review.pmqa`, `review.security`) and available `<provider>/<model>` IDs (never guess model names). Per-project `.pi-pilot.json` overlays override global config (`pi_config_set`).
2. Check active tasks via `pi_status` if working in the same repository.
3. Choose isolation mode and tier:
   - Single scoped task -> `worktree: false` (default), `tier: "small"` (or omit to use `config.defaultTier`).
   - Complex / multi-file / high-risk tasks -> `tier: "large"`, and `worktree: true` when parallel or risky.
   - Codebase exploration -> `toolProfile: "read_only"` (auto-selects `tier: "research"`).
4. Define explicit `allowedFiles`, `forbiddenFiles`, `contract`, `acceptanceCriteria`, and `verificationCommand`.

### Step 2: Dispatch Structured Brief
Call `pi_dispatch` with:
- `title`, `cwd`, and optional `tier` (`"small" | "large" | "research"`) or explicit `model` override
- `taskKind`: `"feature" | "bug" | "refactor" | "chore" | "research"`
- `goal`, `allowedFiles`, `forbiddenFiles`, `contract`, `acceptanceCriteria`, `verificationCommand`
- `worktree`: `true` for parallel/risky work, `false` otherwise
- `wait`: `true` for sequential tasks, `false` when fanning out parallel tasks

Optionally call `pi_console` so the user can monitor live tool calls in the side pane.

### Step 3: Monitor & Wait
- For async parallel tasks (`wait: false`), wait with `pi_wait` rather than polling in a tight loop.
- Never trust exit status alone: `pi-pilot` verifies `stopReason === "stop"` and `agent_settled.aborted === false` from `pi --mode json`. If `status` is `"failed"` or `"stopped"`, inspect `pi_status(taskId)` (`events` + `stderrTail`) before deciding whether to resume or abort.

### Step 4: Controller Self-Check (Before Review)
Never forward sloppy output into independent review:
1. Call `pi_diff(taskId, includePatch=true)` and check:
   - `forbiddenViolations` MUST be empty;
   - All changed files match the intended scope.
2. Run the project's `verificationCommand` (build / typecheck / tests) yourself in the task's `workdir` **after** the final edit. Previous test output is stale.
3. When ready to lock an audited baseline range (especially on `worktree: true`), ensure changes are committed cleanly on the task branch.

### Step 5: Lightweight Evidence Gate (Independent Review)
Check `pi_diff.reviewWhitelist`:
- **Not triggered**: Only skip if `reviewWhitelist.required === false` AND no security/external-contract/test-relaxation change exists. Explicitly tell the user: `"Review whitelist not triggered; skipped review"` with `codeFiles` and `codeLines` counts.
- **Triggered**:
  1. Launch a fresh, read-only **`research` subagent** (clean context, isolated from `pi`) for **Stage 1 `PMQA`**:
     - Provide: `workdir`, the rendered brief (`goal`, `contract`, `acceptanceCriteria`, `forbiddenFiles`), `baseCommit..HEAD` diff/patch, and Step 4 verification evidence.
     - Require:
       - **PM check**: every contract clause & acceptance criterion met, zero forbidden modifications;
       - **QA check**: architecture boundaries, correctness, regression risks, real test coverage (no relaxed assertions), only reachable issues introduced/aggravated/masked by this change (never expand scope);
       - **Severity tiers**: Must-fix (`blocking` | `high` | `medium`) -> `FAIL`; Non-blocking (`low` | `recommend` | `suggest`) -> `PASS`;
       - **Security surface check**: `Yes (+ reason)` or `No`.
  2. Record the round with `pi_record_review`.
  3. **Stage 2 `Security`** (only if `PMQA` passed AND security surface check is `Yes`): launch a fresh read-only `research` subagent to trace untrusted inputs and end-to-end exploit chains, then record with `pi_record_review`.

### Step 6: Targeted Rework, Circuit Breaker & Cleanup
1. If `verdict === "FAIL"`:
   - If **all** Must-fix items are purely mechanical (`documentation`, `dead-code`, or `redundant-test`), fix or have `pi` fix them, verify the mechanical evidence directly, and close without re-running the reviewer.
   - Otherwise, call `pi_resume(taskId, message=...)` with exact `[ID] file:line`, trigger condition, and expected fix, plus a requirement to re-run `verificationCommand` (optionally pass `tier: "large"` to escalate complex rework to the `large` model tier).
   - Re-run Step 4 self-check, then run **incremental re-review** on `lastReviewedCommit..HEAD` (verify prior Must-fix items closed and no new regressions introduced; never re-audit untouched code).
2. **Circuit Breaker (2-3 rounds max)**: If `circuitBreakerHit` is true (`>= maxReviewRounds` failed rounds), stop the loop immediately and ask the user whether to: switch to a stronger model (e.g. a stronger reasoning model from `pi_list_models`), accept with documented risk, or take over manually.
3. **Cleanup**: Once verified and merged/accepted, call `pi_cleanup` to remove any temporary worktree (`worktree: true`). Report final changed files, exact verification commands + exit codes + test counts, and review verdict to the user.
