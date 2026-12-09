import assert from "node:assert/strict";
import test from "node:test";
import {
  activePriorityRank,
  aggregateTaskUsage,
  canDeleteTask,
  collectEnginesUsed,
  doneTaskTrailingLabel,
  filterEventsByRun,
  filterTasksByView,
  formatLiveStageBadge,
  formatModelDisplay,
  formatRelativeTime,
  formatStageLabel,
  formatTasksTabLabel,
  getAdditionalEngines,
  isTaskArchived,
  isTaskSettled,
  partitionTasks,
  resolveRunStage,
  shouldExpandDoneSection,
  splitTasksByLifecycle,
  type TaskListEntry,
} from "../ui/src/task-list.js";

function makeTask(overrides: Partial<TaskListEntry> = {}): TaskListEntry {
  return {
    taskId: "task-1",
    status: "completed",
    ...overrides,
  };
}

test("isTaskSettled is false for any non-completed status", () => {
  for (const status of ["running", "blocked", "failed", "stopped"]) {
    assert.equal(
      isTaskSettled(makeTask({ status, mergedAt: "2026-12-07T10:00:00.000Z" })),
      false,
      `status=${status} must not be settled even when merged`,
    );
  }
});

test("isTaskSettled settles a worktree task once merged or cleaned up", () => {
  // Worktree still awaiting merge/cleanup closeout stays active.
  assert.equal(isTaskSettled(makeTask({ worktree: true })), false);
  assert.equal(isTaskSettled(makeTask({ mergedAt: "2026-12-07T10:00:00.000Z", cleanedUpAt: "2026-12-07T10:00:00.000Z" })), true);
  assert.equal(isTaskSettled(makeTask({ worktree: true, mergedAt: "2026-12-07T10:00:00.000Z" })), true);
  assert.equal(isTaskSettled(makeTask({ worktree: true, cleanedUpAt: "2026-12-07T10:00:00.000Z" })), true);
});

test("isTaskSettled settles research tasks immediately on completion", () => {
  assert.equal(isTaskSettled(makeTask({ taskKind: "research" })), true);
  assert.equal(isTaskSettled(makeTask({ taskKind: "research", worktree: true })), true);
  // A worktree task with any other kind still awaits merge/cleanup closeout.
  assert.equal(isTaskSettled(makeTask({ taskKind: "implement", worktree: true })), false);
});

test("isTaskSettled for non-worktree tasks follows the review gate only", () => {
  // No reviewGate reported -> nothing to wait on.
  assert.equal(isTaskSettled(makeTask({ worktree: false })), true);
  assert.equal(isTaskSettled(makeTask()), true);
  // Gate open -> still pending closeout.
  assert.equal(
    isTaskSettled(makeTask({ worktree: false, reviewGate: { closed: false } })),
    false,
  );
  // Gate closed -> settled.
  assert.equal(
    isTaskSettled(makeTask({ worktree: false, reviewGate: { closed: true } })),
    true,
  );
  // A worktree task is never settled by the gate alone.
  assert.equal(
    isTaskSettled(makeTask({ worktree: true, reviewGate: { closed: true } })),
    false,
  );
});

test("activePriorityRank orders blocked, running, planning, failed, completed, stopped/unknown", () => {
  assert.equal(activePriorityRank(makeTask({ status: "blocked" })), 0);
  assert.equal(activePriorityRank(makeTask({ status: "running" })), 1);
  assert.equal(activePriorityRank(makeTask({ status: "planning" })), 2);
  assert.equal(activePriorityRank(makeTask({ status: "failed" })), 3);
  assert.equal(activePriorityRank(makeTask({ status: "completed" })), 4);
  assert.equal(activePriorityRank(makeTask({ status: "stopped" })), 5);
  assert.equal(activePriorityRank(makeTask({ status: "something-else" })), 5);
});

test("partitionTasks separates settled done from active pending-closeout tasks", () => {
  const tasks = [
    makeTask({ taskId: "merged", worktree: true, mergedAt: "2026-12-07T10:00:00.000Z" }),
    makeTask({ taskId: "running", status: "running" as string }),
    makeTask({ taskId: "pending-gate", worktree: false, reviewGate: { closed: false } }),
    makeTask({ taskId: "research", taskKind: "research" }),
    makeTask({ taskId: "blocked", status: "blocked" as string }),
  ];
  const { active, done } = partitionTasks(tasks);
  assert.deepEqual(
    active.map((t) => t.taskId),
    ["blocked", "running", "pending-gate"],
  );
  assert.deepEqual(
    done.map((t) => t.taskId),
    ["merged", "research"],
  );
});

test("partitionTasks sorts active by priority rank then newest first", () => {
  const old = "2026-12-07T08:00:00.000Z";
  const mid = "2026-12-07T09:00:00.000Z";
  const new_ = "2026-12-07T10:00:00.000Z";
  const tasks = [
    makeTask({ taskId: "stopped", status: "stopped" as string, updatedAt: new_ }),
    makeTask({ taskId: "completed-pending", worktree: true, updatedAt: new_ }),
    makeTask({ taskId: "failed-old", status: "failed" as string, updatedAt: old }),
    makeTask({ taskId: "running-mid", status: "running" as string, updatedAt: mid }),
    makeTask({ taskId: "blocked-old", status: "blocked" as string, updatedAt: old }),
    makeTask({ taskId: "failed-new", status: "failed" as string, updatedAt: new_ }),
  ];
  const { active } = partitionTasks(tasks);
  assert.deepEqual(
    active.map((t) => t.taskId),
    [
      "blocked-old",
      "running-mid",
      // Same rank: newer updatedAt first.
      "failed-new",
      "failed-old",
      "completed-pending",
      "stopped",
    ],
  );
});

test("partitionTasks breaks rank ties by createdAt when updatedAt is missing", () => {
  const old = "2026-12-07T08:00:00.000Z";
  const new_ = "2026-12-07T10:00:00.000Z";
  const tasks = [
    makeTask({ taskId: "older", status: "running" as string, createdAt: old }),
    makeTask({ taskId: "newer", status: "running" as string, createdAt: new_ }),
  ];
  const { active } = partitionTasks(tasks);
  assert.deepEqual(
    active.map((t) => t.taskId),
    ["newer", "older"],
  );
});

test("partitionTasks preserves relative order when recency keys are equal", () => {
  const same = "2026-12-07T09:00:00.000Z";
  const tasks = [
    makeTask({ taskId: "first", status: "running" as string, updatedAt: same }),
    makeTask({ taskId: "second", status: "running" as string, updatedAt: same }),
    makeTask({ taskId: "third", status: "running" as string, updatedAt: same }),
  ];
  const { active } = partitionTasks(tasks);
  assert.deepEqual(
    active.map((t) => t.taskId),
    ["first", "second", "third"],
  );
  // Missing or unparseable timestamps tie as the oldest and keep input order.
  const untimed = [
    makeTask({ taskId: "no-time-a", status: "completed" as string }),
    makeTask({ taskId: "no-time-b", status: "completed" as string }),
  ];
  const { done } = partitionTasks(untimed);
  assert.deepEqual(
    done.map((t) => t.taskId),
    ["no-time-a", "no-time-b"],
  );
});

test("partitionTasks sorts done newest first and keeps original order on ties", () => {
  const tasks = [
    makeTask({ taskId: "mid-done", updatedAt: "2026-12-07T09:00:00.000Z" }),
    makeTask({ taskId: "old-done", updatedAt: "2026-12-07T08:00:00.000Z" }),
    makeTask({ taskId: "new-done", updatedAt: "2026-12-07T10:00:00.000Z" }),
    makeTask({ taskId: "tie-a", updatedAt: "2026-12-07T09:00:00.000Z" }),
    makeTask({ taskId: "tie-b", updatedAt: "2026-12-07T09:00:00.000Z" }),
  ];
  const { done } = partitionTasks(tasks);
  assert.deepEqual(
    done.map((t) => t.taskId),
    [
      "new-done",
      "mid-done",
      "tie-a",
      "tie-b",
      "old-done",
    ],
  );
});

test("partitionTasks treats unparseable and missing timestamps as oldest with explicit tie order", () => {
  const valid = "2026-12-07T10:00:00.000Z";
  // Unparseable timestamps (Date.parse -> NaN) and missing timestamps both tie
  // at -Infinity; the comparator must return 0 there instead of NaN.
  const tasks = [
    makeTask({ taskId: "bad-time", updatedAt: "not-a-date" }),
    makeTask({ taskId: "no-time" }),
    makeTask({ taskId: "valid", updatedAt: valid }),
  ];
  const { done } = partitionTasks(tasks);
  assert.deepEqual(
    done.map((t) => t.taskId),
    ["valid", "bad-time", "no-time"],
  );

  const activeTasks = [
    makeTask({ taskId: "bad-running", status: "running" as string, updatedAt: "not-a-date" }),
    makeTask({ taskId: "none-running", status: "running" as string }),
    makeTask({ taskId: "ok-running", status: "running" as string, updatedAt: valid }),
  ];
  const { active } = partitionTasks(activeTasks);
  assert.deepEqual(
    active.map((t) => t.taskId),
    ["ok-running", "bad-running", "none-running"],
  );
});

test("partitionTasks never mutates the input array", () => {
  const tasks = [
    makeTask({ taskId: "done-1", mergedAt: "2026-12-07T10:00:00.000Z" }),
    makeTask({ taskId: "active-1", status: "running" as string }),
  ];
  const snapshot = [...tasks];
  partitionTasks(tasks);
  assert.deepEqual(tasks, snapshot);
});

test("shouldExpandDoneSection collapses when empty, honors override, auto-expands with no active", () => {
  // Empty drawer is never expanded, regardless of override.
  assert.equal(shouldExpandDoneSection(0, 0, null), false);
  assert.equal(shouldExpandDoneSection(0, 0, true), false);

  // Explicit user toggle wins.
  assert.equal(shouldExpandDoneSection(2, 3, true), true);
  assert.equal(shouldExpandDoneSection(2, 3, false), false);
  assert.equal(shouldExpandDoneSection(0, 3, false), false);

  // Auto: expanded when no active tasks remain, collapsed otherwise.
  assert.equal(shouldExpandDoneSection(0, 3, null), true);
  assert.equal(shouldExpandDoneSection(1, 3, null), false);
});

test("formatRelativeTime buckets seconds, minutes, hours, days, and UTC dates", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const secondsBefore = (sec: number) =>
    new Date(now - sec * 1000).toISOString();

  assert.equal(formatRelativeTime(secondsBefore(0), now), "just now");
  assert.equal(formatRelativeTime(secondsBefore(59), now), "just now");
  assert.equal(formatRelativeTime(secondsBefore(60), now), "1m ago");
  assert.equal(formatRelativeTime(secondsBefore(3599), now), "59m ago");
  assert.equal(formatRelativeTime(secondsBefore(3600), now), "1h ago");
  assert.equal(formatRelativeTime(secondsBefore(86399), now), "23h ago");
  assert.equal(formatRelativeTime(secondsBefore(86400), now), "1d ago");
  assert.equal(formatRelativeTime(secondsBefore(2591999), now), "29d ago");
  // Past 30 days: deterministic UTC date string, locale-independent.
  assert.equal(formatRelativeTime(secondsBefore(2592000), now), "2026-11-08");
  assert.equal(
    formatRelativeTime("2020-01-31T09:30:00.000Z", now),
    "2020-01-31",
  );
});

test("formatRelativeTime returns empty string for missing or unparseable input", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  assert.equal(formatRelativeTime(undefined, now), "");
  assert.equal(formatRelativeTime("", now), "");
  assert.equal(formatRelativeTime("not-a-date", now), "");
});

test("formatRelativeTime reports just now under slight future clock skew", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  // diffSec is negative for future timestamps; anything below 60 is "just now".
  assert.equal(formatRelativeTime("2026-12-08T12:00:05.000Z", now), "just now");
  assert.equal(formatRelativeTime("2026-12-08T13:00:00.000Z", now), "just now");
});

test("formatRelativeTime defaults nowMs to the current time", () => {
  const iso = new Date(Date.now() - 30_000).toISOString();
  assert.equal(formatRelativeTime(iso), "just now");
});

test("doneTaskTrailingLabel prefers merged, then cleaned, then research, then done", () => {
  assert.equal(doneTaskTrailingLabel({ mergedAt: "2026-12-07T10:00:00.000Z" }), "merged");
  assert.equal(
    doneTaskTrailingLabel({
      mergedAt: "2026-12-07T10:00:00.000Z",
      cleanedUpAt: "2026-12-07T11:00:00.000Z",
      taskKind: "research",
    }),
    "merged",
    "mergedAt wins even when cleanedUpAt and research kind are present",
  );
  assert.equal(doneTaskTrailingLabel({ cleanedUpAt: "2026-12-07T11:00:00.000Z" }), "cleaned");
  assert.equal(
    doneTaskTrailingLabel({ cleanedUpAt: "2026-12-07T11:00:00.000Z", taskKind: "research" }),
    "cleaned",
    "cleanedUpAt wins over the research kind",
  );
  assert.equal(doneTaskTrailingLabel({ taskKind: "research" }), "research");
  assert.equal(doneTaskTrailingLabel({}), "done");
  assert.equal(doneTaskTrailingLabel({ taskKind: "implement" }), "done");
});

test("isTaskArchived is true only when archivedAt is set to a truthy value", () => {
  assert.equal(isTaskArchived({}), false);
  assert.equal(isTaskArchived({ archivedAt: undefined }), false);
  assert.equal(isTaskArchived({ archivedAt: "" }), false);
  assert.equal(isTaskArchived({ archivedAt: "2026-12-07T10:00:00.000Z" }), true);
});

/** Covers every lifecycle corner: live statuses, settled done, and archived
 * tasks of mixed statuses (which must never leak into non-archived views). */
function makeLifecycleFixture(): TaskListEntry[] {
  return [
    makeTask({
      taskId: "arch-old",
      status: "completed",
      archivedAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
      mergedAt: "2026-12-07T08:00:00.000Z",
    }),
    makeTask({ taskId: "running", status: "running", updatedAt: "2026-12-07T09:00:00.000Z" }),
    makeTask({
      taskId: "done-merged",
      status: "completed",
      mergedAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:00.000Z",
    }),
    makeTask({
      taskId: "arch-new",
      status: "completed",
      archivedAt: "2026-12-07T12:00:00.000Z",
      updatedAt: "2026-12-07T12:00:00.000Z",
    }),
    makeTask({ taskId: "pending-gate", worktree: false, reviewGate: { closed: false } }),
    makeTask({
      taskId: "arch-failed",
      status: "failed",
      archivedAt: "2026-12-07T11:00:00.000Z",
      updatedAt: "2026-12-07T11:00:00.000Z",
    }),
    makeTask({
      taskId: "failed-live",
      status: "failed",
      updatedAt: "2026-12-07T09:30:00.000Z",
    }),
  ];
}

test("splitTasksByLifecycle separates archived tasks and partitions the rest", () => {
  const tasks = makeLifecycleFixture();
  const snapshot = [...tasks];
  const { active, done, archived } = splitTasksByLifecycle(tasks);

  // Archived tasks sort newest first regardless of their status.
  assert.deepEqual(
    archived.map((t) => t.taskId),
    ["arch-new", "arch-failed", "arch-old"],
  );
  // Active sorts by priority rank (running < failed < completed-pending).
  assert.deepEqual(
    active.map((t) => t.taskId),
    ["running", "failed-live", "pending-gate"],
  );
  assert.deepEqual(
    done.map((t) => t.taskId),
    ["done-merged"],
  );
  // The input array is never mutated.
  assert.deepEqual(tasks, snapshot);
});

test("splitTasksByLifecycle returns empty buckets for an empty input", () => {
  assert.deepEqual(splitTasksByLifecycle([]), { active: [], done: [], archived: [] });
});

test("filterTasksByView returns the right slice for every filter kind", () => {
  const tasks = makeLifecycleFixture();

  // "active" = every non-archived task: active (priority order) then done.
  assert.deepEqual(
    filterTasksByView(tasks, "active").map((t) => t.taskId),
    ["running", "failed-live", "pending-gate", "done-merged"],
  );
  assert.deepEqual(
    filterTasksByView(tasks, "done").map((t) => t.taskId),
    ["done-merged"],
  );
  assert.deepEqual(
    filterTasksByView(tasks, "archived").map((t) => t.taskId),
    ["arch-new", "arch-failed", "arch-old"],
  );
  // Status slices cover non-archived tasks only, newest first.
  assert.deepEqual(
    filterTasksByView(tasks, "running").map((t) => t.taskId),
    ["running"],
  );
  assert.deepEqual(filterTasksByView(tasks, "blocked"), []);
  assert.deepEqual(
    filterTasksByView(tasks, "failed").map((t) => t.taskId),
    ["failed-live"],
    "an archived failed task must never leak into the failed view",
  );
  assert.deepEqual(filterTasksByView(tasks, "stopped"), []);
});

test("filterTasksByView status slices sort newest first", () => {
  const tasks = [
    makeTask({ taskId: "new", status: "running", updatedAt: "2026-12-07T10:00:00.000Z" }),
    makeTask({ taskId: "old", status: "running", updatedAt: "2026-12-07T08:00:00.000Z" }),
    makeTask({ taskId: "mid", status: "running", updatedAt: "2026-12-07T09:00:00.000Z" }),
  ];
  assert.deepEqual(
    filterTasksByView(tasks, "running").map((t) => t.taskId),
    ["new", "mid", "old"],
  );
});

test("canDeleteTask mirrors the backend delete guards", () => {
  // Running is always refused, with or without a worktree.
  assert.equal(canDeleteTask({ status: "running" }), false);
  assert.equal(canDeleteTask({ status: "running", worktree: true }), false);
  assert.equal(
    canDeleteTask({ status: "running", worktree: true, cleanedUpAt: "2026-12-07T10:00:00.000Z" }),
    false,
  );
  // An active (uncleaned) worktree blocks deletion.
  assert.equal(canDeleteTask({ status: "completed", worktree: true }), false);
  // A cleaned-up worktree is deletable.
  assert.equal(
    canDeleteTask({ status: "completed", worktree: true, cleanedUpAt: "2026-12-07T10:00:00.000Z" }),
    true,
  );
  // Non-worktree tasks have no closeout blocker.
  assert.equal(canDeleteTask({ status: "completed" }), true);
  assert.equal(canDeleteTask({ status: "failed", worktree: false }), true);
});

test("formatTasksTabLabel reflects active and non-archived counts", () => {
  assert.equal(formatTasksTabLabel(3, 7), "Tasks (3 active)");
  assert.equal(formatTasksTabLabel(1, 1), "Tasks (1 active)");
  // No active tasks but done tasks remain: explicit zero-active label.
  assert.equal(formatTasksTabLabel(0, 5), "Tasks (0 active)");
  // Fully empty board (or only archived tasks): bare label.
  assert.equal(formatTasksTabLabel(0, 0), "Tasks");
});

test("formatStageLabel formats every run stage in full and compact forms", () => {
  assert.equal(formatStageLabel("implement"), "Implement");
  assert.equal(formatStageLabel("rework"), "Rework");
  assert.equal(formatStageLabel("pmqa"), "PMQA");
  assert.equal(formatStageLabel("security"), "Security");
  assert.equal(formatStageLabel("security", true), "Sec");
  assert.equal(formatStageLabel("plan"), "Plan");
  assert.equal(formatStageLabel("plan_review"), "Plan Review");
  assert.equal(formatStageLabel("plan_review", true), "PlanRev");
  assert.equal(formatStageLabel("research"), "Research");
  assert.equal(formatStageLabel("custom-stage"), "custom-stage");
  assert.equal(formatStageLabel(undefined), "");
});

test("formatLiveStageBadge combines stage and active engine concisely", () => {
  assert.equal(formatLiveStageBadge("pmqa", "codex", "claude"), "PMQA · codex");
  assert.equal(formatLiveStageBadge("security", "claude", "agy"), "Sec · claude");
  assert.equal(formatLiveStageBadge("plan", "agy", "agy"), "Plan · agy");
  assert.equal(formatLiveStageBadge("plan_review", "codex", "agy"), "PlanRev · codex");
  assert.equal(formatLiveStageBadge("research", "pi", "pi"), "Research · pi");
  // Implement / rework on the primary engine stay concise.
  assert.equal(formatLiveStageBadge("implement", "claude", "claude"), "Implement");
  assert.equal(formatLiveStageBadge("rework", "claude", "claude"), "Rework");
  // Cross-engine override surfaces the active engine.
  assert.equal(formatLiveStageBadge("rework", "codex", "claude"), "Rework · codex");
  assert.equal(formatLiveStageBadge(undefined, "claude", "claude"), "");
});

test("resolveRunStage prefers explicit stage and falls back to run kind", () => {
  assert.equal(resolveRunStage({ kind: "stage", stage: "pmqa" }), "pmqa");
  assert.equal(resolveRunStage({ kind: "dispatch" }), "implement");
  assert.equal(resolveRunStage({ kind: "resume" }), "rework");
  assert.equal(resolveRunStage({ kind: "stage" }), "stage");
});

test("getAdditionalEngines and collectEnginesUsed deduplicate participating engines in order", () => {
  assert.deepEqual(getAdditionalEngines("claude", ["claude"]), []);
  assert.deepEqual(getAdditionalEngines("claude", ["claude", "codex", "agy", "codex"]), [
    "codex",
    "agy",
  ]);
  assert.deepEqual(getAdditionalEngines("claude", undefined), []);

  assert.deepEqual(
    collectEnginesUsed({
      engine: "agy",
      runs: [{ engine: "agy" }, { engine: "codex" }, { engine: "claude" }],
      reviews: [{ reviewerEngine: "codex" }, { reviewerEngine: "pi" }],
      plan: {
        revisions: [{ plannerEngine: "agy" }],
        reviews: [{ reviewerEngine: "claude" }],
      },
    }),
    ["agy", "codex", "claude", "pi"],
  );
  assert.deepEqual(
    collectEnginesUsed({
      engine: "claude",
      enginesUsed: ["claude", "codex"],
    }),
    ["claude", "codex"],
  );
});

test("formatModelDisplay handles CLI models and native agy tiers cleanly", () => {
  assert.equal(
    formatModelDisplay({ engine: "claude", model: "anthropic/claude-sonnet-4" }),
    "anthropic/claude-sonnet-4",
  );
  assert.equal(
    formatModelDisplay(
      { engine: "claude", model: "anthropic/claude-sonnet-4" },
      { compact: true },
    ),
    "claude-sonnet-4",
  );
  assert.equal(formatModelDisplay({ engine: "agy", model: "auto", agyModel: "auto" }), "auto");
  assert.equal(
    formatModelDisplay({ engine: "agy", model: "pro", agyModel: "auto" }),
    "auto->pro",
  );
  assert.equal(
    formatModelDisplay({ engine: "agy", model: "auto->pro", agyModel: "auto" }),
    "auto->pro",
  );
  assert.equal(
    formatModelDisplay({ engine: "agy", model: "inherit", agyModel: "inherit" }),
    "inherit",
  );
  assert.equal(formatModelDisplay({ engine: "agy", agyModel: "flash" }), "flash");
  assert.equal(formatModelDisplay({ engine: "agy" }), "inherit");
});

test("aggregateTaskUsage prefers totalUsage and otherwise sums across runs", () => {
  assert.equal(aggregateTaskUsage({}), null);
  assert.equal(aggregateTaskUsage({ runs: [] }), null);
  assert.deepEqual(
    aggregateTaskUsage({
      totalUsage: { input: 10, output: 5, totalTokens: 15, costTotal: 0.002 },
      runs: [{ usage: { input: 1, output: 1, totalTokens: 2, costTotal: 0.001 } }],
    }),
    { input: 10, output: 5, totalTokens: 15, costTotal: 0.002 },
  );
  assert.deepEqual(
    aggregateTaskUsage({
      runs: [
        { usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, totalTokens: 160, costTotal: 0.01 } },
        { usage: { input: 200, output: 40, cacheRead: 20, cacheWrite: 5, totalTokens: 265, costTotal: 0.025 } },
      ],
    }),
    { input: 300, output: 90, cacheRead: 30, cacheWrite: 5, totalTokens: 425, costTotal: 0.035 },
  );
});

test("filterEventsByRun returns all events for null and filters by runNumber otherwise", () => {
  const events = [
    { seq: 1, runNumber: 1 },
    { seq: 2, runNumber: 2 },
    { seq: 3 },
    { seq: 4, runNumber: 2 },
  ];
  const snapshot = [...events];
  assert.deepEqual(filterEventsByRun(events, null), events);
  assert.deepEqual(filterEventsByRun(events, 1), [{ seq: 1, runNumber: 1 }]);
  assert.deepEqual(filterEventsByRun(events, 2), [
    { seq: 2, runNumber: 2 },
    { seq: 4, runNumber: 2 },
  ]);
  assert.deepEqual(filterEventsByRun(events, 3), []);
  assert.deepEqual(events, snapshot);
});

test("filterTasksByView and partitionTasks place planning tasks in planning and active views", () => {
  const planning = makeTask({ taskId: "plan-1", status: "planning" });
  const running = makeTask({ taskId: "run-1", status: "running" });
  const done = makeTask({ taskId: "done-1", status: "completed", reviewGate: { closed: true } });

  assert.deepEqual(
    filterTasksByView([planning, running, done], "planning").map((t) => t.taskId),
    ["plan-1"],
  );
  const partitioned = partitionTasks([planning, running, done]);
  assert.deepEqual(
    partitioned.active.map((t) => t.taskId),
    ["run-1", "plan-1"],
  );
  assert.deepEqual(
    partitioned.done.map((t) => t.taskId),
    ["done-1"],
  );
  assert.deepEqual(
    filterTasksByView([planning, running, done], "active").map((t) => t.taskId),
    ["run-1", "plan-1", "done-1"],
  );
});
