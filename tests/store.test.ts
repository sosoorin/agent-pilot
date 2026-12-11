import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { deriveProjectId, resolveProject } from "../src/project.js";
import { AgentRunner } from "../src/runner.js";
import { isTaskSettled, TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

function makeSampleTask(
  taskId: string,
  sessionDir: string,
  status: TaskRecord["status"],
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId,
    title: "Sample Task",
    status,
    createdAt: now,
    updatedAt: now,
    cwd: "/tmp/repo",
    projectId: "",
    projectName: "",
    projectRoot: "",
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
    ...overrides,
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
    assert.equal(reloaded?.runs[0]?.engine, "claude");
    assert.equal(reloaded?.runs[0]?.status, "stopped");
    assert.match(reloaded?.lastError ?? "", /restarted|restart/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TaskStore creates tasks under projects/<projectId>/ and persists project.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-project-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-proj-src-"));
  try {
    fs.writeFileSync(path.join(projectRoot, "f.txt"), "x", "utf8");
    const identity = resolveProject(projectRoot);

    const store = new TaskStore(tmpDir);
    const taskId = "20261208-project-aa11";
    const task = makeSampleTask(taskId, "", "completed", {
      cwd: projectRoot,
      projectId: identity.projectId,
      projectName: identity.projectName,
      projectRoot: identity.projectRoot,
      sessionDir: store.sessionsDir(taskId, identity.projectId),
    });
    store.createTask(task, "# Brief\nGoal");

    // Physical isolation: the task lives under projects/<projectId>/tasks/.
    const projectDir = store.projectDir(identity.projectId);
    assert.equal(path.dirname(projectDir), store.projectsRoot);
    const taskDir = store.taskDir(taskId, identity.projectId);
    assert.equal(
      taskDir,
      path.join(store.projectsRoot, identity.projectId, "tasks", taskId),
    );
    assert.equal(fs.existsSync(path.join(taskDir, "task.json")), true);
    assert.equal(fs.existsSync(path.join(taskDir, "brief.md")), true);
    assert.equal(fs.existsSync(path.join(taskDir, "sessions")), true);
    assert.equal(
      fs.existsSync(path.join(store.projectsRoot, identity.projectId, "project.json")),
      true,
    );
    const meta = JSON.parse(
      fs.readFileSync(store.projectMetaPath(identity.projectId), "utf8"),
    ) as { projectId: string; projectName: string; projectRoot: string };
    assert.equal(meta.projectId, identity.projectId);
    assert.equal(meta.projectRoot, identity.projectRoot);
    assert.equal(fs.existsSync(store.projectWorktreesRoot(identity.projectId)), true);

    // Strict project-scoped lookup only sees its own project and never
    // resolves invalid project ids.
    assert.equal(store.getTaskInProject(identity.projectId, taskId)?.taskId, taskId);
    assert.equal(store.getTaskInProject("other-project-000000000001", taskId), null);
    assert.equal(store.getTaskInProject("../escape", taskId), null);

    // Project-scoped listing and store-wide aggregation agree here.
    assert.deepEqual(
      store.listTasks(identity.projectId).map((t) => t.taskId),
      [taskId],
    );
    assert.equal(store.listTasks().length, 1);

    // Reads and updates operate on the physical project directory.
    assert.equal(store.readBrief(taskId, identity.projectId), "# Brief\nGoal");
    const updated = store.updateTask(taskId, (t) => {
      t.title = "Renamed";
    }, identity.projectId);
    assert.equal(updated.title, "Renamed");
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(taskDir, "task.json"), "utf8")) as TaskRecord).title,
      "Renamed",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("TaskStore.getTask fills derived project identity in-memory without touching disk", () => {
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
    delete legacy.projectId;
    delete legacy.projectName;
    delete legacy.projectRoot;
    fs.writeFileSync(
      path.join(store.taskDir(task.taskId), "task.json"),
      JSON.stringify(legacy, null, 2),
      "utf8",
    );

    const loaded = store.getTask(task.taskId);
    assert.ok(loaded);
    assert.equal(loaded.engine, "pi");
    // Project identity is normalized in-memory from the stored cwd.
    assert.equal(loaded.projectId, deriveProjectId(path.resolve("/tmp/repo")));
    assert.equal(loaded.projectName, "repo");
    assert.equal(loaded.projectRoot, path.resolve("/tmp/repo"));

    // getTask only normalizes in-memory; the raw legacy file stays untouched.
    const raw = JSON.parse(fs.readFileSync(
      path.join(store.taskDir(task.taskId), "task.json"),
      "utf8",
    )) as Record<string, unknown>;
    assert.equal("engine" in raw, false);
    assert.equal("projectId" in raw, false);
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

test("migrateLegacyTasks moves legacy tasks into projects, rewrites session paths, and is idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-migrate-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-migrate-repo-"));
  try {
    gitInit(projectRoot);
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);

    // Seed two legacy tasks: one complete, one with a symlinked task.json.
    const keepId = "20261208-migrate-keep-01";
    const legacyDir = path.join(store.legacyTasksRoot, keepId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "events.jsonl"), "", "utf8");
    const legacyTask = makeSampleTask(keepId, "", "completed", {
      cwd: projectRoot,
      repoRoot: projectRoot,
      isGitRepo: true,
      sessionDir: path.join(legacyDir, "sessions"),
      sessionFile: path.join(legacyDir, "sessions", "run.jsonl"),
    });
    const legacyRun0 = legacyTask.runs[0];
    assert.ok(legacyRun0);
    legacyRun0.sessionFile = path.join(legacyDir, "sessions", "run0.jsonl");
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify(legacyTask, null, 2),
      "utf8",
    );

    const linkId = "20261208-migrate-link-02";
    fs.mkdirSync(path.join(store.legacyTasksRoot, linkId), { recursive: true });
    fs.symlinkSync(
      path.join(legacyDir, "task.json"),
      path.join(store.legacyTasksRoot, linkId, "task.json"),
    );

    const result = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: result.migrated, skipped: result.skipped, errors: result.errors },
      { migrated: 1, skipped: 0, errors: [] },
    );

    // The task moved into the project directory with its payload.
    const targetDir = store.taskDir(keepId, identity.projectId);
    assert.equal(fs.existsSync(targetDir), true);
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.existsSync(path.join(targetDir, "events.jsonl")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "sessions", "run.jsonl")), false);

    // task.json was rewritten with the project identity and in-task session paths.
    const migrated = JSON.parse(
      fs.readFileSync(path.join(targetDir, "task.json"), "utf8"),
    ) as TaskRecord;
    assert.equal(migrated.projectId, identity.projectId);
    assert.equal(migrated.projectName, identity.projectName);
    assert.equal(migrated.projectRoot, identity.projectRoot);
    assert.equal(migrated.sessionDir, path.join(targetDir, "sessions"));
    assert.equal(migrated.sessionFile, path.join(targetDir, "sessions", "run.jsonl"));
    assert.equal(migrated.runs[0]?.sessionFile, path.join(targetDir, "sessions", "run0.jsonl"));

    // The symlinked task.json entry was skipped, never followed.
    assert.equal(fs.existsSync(path.join(store.legacyTasksRoot, linkId)), true);

    // Empty legacy dir (minus the skipped entry) is preserved because a task remains.
    assert.equal(fs.existsSync(store.legacyTasksRoot), true);

    // Second run is idempotent: nothing left to migrate.
    const second = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: second.migrated, skipped: second.skipped, errors: second.errors },
      { migrated: 0, skipped: 0, errors: [] },
    );

    // After migration, lookups and listings resolve through the project layout.
    assert.equal(store.getTask(keepId)?.taskId, keepId);
    assert.equal(store.getTaskInProject(identity.projectId, keepId)?.taskId, keepId);
    assert.equal(store.listTasks(identity.projectId).length, 1);
    assert.equal(store.listProjects().length, 1);
    const summary = store.listProjects()[0];
    assert.ok(summary);
    assert.equal(summary.projectId, identity.projectId);
    assert.equal(summary.taskCount, 1);
    assert.equal(summary.isGitRepo, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("migrateLegacyTasks preserves existing git worktrees and never overwrites migrated targets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-migrate-wt-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-migrate-wt-repo-"));
  try {
    gitInit(projectRoot);
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);
    const taskId = "20261208-migrate-wt-03";

    // A legacy task that references a worktree OUTSIDE the store (git backlink
    // stays intact because worktrees are never moved).
    const legacyDir = path.join(store.legacyTasksRoot, taskId);
    fs.mkdirSync(legacyDir, { recursive: true });
    const worktreePath = path.join(tmpDir, "worktrees", taskId);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "keep.txt"), "x", "utf8");
    const legacyTask = makeSampleTask(taskId, "", "completed", {
      cwd: projectRoot,
      repoRoot: projectRoot,
      isGitRepo: true,
      worktree: true,
      worktreePath,
      sessionDir: path.join(legacyDir, "sessions"),
    });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify(legacyTask, null, 2),
      "utf8",
    );

    const result = store.migrateLegacyTasks();
    assert.equal(result.migrated, 1);
    const targetDir = store.taskDir(taskId, identity.projectId);
    assert.equal(fs.existsSync(worktreePath), true, "worktree must stay in place");
    assert.equal(
      (JSON.parse(fs.readFileSync(path.join(targetDir, "task.json"), "utf8")) as TaskRecord)
        .worktreePath,
      worktreePath,
    );

    // Re-creating the same legacy entry never overwrites the migrated target.
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify({ ...legacyTask, title: "SHOULD NOT OVERWRITE" }, null, 2),
      "utf8",
    );
    const second = store.migrateLegacyTasks();
    assert.equal(second.migrated, 0);
    assert.equal(second.skipped, 1);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(targetDir, "task.json"), "utf8"),
    ) as TaskRecord;
    assert.equal(persisted.title, "Sample Task");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("migrateLegacyTasks tolerates malformed entries and prunes an empty legacy directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-migrate-bad-"));
  try {
    const store = new TaskStore(tmpDir);
    // Malformed task.json and a file entry are skipped with recorded errors.
    const badId = "20261208-migrate-bad-04";
    fs.mkdirSync(path.join(store.legacyTasksRoot, badId), { recursive: true });
    fs.writeFileSync(path.join(store.legacyTasksRoot, badId, "task.json"), "{not json", "utf8");
    fs.writeFileSync(path.join(store.legacyTasksRoot, "stray-file.txt"), "x", "utf8");

    const result = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: result.migrated, skipped: result.skipped, errors: result.errors.length },
      { migrated: 0, skipped: 0, errors: 1 },
    );

    // A fully successful migration removes the emptied legacy directory.
    fs.rmSync(store.legacyTasksRoot, { recursive: true, force: true });
    const clean = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: clean.migrated, skipped: clean.skipped, errors: clean.errors },
      { migrated: 0, skipped: 0, errors: [] },
    );
    assert.equal(fs.existsSync(store.legacyTasksRoot), false);

    // A symlinked legacy root is refused outright.
    const symlinkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-migrate-sym-"));
    fs.symlinkSync(symlinkRoot, store.legacyTasksRoot);
    const refused = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: refused.migrated, skipped: refused.skipped, errors: refused.errors },
      { migrated: 0, skipped: 0, errors: [] },
    );
    fs.unlinkSync(store.legacyTasksRoot);
    fs.rmSync(symlinkRoot, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("listProjects aggregates counts and lastUpdatedAt per project", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-projects-"));
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-list-a-"));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-list-b-"));
  try {
    const store = new TaskStore(tmpDir);
    const idA = resolveProject(rootA);
    const idB = resolveProject(rootB);

    const mk = (taskId: string, identity: typeof idA, status: TaskRecord["status"], at: string) =>
      store.createTask(
        makeSampleTask(taskId, "", status, {
          cwd: identity.projectRoot,
          projectId: identity.projectId,
          projectName: identity.projectName,
          projectRoot: identity.projectRoot,
          createdAt: at,
          updatedAt: at,
          sessionDir: store.sessionsDir(taskId, identity.projectId),
        }),
        "# brief\n",
      );

    mk("20261208-list-a1-01", idA, "running", "2026-12-08T01:00:00.000Z");
    mk("20261208-list-a2-02", idA, "blocked", "2026-12-08T02:00:00.000Z");
    mk("20261208-list-b1-03", idB, "completed", "2026-12-08T03:00:00.000Z");

    const projects = store.listProjects();
    assert.equal(projects.length, 2);
    // Sorted by lastUpdatedAt descending.
    assert.deepEqual(
      projects.map((p) => p.projectId),
      [idB.projectId, idA.projectId],
    );
    const summaryA = projects.find((p) => p.projectId === idA.projectId)!;
    assert.equal(summaryA.taskCount, 2);
    assert.equal(summaryA.runningCount, 1);
    assert.equal(summaryA.blockedCount, 1);
    assert.equal(summaryA.lastUpdatedAt, "2026-12-08T02:00:00.000Z");
    const summaryB = projects.find((p) => p.projectId === idB.projectId)!;
    assert.equal(summaryB.taskCount, 1);
    assert.equal(summaryB.runningCount, 0);
    assert.equal(summaryB.blockedCount, 0);

    // Empty projects (never touched by a task) still appear, but always sort
    // AFTER projects with a lastUpdatedAt, deterministically by name then id.
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-list-c-"));
    try {
      const idC = resolveProject(rootC);
      store.ensureProject(idC);
      const withEmpty = store.listProjects();
      assert.equal(withEmpty.length, 3);
      assert.deepEqual(
        withEmpty.map((p) => p.projectId),
        [idB.projectId, idA.projectId, idC.projectId],
      );
      assert.equal(withEmpty[2]?.lastUpdatedAt, undefined);
      assert.equal(withEmpty[2]?.taskCount, 0);
    } finally {
      fs.rmSync(rootC, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

function gitInit(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "f.txt"), "x", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
}

test("migrateLegacyTasks never overwrites a dangling symlink at the migration target", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-migrate-dangling-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-migrate-dangling-repo-"));
  try {
    gitInit(projectRoot);
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);
    const taskId = "20261208-migrate-dangle-05";

    // Seed a migratable legacy task.
    const legacyDir = path.join(store.legacyTasksRoot, taskId);
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyTask = makeSampleTask(taskId, "", "completed", {
      cwd: projectRoot,
      repoRoot: projectRoot,
      isGitRepo: true,
      sessionDir: path.join(legacyDir, "sessions"),
    });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify(legacyTask, null, 2),
      "utf8",
    );

    // Plant a dangling symlink exactly at the migration target.
    const targetDir = store.taskDir(taskId, identity.projectId);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, "vanished-target"), targetDir);

    const result = store.migrateLegacyTasks();
    assert.deepEqual(
      { migrated: result.migrated, skipped: result.skipped, errors: result.errors },
      { migrated: 0, skipped: 1, errors: [] },
    );
    // The dangling symlink was detected via lstat (no follow) and left intact;
    // the legacy source was never moved "through" it.
    assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(legacyDir, "task.json")), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("getProject and getTaskInProject fail closed on tampered project metadata", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-tamper-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-tamper-repo-"));
  try {
    gitInit(projectRoot);
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);
    store.ensureProject(identity);

    // A project.json missing projectName/projectRoot is rejected wholesale.
    fs.writeFileSync(
      store.projectMetaPath(identity.projectId),
      JSON.stringify({ projectId: identity.projectId }),
      "utf8",
    );
    assert.equal(store.getProject(identity.projectId), null);
    // listProjects still surfaces the directory, falling back to the raw id.
    const projects = store.listProjects();
    const fallback = projects.find((p) => p.projectId === identity.projectId);
    assert.ok(fallback);
    assert.equal(fallback?.projectName, identity.projectId);

    // A task.json whose persisted projectId disagrees with its containing
    // project directory fails closed instead of trusting the tampered value.
    const taskId = "20261208-tamper-06";
    const tamperedDir = store.taskDir(taskId, identity.projectId);
    fs.mkdirSync(tamperedDir, { recursive: true });
    fs.writeFileSync(
      path.join(tamperedDir, "task.json"),
      JSON.stringify(
        makeSampleTask(taskId, "", "completed", {
          cwd: projectRoot,
          repoRoot: projectRoot,
          isGitRepo: true,
          projectId: "other-project-000000000001",
          projectName: "other",
          projectRoot: projectRoot,
          sessionDir: path.join(tamperedDir, "sessions"),
        }),
        null,
        2,
      ),
      "utf8",
    );
    assert.equal(store.getTaskInProject(identity.projectId, taskId), null);
    // The global scan must not adopt the tampered record either.
    assert.equal(store.getTask(taskId), null);
    assert.equal(store.listTasks(identity.projectId).length, 0);

    // Restoring a matching projectId makes the record readable again.
    fs.writeFileSync(
      path.join(tamperedDir, "task.json"),
      JSON.stringify(
        makeSampleTask(taskId, "", "completed", {
          cwd: projectRoot,
          repoRoot: projectRoot,
          isGitRepo: true,
          projectId: identity.projectId,
          projectName: identity.projectName,
          projectRoot: identity.projectRoot,
          sessionDir: path.join(tamperedDir, "sessions"),
        }),
        null,
        2,
      ),
      "utf8",
    );
    assert.equal(store.getTaskInProject(identity.projectId, taskId)?.taskId, taskId);
    assert.equal(store.getTask(taskId)?.taskId, taskId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("isTaskSettled requires completed status plus one durable outcome", () => {
  const base = {
    status: "completed" as const,
    mergedAt: undefined,
    cleanedUpAt: undefined,
    worktree: true,
    taskKind: "feature" as const,
  };
  // A bare completed worktree task is never settled.
  assert.equal(isTaskSettled(base), false);
  // Non-completed statuses are never settled, even with durable marks.
  assert.equal(
    isTaskSettled({ ...base, status: "failed" as const, mergedAt: "2026-01-01T00:00:00.000Z" }),
    false,
  );
  assert.equal(isTaskSettled({ ...base, mergedAt: "2026-01-01T00:00:00.000Z" }), true);
  assert.equal(isTaskSettled({ ...base, cleanedUpAt: "2026-01-01T00:00:00.000Z" }), true);
  assert.equal(isTaskSettled({ ...base, taskKind: "research" }), true);

  const inPlace = { ...base, worktree: false };
  // In-place tasks settle only on a closed review gate.
  assert.equal(isTaskSettled(inPlace, { closed: true }), true);
  assert.equal(isTaskSettled(inPlace, { closed: false }), false);
  // Without a gate snapshot the in-place task defaults to settled.
  assert.equal(isTaskSettled(inPlace), true);
});

test("TaskStore archive/unarchive persists across reloads and filters listTasks/listProjects", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-archive-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-archive-repo-"));
  try {
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);
    const mk = (taskId: string, overrides: Partial<TaskRecord> = {}): void => {
      store.createTask(
        makeSampleTask(taskId, store.sessionsDir(taskId, identity.projectId), "completed", {
          cwd: projectRoot,
          repoRoot: projectRoot,
          isGitRepo: true,
          projectId: identity.projectId,
          projectName: identity.projectName,
          projectRoot: identity.projectRoot,
          sessionDir: store.sessionsDir(taskId, identity.projectId),
          ...overrides,
        }),
        "# brief\n",
      );
    };
    mk("20261208-archive-a1-01");
    mk("20261208-archive-a2-02");
    mk("20261208-archive-a3-03", { status: "blocked" });

    const archived = store.archiveTask("20261208-archive-a1-01", true);
    assert.ok(archived.archivedAt);
    assert.equal(store.getTask("20261208-archive-a1-01")?.archivedAt, archived.archivedAt);

    // Default listing stays fully backwards compatible (archived included).
    assert.equal(store.listTasks().length, 3);
    assert.equal(store.listTasks(identity.projectId).length, 3);
    // includeArchived=false omits only archived tasks.
    assert.deepEqual(
      store
        .listTasks(undefined, { includeArchived: false })
        .map((t) => t.taskId)
        .sort(),
      ["20261208-archive-a2-02", "20261208-archive-a3-03"],
    );
    assert.deepEqual(
      store
        .listTasks(identity.projectId, { includeArchived: false })
        .map((t) => t.taskId)
        .sort(),
      ["20261208-archive-a2-02", "20261208-archive-a3-03"],
    );

    // Project summaries count archived tasks without losing taskCount accuracy.
    const summary = store.listProjects().find((p) => p.projectId === identity.projectId)!;
    assert.equal(summary.taskCount, 3);
    assert.equal(summary.archivedCount, 1);

    // Unarchive clears archivedAt again.
    const unarchived = store.unarchiveTask("20261208-archive-a1-01");
    assert.equal(unarchived.archivedAt, undefined);
    assert.equal(store.getTask("20261208-archive-a1-01")?.archivedAt, undefined);
    assert.equal(store.listTasks(undefined, { includeArchived: false }).length, 3);
    assert.equal(store.listProjects()[0]?.archivedCount, 0);

    // Persistence: an archived record survives a full store reload.
    store.archiveTask("20261208-archive-a1-01", true);
    const reloaded = new TaskStore(tmpDir);
    assert.ok(reloaded.getTask("20261208-archive-a1-01")?.archivedAt);
    assert.equal(
      reloaded.listTasks(undefined, { includeArchived: false }).map((t) => t.taskId).length,
      2,
    );
    const reloadedSummary = reloaded
      .listProjects()
      .find((p) => p.projectId === identity.projectId);
    assert.equal(reloadedSummary?.archivedCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("TaskStore.deleteTask removes directories, reports not-found, and refuses symlinks and traversal", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-delete-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-delete-repo-"));
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-delete-other-"));
  try {
    const identity = resolveProject(projectRoot);
    const otherIdentity = resolveProject(otherRoot);
    const store = new TaskStore(tmpDir);
    const mk = (taskId: string, id: typeof identity): void => {
      store.createTask(
        makeSampleTask(taskId, store.sessionsDir(taskId, id.projectId), "completed", {
          cwd: id.projectRoot,
          repoRoot: id.projectRoot,
          isGitRepo: true,
          projectId: id.projectId,
          projectName: id.projectName,
          projectRoot: id.projectRoot,
          sessionDir: store.sessionsDir(taskId, id.projectId),
        }),
        "# brief\n",
      );
    };
    mk("20261208-delete-a1-01", identity);
    mk("20261208-delete-a2-02", identity);
    mk("20261208-delete-b1-03", otherIdentity);

    // Scoped deletion removes the physical project task directory.
    const taskDir = store.taskDir("20261208-delete-a1-01", identity.projectId);
    assert.equal(fs.existsSync(taskDir), true);
    assert.equal(store.deleteTask("20261208-delete-a1-01", identity.projectId), true);
    assert.equal(fs.existsSync(taskDir), false);
    assert.equal(store.getTask("20261208-delete-a1-01"), null);
    // A second attempt reports not-found instead of throwing.
    assert.equal(store.deleteTask("20261208-delete-a1-01", identity.projectId), false);

    // Unscoped deletion resolves the owning project directory by scan.
    assert.equal(store.deleteTask("20261208-delete-b1-03"), true);
    assert.equal(
      fs.existsSync(store.taskDir("20261208-delete-b1-03", otherIdentity.projectId)),
      false,
    );

    // Deleting against the wrong project scope reports not-found.
    assert.equal(store.deleteTask("20261208-delete-a2-02", otherIdentity.projectId), false);

    // Unsafe identifiers fail closed before any filesystem access.
    assert.throws(() => store.deleteTask("../escape"), /Invalid taskId/);
    assert.throws(() => store.deleteTask("x", "../escape"), /Invalid projectId/);

    // A symlinked task directory is refused without following it.
    const linkId = "20261208-delete-link-04";
    const outside = path.join(tmpDir, "outside-target");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep", "utf8");
    mk(linkId, identity);
    const linkDir = store.taskDir(linkId, identity.projectId);
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.symlinkSync(outside, linkDir);
    assert.throws(
      () => store.deleteTask(linkId, identity.projectId),
      /Refusing to delete a symlinked task directory/,
    );
    assert.equal(fs.lstatSync(linkDir).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);

    // Unmigrated legacy flat-layout tasks are deletable too.
    const legacyId = "20261208-delete-legacy-05";
    const legacyDir = store.taskDir(legacyId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify(makeSampleTask(legacyId, "", "completed"), null, 2),
      "utf8",
    );
    assert.equal(store.deleteTask(legacyId), true);
    assert.equal(fs.existsSync(legacyDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("AgentRunner.deleteTask enforces confirmDelete, running, and worktree guards", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-delete-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-delete-repo-"));
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-delete-other-"));
  try {
    const identity = resolveProject(projectRoot);
    const otherIdentity = resolveProject(otherRoot);
    const store = new TaskStore(tmpDir);
    const runner = new AgentRunner(store);
    const mk = (taskId: string, id: typeof identity, overrides: Partial<TaskRecord> = {}): void => {
      store.createTask(
        makeSampleTask(taskId, store.sessionsDir(taskId, id.projectId), "completed", {
          cwd: id.projectRoot,
          repoRoot: id.projectRoot,
          isGitRepo: true,
          projectId: id.projectId,
          projectName: id.projectName,
          projectRoot: id.projectRoot,
          sessionDir: store.sessionsDir(taskId, id.projectId),
          ...overrides,
        }),
        "# brief\n",
      );
    };
    mk("20261208-rdel-plain-01", identity);
    mk("20261208-rdel-run-02", identity, { status: "running" });
    mk("20261208-rdel-wt-03", identity, { worktree: true, worktreePath: path.join(tmpDir, "wt") });
    mk("20261208-rdel-cross-04", otherIdentity);

    // Guard (a): deletion without explicit confirmDelete is refused verbatim.
    assert.throws(
      () => runner.deleteTask("20261208-rdel-plain-01", {}),
      (err: Error) =>
        err.message ===
        "Permanent deletion requires explicit confirmation (confirmDelete: true). Archive the task instead if you want to keep its audit history.",
    );
    assert.throws(
      () => runner.deleteTask("20261208-rdel-plain-01", { confirmDelete: false }),
      /confirmDelete: true/,
    );
    assert.equal(fs.existsSync(store.taskDir("20261208-rdel-plain-01", identity.projectId)), true);

    // Guard (b): a running task is refused.
    assert.throws(
      () => runner.deleteTask("20261208-rdel-run-02", { confirmDelete: true }),
      /Cannot delete a running task\. Stop it first\./,
    );

    // Guard (c): a worktree task without cleanup is refused.
    assert.throws(
      () => runner.deleteTask("20261208-rdel-wt-03", { confirmDelete: true }),
      /Cannot delete a task with an active worktree\. Merge or cleanup its worktree first\./,
    );

    // Ownership: a cross-project delete is refused before any guard result.
    assert.throws(
      () => runner.deleteTask("20261208-rdel-cross-04", { confirmDelete: true }, { projectId: identity.projectId }),
      /does not belong to project/,
    );

    // The cleaned-up worktree task now deletes successfully.
    store.updateTask("20261208-rdel-wt-03", (t) => {
      t.cleanedUpAt = new Date().toISOString();
    }, identity.projectId);
    const wtResult = runner.deleteTask("20261208-rdel-wt-03", { confirmDelete: true });
    assert.deepEqual(wtResult, {
      deleted: true,
      taskId: "20261208-rdel-wt-03",
      projectId: identity.projectId,
    });
    assert.equal(fs.existsSync(store.taskDir("20261208-rdel-wt-03", identity.projectId)), false);

    // A plain non-worktree task deletes once all guards pass.
    const plainResult = runner.deleteTask("20261208-rdel-plain-01", { confirmDelete: true });
    assert.equal(plainResult.deleted, true);
    assert.equal(
      fs.existsSync(store.taskDir("20261208-rdel-plain-01", identity.projectId)),
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("AgentRunner.archiveTask refuses running tasks and toggles archivedAt", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-archive-"));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-archive-repo-"));
  try {
    const identity = resolveProject(projectRoot);
    const store = new TaskStore(tmpDir);
    const runner = new AgentRunner(store);
    const mk = (taskId: string, status: TaskRecord["status"]): void => {
      store.createTask(
        makeSampleTask(taskId, store.sessionsDir(taskId, identity.projectId), status, {
          cwd: projectRoot,
          repoRoot: projectRoot,
          isGitRepo: true,
          projectId: identity.projectId,
          projectName: identity.projectName,
          projectRoot: identity.projectRoot,
          sessionDir: store.sessionsDir(taskId, identity.projectId),
        }),
        "# brief\n",
      );
    };
    mk("20261208-rarch-a1-01", "completed");
    mk("20261208-rarch-a2-02", "running");

    assert.throws(
      () => runner.archiveTask("20261208-rarch-a2-02", true),
      /Cannot archive a running task/,
    );
    assert.equal(store.getTask("20261208-rarch-a2-02")?.archivedAt, undefined);

    const archived = runner.archiveTask("20261208-rarch-a1-01", true);
    assert.ok(archived.archivedAt);
    const unarchived = runner.archiveTask("20261208-rarch-a1-01", false);
    assert.equal(unarchived.archivedAt, undefined);
    assert.equal(store.getTask("20261208-rarch-a1-01")?.archivedAt, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("AgentRunner.archiveCompletedTasks archives settled tasks in scope and is idempotent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-runner-batch-"));
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-batch-a-"));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-batch-b-"));
  try {
    const idA = resolveProject(rootA);
    const idB = resolveProject(rootB);
    const store = new TaskStore(tmpDir);
    const runner = new AgentRunner(store);
    const mk = (taskId: string, id: typeof idA, overrides: Partial<TaskRecord> = {}): void => {
      store.createTask(
        makeSampleTask(taskId, store.sessionsDir(taskId, id.projectId), "completed", {
          cwd: id.projectRoot,
          repoRoot: id.projectRoot,
          isGitRepo: true,
          projectId: id.projectId,
          projectName: id.projectName,
          projectRoot: id.projectRoot,
          sessionDir: store.sessionsDir(taskId, id.projectId),
          ...overrides,
        }),
        "# brief\n",
      );
    };
    const aMerged = "20261208-batch-a-merged-01";
    const aCleaned = "20261208-batch-a-clean-02";
    const aResearch = "20261208-batch-a-research-03";
    const aOpen = "20261208-batch-a-open-04";
    const aPreArchived = "20261208-batch-a-prearch-05";
    const aBlocked = "20261208-batch-a-blocked-06";
    const bMerged = "20261208-batch-b-merged-07";
    mk(aMerged, idA, { mergedAt: "2026-12-08T00:00:00.000Z" });
    mk(aCleaned, idA, {
      worktree: true,
      worktreePath: path.join(tmpDir, "wt-a"),
      cleanedUpAt: "2026-12-08T00:01:00.000Z",
    });
    mk(aResearch, idA, { taskKind: "research" });
    mk(aOpen, idA); // completed in-place with no reviews: gate open, not settled
    mk(aPreArchived, idA, {
      mergedAt: "2026-12-08T00:00:00.000Z",
      archivedAt: "2026-12-08T00:02:00.000Z",
    });
    mk(aBlocked, idA, { status: "blocked", mergedAt: "2026-12-08T00:00:00.000Z" });
    mk(bMerged, idB, { mergedAt: "2026-12-08T00:00:00.000Z" });

    // cwd scope: archives exactly the settled, non-archived tasks of project A.
    const byCwd = runner.archiveCompletedTasks({ cwd: rootA });
    assert.equal(byCwd.archivedCount, 3);
    assert.deepEqual(
      [...byCwd.archivedTaskIds].sort(),
      [aMerged, aCleaned, aResearch].sort(),
    );
    // Not-settled and already-archived tasks are untouched.
    assert.equal(store.getTask(aOpen, idA.projectId)?.archivedAt, undefined);
    assert.equal(
      store.getTask(aPreArchived, idA.projectId)?.archivedAt,
      "2026-12-08T00:02:00.000Z",
    );
    assert.equal(store.getTask(aBlocked, idA.projectId)?.archivedAt, undefined);

    // Re-running the same scope is a no-op.
    assert.deepEqual(runner.archiveCompletedTasks({ projectId: idA.projectId }), {
      archivedTaskIds: [],
      archivedCount: 0,
    });

    // No scope sweeps every project, picking up only the remaining settled task.
    const all = runner.archiveCompletedTasks();
    assert.deepEqual(all, { archivedTaskIds: [bMerged], archivedCount: 1 });
    assert.equal(store.getTask(aOpen, idA.projectId)?.archivedAt, undefined);
    assert.ok(store.getTask(bMerged, idB.projectId)?.archivedAt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

test("TaskStore refuses symlinked projectsRoot, projectDir, project.json, and tasks/<taskId> across ensureProject, createTask, saveCompare, and getProject", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-store-symlink-"));
  const repoDir = path.join(root, "repo");
  const outsideTarget = path.join(root, "outside-target");
  try {
    gitInit(repoDir);
    fs.mkdirSync(outsideTarget, { recursive: true });
    const identity = resolveProject(repoDir);

    const makeCompare = (compareId: string) => ({
      compareId,
      title: "Symlink guard compare",
      status: "ready" as const,
      createdAt: "2026-12-11T08:00:00.000Z",
      updatedAt: "2026-12-11T08:00:00.000Z",
      cwd: identity.projectRoot,
      projectId: identity.projectId,
      projectName: identity.projectName,
      projectRoot: identity.projectRoot,
      brief: { goal: "Test symlink safety" },
      rubric: ["R1", "R2", "R3"],
      candidateTaskIds: ["t1", "t2"],
      candidateSpecs: [{ engine: "pi" as const }, { engine: "agy" as const }],
      judgeNotes: [],
    });

    // 1. Symlinked projectsRoot
    const data1 = path.join(root, "data-1");
    const store1 = new TaskStore(data1);
    const outsideProjects = path.join(outsideTarget, "projects-trap");
    fs.mkdirSync(outsideProjects, { recursive: true });
    fs.mkdirSync(path.join(outsideProjects, identity.projectId), { recursive: true });
    fs.writeFileSync(
      path.join(outsideProjects, identity.projectId, "project.json"),
      JSON.stringify(identity),
      "utf8",
    );
    fs.rmSync(store1.projectsRoot, { recursive: true, force: true });
    fs.symlinkSync(outsideProjects, store1.projectsRoot);

    assert.equal(store1.getProject(identity.projectId), null);
    assert.throws(() => store1.ensureProject(identity), /symlinked/);
    assert.throws(
      () =>
        store1.createTask(
          makeSampleTask("20261211-sym-1", store1.sessionsDir("20261211-sym-1", identity.projectId), "completed", {
            cwd: identity.projectRoot,
            repoRoot: identity.projectRoot,
            projectId: identity.projectId,
            projectName: identity.projectName,
            projectRoot: identity.projectRoot,
          }),
          "# brief\n",
        ),
      /symlinked/,
    );
    assert.throws(() => store1.saveCompare(makeCompare("20261211-cmp-sym-0001")), /symlinked/);
    assert.equal(fs.existsSync(path.join(outsideProjects, identity.projectId, "tasks")), false);
    assert.equal(fs.existsSync(path.join(outsideProjects, identity.projectId, "compares")), false);

    // 2. Symlinked projectDir
    const data2 = path.join(root, "data-2");
    const store2 = new TaskStore(data2);
    const outsideProjDir = path.join(outsideTarget, "project-dir-trap");
    fs.mkdirSync(outsideProjDir, { recursive: true });
    fs.writeFileSync(path.join(outsideProjDir, "project.json"), JSON.stringify(identity), "utf8");
    fs.symlinkSync(outsideProjDir, store2.projectDir(identity.projectId));

    assert.equal(store2.getProject(identity.projectId), null);
    assert.throws(() => store2.ensureProject(identity), /symlinked/);
    assert.throws(
      () =>
        store2.createTask(
          makeSampleTask("20261211-sym-2", store2.sessionsDir("20261211-sym-2", identity.projectId), "completed", {
            cwd: identity.projectRoot,
            repoRoot: identity.projectRoot,
            projectId: identity.projectId,
            projectName: identity.projectName,
            projectRoot: identity.projectRoot,
          }),
          "# brief\n",
        ),
      /symlinked/,
    );
    assert.throws(() => store2.saveCompare(makeCompare("20261211-cmp-sym-0002")), /symlinked/);
    assert.equal(fs.existsSync(path.join(outsideProjDir, "tasks")), false);
    assert.equal(fs.existsSync(path.join(outsideProjDir, "worktrees")), false);
    assert.equal(fs.existsSync(path.join(outsideProjDir, "compares")), false);

    // 3. Symlinked project.json
    const data3 = path.join(root, "data-3");
    const store3 = new TaskStore(data3);
    const outsideMeta = path.join(outsideTarget, "outside-project.json");
    fs.writeFileSync(outsideMeta, JSON.stringify(identity), "utf8");
    fs.mkdirSync(store3.projectDir(identity.projectId), { recursive: true });
    fs.symlinkSync(outsideMeta, store3.projectMetaPath(identity.projectId));

    assert.equal(store3.getProject(identity.projectId), null);
    assert.throws(() => store3.ensureProject(identity), /symlinked/);
    assert.throws(
      () =>
        store3.createTask(
          makeSampleTask("20261211-sym-3", store3.sessionsDir("20261211-sym-3", identity.projectId), "completed", {
            cwd: identity.projectRoot,
            repoRoot: identity.projectRoot,
            projectId: identity.projectId,
            projectName: identity.projectName,
            projectRoot: identity.projectRoot,
          }),
          "# brief\n",
        ),
      /symlinked/,
    );
    assert.throws(() => store3.saveCompare(makeCompare("20261211-cmp-sym-0003")), /symlinked/);

    // 4. Symlinked tasks/<taskId>
    const data4 = path.join(root, "data-4");
    const store4 = new TaskStore(data4);
    store4.ensureProject(identity);
    const outsideTaskDir = path.join(outsideTarget, "task-dir-trap");
    fs.mkdirSync(outsideTaskDir, { recursive: true });
    const symlinkTaskId = "20261211-sym-4";
    fs.symlinkSync(outsideTaskDir, store4.taskDir(symlinkTaskId, identity.projectId));

    assert.throws(
      () =>
        store4.createTask(
          makeSampleTask(symlinkTaskId, store4.sessionsDir(symlinkTaskId, identity.projectId), "completed", {
            cwd: identity.projectRoot,
            repoRoot: identity.projectRoot,
            projectId: identity.projectId,
            projectName: identity.projectName,
            projectRoot: identity.projectRoot,
          }),
          "# brief\n",
        ),
      /symlinked/,
    );
    assert.deepEqual(fs.readdirSync(outsideTaskDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
