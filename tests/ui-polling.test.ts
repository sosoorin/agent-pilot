import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_POLL_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  getPollIntervalMs,
  projectOptionLabel,
  resolveSelectedProjectId,
  resolveSelectedTaskId,
  sanitizePromptPath,
  shouldRefreshTaskDetail,
  taskSummarySignature,
  type PollProjectSummary,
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

function makeProject(overrides: Partial<PollProjectSummary> = {}): PollProjectSummary {
  return {
    projectId: "proj-a-000000000001",
    projectName: "proj-a",
    projectRoot: "/tmp/proj-a",
    taskCount: 2,
    runningCount: 0,
    blockedCount: 0,
    ...overrides,
  };
}

test("resolveSelectedProjectId keeps the current project sticky and falls back cleanly", () => {
  const projects = [makeProject(), makeProject({ projectId: "proj-b-000000000002", projectName: "proj-b" })];
  // The cross-project "all" view always sticks.
  assert.equal(resolveSelectedProjectId("all", projects, "proj-b-000000000002"), "all");
  // An existing project selection is preserved across refreshes.
  assert.equal(
    resolveSelectedProjectId("proj-a-000000000001", projects, "proj-b-000000000002"),
    "proj-a-000000000001",
  );
  // A project that vanished falls back to the server-reported active project.
  assert.equal(resolveSelectedProjectId("gone", projects, "proj-b-000000000002"), "proj-b-000000000002");
  // No prior selection takes the fallback.
  assert.equal(resolveSelectedProjectId(undefined, projects, "proj-b-000000000002"), "proj-b-000000000002");
});

test("projectOptionLabel renders counts and running/blocked indicators", () => {
  assert.equal(projectOptionLabel(makeProject()), "proj-a (2)");
  assert.equal(
    projectOptionLabel(makeProject({ runningCount: 1, blockedCount: 2 })),
    "proj-a (2) · 1 running, 2 blocked",
  );
  assert.equal(projectOptionLabel(makeProject({ taskCount: 0 })), "proj-a (0)");
});

test("taskSummarySignature changes when the owning projectId changes", () => {
  const base = makeTask({ taskId: "task-1" });
  const moved = makeTask({ taskId: "task-1", projectId: "other-project" });
  assert.notEqual(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: base,
      nextTask: moved,
      loadedDetailTaskId: "task-1",
    }),
    false,
  );
});

test("taskSummarySignature changes when archivedAt is added or cleared", () => {
  const base = makeTask({ taskId: "task-1" });
  const archived = makeTask({
    taskId: "task-1",
    archivedAt: "2026-12-07T10:00:00.000Z",
  });
  // Archiving (adding archivedAt) changes the signature so idle background
  // polls reload the detail/UI on the archive transition.
  assert.notEqual(taskSummarySignature(base), taskSummarySignature(archived));
  // Unarchiving (clearing archivedAt) changes it again, back to the base value.
  assert.equal(
    taskSummarySignature(base),
    taskSummarySignature({ ...archived, archivedAt: undefined }),
  );
  // The transition is also visible through shouldRefreshTaskDetail.
  assert.equal(
    shouldRefreshTaskDetail({
      forceDetail: false,
      inTasksView: true,
      selectedId: "task-1",
      prevTask: base,
      nextTask: archived,
      loadedDetailTaskId: "task-1",
    }),
    true,
  );
});

test("sanitizePromptPath strips control and bidi characters and JSON-quotes the path", () => {
  // Ordinary paths survive verbatim as a double-quoted JSON literal.
  assert.equal(sanitizePromptPath("/tmp/repo"), '"/tmp/repo"');
  // ASCII control characters and newlines are stripped, never embedded raw.
  assert.equal(sanitizePromptPath("/tmp/re\u0007po\nx"), '"/tmp/repox"');
  assert.equal(sanitizePromptPath("/tmp/re\u001b[31mpo"), '"/tmp/re[31mpo"');
  // Unicode bidi overrides are stripped so the hint cannot be visually spoofed.
  assert.equal(
    sanitizePromptPath("/tmp/‪evil‬dir⁧x⁩"),
    '"/tmp/evildirx"',
  );
  assert.equal(sanitizePromptPath("/tmp/‎x‏y؜z"), '"/tmp/xyz"');
  // Quotes and backslashes stay inside one JSON literal.
  assert.equal(sanitizePromptPath('/tmp/we"ird\\dir'), '"/tmp/we\\"ird\\\\dir"');
  // Backticks are escaped as the JSON unicode escape for U+0060 so the hint
  // can never terminate a markdown inline-code span.
  assert.equal(sanitizePromptPath("/tmp/`id`/repo"), '"/tmp/\\u0060id\\u0060/repo"');
  // Every output round-trips through JSON.parse to a bidi-free string.
  const roundTripped = JSON.parse(sanitizePromptPath("/tmp/pa‪th")) as string;
  assert.equal(roundTripped, "/tmp/path");
});
