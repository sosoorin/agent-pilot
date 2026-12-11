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
  effectiveMaxRounds,
  effectiveReviewPolicy,
  getStage,
  resolveRoleMaxRounds,
  withStage,
} from "../ui/src/utils/config.js";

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
});
