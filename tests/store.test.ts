import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

function makeSampleTask(
  taskId: string,
  sessionDir: string,
  status: TaskRecord["status"],
): TaskRecord {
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
    engine: "claude",
    model: "sonnet",
    toolProfile: "code",
    tools: "read,write,edit,bash,grep,find,ls",
    isolateContext: true,
    keepProjectContext: false,
    sessionDir,
    taskKind: "feature",
    allowedFiles: ["src/**"],
    forbiddenFiles: ["package.json"],
    overlapWarnings: [],
    maxPmqaRounds: 3,
    maxSecurityRounds: 3,
    runs: [
      {
        runNumber: 1,
        kind: "dispatch",
        engine: "claude",
        startedAt: now,
        status,
        model: "sonnet",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
        toolCallCount: 0,
        toolErrorCount: 0,
      },
    ],
    reviews: [],
  };
}

test("TaskStore persists tasks, events, and reconciles stale running tasks on boot", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-"));
  try {
    const store = new TaskStore(tmpDir);
    const task = makeSampleTask(
      "20261207-sample-aa11",
      store.sessionsDir("20261207-sample-aa11"),
      "running",
    );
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
    assert.equal(reloaded?.engine, "claude");
    assert.equal(reloaded?.runs[0].engine, "claude");
    assert.equal(reloaded?.runs[0].status, "stopped");
    assert.match(reloaded?.lastError ?? "", /restarted|restart/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TaskStore defaults legacy persisted tasks without an engine to pi", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-legacy-"));
  try {
    const store = new TaskStore(tmpDir);
    const task = makeSampleTask(
      "20261207-legacy-bb22",
      store.sessionsDir("20261207-legacy-bb22"),
      "completed",
    );
    fs.mkdirSync(store.taskDir(task.taskId), { recursive: true });
    const legacy = { ...task } as Record<string, unknown>;
    delete legacy.engine;
    fs.writeFileSync(
      path.join(store.taskDir(task.taskId), "task.json"),
      JSON.stringify(legacy, null, 2),
      "utf8",
    );

    const loaded = store.getTask(task.taskId);
    assert.ok(loaded);
    assert.equal(loaded.engine, "pi");

    // getTask only normalizes in-memory; the raw legacy file stays untouched.
    assert.equal("engine" in JSON.parse(fs.readFileSync(
      path.join(store.taskDir(task.taskId), "task.json"),
      "utf8",
    )), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TaskStore normalizes legacy global review rounds to per-role ordinals in-memory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-rounds-"));
  try {
    const store = new TaskStore(tmpDir);
    const task = makeSampleTask(
      "20261207-rounds-cc33",
      store.sessionsDir("20261207-rounds-cc33"),
      "completed",
    );
    // Legacy records numbered review rounds globally across both roles.
    const legacyReviews = [
      {
        round: 1,
        role: "PMQA",
        verdict: "PASS",
        recordedAt: "2026-01-01T00:00:00.000Z",
        summary: "Stage 1 clean",
        findings: [],
        nonBlocking: [],
      },
      {
        round: 2,
        role: "Security",
        verdict: "N/A",
        recordedAt: "2026-01-01T00:01:00.000Z",
        summary: "no security surface",
        findings: [],
        nonBlocking: [],
      },
      {
        round: 3,
        role: "PMQA",
        verdict: "PASS",
        recordedAt: "2026-01-01T00:02:00.000Z",
        summary: "incremental re-review",
        findings: [],
        nonBlocking: [],
      },
    ];
    const legacyTask = { ...task, reviews: legacyReviews };
    fs.mkdirSync(store.taskDir(task.taskId), { recursive: true });
    const taskPath = path.join(store.taskDir(task.taskId), "task.json");
    fs.writeFileSync(taskPath, JSON.stringify(legacyTask, null, 2), "utf8");

    const loaded = store.getTask(task.taskId);
    assert.ok(loaded);
    assert.deepEqual(
      loaded.reviews.map((round) => `${round.role}:${round.round}`),
      ["PMQA:1", "Security:1", "PMQA:2"],
    );

    // Normalization is in-memory only: the raw file keeps the legacy numbers.
    const raw = JSON.parse(fs.readFileSync(taskPath, "utf8")) as {
      reviews: Array<{ role: string; round: number }>;
    };
    assert.deepEqual(
      raw.reviews.map((round) => `${round.role}:${round.round}`),
      ["PMQA:1", "Security:2", "PMQA:3"],
    );

    // Idempotent: reading an already-normalized record leaves it unchanged.
    store.writeTaskAtomic(loaded);
    const reloaded = store.getTask(task.taskId);
    assert.deepEqual(
      reloaded?.reviews.map((round) => `${round.role}:${round.round}`),
      ["PMQA:1", "Security:1", "PMQA:2"],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TaskStore normalizes legacy maxReviewRounds to per-role limits in-memory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-max-rounds-"));
  try {
    const store = new TaskStore(tmpDir);
    const task = makeSampleTask(
      "20261207-maxrounds-dd44",
      store.sessionsDir("20261207-maxrounds-dd44"),
      "completed",
    );
    const legacyTask = { ...task, maxReviewRounds: 2 } as Record<string, unknown>;
    delete legacyTask.maxPmqaRounds;
    delete legacyTask.maxSecurityRounds;
    fs.mkdirSync(store.taskDir(task.taskId), { recursive: true });
    const taskPath = path.join(store.taskDir(task.taskId), "task.json");
    fs.writeFileSync(taskPath, JSON.stringify(legacyTask, null, 2), "utf8");

    const loaded = store.getTask(task.taskId);
    assert.ok(loaded);
    assert.equal(loaded.maxPmqaRounds, 2);
    assert.equal(loaded.maxSecurityRounds, 2);

    // On-disk legacy JSON stays untouched by read-only getTask.
    const raw = JSON.parse(fs.readFileSync(taskPath, "utf8")) as Record<string, unknown>;
    assert.equal("maxPmqaRounds" in raw, false);
    assert.equal("maxSecurityRounds" in raw, false);
    assert.equal(raw.maxReviewRounds, 2);

    // Distinct per-role limits are preserved cleanly.
    const distinctId = "20261207-maxrounds-ee55";
    const distinctTask = {
      ...makeSampleTask(distinctId, store.sessionsDir(distinctId), "completed"),
      maxPmqaRounds: 4,
      maxSecurityRounds: 2,
    };
    store.createTask(distinctTask, "# Brief\n");
    const loadedDistinct = store.getTask(distinctId);
    assert.equal(loadedDistinct?.maxPmqaRounds, 4);
    assert.equal(loadedDistinct?.maxSecurityRounds, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
