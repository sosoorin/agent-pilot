import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  loadEffectiveConfig,
  resolveStageExecutionTarget,
  saveGlobalConfig,
} from "../src/config.js";
import { resolveProject } from "../src/project.js";
import { AgentRunner } from "../src/runner.js";
import { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-pilot-tc-${label}-`));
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

/**
 * Writes an executable Node script impersonating `pi --mode json`.
 * It records its invocation args & cwd to `recordFile` and emits JSON events.
 */
function writeFakePiBin(
  dir: string,
  recordFile: string,
  opts: { mode?: "success" | "fail" } = {},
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

// Write a fake session jsonl in --session-dir if provided.
const sdIdx = args.indexOf("--session-dir");
const sessionId = "stage-sess-" + Math.random().toString(16).slice(2, 8);
if (sdIdx >= 0 && args[sdIdx + 1]) {
  const sessionDir = args[sdIdx + 1];
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, sessionId + ".jsonl"), "{}\\n", "utf8");
}

console.log(JSON.stringify({ type: "session", id: sessionId }));
console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "src/app.ts" } }));
console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", durationMs: 12, isError: false, result: "ok" }));

if (${JSON.stringify(mode)} === "fail") {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "Simulated stage failure",
      content: [],
      usage: { input: 50, output: 10, totalTokens: 60, cost: { total: 0.001 } }
    }
  }));
  process.exit(1);
}

console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Stage completed cleanly in " + process.cwd() }],
    usage: { input: 100, output: 25, totalTokens: 125, cost: { total: 0.002 } }
  }
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
process.exit(0);
`;
  fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

test("resolveStageExecutionTarget resolves pmqa, security, plan, and research with precedence and isolation", () => {
  const dataDir = tempDir("stage-cfg-data");
  const repoDir = tempDir("stage-cfg-repo");
  const prevAgent = process.env.AGENT_PILOT_DEFAULT_MODEL;
  const prevPi = process.env.PI_PILOT_DEFAULT_MODEL;

  try {
    delete process.env.AGENT_PILOT_DEFAULT_MODEL;
    delete process.env.PI_PILOT_DEFAULT_MODEL;

    saveGlobalConfig(dataDir, {
      plan: { engine: "agy", agyModel: "pro" },
      tiers: {
        research: { engine: "pi", model: "global/research", thinking: "low" },
      },
      review: {
        pmqa: { engine: "claude", model: "global/pmqa", thinking: "medium" },
        security: { engine: "agy", agyModel: "auto" },
      },
    });

    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({
        review: {
          pmqa: { engine: "codex", model: "project/pmqa", thinking: "high" },
          security: { engine: "agy", agyModel: "flash" },
        },
        plan: { engine: "pi", model: "project/plan" },
      }),
      "utf8",
    );

    const effective = loadEffectiveConfig(dataDir, repoDir);
    const fallback = (engine: "pi" | "claude" | "codex") => `auto/${engine}`;

    // Project overlay wins for pmqa.
    const pmqa = resolveStageExecutionTarget({
      stage: "pmqa",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(pmqa.stage, "pmqa");
    assert.equal(pmqa.engine, "codex");
    assert.equal(pmqa.model, "project/pmqa");
    assert.equal(pmqa.thinking, "high");
    assert.equal(pmqa.modelSource, "project-config:pmqa");

    // Project overlay wins for security agyModel.
    const security = resolveStageExecutionTarget({
      stage: "security",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(security.engine, "agy");
    assert.equal(security.agyModel, "flash");
    assert.equal(security.model, undefined);
    assert.equal(security.thinking, undefined);
    assert.equal(security.modelSource, "project-config:security");

    // Project overlay wins for plan.
    const plan = resolveStageExecutionTarget({
      stage: "plan",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(plan.engine, "pi");
    assert.equal(plan.model, "project/plan");
    assert.equal(plan.modelSource, "project-config:plan");

    // Global config used for research (not overridden in project overlay).
    const research = resolveStageExecutionTarget({
      stage: "research",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(research.engine, "pi");
    assert.equal(research.model, "global/research");
    assert.equal(research.thinking, "low");
    assert.equal(research.modelSource, "global-config:research");

    // Explicit engine override NEVER leaks another engine's model or thinking.
    const overridePmqa = resolveStageExecutionTarget({
      stage: "pmqa",
      explicitEngine: "pi",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(overridePmqa.engine, "pi");
    assert.equal(overridePmqa.model, "auto/pi");
    assert.equal(overridePmqa.thinking, undefined);
    assert.equal(overridePmqa.modelSource, "auto");

    // Explicit engine="agy" on a CLI-configured stage defaults to inherit cleanly.
    const overrideResearchAgy = resolveStageExecutionTarget({
      stage: "research",
      explicitEngine: "agy",
      effective,
      fallbackAutoModel: () => {
        throw new Error("agy must not call fallbackAutoModel");
      },
    });
    assert.equal(overrideResearchAgy.engine, "agy");
    assert.equal(overrideResearchAgy.agyModel, "inherit");
    assert.equal(overrideResearchAgy.model, undefined);
    assert.equal(overrideResearchAgy.thinking, undefined);

    // Env fallback: AGENT_PILOT_DEFAULT_MODEL and legacy PI_PILOT_DEFAULT_MODEL (pi only).
    process.env.AGENT_PILOT_DEFAULT_MODEL = "env/shared";
    const envPi = resolveStageExecutionTarget({
      stage: "pmqa",
      explicitEngine: "pi",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(envPi.model, "env/shared");
    assert.equal(envPi.modelSource, "env");

    delete process.env.AGENT_PILOT_DEFAULT_MODEL;
    process.env.PI_PILOT_DEFAULT_MODEL = "env/legacy-pi";
    const legacyPi = resolveStageExecutionTarget({
      stage: "pmqa",
      explicitEngine: "pi",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(legacyPi.model, "env/legacy-pi");
    assert.equal(legacyPi.modelSource, "env");

    const legacyClaude = resolveStageExecutionTarget({
      stage: "security",
      explicitEngine: "claude",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(legacyClaude.model, "auto/claude");
    assert.equal(legacyClaude.modelSource, "auto");
  } finally {
    if (prevAgent === undefined) delete process.env.AGENT_PILOT_DEFAULT_MODEL;
    else process.env.AGENT_PILOT_DEFAULT_MODEL = prevAgent;
    if (prevPi === undefined) delete process.env.PI_PILOT_DEFAULT_MODEL;
    else process.env.PI_PILOT_DEFAULT_MODEL = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Pure AGY task full lifecycle: dispatch -> worktree -> blocked -> resume -> complete -> diff -> commit -> review -> merge", async () => {
  const dataDir = tempDir("agy-lifecycle-data");
  const repoDir = tempDir("agy-lifecycle-repo");
  try {
    const baseCommit = initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // 1. Write-capable agy task rejects worktree=false.
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Reject no worktree",
          cwd: repoDir,
          engine: "agy",
          tier: "small",
          toolProfile: "code",
          worktree: false,
          brief: { goal: "Should fail" },
        }),
      /Worktree isolation is mandatory/,
    );

    // 2. Read-only agy task defaults to in-place (worktree=false) with stage="research".
    const roTask = await runner.dispatch({
      title: "Read only agy research",
      cwd: repoDir,
      engine: "agy",
      toolProfile: "read_only",
      brief: { goal: "Inspect app.ts", taskKind: "research" },
    });
    assert.equal(roTask.engine, "agy");
    assert.equal(roTask.modelTier, "research");
    assert.equal(roTask.worktree, false);
    assert.equal(roTask.activeStage, "research");
    assert.equal(roTask.runs[0]?.stage, "research");
    const roDone = runner.updateTask({
      taskId: roTask.taskId,
      cwd: repoDir,
      stage: "research",
      status: "completed",
      summary: "Inspected app.ts",
    });
    assert.equal(roDone.task.status, "completed");
    assert.equal(roDone.task.runs.length, 1);

    // 3. Write-capable agy task opens with mandatory worktree + frozen baseCommit + brief.md + run #1.
    const task = await runner.dispatch({
      title: "Implement feature in agy",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Bump exported version to 2",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: ["package.json"],
      },
    });
    assert.equal(task.engine, "agy");
    assert.equal(task.status, "running");
    assert.equal(task.activeStage, "implement");
    assert.equal(task.worktree, true);
    assert.ok(task.worktreePath && fs.existsSync(task.worktreePath));
    assert.equal(task.branch, `agent-pilot/${task.taskId}`);
    assert.equal(task.baseCommit, baseCommit);
    assert.equal(task.runs.length, 1);
    assert.equal(task.runs[0]?.kind, "dispatch");
    assert.equal(task.runs[0]?.stage, "implement");
    assert.equal(task.runs[0]?.engine, "agy");
    assert.match(store.readBrief(task.taskId, task.projectId), /Bump exported version to 2/);

    // 4. commitTask, mergeTask, cleanupTask, recordReview all refuse while running.
    assert.throws(
      () => runner.commitTask(task.taskId, { message: "feat: wip" }, { cwd: repoDir }),
      /still running/i,
    );
    assert.throws(
      () => runner.mergeTask(task.taskId, {}, { cwd: repoDir }),
      /still running/i,
    );
    assert.throws(
      () => runner.cleanupTask(task.taskId, {}, { cwd: repoDir }),
      /running task/i,
    );
    assert.throws(
      () =>
        runner.recordReview(
          task.taskId,
          { role: "PMQA", verdict: "PASS", summary: "ok", findings: [], nonBlocking: [] },
          { cwd: repoDir },
        ),
      /still running/i,
    );

    // 5. Escalate to blocked via updateTask (requires non-empty question).
    assert.throws(
      () =>
        runner.updateTask({
          taskId: task.taskId,
          cwd: repoDir,
          status: "blocked",
        }),
      /blocked\.question/i,
    );
    const blockedRes = runner.updateTask({
      taskId: task.taskId,
      cwd: repoDir,
      status: "blocked",
      blocked: {
        reason: "ambiguous_requirement",
        question: "Should v be 2 or 3?",
        options: ["2", "3"],
        affectedFiles: ["src/app.ts"],
      },
    });
    assert.equal(blockedRes.task.status, "blocked");
    assert.equal(blockedRes.task.activeStage, undefined);
    assert.equal(blockedRes.task.blocked?.question, "Should v be 2 or 3?");
    assert.equal(blockedRes.run?.blocked?.question, "Should v be 2 or 3?");

    // 6. Resume agy task for rework -> run #2, clears blocked.
    const resumed = await runner.resume({
      taskId: task.taskId,
      cwd: repoDir,
      message: "Use v = 2.",
      model: "pro",
    });
    assert.equal(resumed.status, "running");
    assert.equal(resumed.activeStage, "rework");
    assert.equal(resumed.blocked, undefined);
    assert.equal(resumed.model, "pro");
    assert.equal(resumed.runs.length, 2);
    assert.equal(resumed.runs[1]?.kind, "resume");
    assert.equal(resumed.runs[1]?.stage, "rework");
    assert.equal(resumed.runs[1]?.engine, "agy");

    // 7. Apply edits inside the isolated worktree and settle via updateTask.
    fs.writeFileSync(path.join(task.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const completedRes = runner.updateTask({
      taskId: task.taskId,
      cwd: repoDir,
      status: "completed",
      summary: "Updated v to 2",
      finalResponse: "Updated src/app.ts so v = 2.",
    });
    assert.equal(completedRes.task.status, "completed");
    assert.equal(completedRes.task.activeStage, undefined);
    assert.equal(completedRes.run?.runNumber, 2);
    assert.equal(completedRes.run?.status, "completed");
    assert.equal(completedRes.run?.finalResponse, "Updated src/app.ts so v = 2.");

    // 8. Diff -> Commit -> PMQA PASS -> Security N/A -> Merge!
    const diff = runner.getDiff(task.taskId, false, { cwd: repoDir });
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0]?.path, "src/app.ts");
    assert.deepEqual(diff.forbiddenViolations, []);

    const committed = runner.commitTask(
      task.taskId,
      { message: "feat: bump v to 2" },
      { cwd: repoDir },
    );
    assert.ok(committed.commitSha);

    const pmqa = runner.recordReview(
      task.taskId,
      {
        role: "PMQA",
        verdict: "PASS",
        summary: "Matches contract",
        findings: [],
        nonBlocking: [],
        reviewerEngine: "agy",
      },
      { cwd: repoDir },
    );
    assert.equal(pmqa.reviewGate.pmqa.status, "passed");

    const sec = runner.recordReview(
      task.taskId,
      {
        role: "Security",
        verdict: "N/A",
        summary: "No security surface",
        findings: [],
        nonBlocking: [],
        reviewerEngine: "agy",
      },
      { cwd: repoDir },
    );
    assert.equal(sec.reviewGate.closed, true);

    const merged = runner.mergeTask(task.taskId, { strategy: "merge" }, { cwd: repoDir });
    assert.equal(merged.mode, "merge");
    assert.ok(merged.mergeCommit);
    assert.equal(merged.removedWorktree, true);
    assert.equal(merged.deletedBranch, true);
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.ts"), "utf8"), "export const v = 2;\n");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("stopTask stops a running primary AGY task and a running attached AGY stage", async () => {
  const dataDir = tempDir("agy-stop-data");
  const repoDir = tempDir("agy-stop-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Stoppable agy task",
      cwd: repoDir,
      engine: "agy",
      toolProfile: "read_only",
      brief: { goal: "Inspect repo", taskKind: "research" },
    });
    assert.equal(task.status, "running");

    const stopped = await runner.stopTask(task.taskId, { cwd: repoDir });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.activeStage, undefined);
    assert.equal(stopped.runs[0]?.status, "stopped");
    assert.ok(stopped.runs[0]?.endedAt);
    assert.equal(stopped.lastError, "Stopped by user");

    // Complete it, attach an AGY stage, then stop the attached stage -> restores "completed".
    runner.updateTask({
      taskId: task.taskId,
      cwd: repoDir,
      status: "completed",
      summary: "Done",
    });
    const attached = await runner.runStage({
      taskId: task.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "agy",
      prompt: "Audit changes",
    });
    assert.equal(attached.task.status, "running");
    assert.equal(attached.task.activeStage, "pmqa");
    assert.equal(attached.task.stageBaseStatus, "completed");

    const stoppedStage = await runner.stopTask(task.taskId, { cwd: repoDir });
    assert.equal(stoppedStage.status, "completed");
    assert.equal(stoppedStage.activeStage, undefined);
    assert.equal(stoppedStage.stageBaseStatus, undefined);
    assert.equal(stoppedStage.runs[1]?.status, "stopped");
    assert.equal(stoppedStage.lastError, "Stage run stopped by user");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("runStage attaches CLI stage runs to an existing task without creating new cards and preserves primary state", async () => {
  const dataDir = tempDir("stage-cli-data");
  const repoDir = tempDir("stage-cli-repo");
  const binDir = tempDir("stage-cli-bin");
  const prevPiBin = process.env.PI_BIN;
  try {
    initGitRepo(repoDir);
    const recordFile = path.join(binDir, "invocations.jsonl");
    const fakePiSuccess = writeFakePiBin(binDir, recordFile, { mode: "success" });
    process.env.PI_BIN = fakePiSuccess;

    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);
    const project = resolveProject(repoDir);

    // Seed a completed primary claude task with its own sessionId, sessionFile, and worktree.
    const parentTask = await runner.dispatch({
      title: "Primary task for CLI stage attachment",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Implement change" },
    });
    fs.writeFileSync(
      path.join(parentTask.worktreePath!, "src", "app.ts"),
      "export const v = 42;\n",
      "utf8",
    );
    runner.updateTask({
      taskId: parentTask.taskId,
      cwd: repoDir,
      status: "completed",
      summary: "Implemented v=42",
    });
    runner.commitTask(parentTask.taskId, { message: "feat: set v=42" }, { cwd: repoDir });

    // Simulate a primary CLI worker's metadata on the task so we can assert zero mutation.
    store.updateTask(
      parentTask.taskId,
      (t) => {
        t.engine = "claude";
        t.model = "claude-primary-model";
        t.modelTier = "large";
        t.sessionId = "primary-session-123";
        t.sessionFile = path.join(t.sessionDir, "primary.jsonl");
      },
      project.projectId,
    );

    // Attach PMQA stage using fake pi CLI.
    const pmqaStage = await runner.runStage({
      taskId: parentTask.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "pi",
      model: "fake-provider/fake-model",
      prompt: "Audit the diff for PMQA",
    });

    // Zero new task cards created!
    assert.equal(store.listTasks().length, 1);
    assert.equal(pmqaStage.task.status, "completed");
    assert.equal(pmqaStage.task.activeStage, undefined);
    assert.equal(pmqaStage.task.stageBaseStatus, undefined);
    assert.equal(pmqaStage.task.engine, "claude");
    assert.equal(pmqaStage.task.model, "claude-primary-model");
    assert.equal(pmqaStage.task.modelTier, "large");
    assert.equal(pmqaStage.task.sessionId, "primary-session-123");
    assert.equal(pmqaStage.task.sessionFile, path.join(parentTask.sessionDir, "primary.jsonl"));

    assert.equal(pmqaStage.run.runNumber, 2);
    assert.equal(pmqaStage.run.kind, "stage");
    assert.equal(pmqaStage.run.stage, "pmqa");
    assert.equal(pmqaStage.run.engine, "pi");
    assert.equal(pmqaStage.run.status, "completed");
    assert.equal(pmqaStage.run.toolCallCount, 1);
    assert.equal(pmqaStage.run.usage.totalTokens, 125);
    assert.match(pmqaStage.run.finalResponse ?? "", /Stage completed cleanly/);
    assert.ok(pmqaStage.run.sessionFile?.includes("stage-pmqa-run-2"));

    // Verify CLI ran in parent's worktree with read_only tools and isolated stage session dir.
    const invocations = fs
      .readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { cwd: string; args: string[] });
    const firstInvocation = invocations[0];
    assert.ok(firstInvocation);
    assert.equal(fs.realpathSync(firstInvocation.cwd), fs.realpathSync(parentTask.worktreePath!));
    const toolsIdx = firstInvocation.args.indexOf("--tools");
    assert.equal(firstInvocation.args[toolsIdx + 1], "read,grep,find,ls");
    const sdIdx = firstInvocation.args.indexOf("--session-dir");
    assert.equal(
      firstInvocation.args[sdIdx + 1],
      path.join(parentTask.sessionDir, "stage-pmqa-run-2"),
    );

    // Verify timeline events are tagged with runNumber, stage, and engine.
    const events = store.readEvents(parentTask.taskId, 200, project.projectId);
    const stageEvents = events.filter((e) => e.runNumber === 2);
    assert.ok(stageEvents.length >= 3);
    for (const ev of stageEvents) {
      assert.equal(ev.stage, "pmqa");
      assert.equal(ev.engine, "pi");
    }

    // Recording PMQA review links ReviewRound.runNumber automatically to run #2.
    const pmqaReview = runner.recordReview(
      parentTask.taskId,
      {
        role: "PMQA",
        verdict: "PASS",
        summary: "Stage 1 clean",
        findings: [],
        nonBlocking: [],
        reviewerEngine: "pi",
        reviewerModel: "fake-provider/fake-model",
      },
      { cwd: repoDir },
    );
    assert.equal(pmqaReview.task.reviews[0]?.runNumber, 2);

    // CLI-managed primary task rejects manual status override, but allows pure eventMessage.
    assert.throws(
      () =>
        runner.updateTask({
          taskId: parentTask.taskId,
          cwd: repoDir,
          status: "failed",
        }),
      /Cannot manually override status of CLI-managed task/i,
    );
    const noteRes = runner.updateTask({
      taskId: parentTask.taskId,
      cwd: repoDir,
      eventMessage: "Controller note before security check",
    });
    assert.equal(noteRes.task.status, "completed");

    // Failing stage run restores prior status (including "blocked") and sets lastError.
    const blockedInfo = {
      reason: "ambiguous_requirement" as const,
      question: "Keep waiting on user?",
      options: ["Yes", "No"],
      detectedAt: new Date().toISOString(),
    };
    store.updateTask(
      parentTask.taskId,
      (t) => {
        t.status = "blocked";
        t.blocked = blockedInfo;
      },
      project.projectId,
    );

    const fakePiFail = writeFakePiBin(binDir, recordFile, { mode: "fail" });
    process.env.PI_BIN = fakePiFail;

    const failedStage = await runner.runStage({
      taskId: parentTask.taskId,
      cwd: repoDir,
      stage: "security",
      engine: "pi",
      model: "fake-provider/fake-model",
      prompt: "Run security audit",
    });

    assert.equal(store.listTasks().length, 1);
    assert.equal(failedStage.run.runNumber, 3);
    assert.equal(failedStage.run.kind, "stage");
    assert.equal(failedStage.run.stage, "security");
    assert.equal(failedStage.run.status, "failed");
    assert.equal(failedStage.task.status, "blocked");
    assert.deepEqual(failedStage.task.blocked, blockedInfo);
    assert.equal(failedStage.task.activeStage, undefined);
    assert.equal(failedStage.task.stageBaseStatus, undefined);
    assert.match(failedStage.task.lastError ?? "", /Stage "security" run #3 \(pi\) failed/);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevPiBin;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("runStage with AGY auto-settles when matching recordReview is called and refuses mismatched review", async () => {
  const dataDir = tempDir("stage-agy-auto-data");
  const repoDir = tempDir("stage-agy-auto-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "AGY review auto-settle",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Update app.ts" },
    });
    fs.writeFileSync(path.join(task.worktreePath!, "src", "app.ts"), "export const v = 9;\n", "utf8");
    runner.updateTask({ taskId: task.taskId, cwd: repoDir, status: "completed", summary: "Done" });
    runner.commitTask(task.taskId, { message: "feat: v=9" }, { cwd: repoDir });

    // Attach AGY PMQA stage.
    const stageRes = await runner.runStage({
      taskId: task.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "agy",
      prompt: "Run PMQA review",
    });
    assert.equal(stageRes.task.status, "running");
    assert.equal(stageRes.task.activeStage, "pmqa");
    assert.equal(stageRes.task.stageBaseStatus, "completed");
    assert.equal(stageRes.run.runNumber, 2);
    assert.equal(stageRes.agyExecution?.stage, "pmqa");

    // Mismatched role (Security while pmqa is running) is refused!
    assert.throws(
      () =>
        runner.recordReview(
          task.taskId,
          { role: "Security", verdict: "PASS", summary: "wrong role", findings: [], nonBlocking: [] },
          { cwd: repoDir },
        ),
      /still running \(pmqa\)/i,
    );

    // Invalid PMQA review (PASS with blocking finding) must NOT prematurely settle the stage run.
    assert.throws(
      () =>
        runner.recordReview(
          task.taskId,
          {
            role: "PMQA",
            verdict: "PASS",
            summary: "bad pass",
            findings: [
              { id: "F-1", severity: "blocking", location: "src/app.ts:1", description: "bug" },
            ],
            nonBlocking: [],
          },
          { cwd: repoDir },
        ),
      /cannot be recorded as PASS/,
    );
    assert.equal(store.getTask(task.taskId, task.projectId)?.status, "running");

    // Matching valid PMQA review auto-settles run #2 and links runNumber=2.
    const recorded = runner.recordReview(
      task.taskId,
      {
        role: "PMQA",
        verdict: "PASS",
        summary: "PMQA clean",
        findings: [],
        nonBlocking: [],
        reviewerEngine: "agy",
        reviewerModel: "pro",
      },
      { cwd: repoDir },
    );
    assert.equal(recorded.task.status, "completed");
    assert.equal(recorded.task.activeStage, undefined);
    assert.equal(recorded.task.stageBaseStatus, undefined);
    assert.equal(recorded.task.runs[1]?.status, "completed");
    assert.ok(recorded.task.runs[1]?.endedAt);
    assert.equal(recorded.task.runs[1]?.model, "pro");
    assert.equal(recorded.task.runs[1]?.finalResponse, "PMQA clean");
    assert.equal(recorded.task.reviews[0]?.runNumber, 2);

    // Attached read-only stage refuses transition to blocked.
    await runner.runStage({
      taskId: task.taskId,
      cwd: repoDir,
      stage: "security",
      engine: "agy",
      prompt: "Audit security",
    });
    assert.throws(
      () =>
        runner.updateTask({
          taskId: task.taskId,
          cwd: repoDir,
          stage: "security",
          status: "blocked",
          blocked: { question: "not allowed" },
        }),
      /cannot transition to status "blocked"/i,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("reconcileOnBoot restores stageBaseStatus on interrupted attached stages and readTaskJson normalizes engines", () => {
  const dataDir = tempDir("reconcile-stage-data");
  const repoDir = tempDir("reconcile-stage-repo");
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    const identity = resolveProject(repoDir);
    const store = new TaskStore(dataDir);
    const now = new Date().toISOString();

    const makeBase = (taskId: string, overrides: Partial<TaskRecord>): TaskRecord => ({
      taskId,
      title: taskId,
      status: "running",
      createdAt: now,
      updatedAt: now,
      cwd: repoDir,
      projectId: identity.projectId,
      projectName: identity.projectName,
      projectRoot: identity.projectRoot,
      worktree: false,
      isGitRepo: false,
      engine: "agy",
      model: "inherit",
      toolProfile: "code",
      tools: "read,write,edit,bash,grep,find,ls",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: store.sessionsDir(taskId, identity.projectId),
      taskKind: "feature",
      allowedFiles: [],
      forbiddenFiles: [],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [],
      ...overrides,
    });

    // Task 1: attached stage interrupted with explicit stageBaseStatus="blocked".
    store.createTask(
      makeBase("20261209-reconcile-blocked-01", {
        activeStage: "pmqa",
        stageBaseStatus: "blocked",
        runs: [
          {
            runNumber: 1,
            kind: "dispatch",
            stage: "implement",
            engine: "agy",
            startedAt: now,
            endedAt: now,
            status: "blocked",
            model: "inherit",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
            toolCallCount: 0,
            toolErrorCount: 0,
          },
          {
            runNumber: 2,
            kind: "stage",
            stage: "pmqa",
            engine: "pi",
            startedAt: now,
            status: "running",
            model: "pi/m",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
            toolCallCount: 0,
            toolErrorCount: 0,
          },
        ],
      }),
      "# Brief\n",
    );

    // Task 2: attached stage interrupted with NO stageBaseStatus and NO prior completed primary run -> "stopped".
    store.createTask(
      makeBase("20261209-reconcile-noprimary-02", {
        activeStage: "plan",
        runs: [
          {
            runNumber: 1,
            kind: "stage",
            stage: "plan",
            engine: "agy",
            startedAt: now,
            status: "running",
            model: "inherit",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
            toolCallCount: 0,
            toolErrorCount: 0,
          },
        ],
      }),
      "# Brief\n",
    );

    // Task 3: legacy record missing run.engine -> readTaskJson normalizes to task.engine; agy preserved.
    const t3 = makeBase("20261209-reconcile-legacyrun-03", {
      status: "completed",
      engine: "agy",
      runs: [
        {
          runNumber: 1,
          kind: "dispatch",
          engine: "agy",
          startedAt: now,
          endedAt: now,
          status: "completed",
          model: "inherit",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
          toolCallCount: 0,
          toolErrorCount: 0,
        },
      ],
    });
    store.createTask(t3, "# Brief\n");
    const t3Path = path.join(store.taskDir(t3.taskId, identity.projectId), "task.json");
    const rawT3 = JSON.parse(fs.readFileSync(t3Path, "utf8")) as { runs: Array<Record<string, unknown>> };
    delete rawT3.runs[0]?.engine;
    fs.writeFileSync(t3Path, JSON.stringify(rawT3, null, 2), "utf8");

    const loadedT3 = store.getTask(t3.taskId, identity.projectId);
    assert.equal(loadedT3?.engine, "agy");
    assert.equal(loadedT3?.runs[0]?.engine, "agy");

    const fixed = store.reconcileOnBoot();
    assert.equal(fixed, 2);

    const r1 = store.getTask("20261209-reconcile-blocked-01", identity.projectId)!;
    assert.equal(r1.status, "blocked");
    assert.equal(r1.activeStage, undefined);
    assert.equal(r1.stageBaseStatus, undefined);
    assert.equal(r1.runs[1]?.status, "stopped");
    assert.ok(r1.runs[1]?.endedAt);
    assert.equal(r1.runs[1]?.failureReason, "Interrupted by MCP server restart");
    const r1Events = store.readEvents(r1.taskId, 20, identity.projectId);
    const lastR1Event = r1Events.at(-1);
    assert.ok(lastR1Event);
    assert.equal(lastR1Event.runNumber, 2);
    assert.equal(lastR1Event.stage, "pmqa");
    assert.equal(lastR1Event.engine, "pi");

    const r2 = store.getTask("20261209-reconcile-noprimary-02", identity.projectId)!;
    assert.equal(r2.status, "stopped");
    assert.equal(r2.activeStage, undefined);
    assert.equal(r2.stageBaseStatus, undefined);
    assert.equal(r2.runs[0]?.status, "stopped");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("PMQA-1: updateTask rejects attaching a stage while primary AGY run is still running", async () => {
  const dataDir = tempDir("pmqa1-data");
  const repoDir = tempDir("pmqa1-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Running primary AGY task",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Implement feature" },
    });
    assert.equal(task.status, "running");
    assert.equal(task.runs.length, 1);
    assert.equal(task.runs[0]?.status, "running");

    for (const stage of ["plan", "pmqa", "security", "research"] as const) {
      assert.throws(
        () =>
          runner.updateTask({
            taskId: task.taskId,
            cwd: repoDir,
            stage,
            status: "completed",
            summary: `Premature ${stage}`,
          }),
        /Cannot attach or update stage .* while primary run \(implement\) is still running/,
      );
    }

    const reloaded = store.getTask(task.taskId, task.projectId)!;
    assert.equal(reloaded.status, "running");
    assert.equal(reloaded.activeStage, "implement");
    assert.equal(reloaded.runs.length, 1);
    assert.equal(reloaded.runs[0]?.status, "running");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("PMQA-2 & PMQA-5: recordReview auto-link stops at primary runs, never reuses bound runNumbers, and validates explicit runNumber", async () => {
  const dataDir = tempDir("pmqa2-data");
  const repoDir = tempDir("pmqa2-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // Scenario (a): Round 1 links to Run #2 (pmqa), then resume (Run #3), then Round 2 without new stage run -> runNumber is undefined.
    const taskA = await runner.dispatch({
      title: "Review link across rework",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Update app.ts" },
    });
    fs.writeFileSync(path.join(taskA.worktreePath!, "src", "app.ts"), "export const v = 10;\n", "utf8");
    runner.updateTask({ taskId: taskA.taskId, cwd: repoDir, status: "completed", summary: "v=10" });
    runner.commitTask(taskA.taskId, { message: "feat: v=10" }, { cwd: repoDir });

    await runner.runStage({
      taskId: taskA.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "agy",
      prompt: "PMQA round 1",
    });
    runner.updateTask({
      taskId: taskA.taskId,
      cwd: repoDir,
      stage: "pmqa",
      status: "completed",
      summary: "Found bug",
    });

    const round1A = runner.recordReview(
      taskA.taskId,
      {
        role: "PMQA",
        verdict: "FAIL",
        summary: "Needs fix",
        findings: [{ id: "F-1", severity: "blocking", location: "src/app.ts:1", description: "wrong value" }],
        nonBlocking: [],
        reviewerEngine: "agy",
      },
      { cwd: repoDir },
    );
    assert.equal(round1A.task.reviews[0]?.runNumber, 2);

    // Rework via resume (Run #3), commit, then record Round 2 without a new pmqa stage run.
    await runner.resume({ taskId: taskA.taskId, cwd: repoDir, message: "Fix to v=11" });
    fs.writeFileSync(path.join(taskA.worktreePath!, "src", "app.ts"), "export const v = 11;\n", "utf8");
    runner.updateTask({ taskId: taskA.taskId, cwd: repoDir, status: "completed", summary: "v=11" });
    runner.commitTask(taskA.taskId, { message: "fix: v=11" }, { cwd: repoDir });

    const round2A = runner.recordReview(
      taskA.taskId,
      {
        role: "PMQA",
        verdict: "PASS",
        summary: "Looks good now",
        findings: [],
        nonBlocking: [],
        reviewerEngine: "agy",
      },
      { cwd: repoDir },
    );
    assert.equal(round2A.task.reviews[1]?.runNumber, undefined);

    // PMQA-5: Invalid explicit runNumber is rejected cleanly.
    assert.throws(
      () =>
        runner.recordReview(
          taskA.taskId,
          {
            role: "Security",
            verdict: "N/A",
            summary: "No security surface",
            findings: [],
            nonBlocking: [],
            runNumber: 99,
          },
          { cwd: repoDir },
        ),
      new RegExp(`Invalid runNumber 99: task "${taskA.taskId}" has no matching run\\.`),
    );

    // Scenario (b): Second review round of same role without rework and without a new stage run does NOT reuse bound runNumber.
    const taskB = await runner.dispatch({
      title: "Review link no reuse",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Update app.ts" },
    });
    fs.writeFileSync(path.join(taskB.worktreePath!, "src", "app.ts"), "export const v = 20;\n", "utf8");
    runner.updateTask({ taskId: taskB.taskId, cwd: repoDir, status: "completed", summary: "v=20" });
    runner.commitTask(taskB.taskId, { message: "feat: v=20" }, { cwd: repoDir });

    await runner.runStage({
      taskId: taskB.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "agy",
      prompt: "PMQA round 1",
    });
    runner.updateTask({
      taskId: taskB.taskId,
      cwd: repoDir,
      stage: "pmqa",
      status: "completed",
      summary: "Done",
    });

    const round1B = runner.recordReview(
      taskB.taskId,
      {
        role: "PMQA",
        verdict: "FAIL",
        summary: "Initial fail",
        findings: [{ id: "F-1", severity: "blocking", location: "src/app.ts:1", description: "issue" }],
        nonBlocking: [],
      },
      { cwd: repoDir },
    );
    assert.equal(round1B.task.reviews[0]?.runNumber, 2);

    const round2B = runner.recordReview(
      taskB.taskId,
      {
        role: "PMQA",
        verdict: "PASS",
        summary: "Re-evaluated without new stage run",
        findings: [],
        nonBlocking: [],
      },
      { cwd: repoDir },
    );
    assert.equal(round2B.task.reviews[1]?.runNumber, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("PMQA-3 & PMQA-4: AGY model/tier/source resolution on dispatch/resume/runStage and distinct event seqs in updateTask", async () => {
  const dataDir = tempDir("pmqa34-data");
  const repoDir = tempDir("pmqa34-repo");
  try {
    initGitRepo(repoDir);
    saveGlobalConfig(dataDir, {
      tiers: {
        small: { engine: "agy", agyModel: "flash" },
        large: { engine: "agy", agyModel: "pro" },
      },
    });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // dispatch with explicit model sets modelSource="explicit".
    const dispatched = await runner.dispatch({
      title: "AGY explicit model dispatch",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      model: "flash_lite",
      brief: { goal: "Test model metadata" },
    });
    assert.equal(dispatched.model, "flash_lite");
    assert.equal(dispatched.modelTier, "small");
    assert.equal(dispatched.agyModel, "flash");
    assert.equal(dispatched.modelSource, "explicit");
    assert.equal(dispatched.runs[0]?.modelSource, "explicit");

    // PMQA-4: updateTask with both eventMessage and status emits strictly distinct seq values.
    runner.updateTask({
      taskId: dispatched.taskId,
      cwd: repoDir,
      status: "completed",
      eventMessage: "Finished primary implementation",
      summary: "Done",
    });
    const eventsAfterPrimary = store.readEvents(dispatched.taskId, 20, dispatched.projectId);
    const lastTwoPrimary = eventsAfterPrimary.slice(-2);
    assert.equal(lastTwoPrimary.length, 2);
    assert.ok(lastTwoPrimary[0] && lastTwoPrimary[1]);
    assert.equal(lastTwoPrimary[0].message, "Finished primary implementation");
    assert.ok(lastTwoPrimary[1].seq > lastTwoPrimary[0].seq);

    // resume with tier resolves via resolveExecutionTarget and updates modelTier, agyModel, model, modelSource.
    const resumedByTier = await runner.resume({
      taskId: dispatched.taskId,
      cwd: repoDir,
      message: "Escalate to large tier",
      tier: "large",
    });
    assert.equal(resumedByTier.modelTier, "large");
    assert.equal(resumedByTier.agyModel, "pro");
    assert.equal(resumedByTier.model, "pro");
    assert.equal(resumedByTier.modelSource, "global-config");
    assert.equal(resumedByTier.runs[1]?.modelTier, "large");
    assert.equal(resumedByTier.runs[1]?.agyModel, "pro");
    assert.equal(resumedByTier.runs[1]?.model, "pro");
    assert.equal(resumedByTier.runs[1]?.modelSource, "global-config");

    runner.updateTask({ taskId: dispatched.taskId, cwd: repoDir, status: "completed", summary: "Done 2" });

    // resume with explicit model sets modelSource="explicit".
    const resumedExplicit = await runner.resume({
      taskId: dispatched.taskId,
      cwd: repoDir,
      message: "Use explicit model",
      model: "custom-agy-model",
    });
    assert.equal(resumedExplicit.model, "custom-agy-model");
    assert.equal(resumedExplicit.modelSource, "explicit");
    assert.equal(resumedExplicit.runs[2]?.model, "custom-agy-model");
    assert.equal(resumedExplicit.runs[2]?.modelSource, "explicit");

    runner.updateTask({ taskId: dispatched.taskId, cwd: repoDir, status: "completed", summary: "Done 3" });

    // runStage with explicit model sets modelSource="explicit", and stage updateTask emits distinct seqs.
    const stageRes = await runner.runStage({
      taskId: dispatched.taskId,
      cwd: repoDir,
      stage: "plan",
      engine: "agy",
      model: "pro",
      prompt: "Draft plan",
    });
    assert.equal(stageRes.run.model, "pro");
    assert.equal(stageRes.run.modelSource, "explicit");

    runner.updateTask({
      taskId: dispatched.taskId,
      cwd: repoDir,
      stage: "plan",
      status: "completed",
      eventMessage: "Plan finalized",
      summary: "Plan ready",
    });
    const eventsAfterStage = store.readEvents(dispatched.taskId, 20, dispatched.projectId);
    const lastTwoStage = eventsAfterStage.slice(-2);
    assert.equal(lastTwoStage.length, 2);
    assert.ok(lastTwoStage[0] && lastTwoStage[1]);
    assert.equal(lastTwoStage[0].message, "Plan finalized");
    assert.ok(lastTwoStage[1].seq > lastTwoStage[0].seq);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Security-4(a): updateTask always rejects mismatched stage while an attached AGY stage is active (including implement/rework)", async () => {
  const dataDir = tempDir("sec4a-data");
  const repoDir = tempDir("sec4a-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Stage mismatch guard",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Update app.ts" },
    });
    runner.updateTask({ taskId: task.taskId, cwd: repoDir, status: "completed", summary: "Done" });

    await runner.runStage({
      taskId: task.taskId,
      cwd: repoDir,
      stage: "pmqa",
      engine: "agy",
      prompt: "Audit changes",
    });

    for (const wrongStage of ["implement", "rework", "security", "plan", "research"] as const) {
      assert.throws(
        () =>
          runner.updateTask({
            taskId: task.taskId,
            cwd: repoDir,
            stage: wrongStage,
            status: "completed",
            summary: `Attempt to settle as ${wrongStage}`,
          }),
        new RegExp(`Stage "pmqa" is currently running .* before updating stage "${wrongStage}"`),
      );
    }

    // The active pmqa stage must remain untouched and running.
    const reloaded = store.getTask(task.taskId, task.projectId)!;
    assert.equal(reloaded.status, "running");
    assert.equal(reloaded.activeStage, "pmqa");
    assert.equal(reloaded.runs[1]?.status, "running");

    // Matching stage (or omitted stage) still settles cleanly.
    const settled = runner.updateTask({
      taskId: task.taskId,
      cwd: repoDir,
      stage: "pmqa",
      status: "completed",
      summary: "PMQA done",
    });
    assert.equal(settled.task.status, "completed");
    assert.equal(settled.task.runs[1]?.status, "completed");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Security-4(b): updateTask sanitizes blocked question, options, and affectedFiles identically to parseBlockedResponse", async () => {
  const dataDir = tempDir("sec4b-data");
  const repoDir = tempDir("sec4b-repo");
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Blocked sanitization",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: { goal: "Need decision" },
    });

    // A question containing only ANSI/control/bidi characters becomes empty after sanitization and is rejected.
    assert.throws(
      () =>
        runner.updateTask({
          taskId: task.taskId,
          cwd: repoDir,
          status: "blocked",
          blocked: {
            reason: "other",
            question: "\u001b[31m\u0007\u202e\u2066\u0085",
          },
        }),
      /requires a non-empty blocked\.question/,
    );

    const res = runner.updateTask({
      taskId: task.taskId,
      cwd: repoDir,
      status: "blocked",
      blocked: {
        reason: "ambiguous_requirement",
        question: "\u001b[31mLine 1\u001b[0m\n\u202eLine 2\u202c\u0007\u0085",
        options: [
          "\u001b[32mOption A\u001b[0m\nwith newline",
          "\u0000\u001b]0;title\u0007Option B\u2066\u2069",
          "\u001b[31m\u0007", // becomes empty -> filtered out
        ],
        affectedFiles: [
          "src/a\u202edesu.ts\n",
          "\u001b]0;osc\u0007src/b.ts\u009b31m",
          "\u202e\u0000", // becomes empty -> filtered out
        ],
      },
    });

    assert.equal(res.task.status, "blocked");
    // question preserves \n (allowNewline=true) while stripping ANSI, C0/C1 controls, and Bidi.
    assert.equal(res.task.blocked?.question, "Line 1\nLine 2");
    // options & affectedFiles strip \n as well (allowNewline=false).
    assert.deepEqual(res.task.blocked?.options, ["Option Awith newline", "Option B"]);
    assert.deepEqual(res.task.blocked?.affectedFiles, ["src/adesu.ts", "src/b.ts"]);
    assert.deepEqual(res.run?.blocked, res.task.blocked);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("dispatch enforces required tier on write tasks, defaults read_only to research, persists tierReason, and resumes legacy tasks safely", async () => {
  const dataDir = tempDir("tier-enforce-data");
  const repoDir = tempDir("tier-enforce-repo");
  const binDir = tempDir("tier-enforce-bin");
  const prevPiBin = process.env.PI_BIN;
  try {
    initGitRepo(repoDir);
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);
    const project = resolveProject(repoDir);

    // 1. Write-capable tasks reject omitted tier (default 'code', explicit 'code', and 'custom').
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Missing tier default code",
          cwd: repoDir,
          engine: "agy",
          brief: { goal: "Edit app.ts" },
        }),
      /tier is required.*'small' or 'large'/i,
    );
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Missing tier explicit code",
          cwd: repoDir,
          engine: "agy",
          toolProfile: "code",
          brief: { goal: "Edit app.ts" },
        }),
      /tier is required.*'small' or 'large'/i,
    );
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Missing tier custom",
          cwd: repoDir,
          engine: "agy",
          toolProfile: "custom",
          customTools: "read,edit",
          brief: { goal: "Edit app.ts" },
        }),
      /tier is required.*'small' or 'large'/i,
    );
    // No orphaned task or worktree created on rejection.
    assert.equal(store.listTasks(project.projectId).length, 0);

    // 2. read_only allows omitted tier and resolves to 'research'.
    const roTask = await runner.dispatch({
      title: "Read-only omitted tier",
      cwd: repoDir,
      engine: "agy",
      toolProfile: "read_only",
      tierReason: "  Standalone inspection of src/app.ts  ",
      brief: { goal: "Inspect app.ts", taskKind: "research" },
    });
    assert.equal(roTask.modelTier, "research");
    assert.equal(roTask.tierReason, "Standalone inspection of src/app.ts");
    const roBrief = store.readBrief(roTask.taskId, roTask.projectId);
    assert.ok(roBrief.includes("**Tier:** `research` — **Tier Reason:** Standalone inspection of src/app.ts"));

    // 3. Write-capable AGY task persists sanitized tierReason and renders it in brief.md.
    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const agyWrite = await runner.dispatch({
      title: "AGY tiered write",
      cwd: repoDir,
      engine: "agy",
      tier: "large",
      tierReason: "\u001b[31mAlters public schema\nacross 5 files\u001b[0m",
      brief: { goal: "Update schema" },
    });
    assert.equal(agyWrite.modelTier, "large");
    assert.equal(agyWrite.tierReason, "Alters public schema across 5 files");
    const agyBrief = store.readBrief(agyWrite.taskId, agyWrite.projectId);
    assert.ok(agyBrief.includes("**Tier:** `large` — **Tier Reason:** Alters public schema across 5 files"));

    // 4. Write-capable CLI task persists tierReason as well.
    const recordFile = path.join(binDir, "invocations.jsonl");
    process.env.PI_BIN = writeFakePiBin(binDir, recordFile, { mode: "success" });
    const cliWrite = await runner.dispatch({
      title: "CLI tiered write",
      cwd: repoDir,
      engine: "pi",
      tier: "small",
      tierReason: "Single-file localized tweak",
      model: "fake-provider/fake-model",
      brief: { goal: "Localized tweak" },
    });
    assert.equal(cliWrite.modelTier, "small");
    assert.equal(cliWrite.tierReason, "Single-file localized tweak");
    assert.ok(
      store
        .readBrief(cliWrite.taskId, cliWrite.projectId)
        .includes("**Tier:** `small` — **Tier Reason:** Single-file localized tweak"),
    );

    // 5. runner.resume handles legacy persisted tasks whose modelTier is undefined.
    runner.updateTask({ taskId: agyWrite.taskId, cwd: repoDir, status: "completed", summary: "Done" });
    store.updateTask(
      agyWrite.taskId,
      (t) => {
        delete t.modelTier;
      },
      agyWrite.projectId,
    );
    const resumedLegacyWrite = await runner.resume({
      taskId: agyWrite.taskId,
      cwd: repoDir,
      message: "Resume legacy write with explicit model",
      model: "pro",
    });
    assert.equal(resumedLegacyWrite.modelTier, "large");
    assert.equal(resumedLegacyWrite.model, "pro");

    runner.updateTask({ taskId: roTask.taskId, cwd: repoDir, status: "completed", summary: "Done" });
    store.updateTask(
      roTask.taskId,
      (t) => {
        delete t.modelTier;
      },
      roTask.projectId,
    );
    const resumedLegacyRo = await runner.resume({
      taskId: roTask.taskId,
      cwd: repoDir,
      message: "Resume legacy read_only with explicit model",
      model: "flash",
    });
    assert.equal(resumedLegacyRo.modelTier, "research");
    assert.equal(resumedLegacyRo.model, "flash");
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevPiBin;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("mergeTask succeeds when a task branch merges parallel main changes touching forbiddenFiles", async () => {
  const dataDir = tempDir("parallel-merge-data");
  const repoDir = tempDir("parallel-merge-repo");
  try {
    const c0 = initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "forbidden.ts"), "export const locked = 1;\n", "utf8");
    execFileSync("git", ["add", "forbidden.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "chore: add forbidden.ts"], { cwd: repoDir });
    const baseAtDispatch = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    assert.notEqual(baseAtDispatch, c0);

    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Parallel merge task",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Update src/app.ts",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: ["forbidden.ts"],
      },
    });

    // Parallel commit C1 on main modifies forbidden.ts.
    fs.writeFileSync(path.join(repoDir, "forbidden.ts"), "export const locked = 2;\n", "utf8");
    execFileSync("git", ["add", "forbidden.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "chore: update forbidden on main"], { cwd: repoDir });
    const c1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // Task updates only src/app.ts, merges main into its task branch, and commits.
    fs.writeFileSync(path.join(task.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    runner.updateTask({ taskId: task.taskId, cwd: repoDir, status: "completed", summary: "Updated app.ts" });
    runner.commitTask(task.taskId, { message: "feat: update app" }, { cwd: repoDir });
    execFileSync("git", ["merge", "--no-edit", "main"], { cwd: task.worktreePath! });

    runner.recordReview(
      task.taskId,
      { role: "PMQA", verdict: "PASS", summary: "ok", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );
    runner.recordReview(
      task.taskId,
      { role: "Security", verdict: "N/A", summary: "no security surface", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );

    const merged = runner.mergeTask(task.taskId, { cleanup: true }, { cwd: repoDir });
    assert.ok(merged.mergeCommit);
    assert.equal(merged.task.mergeBaseCommit, c1);
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.ts"), "utf8"), "export const v = 2;\n");

    // Second task with cleanup: false persists mergeBaseCommit and keeps aheadCount > 0 and non-empty diff.
    const taskKeep = await runner.dispatch({
      title: "Parallel merge keep worktree",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Update src/app.ts to 3",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: ["forbidden.ts"],
      },
    });
    fs.writeFileSync(path.join(repoDir, "forbidden.ts"), "export const locked = 3;\n", "utf8");
    execFileSync("git", ["add", "forbidden.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "chore: update forbidden again on main"], { cwd: repoDir });
    const c2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    fs.writeFileSync(path.join(taskKeep.worktreePath!, "src", "app.ts"), "export const v = 3;\n", "utf8");
    runner.updateTask({ taskId: taskKeep.taskId, cwd: repoDir, status: "completed", summary: "Updated app.ts to 3" });
    runner.commitTask(taskKeep.taskId, { message: "feat: update app to 3" }, { cwd: repoDir });
    execFileSync("git", ["merge", "--no-edit", "main"], { cwd: taskKeep.worktreePath! });

    runner.recordReview(
      taskKeep.taskId,
      { role: "PMQA", verdict: "PASS", summary: "ok", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );
    runner.recordReview(
      taskKeep.taskId,
      { role: "Security", verdict: "N/A", summary: "no security surface", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );

    // Invalid targetBranch rejects before diffing.
    for (const badRef of ["main~1", "main@{1}"]) {
      assert.throws(
        () => runner.mergeTask(taskKeep.taskId, { targetBranch: badRef }, { cwd: repoDir }),
        /Target branch.*invalid sequence/,
      );
    }

    const mergedKeep = runner.mergeTask(taskKeep.taskId, { cleanup: false }, { cwd: repoDir });
    assert.ok(mergedKeep.mergeCommit);
    assert.equal(mergedKeep.removedWorktree, false);
    assert.equal(mergedKeep.task.mergeBaseCommit, c2);
    assert.ok(mergedKeep.gitState.aheadCount > 0);
    const postMergeDiff = runner.getDiff(taskKeep.taskId, false, { cwd: repoDir });
    assert.equal(postMergeDiff.baseCommit, c2);
    assert.deepEqual(postMergeDiff.files.map((f) => f.path), ["src/app.ts"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("direct dispatch rejects write taskKind='research', allows read_only research, and sanitizes ANSI/bidi evidenceRequirement at rest", async () => {
  const dataDir = tempDir("dispatch-guards-data");
  const repoDir = tempDir("dispatch-guards-repo");
  try {
    initGitRepo(repoDir);
    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    // 1. Direct dispatch Branch B rejects toolProfile="code" + taskKind="research".
    await assert.rejects(
      () =>
        runner.dispatch({
          title: "Write research guard",
          cwd: repoDir,
          engine: "agy",
          tier: "small",
          toolProfile: "code",
          brief: { goal: "Investigate code", taskKind: "research" },
        }),
      /Cannot dispatch write-capable worktree execution with taskKind "research"/,
    );

    // 2. read_only + taskKind="research" is allowed.
    const roRes = await runner.dispatch({
      title: "Read-only research allowed",
      cwd: repoDir,
      engine: "agy",
      toolProfile: "read_only",
      brief: { goal: "Investigate code", taskKind: "research" },
    });
    assert.equal(roRes.taskKind, "research");
    assert.equal(roRes.toolProfile, "read_only");
    runner.updateTask({ taskId: roRes.taskId, cwd: repoDir, status: "completed", summary: "Done" });

    // 3. ANSI/bidi-only evidenceRequirement normalizes to undefined across startPlan, recordPlan, and direct dispatch.
    const ansiOnly = "\u001b[31m\u202e   \u001b[0m";

    const started = await runner.startPlan({
      title: "ANSI only startPlan",
      cwd: repoDir,
      goal: "Update src/app.ts",
      taskKind: "perf",
      evidenceRequirement: ansiOnly,
    });
    assert.equal(started.task.evidenceRequirement, undefined);
    assert.equal(
      store.readBrief(started.task.taskId, started.task.projectId).includes("### Required Behavioral Evidence"),
      false,
    );

    const recorded = runner.recordPlan({
      taskId: started.task.taskId,
      cwd: repoDir,
      summary: "Plan with ANSI-only evidence",
      recommendedTier: "small",
      tierReason: "Single file",
      steps: [{ title: "Step 1", description: "Edit app.ts", files: ["src/app.ts"] }],
      allowedFiles: ["src/app.ts"],
      contract: "Keep exports",
      acceptanceCriteria: ["Passes"],
      evidenceRequirement: ansiOnly,
    });
    assert.equal(recorded.spec.evidenceRequirement, undefined);
    assert.equal(recorded.task.evidenceRequirement, undefined);
    assert.equal(
      store.readPlanMarkdown(started.task.taskId, started.task.projectId).includes("### Evidence Requirement"),
      false,
    );

    const directAnsi = await runner.dispatch({
      title: "Direct ANSI-only evidence",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Optimize src/app.ts",
        taskKind: "perf",
        evidenceRequirement: ansiOnly,
      },
    });
    assert.equal(directAnsi.evidenceRequirement, undefined);
    assert.equal(
      store.readBrief(directAnsi.taskId, directAnsi.projectId).includes("### Required Behavioral Evidence"),
      false,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("mergeTask with createPr validates prBase before executing git push", async () => {
  const dataDir = tempDir("pr-base-validate-data");
  const repoDir = tempDir("pr-base-validate-repo");
  const remoteDir = tempDir("pr-base-validate-remote");
  try {
    initGitRepo(repoDir);
    execFileSync("git", ["init", "--bare"], { cwd: remoteDir });
    execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoDir });

    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Validate prBase before push",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Update src/app.ts",
        allowedFiles: ["src/app.ts"],
      },
    });

    fs.writeFileSync(path.join(task.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    runner.updateTask({ taskId: task.taskId, cwd: repoDir, status: "completed", summary: "Updated app.ts" });
    runner.commitTask(task.taskId, { message: "feat: update app" }, { cwd: repoDir });
    runner.recordReview(
      task.taskId,
      { role: "PMQA", verdict: "PASS", summary: "ok", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );
    runner.recordReview(
      task.taskId,
      { role: "Security", verdict: "N/A", summary: "no security surface", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );

    for (const badPrBase of ["main~1", "main@{1}"]) {
      assert.throws(
        () =>
          runner.mergeTask(
            task.taskId,
            { createPr: true, push: true, prBase: badPrBase },
            { cwd: repoDir },
          ),
        /PR base branch.*invalid sequence/,
      );
    }

    const remoteRefs = execFileSync("git", ["show-ref"], { cwd: remoteDir, encoding: "utf8" });
    assert.equal(remoteRefs.includes(task.branch!), false);
    assert.equal(store.getTask(task.taskId, task.projectId)?.pushedAt, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("mergeTask with createPr computes forbiddenViolations against prBase rather than targetBranch or task.baseBranch", async () => {
  const dataDir = tempDir("pr-base-diff-data");
  const repoDir = tempDir("pr-base-diff-repo");
  const remoteDir = tempDir("pr-base-diff-remote");
  const binDir = tempDir("pr-base-diff-bin");
  const prevPath = process.env.PATH;
  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "forbidden.ts"), "export const locked = 1;\n", "utf8");
    execFileSync("git", ["add", "forbidden.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "chore: add forbidden.ts"], { cwd: repoDir });

    execFileSync("git", ["init", "--bare"], { cwd: remoteDir });
    execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoDir });

    // Create dev at the same commit as main before dispatch so task.baseBranch === "dev".
    execFileSync("git", ["checkout", "-b", "dev"], { cwd: repoDir });

    saveGlobalConfig(dataDir, { plan: { policy: "skip" } });
    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "PR base diff audit",
      cwd: repoDir,
      engine: "agy",
      tier: "small",
      brief: {
        goal: "Update src/app.ts",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: ["forbidden.ts"],
      },
    });
    assert.equal(task.baseBranch, "dev");

    // Commit C1 on dev modifies forbidden.ts, while main does not contain C1.
    fs.writeFileSync(path.join(repoDir, "forbidden.ts"), "export const locked = 2;\n", "utf8");
    execFileSync("git", ["add", "forbidden.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "chore: modify forbidden on dev"], { cwd: repoDir });

    // Task edits only src/app.ts, commits, and merges dev (bringing C1 into the task branch).
    fs.writeFileSync(path.join(task.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    runner.updateTask({ taskId: task.taskId, cwd: repoDir, status: "completed", summary: "Updated app.ts" });
    runner.commitTask(task.taskId, { message: "feat: update app" }, { cwd: repoDir });
    execFileSync("git", ["merge", "--no-edit", "dev"], { cwd: task.worktreePath! });

    runner.recordReview(
      task.taskId,
      { role: "PMQA", verdict: "PASS", summary: "ok", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );
    runner.recordReview(
      task.taskId,
      { role: "Security", verdict: "N/A", summary: "no security surface", findings: [], nonBlocking: [] },
      { cwd: repoDir },
    );

    // Must refuse both when targetBranch="dev" is passed explicitly and when it falls back to task.baseBranch="dev".
    for (const mergeParams of [
      { createPr: true, push: true, targetBranch: "dev", prBase: "main" },
      { createPr: true, push: true, prBase: "main" },
    ]) {
      assert.throws(
        () => runner.mergeTask(task.taskId, mergeParams, { cwd: repoDir }),
        /Refusing to merge: forbidden files modified: forbidden\.ts/,
      );
    }

    const remoteRefsAfterDeny = execFileSync("git", ["show-ref"], { cwd: remoteDir, encoding: "utf8" });
    assert.equal(remoteRefsAfterDeny.includes(task.branch!), false);
    assert.equal(store.getTask(task.taskId, task.projectId)?.pushedAt, undefined);

    // When prBase="dev", C1 is parallel work already on prBase, so push + gh pr create succeed targeting dev.
    const ghArgsFile = path.join(binDir, "gh-args.json");
    const ghScript = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(ghArgsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("https://github.com/org/repo/pull/99\\n");
`;
    const ghPath = path.join(binDir, "gh");
    fs.writeFileSync(ghPath, ghScript, "utf8");
    fs.chmodSync(ghPath, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;

    const prResult = runner.mergeTask(
      task.taskId,
      { createPr: true, push: true, targetBranch: "main", prBase: "dev" },
      { cwd: repoDir },
    );
    assert.equal(prResult.mode, "pr");
    assert.equal(prResult.prUrl, "https://github.com/org/repo/pull/99");
    const remoteRefsAfterAllow = execFileSync("git", ["show-ref"], { cwd: remoteDir, encoding: "utf8" });
    assert.equal(remoteRefsAfterAllow.includes(`refs/heads/${task.branch!}`), true);
    const ghArgs = JSON.parse(fs.readFileSync(ghArgsFile, "utf8")) as string[];
    const baseFlagIdx = ghArgs.indexOf("--base");
    assert.ok(baseFlagIdx >= 0);
    assert.equal(ghArgs[baseFlagIdx + 1], "dev");
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
