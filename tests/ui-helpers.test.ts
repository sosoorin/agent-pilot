import assert from "node:assert/strict";
import test from "node:test";
import type { AgentPilotConfig } from "../ui/src/types.js";
import {
  engineBadgeClass,
  isSafeHttpUrl,
  stageBadgeClass,
  statusBadgeClass,
  taskGateBadge,
  taskPlanBadge,
} from "../ui/src/utils/badges.js";
import {
  AGY_CLI_EFFORT_LEVELS,
  ENGINE_OPTIONS,
  effectiveMaxRounds,
  effectiveReviewPolicy,
  getStage,
  resolveRoleMaxRounds,
  withStage,
} from "../ui/src/utils/config.js";
import { buildSendToChatMessage } from "../ui/src/polling.js";
import {
  classifyPatchLines,
  computeDiffBarSegments,
  deriveLifecycleSteps,
  matchesTaskSearch,
  type LifecycleDetailInput,
} from "../ui/src/utils/ui-overhaul.js";

test("isSafeHttpUrl allows http/https URLs and rejects unsafe or malformed ones", () => {
  assert.equal(isSafeHttpUrl("https://github.com/org/repo/pull/1"), true);
  assert.equal(isSafeHttpUrl("http://localhost:3000/pr"), true);

  assert.equal(isSafeHttpUrl(undefined), false);
  assert.equal(isSafeHttpUrl(""), false);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("data:text/html,<script>"), false);
  assert.equal(isSafeHttpUrl("/relative/path"), false);
  assert.equal(isSafeHttpUrl("https://example.com/bad\nurl"), false);
  assert.equal(isSafeHttpUrl("https://example.com/with space"), false);
  assert.equal(isSafeHttpUrl("not a url"), false);
});

test("statusBadgeClass, stageBadgeClass, and engineBadgeClass map every variant", () => {
  assert.equal(statusBadgeClass("planning"), "badge badge-planning");
  assert.equal(statusBadgeClass("running"), "badge badge-running");
  assert.equal(statusBadgeClass("blocked"), "badge badge-blocked");
  assert.equal(statusBadgeClass("completed"), "badge badge-completed");
  assert.equal(statusBadgeClass("failed"), "badge badge-failed");
  assert.equal(statusBadgeClass("stopped"), "badge badge-stopped");

  assert.equal(stageBadgeClass("pmqa"), "badge badge-stage badge-stage-pmqa");
  assert.equal(stageBadgeClass("security"), "badge badge-stage badge-stage-security");
  assert.equal(stageBadgeClass("rework"), "badge badge-stage badge-stage-rework");
  assert.equal(stageBadgeClass("plan"), "badge badge-stage badge-stage-plan");
  assert.equal(
    stageBadgeClass("plan_review"),
    "badge badge-stage badge-stage-plan-review",
  );
  assert.equal(stageBadgeClass("research"), "badge badge-stage badge-stage-research");
  assert.equal(stageBadgeClass("implement"), "badge badge-stage");

  assert.equal(engineBadgeClass("claude"), "badge badge-engine");
  assert.equal(engineBadgeClass("agy-cli"), "badge badge-engine");
  assert.equal(
    engineBadgeClass("agy"),
    "badge badge-engine badge-engine-agy",
  );
  assert.equal(
    engineBadgeClass("agy", true),
    "badge badge-engine badge-engine-agy badge-engine-extra",
  );
});

test("taskPlanBadge reflects every planGate lifecycle state", () => {
  assert.equal(taskPlanBadge({ status: "planning" }), null);
  assert.equal(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: false,
        policy: "skip",
        requireApproval: false,
        requirePlanReview: false,
        status: "skipped",
        readyForExecution: true,
        planReviewPassed: true,
        approved: true,
        currentVersion: 0,
        reviewRoundCount: 0,
        reviewFailCount: 0,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: false,
        nextAction: "",
      },
    }),
    null,
  );

  assert.deepEqual(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: true,
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        status: "planning",
        readyForExecution: false,
        planReviewPassed: false,
        approved: false,
        currentVersion: 0,
        reviewRoundCount: 0,
        reviewFailCount: 0,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: false,
        nextAction: "Draft plan",
      },
    }),
    { label: "Drafting plan", className: "badge badge-planning" },
  );

  assert.deepEqual(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: true,
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        status: "drafted",
        readyForExecution: false,
        planReviewPassed: false,
        approved: false,
        currentVersion: 1,
        reviewRoundCount: 0,
        reviewFailCount: 0,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: false,
        nextAction: "Review plan",
      },
    }),
    { label: "Plan review needed", className: "badge badge-stopped" },
  );

  assert.deepEqual(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: true,
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        status: "reviewed",
        readyForExecution: false,
        planReviewPassed: true,
        approved: false,
        currentVersion: 1,
        reviewRoundCount: 1,
        reviewFailCount: 0,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: false,
        nextAction: "Approve plan",
      },
    }),
    { label: "Awaiting approval", className: "badge badge-blocked" },
  );

  assert.deepEqual(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: true,
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        status: "approved",
        readyForExecution: true,
        planReviewPassed: true,
        approved: true,
        currentVersion: 1,
        reviewRoundCount: 1,
        reviewFailCount: 0,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: false,
        nextAction: "Dispatch",
      },
    }),
    { label: "Ready to dispatch", className: "badge badge-completed" },
  );

  assert.deepEqual(
    taskPlanBadge({
      status: "planning",
      planGate: {
        required: true,
        policy: "required",
        requireApproval: true,
        requirePlanReview: true,
        status: "review_failed",
        readyForExecution: false,
        planReviewPassed: false,
        approved: false,
        currentVersion: 1,
        reviewRoundCount: 3,
        reviewFailCount: 3,
        maxPlanReviewRounds: 3,
        circuitBreakerHit: true,
        nextAction: "Revise or override",
      },
    }),
    { label: "Plan review failed", className: "badge badge-failed" },
  );
});

test("taskGateBadge handles required vs advisory PMQA and Security gates", () => {
  assert.equal(taskGateBadge({ reviewCount: 0 }), null);

  assert.deepEqual(
    taskGateBadge({
      reviewCount: 1,
      reviewGate: {
        closed: false,
        pmqaStatus: "failed",
        securityStatus: "pending",
        pmqaClosed: false,
        securityClosed: false,
        requiredRoles: ["PMQA", "Security"],
        securityTriggered: true,
        nextAction: "Rework",
        unresolvedCount: 1,
      },
    }),
    { label: "Gate failed", className: "badge badge-failed" },
  );

  assert.deepEqual(
    taskGateBadge({
      reviewCount: 1,
      reviewGate: {
        closed: false,
        pmqaStatus: "passed",
        securityStatus: "pending",
        pmqaClosed: true,
        securityClosed: false,
        requiredRoles: ["PMQA", "Security"],
        securityTriggered: true,
        nextAction: "Run security review",
        unresolvedCount: 0,
      },
    }),
    { label: "Security pending", className: "badge badge-stopped" },
  );

  // Advisory PMQA failure does not trigger "Gate failed" when only Security is required and closed.
  assert.deepEqual(
    taskGateBadge({
      reviewCount: 1,
      reviewGate: {
        closed: true,
        pmqaStatus: "failed",
        securityStatus: "passed",
        pmqaClosed: false,
        securityClosed: true,
        requiredRoles: ["Security"],
        securityTriggered: true,
        nextAction: "Merge",
        unresolvedCount: 0,
      },
    }),
    { label: "Gate closed", className: "badge badge-completed" },
  );
});

test("config helpers clamp rounds, resolve policies, and round-trip stage updates", () => {
  assert.equal(effectiveReviewPolicy("pmqa", { engine: "pi" }), "required");
  assert.equal(effectiveReviewPolicy("security", { engine: "pi" }), "auto");
  assert.equal(
    effectiveReviewPolicy("pmqa", { engine: "pi", policy: "skip" }),
    "skip",
  );

  assert.equal(effectiveMaxRounds({ engine: "pi", maxRounds: 0 }), 1);
  assert.equal(effectiveMaxRounds({ engine: "pi", maxRounds: 9 }), 5);
  assert.equal(effectiveMaxRounds({ engine: "pi", maxRounds: 2.9 }), 2);
  assert.equal(effectiveMaxRounds({ engine: "pi" }, 4), 4);

  assert.equal(
    resolveRoleMaxRounds(
      "PMQA",
      {
        role: "PMQA",
        policy: "required",
        status: "pending",
        closed: false,
        requiredForCompletion: true,
        circuitBreakerHit: false,
        nextAction: "",
        failCount: 0,
        maxRounds: 4,
      },
      { maxPmqaRounds: 2, maxReviewRounds: 3 },
    ),
    4,
  );
  assert.equal(
    resolveRoleMaxRounds("Security", undefined, {
      maxSecurityRounds: 2,
      maxReviewRounds: 5,
    }),
    2,
  );
  assert.equal(resolveRoleMaxRounds("Security", undefined, {}), 3);

  const baseConfig: AgentPilotConfig = {
    plan: {
      engine: "agy",
      agyModel: "pro",
      policy: "auto",
      requireApproval: true,
      requirePlanReview: true,
      maxPlanReviewRounds: 3,
    },
    tiers: {
      small: { engine: "pi", model: "fast" },
      large: { engine: "claude", model: "opus", thinking: "high" },
      research: { engine: "pi", model: "fast" },
    },
    review: {
      pmqa: { engine: "codex", policy: "required", maxRounds: 3 },
      security: { engine: "claude", policy: "auto", maxRounds: 3 },
    },
    defaults: { worktree: true, isolateContext: true },
  };

  assert.deepEqual(getStage(baseConfig, "plan_review"), {
    engine: "",
    model: undefined,
    thinking: undefined,
    agyModel: undefined,
  });

  const withAgyReviewer = withStage(baseConfig, "plan_review", {
    engine: "agy",
    agyModel: "flash",
  });
  assert.equal(withAgyReviewer.plan.reviewEngine, "agy");
  assert.equal(withAgyReviewer.plan.reviewAgyModel, "flash");

  const clearedReviewer = withStage(withAgyReviewer, "plan_review", {
    engine: "",
  });
  assert.equal(clearedReviewer.plan.reviewEngine, undefined);
  assert.equal(clearedReviewer.plan.reviewAgyModel, undefined);

  assert.deepEqual(
    ENGINE_OPTIONS.map((o) => o.value),
    ["pi", "claude", "codex", "agy-cli", "agy"],
  );
  assert.deepEqual(AGY_CLI_EFFORT_LEVELS, [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  const withAgyCliSmall = withStage(baseConfig, "small", {
    engine: "agy-cli",
    model: "gemini-4-neon-high",
    thinking: "high",
  });
  assert.equal(getStage(withAgyCliSmall, "small").engine, "agy-cli");
  assert.equal(getStage(withAgyCliSmall, "small").model, "gemini-4-neon-high");
  assert.equal(getStage(withAgyCliSmall, "small").thinking, "high");

  const agyCliChatMsg = buildSendToChatMessage({
    taskId: "20261212-agycli-1",
    title: "Test agy-cli",
    status: "completed",
    engine: "agy-cli",
    model: "gemini-4-neon-high",
    cwd: "/tmp/repo",
    filesCount: 1,
  });
  assert.match(agyCliChatMsg, /Engine: `agy-cli`/);
});

test("matchesTaskSearch matches across task title, ID, engine, model, branch, and projectName", () => {
  const task = {
    taskId: "20261211-auth-fix-a1b2",
    title: "Refactor Token Middleware",
    engine: "claude",
    model: "anthropic/claude-sonnet-4",
    branch: "agent-pilot/20261211-auth-fix-a1b2",
    projectName: "pi-pilot",
  };

  assert.equal(matchesTaskSearch(task, ""), true);
  assert.equal(matchesTaskSearch(task, "   \t\n "), true);
  assert.equal(matchesTaskSearch(task, "TOKEN"), true);
  assert.equal(matchesTaskSearch(task, "a1b2"), true);
  assert.equal(matchesTaskSearch(task, "CLAUDE"), true);
  assert.equal(matchesTaskSearch(task, "sonnet-4"), true);
  assert.equal(matchesTaskSearch(task, "agent-pilot/20261211"), true);
  assert.equal(matchesTaskSearch(task, "pi-pilot"), true);
  assert.equal(matchesTaskSearch(task, "nonexistent-needle"), false);

  assert.equal(
    matchesTaskSearch({ taskId: "t-1", title: "Minimal", engine: "pi" }, "minimal"),
    true,
  );
  assert.equal(
    matchesTaskSearch({ taskId: "t-1", title: "Minimal", engine: "pi" }, "branch"),
    false,
  );
});

test("deriveLifecycleSteps tracks planning, approval block, circuit breaker failure, and active stages", () => {
  const drafting: LifecycleDetailInput = {
    task: {
      status: "planning",
      activeStage: "plan",
      runCount: 1,
      worktree: true,
      taskKind: "feature",
      plan: { status: "planning" },
    },
    planGate: {
      status: "planning",
      readyForExecution: false,
      planReviewPassed: false,
      approved: false,
      requireApproval: true,
      circuitBreakerHit: false,
      nextAction: "Record Plan v1",
    },
  };
  const draftingSteps = deriveLifecycleSteps(drafting);
  assert.deepEqual(
    draftingSteps.map((s) => [s.id, s.state, s.targetTab]),
    [
      ["plan", "active", "plan"],
      ["implement", "pending", "timeline"],
      ["pmqa", "pending", "review"],
      ["security", "pending", "review"],
      ["merge", "pending", "diff"],
    ],
  );
  assert.equal(draftingSteps[2]?.targetReviewRole, "PMQA");
  assert.equal(draftingSteps[3]?.targetReviewRole, "Security");

  const awaitingApproval = deriveLifecycleSteps({
    task: {
      status: "planning",
      runCount: 2,
      worktree: true,
      taskKind: "feature",
      plan: { status: "reviewed" },
    },
    planGate: {
      status: "reviewed",
      readyForExecution: false,
      planReviewPassed: true,
      approved: false,
      requireApproval: true,
      circuitBreakerHit: false,
      nextAction: "Approve Plan v1",
    },
  });
  assert.equal(awaitingApproval[0]?.state, "blocked");
  assert.equal(awaitingApproval[1]?.state, "pending");

  const planFailed = deriveLifecycleSteps({
    task: {
      status: "planning",
      runCount: 3,
      worktree: true,
      taskKind: "feature",
      plan: { status: "review_failed" },
    },
    planGate: {
      status: "review_failed",
      readyForExecution: false,
      planReviewPassed: false,
      approved: false,
      requireApproval: true,
      circuitBreakerHit: true,
      nextAction: "Revise or override",
    },
  });
  assert.equal(planFailed[0]?.state, "failed");

  const runningImpl = deriveLifecycleSteps({
    task: {
      status: "running",
      activeStage: "implement",
      runCount: 1,
      worktree: true,
      taskKind: "chore",
      plan: { status: "skipped", skipReason: "Small task" },
    },
    planGate: {
      status: "skipped",
      readyForExecution: true,
      planReviewPassed: true,
      approved: true,
      requireApproval: false,
      circuitBreakerHit: false,
      nextAction: "",
    },
  });
  assert.equal(runningImpl[0]?.state, "skipped");
  assert.equal(runningImpl[1]?.state, "active");
  assert.equal(runningImpl[4]?.state, "pending");

  const readyToMerge = deriveLifecycleSteps({
    task: {
      status: "completed",
      runCount: 2,
      worktree: true,
      taskKind: "feature",
      plan: { status: "approved", frozenAt: "2026-12-11T00:00:00.000Z" },
    },
    planGate: {
      status: "approved",
      readyForExecution: true,
      planReviewPassed: true,
      approved: true,
      requireApproval: true,
      circuitBreakerHit: false,
      nextAction: "",
    },
    reviewGate: {
      closed: true,
      securityTriggered: false,
      pmqa: { status: "passed", policy: "required" },
      security: { status: "na", policy: "auto", summary: "No security surface" },
    },
    gitState: { dirty: false, aheadCount: 2, merged: false },
  });
  assert.deepEqual(
    readyToMerge.map((s) => s.state),
    ["done", "done", "done", "skipped", "active"],
  );

  const researchMergedCheck = deriveLifecycleSteps({
    task: {
      status: "blocked",
      runCount: 1,
      worktree: false,
      taskKind: "research",
    },
    reviewGate: {
      closed: false,
      securityTriggered: true,
      securityTriggerReason: "Auth file touched",
      pmqa: { status: "failed" },
      security: { status: "pending", policy: "auto" },
    },
  });
  assert.equal(researchMergedCheck[0]?.state, "skipped");
  assert.equal(researchMergedCheck[1]?.state, "blocked");
  assert.equal(researchMergedCheck[2]?.state, "failed");
  assert.equal(researchMergedCheck[3]?.state, "pending");
  assert.match(researchMergedCheck[3]?.tooltip ?? "", /Auth file touched/);
  assert.equal(researchMergedCheck[4]?.state, "skipped");
  assert.equal(researchMergedCheck[4]?.tooltip, "No worktree merge required");
});

test("deriveLifecycleSteps handles running review stages, merged state, and cleaned worktree", () => {
  const pmqaRunning = deriveLifecycleSteps({
    task: {
      status: "running",
      activeStage: "pmqa",
      runCount: 2,
      worktree: true,
      taskKind: "feature",
      cleanedUpAt: "2026-12-11T01:00:00.000Z",
    },
    reviewGate: {
      closed: false,
      securityTriggered: false,
      pmqa: { status: "pending" },
      security: { status: "pending", policy: "auto" },
    },
  });
  assert.equal(pmqaRunning[1]?.state, "done");
  assert.equal(pmqaRunning[2]?.state, "active");
  assert.equal(pmqaRunning[4]?.state, "skipped");

  const mergedTask = deriveLifecycleSteps({
    task: {
      status: "completed",
      runCount: 1,
      worktree: true,
      taskKind: "feature",
      mergedAt: "2026-12-11T02:00:00.000Z",
      mergedIntoBranch: "main",
    },
    reviewGate: {
      closed: true,
      securityTriggered: true,
      pmqa: { status: "passed" },
      security: { status: "passed" },
    },
    gitState: { dirty: false, aheadCount: 0, merged: true },
  });
  assert.equal(mergedTask[3]?.state, "done");
  assert.equal(mergedTask[4]?.state, "done");
  assert.match(mergedTask[4]?.tooltip ?? "", /main/);
});

test("classifyPatchLines categorizes unified diff metadata, hunks, adds, dels, and context", () => {
  assert.deepEqual(classifyPatchLines(""), []);

  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "new file mode 100644",
    "index 0000000..1234567",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,4 +1,5 @@",
    " const unchanged = true;",
    "-const removed = 1;",
    "---",
    "--- comment",
    "+const added = 2;",
    "+++",
    "+++ marker",
    "diff --git a/old.ts b/new.ts",
    "rename from old.ts",
    "deleted file mode 100644",
    "--- a/old.ts",
    "+++ /dev/null",
    "",
  ].join("\n");

  const lines = classifyPatchLines(patch);
  assert.deepEqual(
    lines.map((l) => [l.index, l.kind, l.text]),
    [
      [0, "meta", "diff --git a/src/app.ts b/src/app.ts"],
      [1, "meta", "new file mode 100644"],
      [2, "meta", "index 0000000..1234567"],
      [3, "meta", "--- a/src/app.ts"],
      [4, "meta", "+++ b/src/app.ts"],
      [5, "hunk", "@@ -1,4 +1,5 @@"],
      [6, "context", " const unchanged = true;"],
      [7, "del", "-const removed = 1;"],
      [8, "del", "---"],
      [9, "del", "--- comment"],
      [10, "add", "+const added = 2;"],
      [11, "add", "+++"],
      [12, "add", "+++ marker"],
      [13, "meta", "diff --git a/old.ts b/new.ts"],
      [14, "meta", "rename from old.ts"],
      [15, "meta", "deleted file mode 100644"],
      [16, "meta", "--- a/old.ts"],
      [17, "meta", "+++ /dev/null"],
    ],
  );
});

test("computeDiffBarSegments produces proportional bounded widths", () => {
  assert.deepEqual(computeDiffBarSegments(0, 0), { addWidth: 0, delWidth: 0 });
  assert.deepEqual(computeDiffBarSegments(10, 0, 48), { addWidth: 48, delWidth: 0 });
  assert.deepEqual(computeDiffBarSegments(0, 5, 48), { addWidth: 0, delWidth: 48 });
  const mixed = computeDiffBarSegments(99, 1, 48);
  assert.equal(mixed.addWidth + mixed.delWidth, 48);
  assert.equal(mixed.delWidth >= 2, true);
});
