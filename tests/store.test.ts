import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

function makeSampleTask(taskId: string, sessionDir: string, status: TaskRecord["status"]): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId,
    title: "Sample Task",
    status,
    createdAt: now,
    updatedAt: now,
    cwd: "/tmp/repo",
    worktree: false,
    isGitRepo: true,
    model: "example-provider/example-model",
    toolProfile: "code",
    tools: "read,write,edit,bash,grep,find,ls",
    isolateContext: true,
    keepProjectContext: false,
    sessionDir,
    taskKind: "feature",
    allowedFiles: ["src/**"],
    forbiddenFiles: ["package.json"],
    overlapWarnings: [],
    maxReviewRounds: 3,
    runs: [
      {
        runNumber: 1,
        kind: "dispatch",
        startedAt: now,
        status,
        model: "example-provider/example-model",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
        toolCallCount: 0,
        toolErrorCount: 0,
      },
    ],
    reviews: [],
  };
}

test("TaskStore persists tasks, events, and reconciles stale running tasks on boot", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-store-"));
  try {
    const store = new TaskStore(tmpDir);
    const task = makeSampleTask("20261207-sample-aa11", store.sessionsDir("20261207-sample-aa11"), "running");
    store.createTask(task, "# Brief\nGoal");

    store.appendEvent(task.taskId, {
      seq: 1,
      timestamp: new Date().toISOString(),
      kind: "session",
      message: "Session initialized",
    });

    assert.equal(store.readEvents(task.taskId).length, 1);
    assert.equal(store.readBrief(task.taskId), "# Brief\nGoal");

    const fixed = store.reconcileOnBoot();
    assert.equal(fixed, 1);

    const reloaded = store.getTask(task.taskId);
    assert.equal(reloaded?.status, "stopped");
    assert.equal(reloaded?.runs[0].status, "stopped");
    assert.match(reloaded?.lastError ?? "", /restarted|restart/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
