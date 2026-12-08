import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_POLL_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  getPollIntervalMs,
  resolveSelectedTaskId,
  shouldRefreshTaskDetail,
  type PollTaskSummary,
} from "../ui/src/polling.js";

function makeTask(overrides: Partial<PollTaskSummary> = {}): PollTaskSummary {
  return {
    taskId: "task-1",
    status: "completed",
    updatedAt: "2026-12-07T09:00:00.000Z",
    runCount: 1,
    toolCallCount: 4,
    toolErrorCount: 0,
    reviewCount: 0,
    lastReview: null,
    ...overrides,
  };
}

test("getPollIntervalMs switches between active (2000ms) and idle (3000ms) intervals", () => {
  assert.equal(ACTIVE_POLL_INTERVAL_MS, 2000);
  assert.equal(IDLE_POLL_INTERVAL_MS, 3000);
  assert.equal(getPollIntervalMs(true), 2000);
  assert.equal(getPollIntervalMs(false), 3000);
});

test("resolveSelectedTaskId preserves selection, auto-selects newest when empty, and handles disappearances", () => {
  assert.equal(resolveSelectedTaskId(undefined, []), undefined);
  assert.equal(resolveSelectedTaskId("task-1", []), undefined);

  const tasks = [makeTask({ taskId: "task-new" }), makeTask({ taskId: "task-old" })];
  // Auto-selects newest (first) when nothing is selected yet.
  assert.equal(resolveSelectedTaskId(undefined, tasks), "task-new");
  // Preserves existing selection even when newer cards arrive at index 0.
  assert.equal(resolveSelectedTaskId("task-old", tasks), "task-old");
  // Falls back to newest if previously selected task disappeared.
  assert.equal(resolveSelectedTaskId("task-gone", tasks), "task-new");
});

test("shouldRefreshTaskDetail skips idle unchanged tasks in background polls and refreshes on changes", () => {
  const idle = makeTask({ taskId: "task-1", status: "completed" });

  // No selection or missing nextTask -> skip.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: true,
      inTasksView: true,
      selectedId: undefined,
      prevTask: idle,
      nextTask: idle,
      loadedDetailTaskId: "task-1",
    }),
    false,
  );
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: true,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: idle,
      nextTask: undefined,
      loadedDetailTaskId: "task-1",
    }),
    false,
  );

  // Background poll while idle & unchanged -> skip expensive git diff reload.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: idle,
      nextTask: { ...idle },
      loadedDetailTaskId: "task-1",
    }),
    false,
  );

  // Explicit forceDetail (manual Refresh / Back to Tasks) -> refresh even when idle & unchanged.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: true,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: idle,
      nextTask: { ...idle },
      loadedDetailTaskId: "task-1",
    }),
    true,
  );

  // Background poll while in settings view -> skip unless forced.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: false,
      selectedId: "task-1",
      prevTask: idle,
      nextTask: makeTask({ taskId: "task-1", status: "running" }),
      loadedDetailTaskId: "task-1",
    }),
    false,
  );

  // Running task -> always refresh in tasks view even if summary fields did not change.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: makeTask({ taskId: "task-1", status: "running" }),
      nextTask: makeTask({ taskId: "task-1", status: "running" }),
      loadedDetailTaskId: "task-1",
    }),
    true,
  );

  // Loaded detail mismatch or missing prevTask -> refresh.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: idle,
      nextTask: idle,
      loadedDetailTaskId: "task-other",
    }),
    true,
  );
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: undefined,
      nextTask: idle,
      loadedDetailTaskId: "task-1",
    }),
    true,
  );

  // Persisted field changes (updatedAt, status, reviewCount, reviewGate, cleanedUpAt) -> refresh.
  for (const mutated of [
    makeTask({ taskId: "task-1", updatedAt: "2026-12-07T09:05:00.000Z" }),
    makeTask({ taskId: "task-1", status: "failed", lastError: "boom" }),
    makeTask({
      taskId: "task-1",
      reviewCount: 1,
      lastReview: { round: 1, role: "PMQA", verdict: "PASS", findingsCount: 0 },
    }),
    makeTask({
      taskId: "task-1",
      maxPmqaRounds: 4,
    }),
    makeTask({
      taskId: "task-1",
      maxSecurityRounds: 2,
    }),
    makeTask({
      taskId: "task-1",
      reviewGate: {
        closed: false,
        pmqaStatus: "passed",
        securityStatus: "pending",
        pmqaRounds: 1,
        pmqaFailCount: 0,
        pmqaMaxRounds: 3,
        securityRounds: 0,
        securityFailCount: 0,
        securityMaxRounds: 3,
        securityTriggered: false,
        nextAction: "Run Stage 2 Security review",
        unresolvedCount: 0,
      },
    }),
    makeTask({
      taskId: "task-1",
      reviewGate: {
        closed: false,
        pmqaStatus: "failed",
        securityStatus: "pending",
        pmqaRounds: 1,
        pmqaFailCount: 1,
        pmqaMaxRounds: 3,
        securityRounds: 0,
        securityFailCount: 0,
        securityMaxRounds: 3,
        securityTriggered: false,
        nextAction: "Rework PMQA",
        unresolvedCount: 1,
      },
    }),
    makeTask({ taskId: "task-1", cleanedUpAt: "2026-12-07T09:10:00.000Z" }),
  ]) {
    assert.equal(
      shouldRefreshTaskDetail({
        forceDetail: false,
        inTasksView: true,
        selectedId: "task-1",
        prevTask: idle,
        nextTask: mutated,
        loadedDetailTaskId: "task-1",
      }),
      true,
    );
  }
});
