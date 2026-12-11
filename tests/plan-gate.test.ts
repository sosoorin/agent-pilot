import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  DEFAULT_CONFIG,
  loadEffectiveConfig,
  resolveStageExecutionTarget,
  saveGlobalConfig,
} from "../src/config.js";
import {
  evaluatePlanGate,
  maxPlanReviewRoundsFor,
  planPolicyFor,
  renderPlanMarkdown,
  requirePlanApprovalFor,
  requirePlanReviewFor,
  validatePlanReviewInput,
} from "../src/plan-gate.js";
import { AgentRunner } from "../src/runner.js";
import { TaskStore } from "../src/store.js";
import type { AgentPilotConfig, PlanRecord, TaskRecord } from "../src/types.js";

function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-pilot-pg-${label}-`));
}

function initGitRepo(repoDir: string): string {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
}

function writeFakePiBin(
  dir: string,
  recordFile: string,
  opts: { mode?: "success" | "fail" | "slow" } = {},
): string {
  const scriptPath = path.join(dir, "fake-pi.mjs");
  const mode = opts.mode ?? "success";
  const script = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--list-models")) {
  console.log("provider  model  context  maxOut");
  console.log("fake-provider  fake-model  200k  8k");
  process.exit(0);
}
if (args.includes("--version")) {
  console.log("0.0.1-fake");
  process.exit(0);
}

const rec = { cwd: process.cwd(), args };
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(rec) + "\\n", "utf8");

const sdIdx = args.indexOf("--session-dir");
const sessionId = "plan-sess-" + Math.random().toString(16).slice(2, 8);
if (sdIdx >= 0 && args[sdIdx + 1]) {
  const sessionDir = args[sdIdx + 1];
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, sessionId + ".jsonl"), "{}\\n", "utf8");
}

console.log(JSON.stringify({ type: "session", id: sessionId }));

if (${JSON.stringify(mode)} === "slow") {
  setTimeout(() => process.exit(0), 10000);
} else if (${JSON.stringify(mode)} === "fail") {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "Simulated planning CLI failure",
      content: [],
      usage: { input: 20, output: 5, totalTokens: 25, cost: { total: 0.001 } }
    }
  }));
  process.exit(1);
} else {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Completed in " + process.cwd() }],
      usage: { input: 50, output: 15, totalTokens: 65, cost: { total: 0.002 } }
    }
  }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  process.exit(0);
}
`;
  fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: "20261209-plan-test",
    title: "Plan test task",
    status: "planning",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    cwd: "/tmp/repo",
    projectId: "proj-test",
    projectName: "repo",
    projectRoot: "/tmp/repo",
    worktree: false,
    isGitRepo: true,
    engine: "agy",
    model: "pro",
    agyModel: "pro",
    modelTier: "large",
    toolProfile: "read_only",
    tools: "read,grep,find,ls",
    isolateContext: false,
    keepProjectContext: false,
    sessionDir: "/tmp/sessions",
    taskKind: "feature",
    allowedFiles: [],
    forbiddenFiles: [],
    overlapWarnings: [],
    maxPmqaRounds: 3,
    maxSecurityRounds: 3,
    runs: [],
    reviews: [],
    ...overrides,
  };
}

function makeConfig(planOverrides: Partial<AgentPilotConfig["plan"]> = {}): AgentPilotConfig {
  return {
    ...DEFAULT_CONFIG,
    plan: {
      ...DEFAULT_CONFIG.plan,
      ...planOverrides,
    },
  };
}

test("plan-gate unit helpers evaluate policy, stale reviews/approvals, circuit breaker, and unresolved items", () => {
  const cfg = makeConfig({ policy: "auto", requireApproval: true, requirePlanReview: true, maxPlanReviewRounds: 2 });
  assert.equal(planPolicyFor(cfg), "auto");
  assert.equal(requirePlanApprovalFor(cfg), true);
  assert.equal(requirePlanReviewFor(cfg), true);
  assert.equal(maxPlanReviewRoundsFor(makeTask(), cfg), 2);

  // 1. Read-only legacy task without task.plan -> skipped & ready.
  const roGate = evaluatePlanGate(makeTask({ status: "completed", toolProfile: "read_only", plan: undefined }), cfg);
  assert.equal(roGate.status, "skipped");
  assert.equal(roGate.readyForExecution, true);
  assert.equal(roGate.required, false);

  // 2. Read-only task with skipped plan remains ready even under policy=required.
  const roSkippedGate = evaluatePlanGate(
    makeTask({
      status: "completed",
      toolProfile: "read_only",
      plan: {
        status: "skipped",
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        maxPlanReviewRounds: 3,
        skipReason: "Read-only inspection",
        skippedAt: "2026-12-09T00:00:00.000Z",
        currentVersion: 0,
        revisions: [],
        reviews: [],
      },
    }),
    makeConfig({ policy: "required" }),
  );
  assert.equal(roSkippedGate.readyForExecution, true);
  assert.equal(roSkippedGate.required, false);

  // 3. Plan v1 drafted -> FAIL round -> PASS round -> v2 drafted invalidates v1 review & approval.
  const plan: PlanRecord = {
    status: "approved",
    policy: "auto",
    requireApproval: true,
    requirePlanReview: true,
    maxPlanReviewRounds: 2,
    currentVersion: 1,
    revisions: [
      {
        version: 1,
        summary: "Initial plan",
        recommendedTier: "large",
        tierReason: "Touches shared runner state",
        goal: "Implement Plan stage",
        steps: [{ title: "Step 1", description: "Edit runner", files: ["src/runner.ts"] }],
        allowedFiles: ["src/runner.ts"],
        forbiddenFiles: ["package.json"],
        contract: "Preserve 1 Task = 1 Card",
        acceptanceCriteria: ["Tests pass"],
        createdAt: "2026-12-09T00:01:00.000Z",
      },
    ],
    reviews: [
      {
        round: 1,
        planVersion: 1,
        verdict: "FAIL",
        recordedAt: "2026-12-09T00:02:00.000Z",
        summary: "Missing error case",
        findings: [
          {
            id: "PLAN-1",
            severity: "high",
            location: "Step 1",
            description: "Handle frozen plan guard",
          },
        ],
        nonBlocking: [
          {
            id: "PLAN-2",
            severity: "suggest",
            location: "Step 1",
            description: "Mention telemetry",
          },
        ],
      },
    ],
  };

  const failGate = evaluatePlanGate(makeTask({ plan }), cfg);
  assert.equal(failGate.planReviewPassed, false);
  assert.equal(failGate.readyForExecution, false);
  assert.equal(failGate.unresolvedItems.length, 2);
  assert.equal(failGate.unresolvedItems[0]?.kind, "open_finding");
  assert.equal(failGate.unresolvedItems[1]?.kind, "non_blocking");
  assert.match(failGate.nextAction, /Revise Plan v1/);

  // Pass round with deferred non-blocking disposition + approval makes v1 ready.
  plan.reviews.push({
    round: 2,
    planVersion: 1,
    verdict: "PASS",
    recordedAt: "2026-12-09T00:03:00.000Z",
    summary: "All findings addressed",
    findings: [],
    nonBlocking: [],
    dispositions: [
      { findingId: "PLAN-1", status: "fixed", basis: "Added frozen guard" },
      { findingId: "PLAN-2", status: "deferred", basis: "Defer telemetry note" },
    ],
  });
  plan.approval = {
    status: "approved",
    decidedAt: "2026-12-09T00:04:00.000Z",
    planVersion: 1,
    approvedBy: "user",
  };
  const v1ApprovedGate = evaluatePlanGate(makeTask({ plan }), cfg);
  assert.equal(v1ApprovedGate.planReviewPassed, true);
  assert.equal(v1ApprovedGate.approved, true);
  assert.equal(v1ApprovedGate.readyForExecution, true);
  assert.equal(v1ApprovedGate.unresolvedItems.some((u) => u.id === "PLAN-2" && u.kind === "retained_risk"), true);

  // Revising to v2 invalidates v1 review & v1 approval!
  plan.currentVersion = 2;
  plan.status = "drafted";
  const v1Plan = plan.revisions[0];
  assert.ok(v1Plan);
  plan.revisions.push({
    ...v1Plan,
    version: 2,
    summary: "Updated plan",
    createdAt: "2026-12-09T00:05:00.000Z",
  });
  const staleGate = evaluatePlanGate(makeTask({ plan }), cfg);
  assert.equal(staleGate.planReviewPassed, false);
  assert.equal(staleGate.approved, false);
  assert.equal(staleGate.readyForExecution, false);
  assert.match(staleGate.nextAction, /Run independent read-only Plan Review on Plan v2/);

  // Circuit breaker on maxPlanReviewRounds=2: second FAIL triggers circuitBreakerHit.
  plan.reviews.push({
    round: 3,
    planVersion: 2,
    verdict: "FAIL",
    recordedAt: "2026-12-09T00:06:00.000Z",
    summary: "Still incomplete",
    findings: [{ id: "PLAN-3", severity: "medium", location: "Contract", description: "Missing boundary" }],
    nonBlocking: [],
  });
  const cbGate = evaluatePlanGate(makeTask({ plan }), cfg);
  assert.equal(cbGate.reviewFailCount, 2);
  assert.equal(cbGate.circuitBreakerHit, true);
  assert.equal(cbGate.readyForExecution, false);
  assert.match(cbGate.nextAction, /circuit breaker hit/i);

  // Documented override unlocks readyForExecution when approved on currentVersion.
  plan.approval = {
    status: "approved",
    decidedAt: "2026-12-09T00:07:00.000Z",
    planVersion: 2,
    note: "Accepted residual risk manually",
    approvedBy: "user",
  };
  const overrideGate = evaluatePlanGate(makeTask({ plan }), cfg);
  assert.equal(overrideGate.readyForExecution, true);

  // validatePlanReviewInput invariants
  assert.throws(() =>
    validatePlanReviewInput({
      verdict: "PASS",
      findings: [{ id: "PLAN-1", severity: "low", location: "x", description: "d" }],
    }),
  );
  assert.throws(() => validatePlanReviewInput({ verdict: "FAIL", findings: [] }));
  assert.throws(() =>
    validatePlanReviewInput({
      verdict: "PASS",
      nonBlocking: [{ id: "PLAN-1", severity: "high", location: "x", description: "d" }],
    }),
  );
  assert.doesNotThrow(() =>
    validatePlanReviewInput({
      verdict: "PASS",
      nonBlocking: [{ id: "PLAN-1", severity: "suggest", location: "x", description: "d" }],
    }),
  );

  // renderPlanMarkdown
  const md = renderPlanMarkdown("Plan test task", plan);
  assert.match(md, /# Execution Plan: Plan test task/);
  assert.match(md, /## Plan v2 \(Current\)/);
  assert.match(md, /## User Approval Gate/);
  assert.match(md, /## Plan Review Rounds/);
});

test("AgentRunner native AGY full Plan -> Plan Review -> Approval -> Dispatch -> Commit -> PMQA/Security -> Merge preserves 1 Task = 1 Card", async () => {
  const dataDir = tempDir("agy-e2e-data");
  const repoDir = tempDir("agy-e2e-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // 1. startPlan routes to default agy pro read-only in-place.
    const started = await runner.startPlan({
      title: "Add feature flag",
      cwd: repoDir,
      goal: "Add a clean feature flag in src/app.ts",
      taskKind: "feature",
    });
    const taskId = started.task.taskId;
    assert.equal(started.task.status, "running");
    assert.equal(started.task.activeStage, "plan");
    assert.equal(started.task.stageBaseStatus, "planning");
    assert.equal(started.task.worktree, false);
    assert.equal(started.task.toolProfile, "read_only");
    assert.equal(started.agyExecution?.stage, "plan");
    assert.equal(started.agyExecution?.agyModel, "pro");
    assert.equal(started.planGate.status, "planning");

    // Cannot approve or dispatch before recording a plan.
    assert.throws(() => runner.approvePlan({ taskId, cwd: repoDir, decision: "approve" }), /running/);

    // 2. recordPlan auto-settles active agy plan run #1, writes plan.md, and restores planning.
    const recorded = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Bump v to 2 in src/app.ts",
      recommendedTier: "large",
      tierReason: "\u001b[31mValidates large\nplan gate\u001b[0m",
      steps: [{ title: "Edit app.ts", description: "Update v to 2", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      forbiddenFiles: ["package.json"],
      contract: "Export v = 2",
      acceptanceCriteria: ["src/app.ts exports v = 2"],
      verificationCommand: "node --version",
      selfCheckSummary: "Checked src/app.ts exists",
      plannerEngine: "agy",
      plannerModel: "pro",
    });
    assert.equal(recorded.task.status, "planning");
    assert.equal(recorded.task.activeStage, undefined);
    assert.equal(recorded.task.runs[0]?.status, "completed");
    assert.equal(recorded.spec.runNumber, 1);
    assert.equal(recorded.spec.tierReason, "Validates large plan gate");
    assert.equal(recorded.task.modelTier, "large");
    assert.deepEqual(recorded.task.allowedFiles, ["src/app.ts"]);
    assert.equal(recorded.planGate.planReviewPassed, false);
    assert.match(store.readPlanMarkdown(taskId, recorded.task.projectId), /## Plan v1 \(Current\)/);

    // Cannot approve before Plan Review passes.
    assert.throws(
      () => runner.approvePlan({ taskId, cwd: repoDir, decision: "approve" }),
      /Plan Review must pass first/,
    );

    // 3. Attach read-only Plan Review (defaults to review.pmqa = agy/flash).
    const reviewStage = await runner.runStage({
      taskId,
      cwd: repoDir,
      stage: "plan_review",
      prompt: "Audit Plan v1",
    });
    assert.equal(reviewStage.task.status, "running");
    assert.equal(reviewStage.task.activeStage, "plan_review");
    assert.equal(reviewStage.task.stageBaseStatus, "planning");
    assert.equal(reviewStage.run.stage, "plan_review");

    const reviewed = runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "PASS",
      summary: "Plan v1 is scoped cleanly and passes all 6 checks.",
      reviewerEngine: "agy",
      reviewerModel: "flash",
    });
    assert.equal(reviewed.task.status, "planning");
    assert.equal(reviewed.task.activeStage, undefined);
    assert.equal(reviewed.task.runs[1]?.status, "completed");
    assert.equal(reviewed.plan.reviews[0]?.runNumber, 2);
    assert.equal(reviewed.planGate.planReviewPassed, true);
    assert.equal(reviewed.planGate.readyForExecution, false);

    // Direct dispatch(taskId) still fails before user approval.
    await assert.rejects(
      () => runner.dispatch({ taskId, cwd: repoDir, engine: "agy" }),
      /Request user approval/,
    );

    // 4. User approves -> promote same taskId onto isolated worktree!
    const approved = runner.approvePlan({
      taskId,
      cwd: repoDir,
      decision: "approve",
      note: "Looks solid",
    });
    assert.equal(approved.planGate.approved, true);
    assert.equal(approved.planGate.readyForExecution, true);

    const promoted = await runner.dispatch({
      taskId,
      cwd: repoDir,
      engine: "agy",
    });
    assert.equal(promoted.taskId, taskId);
    assert.equal(promoted.status, "running");
    assert.equal(promoted.activeStage, "implement");
    assert.equal(promoted.stageBaseStatus, undefined);
    assert.equal(promoted.worktree, true);
    assert.equal(promoted.toolProfile, "code");
    assert.ok(promoted.worktreePath);
    assert.ok(promoted.plan?.frozenAt);
    assert.match(store.readBrief(taskId, promoted.projectId), /\*\*Plan:\*\* `Plan v1`/);

    // Frozen plan cannot be mutated or re-promoted.
    assert.throws(
      () =>
        runner.recordPlan({
          taskId,
          cwd: repoDir,
          summary: "Mutate after freeze",
          recommendedTier: "small",
          tierReason: "Should fail",
          steps: [{ title: "x", description: "y" }],
          contract: "c",
          acceptanceCriteria: ["a"],
        }),
      /already running|already frozen/,
    );

    // 5. Complete implementation in worktree, commit, PMQA + Security N/A, merge!
    fs.writeFileSync(path.join(promoted.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    runner.updateTask({ taskId, cwd: repoDir, status: "completed", summary: "Bumped v to 2" });
    assert.throws(() => runner.approvePlan({ taskId, cwd: repoDir, decision: "reject" }), /already frozen/);

    runner.commitTask(taskId, { message: "feat: bump v to 2" }, { cwd: repoDir });
    runner.recordReview(
      taskId,
      { role: "PMQA", verdict: "PASS", summary: "Matches Plan v1 contract", findings: [], nonBlocking: [], reviewerEngine: "agy" },
      { cwd: repoDir },
    );
    runner.recordReview(
      taskId,
      { role: "Security", verdict: "N/A", summary: "No security surface", findings: [], nonBlocking: [], reviewerEngine: "agy" },
      { cwd: repoDir },
    );
    const merged = runner.mergeTask(taskId, { strategy: "merge" }, { cwd: repoDir });
    assert.ok(merged.mergeCommit);
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.ts"), "utf8"), "export const v = 2;\n");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("AgentRunner CLI startPlan & plan_review run read-only in-place and auto-approve when requireApproval=false", async () => {
  const dataDir = tempDir("cli-plan-data");
  const repoDir = tempDir("cli-plan-repo");
  const binDir = tempDir("cli-plan-bin");
  const prevPiBin = process.env.PI_BIN;
  try {
    initGitRepo(repoDir);
    const recordFile = path.join(binDir, "invocations.jsonl");
    process.env.PI_BIN = writeFakePiBin(binDir, recordFile, { mode: "success" });

    saveGlobalConfig(dataDir, {
      plan: {
        engine: "pi",
        model: "fake/planner",
        reviewEngine: "pi",
        reviewModel: "fake/reviewer",
        requireApproval: false,
      },
    });

    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const started = await runner.startPlan({
      title: "CLI plan test",
      cwd: repoDir,
      goal: "Inspect and plan change",
    });
    assert.equal(started.task.status, "planning");
    assert.equal(started.task.activeStage, undefined);
    assert.equal(started.lastRun?.status, "completed");
    assert.equal(started.lastRun?.stage, "plan");

    const recorded = runner.recordPlan({
      taskId: started.task.taskId,
      cwd: repoDir,
      summary: "Small edit",
      recommendedTier: "small",
      tierReason: "Single file",
      steps: [{ title: "Edit", description: "Modify src/app.ts", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Contract",
      acceptanceCriteria: ["Passes"],
    });
    assert.equal(recorded.spec.runNumber, 1);

    const revStage = await runner.runStage({
      taskId: started.task.taskId,
      cwd: repoDir,
      stage: "plan_review",
      prompt: "Review Plan v1",
    });
    assert.equal(revStage.task.status, "planning");
    assert.equal(revStage.run.status, "completed");

    // Both CLI runs ran read-only inside repoDir.
    const invocations = fs
      .readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { cwd: string; args: string[] });
    assert.equal(invocations.length, 2);
    for (const inv of invocations) {
      assert.equal(fs.realpathSync(inv.cwd), fs.realpathSync(repoDir));
      const toolsIdx = inv.args.indexOf("--tools");
      assert.equal(inv.args[toolsIdx + 1], "read,grep,find,ls");
    }

    // PASS with requireApproval=false auto-approves the plan!
    const reviewed = runner.recordPlanReview({
      taskId: started.task.taskId,
      cwd: repoDir,
      verdict: "PASS",
      summary: "Good to go",
      reviewerEngine: "pi",
    });
    assert.equal(reviewed.plan.status, "approved");
    assert.equal(reviewed.plan.approval?.approvedBy, "auto");
    assert.equal(reviewed.planGate.readyForExecution, true);

    const promoted = await runner.dispatch({
      taskId: started.task.taskId,
      cwd: repoDir,
      engine: "pi",
    });
    assert.equal(promoted.taskId, started.task.taskId);
    assert.equal(promoted.status, "completed");
    assert.equal(promoted.worktree, true);
    assert.ok(promoted.plan?.frozenAt);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevPiBin;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("direct dispatch enforces plan policy (auto, required, skip, read_only)", async () => {
  const dataDir = tempDir("policy-data");
  const repoDir = tempDir("policy-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // Default policy="auto": rejects large write dispatch, allows small write + read_only.
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Direct large",
          cwd: repoDir,
          engine: "agy",
          tier: "large",
          brief: { goal: "Should require pilot_plan" },
        }),
      /pilot_plan/i,
    );

    const smallDirect = await runner.dispatch({
      title: "Direct small",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      planSkipReason: "Trivial 1-line edit",
      brief: { goal: "Small tweak" },
    });
    assert.equal(smallDirect.plan?.status, "skipped");
    assert.equal(smallDirect.plan?.skipReason, "Trivial 1-line edit");

    // policy="required": rejects even small write dispatch, still allows read_only.
    saveGlobalConfig(dataDir, { plan: { policy: "required" } });
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Direct small under required",
          cwd: repoDir,
          engine: "agy",
          tier: "small",
          brief: { goal: "Must plan first" },
        }),
      /Plan policy is "required"/i,
    );
    const roDirect = await runner.dispatch({
      title: "Direct read-only",
      cwd: repoDir,
      engine: "agy",
      tier: "research",
      toolProfile: "read_only",
      brief: { goal: "Read-only research" },
    });
    assert.equal(roDirect.plan?.status, "skipped");
    assert.equal(runner.getPlanGate(roDirect).readyForExecution, true);

    // policy="skip": allows direct large dispatch.
    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const largeDirect = await runner.dispatch({
      title: "Direct large under skip",
      cwd: repoDir,
      engine: "agy",
      tier: "large",
      brief: { goal: "Allowed when skip" },
    });
    assert.equal(largeDirect.plan?.status, "skipped");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("plan circuit breaker override, user rejection loop, planning guards, and stop/reconcileOnBoot recovery", async () => {
  const dataDir = tempDir("guards-data");
  const repoDir = tempDir("guards-repo");
  const binDir = tempDir("guards-bin");
  const prevPiBin = process.env.PI_BIN;
  try {
    initGitRepo(repoDir);
    saveGlobalConfig(dataDir, { plan: { maxPlanReviewRounds: 2 } });

    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const started = await runner.startPlan({
      title: "Circuit breaker & guards",
      cwd: repoDir,
      goal: "Test plan guards",
    });
    const taskId = started.task.taskId;
    const projectId = started.task.projectId;

    // Draft v1 while settled after stopping active AGY run.
    const stoppedPlanning = await runner.stopTask(taskId, { cwd: repoDir });
    assert.equal(stoppedPlanning.status, "planning");
    assert.equal(stoppedPlanning.activeStage, undefined);

    runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Draft v1",
      recommendedTier: "small",
      tierReason: "Focused",
      steps: [{ title: "Step 1", description: "Desc 1" }],
      contract: "Contract v1",
      acceptanceCriteria: ["AC 1"],
    });

    // Planning status guards: resume, recordReview, and invalid updateTask transitions fail.
    await assert.rejects(
      () => runner.resume({ taskId, cwd: repoDir, message: "Try resume" }),
      /planning/i,
    );
    assert.throws(
      () =>
        runner.recordReview(
          taskId,
          { role: "PMQA", verdict: "PASS", summary: "Early", findings: [], nonBlocking: [] },
          { cwd: repoDir },
        ),
      /planning/i,
    );
    assert.throws(
      () => runner.updateTask({ taskId, cwd: repoDir, status: "completed", summary: "Skip" }),
      /Cannot transition planning task/,
    );
    assert.throws(
      () => runner.updateTask({ taskId, cwd: repoDir, status: "planning", eventMessage: "Force" }),
      /cannot be set manually/,
    );

    // Fail v1 -> revise v2 -> Fail v2 -> circuit breaker hit (2/2)!
    runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "FAIL",
      summary: "Fail round 1",
      findings: [{ id: "PLAN-1", severity: "high", location: "Step 1", description: "Gap 1" }],
    });
    runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Draft v2",
      recommendedTier: "small",
      tierReason: "Focused",
      steps: [{ title: "Step 1", description: "Desc 2" }],
      contract: "Contract v2",
      acceptanceCriteria: ["AC 2"],
    });
    const secondFail = runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "FAIL",
      summary: "Fail round 2",
      findings: [{ id: "PLAN-2", severity: "medium", location: "Step 1", description: "Gap 2" }],
    });
    assert.equal(secondFail.circuitBreakerHit, true);

    // Circuit breaker override requires BOTH overrideCircuitBreaker=true and non-empty note.
    assert.throws(
      () => runner.approvePlan({ taskId, cwd: repoDir, decision: "approve" }),
      /circuit breaker hit/i,
    );
    assert.throws(
      () =>
        runner.approvePlan({
          taskId,
          cwd: repoDir,
          decision: "approve",
          overrideCircuitBreaker: true,
          note: "   ",
        }),
      /non-empty note/i,
    );
    const overridden = runner.approvePlan({
      taskId,
      cwd: repoDir,
      decision: "approve",
      overrideCircuitBreaker: true,
      note: "User accepts remaining scope risk",
    });
    assert.equal(overridden.planGate.readyForExecution, true);

    // User rejection invalidates approval & sets status back to drafted.
    const rejected = runner.approvePlan({
      taskId,
      cwd: repoDir,
      decision: "reject",
      note: "Actually revise first",
    });
    assert.equal(rejected.planGate.approved, false);
    assert.equal(rejected.planGate.readyForExecution, false);
    assert.equal(rejected.plan.status, "drafted");

    // reconcileOnBoot restores stageBaseStatus="planning" for an interrupted plan_review run.
    const interrupted = store.updateTask(
      taskId,
      (t) => {
        t.status = "running";
        t.activeStage = "plan_review";
        t.stageBaseStatus = "planning";
        t.runs.push({
          runNumber: t.runs.length + 1,
          kind: "stage",
          stage: "plan_review",
          engine: "pi",
          model: "fake",
          startedAt: new Date().toISOString(),
          status: "running",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
          toolCallCount: 0,
          toolErrorCount: 0,
        });
      },
      projectId,
    );
    assert.equal(interrupted.status, "running");
    const reconciledCount = store.reconcileOnBoot();
    assert.equal(reconciledCount >= 1, true);
    const recovered = store.getTask(taskId, projectId)!;
    assert.equal(recovered.status, "planning");
    assert.equal(recovered.activeStage, undefined);
    assert.equal(recovered.stageBaseStatus, undefined);

    // stopTask on a slow active CLI plan run restores planning status.
    const recordFile = path.join(binDir, "slow.jsonl");
    process.env.PI_BIN = writeFakePiBin(binDir, recordFile, { mode: "slow" });
    saveGlobalConfig(dataDir, { plan: { engine: "pi", model: "fake/slow" } });
    const slowStart = await runner.startPlan({
      title: "Slow CLI plan",
      cwd: repoDir,
      goal: "Will be stopped",
      wait: false,
    });
    assert.equal(slowStart.task.status, "running");
    const stoppedCli = await runner.stopTask(slowStart.task.taskId, { cwd: repoDir });
    assert.equal(stoppedCli.status, "planning");
    assert.equal(stoppedCli.activeStage, undefined);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevPiBin;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("PMQA regressions: required during planning, nextAction after override/freeze, runNumber reuse, updateTask guard, review* without reviewEngine, and frozen contract lock", async () => {
  const dataDir = tempDir("pmqa-reg-data");
  const repoDir = tempDir("pmqa-reg-repo");
  try {
    initGitRepo(repoDir);

    // 1. resolveStageExecutionTarget("plan_review") honors plan.reviewAgyModel / reviewModel even without reviewEngine.
    saveGlobalConfig(dataDir, {
      review: { pmqa: { engine: "agy", agyModel: "flash" } },
      plan: { reviewAgyModel: "pro" },
    });
    const effAgy = loadEffectiveConfig(dataDir, repoDir);
    const revAgyTarget = resolveStageExecutionTarget({
      stage: "plan_review",
      effective: effAgy,
      fallbackAutoModel: (engine) => `${engine}/auto`,
    });
    assert.equal(revAgyTarget.engine, "agy");
    assert.equal(revAgyTarget.agyModel, "pro");

    saveGlobalConfig(dataDir, {
      review: { pmqa: { engine: "codex", model: "gpt-5-codex", thinking: "low" } },
      plan: { reviewAgyModel: "", reviewModel: "codex-mini" },
    });
    const effCli = loadEffectiveConfig(dataDir, repoDir);
    const revCliTarget = resolveStageExecutionTarget({
      stage: "plan_review",
      effective: effCli,
      fallbackAutoModel: (engine) => `${engine}/auto`,
    });
    assert.equal(revCliTarget.engine, "codex");
    assert.equal(revCliTarget.model, "codex-mini");
    assert.equal(revCliTarget.thinking, "low");

    // Project overlay sets only reviewModel without reviewEngine -> wins cleanly, and explicitEngine never leaks.
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ plan: { reviewModel: "project-codex-mini" } }),
      "utf8",
    );
    const effProj = loadEffectiveConfig(dataDir, repoDir);
    const projTarget = resolveStageExecutionTarget({
      stage: "plan_review",
      effective: effProj,
      fallbackAutoModel: (engine) => `${engine}/auto`,
    });
    assert.equal(projTarget.engine, "codex");
    assert.equal(projTarget.model, "project-codex-mini");
    const explicitOverride = resolveStageExecutionTarget({
      stage: "plan_review",
      explicitEngine: "pi",
      effective: effProj,
      fallbackAutoModel: (engine) => `${engine}/auto`,
    });
    assert.equal(explicitOverride.engine, "pi");
    assert.equal(explicitOverride.model, "pi/auto");
    assert.equal(explicitOverride.thinking, undefined);
    fs.rmSync(path.join(repoDir, ".agent-pilot.json"), { force: true });

    // 2. planGate.required === true during active planning (despite toolProfile="read_only").
    saveGlobalConfig(dataDir, {
      plan: { engine: "agy", agyModel: "pro", policy: "required", maxPlanReviewRounds: 2, reviewModel: "" },
    });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const startedReq = await runner.startPlan({
      title: "Required planning card",
      cwd: repoDir,
      goal: "Verify required flag during active planning",
    });
    assert.equal(startedReq.task.toolProfile, "read_only");
    assert.equal(startedReq.planGate.required, true);

    // Record v1 (links Run #1) and verify policy="auto" with recommendedTier="large" is also required=true.
    const rec1 = runner.recordPlan({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      summary: "Plan v1",
      recommendedTier: "small",
      tierReason: "Small scoped change",
      steps: [{ title: "Edit app.ts", description: "Update v", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      forbiddenFiles: ["package.json"],
      contract: "Export v = 2",
      acceptanceCriteria: ["v equals 2"],
      verificationCommand: "node --version",
    });
    assert.equal(rec1.spec.runNumber, 1);
    assert.equal(rec1.planGate.required, true);

    // Explicit reuse of runNumber=1 in recordPlan rejects; omitted runNumber does NOT auto-reuse Run #1.
    assert.throws(
      () =>
        runner.recordPlan({
          taskId: startedReq.task.taskId,
          cwd: repoDir,
          summary: "Reuse bad runNumber",
          recommendedTier: "small",
          tierReason: "Should reject",
          steps: [{ title: "Step", description: "Desc" }],
          contract: "Contract",
          acceptanceCriteria: ["AC"],
          runNumber: 1,
        }),
      /already bound/i,
    );

    const rec2NoRun = runner.recordPlan({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      summary: "Plan v2",
      recommendedTier: "large",
      tierReason: "Promoted to large under auto check",
      steps: [{ title: "Edit app.ts", description: "Update v to 2", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      forbiddenFiles: ["package.json"],
      contract: "Export v = 2",
      acceptanceCriteria: ["v equals 2"],
      verificationCommand: "node --version",
    });
    assert.equal(rec2NoRun.spec.runNumber, undefined);

    saveGlobalConfig(dataDir, { plan: { policy: "auto" } });
    assert.equal(runner.getPlanGate(rec2NoRun.task).required, true);

    // 3. updateTask rejects summary/finalResponse/model on a planning task without attachable stage, leaving runs intact.
    const runsBeforeUpdate = rec2NoRun.task.runs.length;
    for (const badPatch of [
      { summary: "Injected summary" },
      { finalResponse: "Injected final" },
      { model: "fake/model" },
      { eventMessage: "Note", summary: "Mixed invalid summary" },
    ]) {
      assert.throws(
        () =>
          runner.updateTask({
            taskId: startedReq.task.taskId,
            cwd: repoDir,
            ...badPatch,
          }),
        /without specifying an attachable stage/i,
      );
    }
    assert.equal(store.getTask(startedReq.task.taskId, startedReq.task.projectId)?.runs.length, runsBeforeUpdate);

    // Pure eventMessage on planning task succeeds without adding a run.
    const noteRes = runner.updateTask({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      eventMessage: "Controller note while planning",
    });
    assert.equal(noteRes.task.runs.length, runsBeforeUpdate);

    // 4. recordPlanReview: linked Run #2 cannot be auto-reused or explicitly reused, and circuit-breaker override updates nextAction.
    await runner.runStage({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      stage: "plan_review",
      engine: "agy",
      prompt: "Audit Plan v2",
    });
    const failRound1 = runner.recordPlanReview({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      verdict: "FAIL",
      summary: "Fail round 1",
      findings: [{ id: "PLAN-1", severity: "high", location: "Contract", description: "Gap 1" }],
    });
    assert.equal(failRound1.plan.reviews[0]?.runNumber, 2);

    assert.throws(
      () =>
        runner.recordPlanReview({
          taskId: startedReq.task.taskId,
          cwd: repoDir,
          verdict: "FAIL",
          summary: "Duplicate runNumber",
          findings: [{ id: "PLAN-2", severity: "medium", location: "Contract", description: "Gap 2" }],
          runNumber: 2,
        }),
      /already bound/i,
    );

    const failRound2 = runner.recordPlanReview({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      verdict: "FAIL",
      summary: "Fail round 2 (no runNumber reuse)",
      findings: [{ id: "PLAN-2", severity: "medium", location: "Contract", description: "Gap 2" }],
    });
    assert.equal(failRound2.plan.reviews[1]?.runNumber, undefined);
    assert.equal(failRound2.circuitBreakerHit, true);

    const cbApproved = runner.approvePlan({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      decision: "approve",
      overrideCircuitBreaker: true,
      note: "Accepted residual risk",
    });
    assert.equal(cbApproved.planGate.readyForExecution, true);
    assert.match(cbApproved.planGate.nextAction, /ready for execution/i);
    assert.doesNotMatch(cbApproved.planGate.nextAction, /Revise Plan/i);

    // Also verify nextAction when requirePlanReview=false and an optional review failed.
    const optFailGate = evaluatePlanGate(failRound2.task, makeConfig({ requirePlanReview: false, requireApproval: true }));
    assert.doesNotMatch(optFailGate.nextAction, /Revise Plan/i);
    assert.match(optFailGate.nextAction, /Request user approval/i);

    // 5. dispatch(taskId) rejects conflicting frozen-plan contract overrides, allows identical fields + extraContext.
    for (const badBrief of [
      { goal: "Different goal" },
      { allowedFiles: ["src/other.ts"] },
      { forbiddenFiles: ["README.md"] },
      { contract: "Different contract" },
      { acceptanceCriteria: ["Different AC"] },
      { verificationCommand: "npm test" },
    ]) {
      await assert.rejects(
        () =>
          runner.dispatch({
            taskId: startedReq.task.taskId,
            cwd: repoDir,
            engine: "agy",
            brief: badBrief,
          }),
        /Cannot override approved Plan v2 contract/i,
      );
    }

    const promotedOk = await runner.dispatch({
      taskId: startedReq.task.taskId,
      cwd: repoDir,
      engine: "agy",
      brief: {
        goal: "Verify required flag during active planning",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: ["package.json"],
        contract: "Export v = 2",
        acceptanceCriteria: ["v equals 2"],
        verificationCommand: "node --version",
        extraContext: "Extra dispatch context is permitted",
      },
    });
    assert.ok(promotedOk.plan?.frozenAt);
    assert.match(runner.getPlanGate(promotedOk).nextAction, /Plan v2 frozen and executing/);
    assert.match(store.readBrief(promotedOk.taskId, promotedOk.projectId), /Extra dispatch context is permitted/);

    // Complete task and verify recordPlanReview rejects once plan.frozenAt is set.
    runner.updateTask({ taskId: promotedOk.taskId, cwd: repoDir, status: "completed", summary: "Done" });
    const settled = store.getTask(promotedOk.taskId, promotedOk.projectId)!;
    assert.match(runner.getPlanGate(settled).nextAction, /Plan v2 frozen and executing/);
    assert.throws(
      () =>
        runner.recordPlanReview({
          taskId: promotedOk.taskId,
          cwd: repoDir,
          verdict: "PASS",
          summary: "Should fail because frozen",
        }),
      /already frozen/i,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Security-1, Security-3, Security-4, Security-5, Security-6: rejection lock, markdown sanitization, planVersion lock, absolute cwd, and tier/taskKind downgrade guards", async () => {
  const dataDir = tempDir("sec-plan-data");
  const repoDir = tempDir("sec-plan-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // Security-5: startPlan rejects relative cwd instead of resolving against process.cwd().
    for (const relCwd of [".", "relative/subdir", "  "]) {
      await assert.rejects(
        () =>
          runner.startPlan({
            title: "Relative cwd test",
            cwd: relCwd,
            goal: "Must reject relative cwd",
          }),
        /cwd|absolute/i,
      );
    }

    // Security-1: requireApproval=false still locks out a rejected Plan v1 even if Plan Review PASSes again.
    saveGlobalConfig(dataDir, {
      plan: { engine: "agy", agyModel: "pro", requireApproval: false, requirePlanReview: true },
    });
    const started = await runner.startPlan({
      title: "Rejection & Security test",
      cwd: repoDir,
      goal: "Verify rejection cannot be bypassed",
      taskKind: "feature",
    });
    const taskId = started.task.taskId;

    runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v1",
      recommendedTier: "large",
      tierReason: "Core security test",
      steps: [{ title: "Step 1", description: "Edit app", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      forbiddenFiles: ["package.json"],
      contract: "Contract v1",
      acceptanceCriteria: ["AC 1"],
      verificationCommand: "node --version",
    });
    const passV1 = runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "PASS",
      summary: "Initial pass",
    });
    assert.equal(passV1.planGate.readyForExecution, true);

    const rejectedV1 = runner.approvePlan({
      taskId,
      cwd: repoDir,
      decision: "reject",
      note: "Do not deploy yet",
      planVersion: 1,
    });
    assert.equal(rejectedV1.planGate.approved, false);
    assert.equal(rejectedV1.planGate.readyForExecution, false);
    assert.match(rejectedV1.planGate.nextAction, /rejected by user/i);

    // A subsequent Plan Review PASS on v1 MUST NOT overwrite the user's rejection.
    const reReviewedV1 = runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "PASS",
      summary: "Re-reviewed while rejected",
    });
    assert.equal(reReviewedV1.plan.approval?.status, "rejected");
    assert.equal(reReviewedV1.plan.status, "drafted");
    assert.equal(reReviewedV1.planGate.readyForExecution, false);
    assert.match(reReviewedV1.planGate.nextAction, /rejected by user/i);
    await assert.rejects(
      () => runner.dispatch({ taskId, cwd: repoDir, engine: "agy" }),
      /rejected by user/i,
    );

    // Recording v2 clears the v1 rejection; Security-4 checks planVersion mismatch before allowing approval.
    runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v2\u001b[31m\u202e",
      recommendedTier: "large",
      tierReason: "Clean tier reason",
      goal: "Goal v2\u2066",
      steps: [{ title: "Step\u202e 1", description: "Desc\u001b[31m", files: ["src/app.ts\u200f"] }],
      allowedFiles: ["src/app.ts\u202e"],
      forbiddenFiles: ["package.json\u061c"],
      contract: "Contract\u202e v2",
      acceptanceCriteria: ["AC\u202e 2"],
      verificationCommand: "echo safe\n```\n# injected heading\n```\necho end\u202e",
      risks: ["Risk\u202e 1"],
      openQuestions: ["Q\u202e 1"],
      designDecisions: ["DD\u202e 1"],
      selfCheckSummary: "Self\u202e check",
      plannerEngine: "agy",
      plannerModel: "pro\u202e",
    });

    assert.throws(
      () =>
        runner.approvePlan({
          taskId,
          cwd: repoDir,
          decision: "approve",
          planVersion: 1,
        }),
      /Plan version mismatch: expected v1, current is v2/i,
    );

    const passV2 = runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "FAIL",
      summary: "Fail\u202e round",
      findings: [
        {
          id: "PLAN-1\u202e",
          severity: "high",
          location: "Contract\u202e",
          description: "Desc\u001b[31m\u202e",
        },
      ],
      reviewerEngine: "agy",
      reviewerModel: "flash\u202e",
    });
    assert.equal(passV2.plan.approval, undefined);

    runner.recordPlanReview({
      taskId,
      cwd: repoDir,
      verdict: "PASS",
      summary: "Pass v2",
    });

    // Security-3: renderPlanMarkdown prevents triple-backtick fence breakout and strips ANSI & bidi chars.
    const planMd = store.readPlanMarkdown(taskId, started.task.projectId);
    assert.match(planMd, /````sh\necho safe\n```\n# injected heading\n```\necho end\n````/);
    assert.equal(
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/.test(
        planMd,
      ),
      false,
    );

    // Explicit approval with matching planVersion=2 succeeds.
    const approvedV2 = runner.approvePlan({
      taskId,
      cwd: repoDir,
      decision: "approve",
      planVersion: 2,
      note: "Clean\u202e note",
    });
    assert.equal(approvedV2.planGate.readyForExecution, true);
    assert.equal(
      /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/.test(
        store.readPlanMarkdown(taskId, started.task.projectId),
      ),
      false,
    );

    // Security-6: dispatch(taskId) rejects tier downgrade (large -> small) and taskKind override / research bypass.
    await assert.rejects(
      () =>
        runner.dispatch({
          taskId,
          cwd: repoDir,
          engine: "agy",
          tier: "small",
        }),
      /Cannot downgrade approved Plan v2 recommendedTier/i,
    );
    await assert.rejects(
      () =>
        runner.dispatch({
          taskId,
          cwd: repoDir,
          engine: "agy",
          brief: { goal: "Goal v2\u2066", taskKind: "research" },
        }),
      /Cannot override approved Plan v2 contract|research/i,
    );

    // Clean promotion succeeds and brief.md uses safe dynamic fence for verificationCommand.
    const promoted = await runner.dispatch({
      taskId,
      cwd: repoDir,
      engine: "agy",
      tier: "large",
    });
    const briefMd = store.readBrief(promoted.taskId, promoted.projectId);
    assert.match(briefMd, /````sh\necho safe\n```\n# injected heading\n```\necho end\n````/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("evidenceRequirement persists, inherits, clears on whitespace, sanitizes, and locks on dispatch freeze", async () => {
  const dataDir = tempDir("ev-data");
  const repoDir = tempDir("ev-repo");
  const binDir = tempDir("ev-bin");
  const prevPiBin = process.env.PI_BIN;
  try {
    initGitRepo(repoDir);

    // ANSI/bidi-only or whitespace-only evidenceRequirement must NOT emit an empty heading in plan.md.
    const emptyMd = renderPlanMarkdown("Blank evidence", {
      status: "drafted",
      policy: "auto",
      requireApproval: true,
      requirePlanReview: true,
      maxPlanReviewRounds: 3,
      currentVersion: 1,
      reviews: [],
      revisions: [
        {
          version: 1,
          summary: "Summary",
          recommendedTier: "small",
          tierReason: "Scoped",
          goal: "Goal",
          steps: [{ title: "Step 1", description: "Do it" }],
          allowedFiles: ["src/app.ts"],
          forbiddenFiles: [],
          contract: "Contract",
          acceptanceCriteria: ["AC"],
          evidenceRequirement: "\u001b[31m\u202e   \u001b[0m",
          createdAt: "2026-12-11T00:00:00.000Z",
        },
      ],
    });
    assert.equal(emptyMd.includes("### Evidence Requirement"), false);

    // CLI planning prompt receives initial evidenceRequirement via brief.md + prompt checklist.
    const recordFile = path.join(binDir, "ev-cli.jsonl");
    process.env.PI_BIN = writeFakePiBin(binDir, recordFile, { mode: "success" });
    saveGlobalConfig(dataDir, { plan: { engine: "pi", model: "fake/planner" } });

    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const cliStarted = await runner.startPlan({
      title: "CLI perf plan",
      cwd: repoDir,
      goal: "Benchmark hot path",
      taskKind: "perf",
      evidenceRequirement: "Baseline vs after p95 under 10k items",
    });
    assert.equal(cliStarted.task.taskKind, "perf");
    assert.equal(cliStarted.task.evidenceRequirement, "Baseline vs after p95 under 10k items");
    const cliBrief = store.readBrief(cliStarted.task.taskId, cliStarted.task.projectId);
    assert.match(cliBrief, /### Required Behavioral Evidence\nBaseline vs after p95 under 10k items/);
    assert.match(cliBrief, /\*\*Task Kind:\*\* `perf`/);

    const invocations = fs
      .readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[] });
    const promptArg = invocations[0]?.args.join("\n") ?? "";
    assert.match(promptArg, /Baseline vs after p95 under 10k items/);
    assert.match(promptArg, /evidenceRequirement/);

    // Switch back to agy for full inherit / clear / freeze-guard lifecycle.
    saveGlobalConfig(dataDir, { plan: { engine: "agy", agyModel: "pro", requirePlanReview: false } });

    const started = await runner.startPlan({
      title: "Perf lifecycle",
      cwd: repoDir,
      goal: "Optimize src/app.ts",
      taskKind: "perf",
      evidenceRequirement: "Initial p95 < 10ms",
    });
    const taskId = started.task.taskId;
    assert.equal(started.task.evidenceRequirement, "Initial p95 < 10ms");

    // v1 omits evidenceRequirement -> inherits from TaskRecord.evidenceRequirement.
    const v1 = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v1",
      recommendedTier: "small",
      tierReason: "Single file",
      steps: [{ title: "Step 1", description: "Optimize", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
    });
    assert.equal(v1.spec.taskKind, "perf");
    assert.equal(v1.spec.evidenceRequirement, "Initial p95 < 10ms");
    assert.equal(v1.task.evidenceRequirement, "Initial p95 < 10ms");
    assert.match(store.readPlanMarkdown(taskId, v1.task.projectId), /### Evidence Requirement\nInitial p95 < 10ms/);

    // v2 omits evidenceRequirement -> inherits from v1 PlanSpec.
    const v2 = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v2",
      recommendedTier: "small",
      tierReason: "Single file",
      steps: [{ title: "Step 1", description: "Optimize more", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
    });
    assert.equal(v2.spec.evidenceRequirement, "Initial p95 < 10ms");

    // v3 passes whitespace-only -> explicitly clears carried-forward requirement.
    const v3 = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v3 cleared",
      recommendedTier: "small",
      tierReason: "Single file",
      steps: [{ title: "Step 1", description: "Optimize", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
      evidenceRequirement: "   ",
    });
    assert.equal(v3.spec.evidenceRequirement, undefined);
    assert.equal(v3.task.evidenceRequirement, undefined);
    const planMdAfterClear = store.readPlanMarkdown(taskId, v3.task.projectId);
    const v3SectionEnd = planMdAfterClear.indexOf("## Plan v2");
    const v3Section = planMdAfterClear.slice(0, v3SectionEnd);
    assert.equal(v3Section.includes("### Evidence Requirement"), false);

    // v4 sets a new requirement (with ANSI/bidi to verify at-rest sanitization).
    const v4 = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v4 with proof",
      recommendedTier: "large",
      tierReason: "Needs full verification",
      steps: [{ title: "Step 1", description: "Optimize", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
      evidenceRequirement: "Run\u001b[31m benchmark\u202e\nBefore <= After",
    });
    assert.equal(v4.task.evidenceRequirement, "Run benchmark\nBefore <= After");
    assert.equal(v4.spec.evidenceRequirement, "Run benchmark\nBefore <= After");
    const planMdV4 = store.readPlanMarkdown(taskId, v4.task.projectId);
    assert.match(planMdV4, /### Evidence Requirement\nRun benchmark\nBefore <= After/);

    // v5 passes ANSI/bidi-only evidenceRequirement -> clears to undefined at rest.
    const v5Cleared = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v5 cleared via ANSI/bidi",
      recommendedTier: "large",
      tierReason: "Needs full verification",
      steps: [{ title: "Step 1", description: "Optimize", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
      evidenceRequirement: "\u001b[31m\u202e   ",
    });
    assert.equal(v5Cleared.spec.evidenceRequirement, undefined);
    assert.equal(v5Cleared.task.evidenceRequirement, undefined);

    // v6 restores requirement for downstream freeze/promotion tests.
    const v6 = runner.recordPlan({
      taskId,
      cwd: repoDir,
      summary: "Plan v6 with proof",
      recommendedTier: "large",
      tierReason: "Needs full verification",
      steps: [{ title: "Step 1", description: "Optimize", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Preserve exports",
      acceptanceCriteria: ["Passes"],
      evidenceRequirement: "Run\u001b[31m benchmark\u202e\nBefore <= After",
    });
    assert.equal(v6.task.evidenceRequirement, "Run benchmark\nBefore <= After");

    runner.approvePlan({ taskId, cwd: repoDir, decision: "approve", planVersion: 6 });

    // Branch A freeze guard rejects conflicting brief.evidenceRequirement (including empty string clearing).
    for (const conflicting of ["Different proof", ""]) {
      await assert.rejects(
        () =>
          runner.dispatch({
            taskId,
            cwd: repoDir,
            engine: "agy",
            brief: { evidenceRequirement: conflicting },
          }),
        /Cannot override approved Plan v6 contract field\(s\) \(evidenceRequirement\)/,
      );
    }

    // Matching evidenceRequirement promotes cleanly and flows into final brief & TaskRecord.
    const promoted = await runner.dispatch({
      taskId,
      cwd: repoDir,
      engine: "agy",
      brief: { evidenceRequirement: "Run\u001b[31m benchmark\u202e\nBefore <= After" },
    });
    assert.equal(promoted.taskKind, "perf");
    assert.equal(promoted.evidenceRequirement, "Run benchmark\nBefore <= After");
    const promotedBrief = store.readBrief(promoted.taskId, promoted.projectId);
    assert.match(promotedBrief, /\*\*Task Kind:\*\* `perf`/);
    assert.match(promotedBrief, /### Required Behavioral Evidence\nRun benchmark\nBefore <= After/);

    // Branch B direct dispatch persists evidenceRequirement on TaskRecord & brief.md.
    const directRo = await runner.dispatch({
      title: "Direct research with evidence",
      cwd: repoDir,
      engine: "agy",
      tier: "research",
      toolProfile: "read_only",
      brief: {
        goal: "Audit module",
        taskKind: "research",
        evidenceRequirement: "Cite exact file:line for every call site",
      },
    });
    assert.equal(directRo.evidenceRequirement, "Cite exact file:line for every call site");
    const directBrief = store.readBrief(directRo.taskId, directRo.projectId);
    assert.match(directBrief, /\*\*Task Kind:\*\* `research`/);
    assert.match(directBrief, /### Required Behavioral Evidence\nCite exact file:line for every call site/);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevPiBin;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
