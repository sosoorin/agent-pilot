import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { BLOCKED_SENTINEL, parseBlockedResponse } from "../src/blocked.js";
import { AgentRunner, renderBriefMarkdown } from "../src/runner.js";
import { TaskStore } from "../src/store.js";

const FIXED_TIME = "2026-01-02T03:04:05.000Z";

// ---------------------------------------------------------------------------
// parseBlockedResponse
// ---------------------------------------------------------------------------

test("parseBlockedResponse parses a bare end-of-response block with all fields", () => {
  const response = [
    "I need a decision before touching the dependency manifest.",
    "",
    `${BLOCKED_SENTINEL}`,
    "reason: forbidden_file",
    "question: May I edit package.json to add the new dependency?",
    "options:",
    "- Yes, allow editing package.json",
    "* No, find an existing dependency",
    "1. Ask the user for a different approach",
    "affected_files: package.json, pnpm-lock.yaml",
  ].join("\n");

  assert.deepEqual(parseBlockedResponse(response, FIXED_TIME), {
    reason: "forbidden_file",
    question: "May I edit package.json to add the new dependency?",
    options: [
      "Yes, allow editing package.json",
      "No, find an existing dependency",
      "Ask the user for a different approach",
    ],
    affectedFiles: ["package.json", "pnpm-lock.yaml"],
    detectedAt: FIXED_TIME,
  });
});

test("parseBlockedResponse parses a fenced end-of-response block with trailing blank lines", () => {
  const response = [
    "Pausing for input.",
    "",
    "```text",
    BLOCKED_SENTINEL,
    "reason: ambiguous_requirement",
    "question: Should the API return 404 or 410?",
    "```",
    "",
    "",
  ].join("\n");

  const parsed = parseBlockedResponse(response);
  assert.ok(parsed);
  assert.equal(parsed?.reason, "ambiguous_requirement");
  assert.equal(parsed?.question, "Should the API return 404 or 410?");
  assert.deepEqual(parsed?.options, []);
  assert.equal(parsed?.affectedFiles, undefined);
  assert.match(parsed?.detectedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
});

test("parseBlockedResponse rejects a mid-response sentinel followed by more work", () => {
  const response = [
    BLOCKED_SENTINEL,
    "reason: ambiguous_requirement",
    "question: Which database should I use?",
    "options:",
    "- postgres",
    "- sqlite",
    "",
    "I went ahead and implemented sqlite.",
    "Verification: 12 tests passed.",
  ].join("\n");

  assert.equal(parseBlockedResponse(response, FIXED_TIME), null);
});

test("parseBlockedResponse rejects prose after the closing fence", () => {
  const response = [
    BLOCKED_SENTINEL,
    "reason: missing_prerequisite",
    "question: Please provide the staging token.",
    "```",
    "",
    "Meanwhile I ran the build and everything passed.",
  ].join("\n");

  assert.equal(parseBlockedResponse(response, FIXED_TIME), null);
});

test("parseBlockedResponse rejects template placeholders and missing questions", () => {
  assert.equal(
    parseBlockedResponse(
      [BLOCKED_SENTINEL, "reason: other", "question: <describe the question>"].join("\n"),
      FIXED_TIME,
    ),
    null,
  );
  assert.equal(
    parseBlockedResponse([BLOCKED_SENTINEL, "reason: other", "options:", "- a"].join("\n"), FIXED_TIME),
    null,
  );
  assert.equal(
    parseBlockedResponse([BLOCKED_SENTINEL, "reason: other", "question:    "].join("\n"), FIXED_TIME),
    null,
  );
});

test("parseBlockedResponse returns null for empty input and sentinel-free responses", () => {
  assert.equal(parseBlockedResponse(undefined), null);
  assert.equal(parseBlockedResponse(""), null);
  assert.equal(parseBlockedResponse("   \n\n  "), null);
  assert.equal(parseBlockedResponse("All done. No escalation."), null);
});

test("parseBlockedResponse defaults unknown or omitted reason to other", () => {
  const unknown = parseBlockedResponse(
    [BLOCKED_SENTINEL, "reason: something_unexpected", "question: What now?"].join("\n"),
    FIXED_TIME,
  );
  assert.equal(unknown?.reason, "other");

  const omitted = parseBlockedResponse(
    [BLOCKED_SENTINEL, "question: What now?"].join("\n"),
    FIXED_TIME,
  );
  assert.equal(omitted?.reason, "other");
});

test("parseBlockedResponse supports multi-line questions and clamps sizes/counts", () => {
  const longQuestion = "Q".repeat(2500);
  const options = Array.from({ length: 14 }, (_, i) => `- option ${i + 1} ${"x".repeat(600)}`);
  const affected = Array.from(
    { length: 55 },
    (_, i) => `- src/generated/file-${i}.ts ${"y".repeat(600)}`,
  );

  const response = [
    BLOCKED_SENTINEL,
    "reason: missing_prerequisite",
    "question: The staging credential is missing.",
    "Please provide AGENT_PILOT_STAGING_TOKEN.",
    "options:",
    ...options,
    "affected_files:",
    ...affected,
  ].join("\n");

  const parsed = parseBlockedResponse(response, FIXED_TIME);
  assert.ok(parsed);
  assert.equal(
    parsed?.question,
    "The staging credential is missing.\nPlease provide AGENT_PILOT_STAGING_TOKEN.",
  );
  assert.equal(parsed?.options.length, 10);
  assert.ok(parsed?.options.every((opt) => opt.length <= 500));
  assert.equal(parsed?.affectedFiles?.length, 50);
  assert.ok(parsed?.affectedFiles?.every((file) => file.length <= 512));

  const singleLong = parseBlockedResponse(
    [BLOCKED_SENTINEL, "reason: other", `question: ${longQuestion}`].join("\n"),
    FIXED_TIME,
  );
  assert.equal(singleLong?.question.length, 2000);
});

test("parseBlockedResponse uses the last sentinel occurrence", () => {
  const response = [
    BLOCKED_SENTINEL,
    "reason: other",
    "question: stale block",
    "",
    BLOCKED_SENTINEL,
    "reason: ambiguous_requirement",
    "question: Which branch should I target?",
  ].join("\n");

  const parsed = parseBlockedResponse(response, FIXED_TIME);
  assert.equal(parsed?.question, "Which branch should I target?");
  assert.equal(parsed?.reason, "ambiguous_requirement");
});

test("parseBlockedResponse treats prototype property names as prose, not keys", () => {
  // Without an own-property/Map guard, `toString` would resolve to a truthy
  // inherited function and be accepted as a field key.
  const rejected = parseBlockedResponse(
    [BLOCKED_SENTINEL, "toString: attacker-controlled", "question: What now?"].join("\n"),
    FIXED_TIME,
  );
  assert.equal(rejected, null);

  const continuation = parseBlockedResponse(
    [BLOCKED_SENTINEL, "question: Real question?", "valueOf: still part of the question"].join(
      "\n",
    ),
    FIXED_TIME,
  );
  assert.equal(
    continuation?.question,
    "Real question?\nvalueOf: still part of the question",
  );
});

test("parseBlockedResponse strips ANSI, control, and Bidi characters from worker text", () => {
  const response = [
    BLOCKED_SENTINEL,
    "reason: other",
    "question: \u001b[31mDanger\u001b[0m \u202eWhat now?\u202c",
    "options:",
    "- \u0000Yes\u0007 \u009b31mnow\u009b0m",
    "affected_files: src/a\u202edesu.ts, \u001b]0;title\u0007src/b.ts",
  ].join("\n");

  const parsed = parseBlockedResponse(response, FIXED_TIME);
  assert.equal(parsed?.question, "Danger What now?");
  assert.deepEqual(parsed?.options, ["Yes now"]);
  assert.deepEqual(parsed?.affectedFiles, ["src/adesu.ts", "src/b.ts"]);
});

test("parseBlockedResponse caps an oversized comma-separated affected_files list", () => {
  const many = Array.from({ length: 200 }, (_, i) => `src/file-${i}.ts`).join(",");
  const parsed = parseBlockedResponse(
    [
      BLOCKED_SENTINEL,
      "reason: other",
      "question: Which files?",
      `affected_files: ${many}`,
    ].join("\n"),
    FIXED_TIME,
  );

  assert.equal(parsed?.affectedFiles?.length, 50);
  assert.equal(parsed?.affectedFiles?.[0], "src/file-0.ts");
  assert.equal(parsed?.affectedFiles?.[49], "src/file-49.ts");
});

// ---------------------------------------------------------------------------
// renderBriefMarkdown
// ---------------------------------------------------------------------------

test("renderBriefMarkdown adds the escalation protocol and shifts Additional Context to 7", () => {
  const withContext = renderBriefMarkdown("Escalation brief", {
    goal: "Do a scoped thing",
    allowedFiles: ["src/types.ts"],
    forbiddenFiles: ["package.json"],
    contract: "Preserve public contracts.",
    acceptanceCriteria: ["Tests pass"],
    verificationCommand: "pnpm test",
    extraContext: "Pre-existing changes must be preserved.",
  });

  assert.ok(withContext.includes("## 6. Escalation & Uncertainty Protocol"));
  assert.ok(withContext.includes(BLOCKED_SENTINEL));
  assert.ok(withContext.includes("## 7. Additional Context"));
  assert.ok(!withContext.includes("## 6. Additional Context"));
  assert.match(withContext, /forbiddenFiles/);
  assert.match(withContext, /ambiguous/i);
  assert.match(withContext, /credential|secret|prerequisite/i);
  assert.match(withContext, /reason: forbidden_file \| ambiguous_requirement/);
  assert.ok(withContext.includes("Pre-existing changes must be preserved."));

  const withoutContext = renderBriefMarkdown("Escalation brief", { goal: "Do a scoped thing" });
  assert.ok(withoutContext.includes("## 6. Escalation & Uncertainty Protocol"));
  assert.ok(!withoutContext.includes("## 7. Additional Context"));
  assert.ok(!withoutContext.includes("**Tier:**"));

  const withTier = renderBriefMarkdown(
    "Tiered brief",
    { goal: "Change public contract" },
    { tier: "large", tierReason: "Alters public config schema\nand runner dispatch" },
  );
  assert.ok(
    withTier.includes(
      "**Tier:** `large` — **Tier Reason:** Alters public config schema and runner dispatch",
    ),
  );
});

// ---------------------------------------------------------------------------
// AgentRunner / TaskStore integration (fake pi binary, no network)
// ---------------------------------------------------------------------------

const FAKE_PI_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);

if (argv.includes("--list-models")) {
  process.stdout.write("PROVIDER  MODEL\\nfake  model-1\\n");
  process.exit(0);
}
if (argv.includes("--version")) {
  process.stdout.write("fake-pi 0.0.0\\n");
  process.exit(0);
}

const isResume = argv.includes("--session");
const dirIdx = argv.indexOf("--session-dir");
if (!isResume && dirIdx >= 0 && argv[dirIdx + 1]) {
  const dir = argv[dirIdx + 1];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "session-sess-blocked.jsonl"), "");
}
if (isResume) {
  // Keep the resumed run observable as "running" long enough for the test to
  // assert that spawnRun cleared the blocked state on start.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
}

const text = isResume
  ? "Resumed after the decision and finished the task."
  : [
      "Work paused before editing a forbidden file.",
      "",
      "AGENT_PILOT_BLOCKED",
      "reason: forbidden_file",
      "question: May I edit package.json to add the dependency?",
      "options:",
      "- Yes, allow package.json",
      "- No, avoid the dependency",
      "affected_files: package.json",
    ].join("\\n");

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "session", id: "sess-blocked" });
emit({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text }],
    usage: { input: 1, output: 2, totalTokens: 3, cost: 0.01 },
  },
});
emit({ type: "agent_settled", aborted: false });
`;

test("AgentRunner persists blocked state and clears it when the task is resumed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-blocked-"));
  const previousPiBin = process.env.PI_BIN;
  try {
    const workdir = path.join(tmpDir, "repo");
    fs.mkdirSync(workdir, { recursive: true });
    // Write-capable dispatches now require a Git repository with at least one
    // commit for mandatory worktree isolation.
    execFileSync("git", ["init", "-b", "main"], { cwd: workdir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: workdir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workdir, stdio: "ignore" });
    fs.writeFileSync(path.join(workdir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workdir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: workdir, stdio: "ignore" });
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakePi = path.join(binDir, "fake-pi");
    fs.writeFileSync(fakePi, FAKE_PI_SOURCE, "utf8");
    fs.chmodSync(fakePi, 0o755);

    process.env.PI_BIN = fakePi;

    const store = new TaskStore(path.join(tmpDir, "data"));
    const runner = new AgentRunner(store);

    const task = await runner.dispatch({
      title: "Blocked integration",
      cwd: workdir,
      engine: "pi",
      model: "fake/model-1",
      tier: "small",
      wait: true,
      waitTimeoutSeconds: 5,
      brief: { goal: "Add the feature" },
    });

    assert.equal(task.status, "blocked");
    assert.equal(task.lastError, undefined);
    assert.ok(task.blocked);
    assert.equal(task.blocked?.reason, "forbidden_file");
    assert.equal(task.blocked?.question, "May I edit package.json to add the dependency?");
    assert.deepEqual(task.blocked?.options, [
      "Yes, allow package.json",
      "No, avoid the dependency",
    ]);
    assert.deepEqual(task.blocked?.affectedFiles, ["package.json"]);

    assert.equal(task.runs.length, 1);
    assert.equal(task.runs[0]?.status, "blocked");
    assert.equal(task.runs[0]?.blocked?.reason, "forbidden_file");
    assert.equal(task.runs[0]?.failureReason, undefined);

    const blockedEvent = store
      .readEvents(task.taskId, 50)
      .find((event) => (event.message ?? "").includes("blocked (needs input)"));
    assert.ok(blockedEvent);
    assert.equal(blockedEvent?.isError, false);
    assert.match(blockedEvent?.message ?? "", /May I edit package\.json/);

    // Resuming in-place clears the blocked payload as soon as the new run starts.
    const resumed = await runner.resume({
      taskId: task.taskId,
      message: "Decision: Yes, allow package.json",
      wait: false,
    });
    assert.equal(resumed.status, "running");
    assert.equal(resumed.blocked, undefined);
    assert.equal(resumed.runs.length, 2);
    assert.equal(resumed.runs[1]?.status, "running");

    const { tasks } = await runner.waitForTasks([task.taskId], 5);
    const settled = tasks[0];
    assert.ok(settled);
    assert.equal(settled.status, "completed");
    assert.equal(settled.blocked, undefined);
    assert.equal(settled.lastError, undefined);
    assert.equal(settled.runs[1]?.status, "completed");
    assert.equal(settled.runs[1]?.blocked, undefined);
  } finally {
    if (previousPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = previousPiBin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
