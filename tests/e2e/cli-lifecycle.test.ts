import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER_ENTRY = path.join(PROJECT_ROOT, "dist", "server.mjs");
const UI_HTML = path.join(PROJECT_ROOT, "dist", "console.html");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "E2E Tester");
  git(repoDir, "config", "user.email", "e2e@example.com");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const ready = true;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "chore: initial commit");
}

function writeFakeCliBins(binDir: string): {
  piBin: string;
  claudeBin: string;
  codexBin: string;
  agyCliBin: string;
  piBlockedBin: string;
} {
  fs.mkdirSync(binDir, { recursive: true });

  // Fake Pi (normal worker: creates src/hello.ts in workdir and exits with stopReason: "stop")
  const piBin = path.join(binDir, "fake-pi.mjs");
  fs.writeFileSync(
    piBin,
    `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.1-e2e");
  process.exit(0);
}
if (args.includes("--list-models")) {
  console.log("provider  model  context  max-out  thinking  images");
  console.log("e2e-pi  pi-default  200K  64K  yes  no");
  process.exit(0);
}

const sdIdx = args.indexOf("--session-dir");
const sessionId = "pi-e2e-" + Math.random().toString(16).slice(2, 8);
if (sdIdx >= 0 && args[sdIdx + 1]) {
  fs.mkdirSync(args[sdIdx + 1], { recursive: true });
  fs.writeFileSync(path.join(args[sdIdx + 1], sessionId + ".jsonl"), "{}\\n", "utf8");
}

fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });
fs.writeFileSync(
  path.join(process.cwd(), "src", "hello.ts"),
  'export function greet(name: string): string {\\n  return "Hello, " + name + "!";\\n}\\n',
  "utf8",
);

console.log(JSON.stringify({ type: "session", id: sessionId }));
console.log(JSON.stringify({
  type: "tool_execution_start",
  toolCallId: "tc-pi-1",
  toolName: "write",
  args: { path: "src/hello.ts" },
}));
console.log(JSON.stringify({
  type: "tool_execution_end",
  toolCallId: "tc-pi-1",
  toolName: "write",
  isError: false,
  result: "wrote src/hello.ts",
}));
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Created src/hello.ts in " + process.cwd() }],
    usage: { input: 100, output: 40, totalTokens: 140, cost: { total: 0.002 } },
  },
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
process.exit(0);
`,
    { encoding: "utf8", mode: 0o755 },
  );

  // Fake Pi (run 1 emits AGENT_PILOT_BLOCKED; run 2 sees --session and writes src/resumed.ts)
  const piBlockedBin = path.join(binDir, "fake-pi-blocked.mjs");
  fs.writeFileSync(
    piBlockedBin,
    `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.1-e2e");
  process.exit(0);
}
if (args.includes("--list-models")) {
  console.log("provider  model  context  max-out  thinking  images");
  console.log("e2e-pi  pi-default  200K  64K  yes  no");
  process.exit(0);
}

const sdIdx = args.indexOf("--session-dir");
const isResume = args.includes("--session");
const sessionId = "pi-blk-" + Math.random().toString(16).slice(2, 8);
if (!isResume && sdIdx >= 0 && args[sdIdx + 1]) {
  fs.mkdirSync(args[sdIdx + 1], { recursive: true });
  fs.writeFileSync(path.join(args[sdIdx + 1], sessionId + ".jsonl"), "{}\\n", "utf8");
}

console.log(JSON.stringify({ type: "session", id: sessionId }));

if (!isResume) {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{
        type: "text",
        text: [
          "Need confirmation before continuing.",
          "",
          "AGENT_PILOT_BLOCKED",
          "reason: ambiguous_requirement",
          "question: Should greet use exclamation or period?",
          "options:",
          "- Exclamation",
          "- Period",
          "affected_files: src/resumed.ts",
        ].join("\\n"),
      }],
      usage: { input: 60, output: 30, totalTokens: 90, cost: { total: 0.001 } },
    },
  }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  process.exit(0);
}

fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });
fs.writeFileSync(
  path.join(process.cwd(), "src", "resumed.ts"),
  'export const punctuation = "!";\\n',
  "utf8",
);
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Resumed and wrote src/resumed.ts" }],
    usage: { input: 70, output: 25, totalTokens: 95, cost: { total: 0.001 } },
  },
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
process.exit(0);
`,
    { encoding: "utf8", mode: 0o755 },
  );

  // Fake Codex (plan_review stage)
  const codexBin = path.join(binDir, "fake-codex.mjs");
  fs.writeFileSync(
    codexBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.1-codex-e2e");
  process.exit(0);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-thread-e2e-1" }));
console.log(JSON.stringify({
  type: "item.completed",
  item: {
    id: "msg-1",
    type: "agent_message",
    text: "Plan Review PASS: scope src/hello.ts is clean and verified.",
  },
}));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: 90, output_tokens: 20, cached_input_tokens: 0 },
}));
process.exit(0);
`,
    { encoding: "utf8", mode: 0o755 },
  );

  // Fake Claude (PMQA stage)
  const claudeBin = path.join(binDir, "fake-claude.mjs");
  fs.writeFileSync(
    claudeBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.1-claude-e2e");
  process.exit(0);
}
console.log(JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "claude-sess-e2e-1",
}));
console.log(JSON.stringify({
  type: "assistant",
  message: {
    content: [
      { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "src/hello.ts" } },
      { type: "text", text: "PMQA PASS: contract and scope verified." },
    ],
  },
}));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  result: "PMQA PASS: contract and scope verified.",
  total_cost_usd: 0.003,
  usage: { input_tokens: 110, output_tokens: 35, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
}));
process.exit(0);
`,
    { encoding: "utf8", mode: 0o755 },
  );

  // Fake agy-cli (verifies --output-format stream-json, --print=..., and --resume)
  const agyCliBin = path.join(binDir, "fake-agy.mjs");
  fs.writeFileSync(
    agyCliBin,
    `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-e2e");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("Fetching available models...");
  console.log("e2e-agy-model\\tE2E Agy Model");
  console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");
  process.exit(0);
}

if (args.includes("-p") || args.includes("--")) {
  console.error("Invalid flags passed to agy-cli: " + JSON.stringify(args));
  process.exit(2);
}
const fmtIdx = args.indexOf("--output-format");
if (fmtIdx < 0 || args[fmtIdx + 1] !== "stream-json") {
  console.error("Missing --output-format stream-json: " + JSON.stringify(args));
  process.exit(2);
}
const lastArg = args[args.length - 1] ?? "";
if (!lastArg.startsWith("--print=")) {
  console.error("Expected --print= as final arg: " + JSON.stringify(args));
  process.exit(2);
}

if (process.env.AGY_CLI_E2E_LOG) {
  fs.appendFileSync(process.env.AGY_CLI_E2E_LOG, JSON.stringify(args) + "\\n", "utf8");
}

const isResume = args.includes("--resume");
const convId = "agy-conv-e2e-1";
const targetRel = isResume ? "src/agy-cli-resumed.ts" : "src/agy-cli-hello.ts";
fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });
fs.writeFileSync(
  path.join(process.cwd(), targetRel),
  isResume ? "export const resumed = true;\\n" : "export const dispatched = true;\\n",
  "utf8",
);

console.log(JSON.stringify({ event: "init", conversation_id: convId, init: { conversation_id: convId } }));
console.log(JSON.stringify({
  event: "step_update",
  conversation_id: convId,
  step_update: {
    step_index: 0,
    step_type: "tool",
    state: "RUNNING",
    tool_name: "write_to_file",
    tool_info: { name: "write_to_file", parameters: { TargetFile: targetRel } },
  },
}));
console.log(JSON.stringify({
  event: "step_update",
  conversation_id: convId,
  step_update: {
    step_index: 0,
    step_type: "tool",
    state: "DONE",
    tool_name: "write_to_file",
    duration_seconds: 0.1,
    tool_info: { name: "write_to_file", output: "wrote " + targetRel },
  },
}));
console.log(JSON.stringify({
  event: "step_update",
  conversation_id: convId,
  step_update: { step_index: 1, step_type: "agent_response", state: "RUNNING", text_delta: "Updated " },
}));
console.log(JSON.stringify({
  event: "step_update",
  conversation_id: convId,
  step_update: {
    step_index: 1,
    step_type: "agent_response",
    state: "DONE",
    text_delta: targetRel,
    usage: { input_tokens: 80, output_tokens: 20 },
  },
}));
console.log(JSON.stringify({
  event: "result",
  conversation_id: convId,
  result: {
    conversation_id: convId,
    status: "SUCCESS",
    response: "Updated " + targetRel,
    usage: { input_tokens: 90, output_tokens: 25, cache_read_tokens: 5, total_tokens: 120 },
  },
}));
process.exit(0);
`,
    { encoding: "utf8", mode: 0o755 },
  );

  return { piBin, claudeBin, codexBin, agyCliBin, piBlockedBin };
}

function parseJsonTool(raw: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const res = raw as { isError?: unknown; content?: unknown; structuredContent?: unknown };
  if (res.isError) {
    throw new Error(`MCP tool returned error: ${JSON.stringify(res.content)}`);
  }
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as Record<string, unknown>;
  }
  const blocks = Array.isArray(res.content) ? res.content : [];
  const firstText = blocks.find(
    (b): b is { type: string; text: string } =>
      Boolean(b) && typeof b === "object" && "text" in b && typeof b.text === "string",
  );
  if (!firstText) {
    throw new Error(`Unexpected MCP tool response: ${JSON.stringify(res)}`);
  }
  return JSON.parse(firstText.text) as Record<string, unknown>;
}

async function connectServer(
  dataDir: string,
  envOverrides: Record<string, string>,
): Promise<Client> {
  assert.equal(fs.existsSync(SERVER_ENTRY), true, "dist/server.mjs must be built before E2E tests");
  assert.equal(fs.existsSync(UI_HTML), true, "dist/console.html must be built before E2E tests");

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, envOverrides);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY, `--data_dir=${dataDir}`, `--ui_html=${UI_HTML}`],
    env,
  });
  const client = new Client({ name: "e2e-cli-lifecycle", version: "1.0.0" }, {});
  await client.connect(transport);
  return client;
}

test("E2E multi-CLI lifecycle: Plan -> Codex Plan Review -> Approve -> Pi Implement -> Diff -> Commit -> Claude PMQA -> Security N/A -> Merge", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-e2e-cli-"));
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  const binDir = path.join(root, "bin");
  initRepo(repoDir);
  const { piBin, claudeBin, codexBin, agyCliBin } = writeFakeCliBins(binDir);

  const client = await connectServer(dataDir, {
    PI_BIN: piBin,
    CLAUDE_BIN: claudeBin,
    CODEX_BIN: codexBin,
    AGY_CLI_BIN: agyCliBin,
  });

  t.after(async () => {
    await client.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Discover engines and configure multi-engine stage routing.
  const enginesRes = parseJsonTool(
    await client.callTool({ name: "pilot_list_engines", arguments: { cwd: repoDir } }),
  );
  const engines = enginesRes.engines as Array<{ engine: string; installed: boolean }>;
  assert.equal(engines.find((e) => e.engine === "pi")?.installed, true);
  assert.equal(engines.find((e) => e.engine === "claude")?.installed, true);
  assert.equal(engines.find((e) => e.engine === "codex")?.installed, true);
  assert.equal(engines.find((e) => e.engine === "agy-cli")?.installed, true);

  parseJsonTool(
    await client.callTool({
      name: "pilot_config_set",
      arguments: {
        plan: {
          engine: "agy",
          agyModel: "pro",
          policy: "auto",
          requirePlanReview: true,
          requireApproval: true,
          reviewEngine: "codex",
          reviewModel: "o3",
        },
        tiers: {
          large: { engine: "pi", model: "e2e-pi/pi-default", thinking: "low" },
        },
        review: {
          pmqa: { engine: "claude", model: "sonnet", policy: "required" },
          security: { engine: "agy", policy: "auto" },
        },
      },
    }),
  );

  // 2. Stage 0a: Open planning card and record Plan v1.
  const openedPlan = parseJsonTool(
    await client.callTool({
      name: "pilot_plan",
      arguments: {
        cwd: repoDir,
        title: "Add greet helper",
        goal: "Add greet(name) in src/hello.ts",
        model: "pro",
      },
    }),
  );
  const taskId = (openedPlan.task as { taskId: string }).taskId;

  parseJsonTool(
    await client.callTool({
      name: "pilot_record_plan",
      arguments: {
        taskId,
        cwd: repoDir,
        summary: "Implement pure greet helper in src/hello.ts",
        recommendedTier: "large",
        tierReason: "Exercise full Stage 0 -> Pi -> Claude -> Merge E2E pipeline",
        goal: "Add greet(name) in src/hello.ts",
        taskKind: "feature",
        steps: [{ title: "Add hello.ts", description: "Create greeting helper", files: ["src/hello.ts"] }],
        allowedFiles: ["src/hello.ts"],
        forbiddenFiles: ["README.md"],
        contract: "Export greet(name: string): string",
        acceptanceCriteria: ["src/hello.ts exports greet(name)"],
      },
    }),
  );

  // 3. Stage 0b: Run Codex Plan Review subprocess and record PASS.
  const planReviewStage = parseJsonTool(
    await client.callTool({
      name: "pilot_run_stage",
      arguments: {
        taskId,
        cwd: repoDir,
        stage: "plan_review",
        prompt: "Review Plan v1 for Add greet helper",
        wait: true,
      },
    }),
  );
  const planReviewRun = planReviewStage.run as { status: string; engine: string; runNumber: number };
  assert.equal(planReviewRun.engine, "codex");
  assert.equal(planReviewRun.status, "completed");

  parseJsonTool(
    await client.callTool({
      name: "pilot_record_plan_review",
      arguments: {
        taskId,
        cwd: repoDir,
        verdict: "PASS",
        summary: "Plan v1 scope and contract verified by Codex.",
        reviewerEngine: "codex",
        reviewerModel: "o3",
        runNumber: planReviewRun.runNumber,
      },
    }),
  );

  // 4. Stage 0c: Approve plan and promote task onto isolated Pi worktree.
  parseJsonTool(
    await client.callTool({
      name: "pilot_approve_plan",
      arguments: { taskId, cwd: repoDir, decision: "approve", note: "Approved in E2E" },
    }),
  );

  const dispatched = parseJsonTool(
    await client.callTool({
      name: "pilot_dispatch",
      arguments: { taskId, cwd: repoDir, wait: false },
    }),
  );
  const workdir = dispatched.workdir as string;
  assert.ok(fs.existsSync(workdir));

  const waited = parseJsonTool(
    await client.callTool({
      name: "pilot_wait",
      arguments: { cwd: repoDir, taskIds: [taskId], timeoutSeconds: 15 },
    }),
  );
  const waitedTask = (waited.tasks as Array<{ status: string; branch: string }>)[0];
  assert.equal(waitedTask?.status, "completed");

  // 5. Diff -> Commit -> Claude PMQA -> Security N/A -> Merge + Cleanup.
  const preCommitDiff = parseJsonTool(
    await client.callTool({ name: "pilot_diff", arguments: { taskId, cwd: repoDir, includePatch: true } }),
  ) as {
    files: Array<{ path: string; status: string }>;
    forbiddenViolations: string[];
  };
  assert.deepEqual(preCommitDiff.forbiddenViolations, []);
  assert.equal(preCommitDiff.files.some((f) => f.path === "src/hello.ts" && f.status === "untracked"), true);

  const committed = parseJsonTool(
    await client.callTool({
      name: "pilot_commit",
      arguments: { taskId, cwd: repoDir, message: "feat: add greet helper" },
    }),
  );
  const commitSha = committed.commitSha as string;
  assert.ok(commitSha);

  const postCommitDiff = parseJsonTool(
    await client.callTool({ name: "pilot_diff", arguments: { taskId, cwd: repoDir, includePatch: true } }),
  ) as {
    files: Array<{ path: string }>;
    patch?: string;
  };
  assert.equal(postCommitDiff.files.some((f) => f.path === "src/hello.ts"), true);
  assert.match(postCommitDiff.patch ?? "", /Hello, /);

  const pmqaStage = parseJsonTool(
    await client.callTool({
      name: "pilot_run_stage",
      arguments: {
        taskId,
        cwd: repoDir,
        stage: "pmqa",
        prompt: "Audit diff for Add greet helper",
        wait: true,
      },
    }),
  );
  const pmqaRun = pmqaStage.run as { engine: string; status: string; runNumber: number };
  assert.equal(pmqaRun.engine, "claude");
  assert.equal(pmqaRun.status, "completed");

  const pmqaRecorded = parseJsonTool(
    await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId,
        cwd: repoDir,
        verdict: "PASS",
        summary: "PMQA PASS verified against src/hello.ts",
        securitySurface: false,
        reviewerEngine: "claude",
        reviewerModel: "sonnet",
        runNumber: pmqaRun.runNumber,
      },
    }),
  );
  assert.equal((pmqaRecorded.reviewGate as { pmqa: { closed: boolean } }).pmqa.closed, true);

  const secRecorded = parseJsonTool(
    await client.callTool({
      name: "pilot_record_security",
      arguments: {
        taskId,
        cwd: repoDir,
        verdict: "N/A",
        summary: "Pure greeting formatter without untrusted input or boundaries.",
      },
    }),
  );
  assert.equal((secRecorded.reviewGate as { closed: boolean }).closed, true);

  const merged = parseJsonTool(
    await client.callTool({
      name: "pilot_merge",
      arguments: {
        taskId,
        cwd: repoDir,
        strategy: "merge",
        commitMessage: "Merge feat: add greet helper",
        cleanup: true,
      },
    }),
  );
  assert.equal(merged.removedWorktree, true);
  assert.equal(merged.deletedBranch, true);
  assert.equal(fs.existsSync(workdir), false);
  assert.equal(fs.existsSync(path.join(repoDir, "src", "hello.ts")), true);
  assert.equal(git(repoDir, "branch", "--list", `agent-pilot/${taskId}`), "");
});

test("E2E CLI blocked escalation & resume recovery over MCP stdio", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-e2e-blk-"));
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  const binDir = path.join(root, "bin");
  initRepo(repoDir);
  const { piBlockedBin } = writeFakeCliBins(binDir);

  const client = await connectServer(dataDir, { PI_BIN: piBlockedBin });

  t.after(async () => {
    await client.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dispatched = parseJsonTool(
    await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        cwd: repoDir,
        title: "Blocked recovery check",
        engine: "pi",
        tier: "small",
        tierReason: "Scoped single-file punctuation helper",
        model: "e2e-pi/pi-default",
        goal: "Write src/resumed.ts",
        allowedFiles: ["src/resumed.ts"],
        forbiddenFiles: ["README.md"],
        wait: true,
      },
    }),
  );

  const blockedTask = dispatched.task as {
    taskId: string;
    status: string;
    blocked?: { question: string; options: string[] };
  };
  assert.equal(blockedTask.status, "blocked");
  assert.equal(blockedTask.blocked?.question, "Should greet use exclamation or period?");
  assert.deepEqual(blockedTask.blocked?.options, ["Exclamation", "Period"]);

  const resumed = parseJsonTool(
    await client.callTool({
      name: "pilot_resume",
      arguments: {
        taskId: blockedTask.taskId,
        cwd: repoDir,
        message: "Use Exclamation.",
        wait: true,
      },
    }),
  );
  assert.equal((resumed.task as { status: string }).status, "completed");

  const committed = parseJsonTool(
    await client.callTool({
      name: "pilot_commit",
      arguments: {
        taskId: blockedTask.taskId,
        cwd: repoDir,
        message: "feat: write resumed.ts",
      },
    }),
  );
  assert.ok(committed.commitSha);
});

test("E2E agy-cli dispatch and resume lifecycle over MCP stdio", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-e2e-agycli-"));
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  const binDir = path.join(root, "bin");
  const logPath = path.join(root, "agy-cli-invocations.jsonl");
  initRepo(repoDir);
  const { agyCliBin } = writeFakeCliBins(binDir);

  const client = await connectServer(dataDir, {
    AGY_CLI_BIN: agyCliBin,
    AGY_CLI_E2E_LOG: logPath,
  });

  t.after(async () => {
    await client.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const enginesRes = parseJsonTool(
    await client.callTool({ name: "pilot_list_engines", arguments: { cwd: repoDir } }),
  );
  const agyCliInfo = (
    enginesRes.engines as Array<{
      engine: string;
      installed: boolean;
      supportsModelDiscovery: boolean;
      models: Array<{ id: string }>;
    }>
  ).find((e) => e.engine === "agy-cli");
  assert.equal(agyCliInfo?.installed, true);
  assert.equal(agyCliInfo?.supportsModelDiscovery, true);
  assert.ok(agyCliInfo?.models.some((m) => m.id === "e2e-agy-model"));

  const dispatched = parseJsonTool(
    await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        cwd: repoDir,
        title: "Agy CLI dispatch check",
        engine: "agy-cli",
        tier: "small",
        tierReason: "Single-file check for agy-cli adapter",
        model: "e2e-agy-model",
        thinking: "high",
        goal: "Write src/agy-cli-hello.ts",
        allowedFiles: ["src/agy-cli-hello.ts", "src/agy-cli-resumed.ts"],
        forbiddenFiles: ["README.md"],
        wait: true,
      },
    }),
  );

  const dispatchedTask = dispatched.task as {
    taskId: string;
    status: string;
    engine: string;
  };
  const dispatchRun = dispatched.lastRun as {
    sessionId?: string;
    finalResponse?: string;
    usage?: { totalTokens?: number };
  };
  const workdir = dispatched.workdir as string;
  assert.equal(dispatchedTask.status, "completed");
  assert.equal(dispatchedTask.engine, "agy-cli");
  assert.equal(dispatchRun.sessionId, "agy-conv-e2e-1");
  assert.equal(dispatchRun.finalResponse, "Updated src/agy-cli-hello.ts");
  assert.equal(dispatchRun.usage?.totalTokens, 120);
  assert.equal(fs.existsSync(path.join(workdir, "src", "agy-cli-hello.ts")), true);

  const resumed = parseJsonTool(
    await client.callTool({
      name: "pilot_resume",
      arguments: {
        taskId: dispatchedTask.taskId,
        cwd: repoDir,
        message: "-dash-followup",
        wait: true,
      },
    }),
  );
  const resumedTask = resumed.task as { status: string; runCount: number };
  assert.equal(resumedTask.status, "completed");
  assert.equal(resumedTask.runCount, 2);
  assert.equal(fs.existsSync(path.join(workdir, "src", "agy-cli-resumed.ts")), true);

  const invocations = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[]);
  assert.equal(invocations.length, 2);

  const dispatchArgv = invocations[0]!;
  assert.ok(!dispatchArgv.includes("-p"));
  assert.ok(!dispatchArgv.includes("--"));
  assert.equal(dispatchArgv[dispatchArgv.indexOf("--output-format") + 1], "stream-json");
  assert.equal(dispatchArgv[dispatchArgv.indexOf("--model") + 1], "e2e-agy-model");
  assert.equal(dispatchArgv[dispatchArgv.indexOf("--effort") + 1], "high");
  assert.ok(dispatchArgv.includes("--dangerously-skip-permissions"));
  assert.ok(dispatchArgv.includes("--disable-slash-commands"));
  assert.ok(dispatchArgv[dispatchArgv.length - 1]?.startsWith("--print="));

  const resumeArgv = invocations[1]!;
  assert.equal(resumeArgv[resumeArgv.indexOf("--resume") + 1], "agy-conv-e2e-1");
  assert.equal(resumeArgv[resumeArgv.length - 1], "--print=-dash-followup");
});
