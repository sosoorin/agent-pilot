import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ClaudeAdapter, ClaudeJsonStreamParser, discoverClaudeLocalModels } from "../src/adapters/claude.js";
import {
  CodexAdapter,
  CodexJsonStreamParser,
  discoverCodexLocalModels,
} from "../src/adapters/codex.js";
import {
  evaluatePiRunOutcome,
  parsePiListModels,
  PiAdapter,
  PiJsonStreamParser,
  resolvePiBinary,
} from "../src/adapters/pi.js";
import { getCliAdapter, listAllEngines } from "../src/adapters/registry.js";
import type { BuildDispatchContext, BuildResumeContext } from "../src/adapters/types.js";

function dispatchCtx(overrides: Partial<BuildDispatchContext> = {}): BuildDispatchContext {
  return {
    prompt: "Fix the failing test",
    workdir: "/tmp/project",
    tools: "read,write,edit,bash",
    toolProfile: "code",
    model: "provider/model",
    sessionDir: "/tmp/sessions",
    isolateContext: true,
    keepProjectContext: false,
    ...overrides,
  };
}

function resumeCtx(overrides: Partial<BuildResumeContext> = {}): BuildResumeContext {
  return {
    prompt: "Address review findings",
    workdir: "/tmp/project",
    tools: "read,write,edit,bash",
    toolProfile: "code",
    sessionId: "sess-42",
    model: "provider/model",
    isolateContext: true,
    keepProjectContext: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------

test("PiJsonStreamParser tracks session, tools, usage, and completed assistant turn", () => {
  const parser = new PiJsonStreamParser();

  assert.equal(parser.feedLine("not-json noise"), null);

  const sessionEv = parser.feedLine(JSON.stringify({ type: "session", id: "sess-123" }));
  assert.equal(sessionEv?.kind, "session");

  const startEv = parser.feedLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "read",
      args: { path: "src/index.ts", offset: 1, limit: 20 },
    }),
  );
  assert.equal(startEv?.kind, "tool_start");
  assert.equal(startEv?.argsSummary, "src/index.ts (1:20)");

  const endEv = parser.feedLine(
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "read",
      durationMs: 14,
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    }),
  );
  assert.equal(endEv?.kind, "tool_end");
  assert.equal(endEv?.durationMs, 14);
  assert.equal(endEv?.resultPreview, "ok");

  parser.feedLine(
    JSON.stringify({
      type: "message_update",
      usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.002 } },
      assistantMessageEvent: { type: "text_delta" },
    }),
  );

  const msgEv = parser.feedLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "All tests pass." }],
      },
    }),
  );
  assert.equal(msgEv?.kind, "assistant");

  assert.equal(parser.feedLine(JSON.stringify({ type: "agent_settled", aborted: false })), null);

  const summary = parser.getSummary();
  assert.equal(summary.sessionId, "sess-123");
  assert.equal(summary.toolCallCount, 1);
  assert.equal(summary.toolErrorCount, 0);
  assert.equal(summary.usage.totalTokens, 150);
  assert.equal(summary.usage.costTotal, 0.002);
  assert.equal(summary.lastStopReason, "stop");
  assert.equal(summary.finalResponse, "All tests pass.");

  const outcome = evaluatePiRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "completed");
});

test("evaluatePiRunOutcome catches exitCode=0 when the assistant stopped with error or aborted", () => {
  const parser = new PiJsonStreamParser();
  parser.feedLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "403 not allowed by policy",
        content: [],
      },
    }),
  );
  parser.feedLine(JSON.stringify({ type: "agent_settled", aborted: true }));

  const outcome = evaluatePiRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary: parser.getSummary(),
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /403 not allowed by policy/);
});

test("evaluatePiRunOutcome handles manual stop, timeout, exit code, and length truncation", () => {
  const parser = new PiJsonStreamParser();
  parser.feedLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "length",
        content: [{ type: "text", text: "truncated" }],
      },
    }),
  );
  const summary = parser.getSummary();

  const lenOutcome = evaluatePiRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(lenOutcome.status, "failed");
  assert.match(lenOutcome.reason ?? "", /length/);

  const stopOutcome = evaluatePiRunOutcome({
    exitCode: null,
    signal: "SIGTERM",
    manuallyStopped: true,
    timedOut: false,
    summary,
  });
  assert.equal(stopOutcome.status, "stopped");

  const timeoutOutcome = evaluatePiRunOutcome({
    exitCode: null,
    signal: "SIGTERM",
    manuallyStopped: false,
    timedOut: true,
    summary,
  });
  assert.equal(timeoutOutcome.status, "failed");
  assert.match(timeoutOutcome.reason ?? "", /maxRuntimeSeconds/);

  const exitOutcome = evaluatePiRunOutcome({
    exitCode: 2,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(exitOutcome.status, "failed");
  assert.match(exitOutcome.reason ?? "", /exited with code 2/);
});

test("PiAdapter builds dispatch argv with read-only tools, thinking, and context isolation", () => {
  const spec = new PiAdapter().buildDispatchCommand(
    dispatchCtx({
      toolProfile: "read_only",
      thinking: "medium",
      model: "anthropic/claude-sonnet",
      sessionDir: "/tmp/task/sessions",
    }),
  );

  assert.deepEqual(spec.argv, [
    "-p",
    "--mode",
    "json",
    "--model",
    "anthropic/claude-sonnet",
    "--tools",
    "read,grep,find,ls",
    "--session-dir",
    "/tmp/task/sessions",
    "--thinking",
    "medium",
    "--no-extensions",
    "--no-mcp",
    "--no-context-files",
    "--",
    "Fix the failing test",
  ]);
  assert.notEqual(spec.env?.PI_KANDER_RULES, "0");
});

test("PiAdapter keeps project context and never disables Kander rules when requested", () => {
  const spec = new PiAdapter().buildDispatchCommand(
    dispatchCtx({ keepProjectContext: true }),
  );
  assert.ok(spec.argv.includes("--no-extensions"));
  assert.ok(!spec.argv.includes("--no-context-files"));
  assert.equal(spec.env?.PI_KANDER_RULES, "0");

  const nonIsolated = new PiAdapter().buildDispatchCommand(
    dispatchCtx({ isolateContext: false }),
  );
  assert.ok(!nonIsolated.argv.includes("--no-extensions"));
  assert.equal(nonIsolated.env?.PI_KANDER_RULES, "0");
});

test("PiAdapter builds resume argv with --session and session dir", () => {
  const spec = new PiAdapter().buildResumeCommand(
    resumeCtx({
      sessionFile: "/tmp/task/sessions/sess-42.jsonl",
      sessionId: "sess-42",
      thinking: "high",
    }),
  );

  assert.ok(spec.argv.includes("--session"));
  assert.equal(spec.argv[spec.argv.indexOf("--session") + 1], "/tmp/task/sessions/sess-42.jsonl");
  assert.ok(spec.argv.includes("--session-dir"));
  assert.equal(spec.argv[spec.argv.indexOf("--session-dir") + 1], "/tmp/task/sessions");
  assert.equal(spec.argv[spec.argv.indexOf("--thinking") + 1], "high");
  assert.equal(spec.argv[spec.argv.length - 2], "--");
  assert.equal(spec.argv[spec.argv.length - 1], "Address review findings");
});

test("PiAdapter resume uses sessionDir when only a session id is available", () => {
  const spec = new PiAdapter().buildResumeCommand(
    resumeCtx({ sessionId: "sess-77", sessionDir: "/tmp/task/sessions" }),
  );
  assert.equal(spec.argv[spec.argv.indexOf("--session-dir") + 1], "/tmp/task/sessions");
  assert.equal(spec.argv[spec.argv.indexOf("--session") + 1], "sess-77");
});

test("parsePiListModels parses the pi --list-models table", () => {
  const raw = [
    "provider       model                  context  max-out  thinking  images",
    "-------------  ---------------------  -------  -------  --------  ------",
    "anthropic      claude-sonnet-4        200K     64K      yes       yes",
    "openai         gpt-5                  400K     128K     yes       yes",
  ].join("\n");

  const models = parsePiListModels(raw);
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, "anthropic/claude-sonnet-4");
  assert.equal(models[0]?.label, "claude-sonnet-4");
  assert.equal(models[0]?.provider, "anthropic");
  assert.equal(models[0]?.context, "200K");
  assert.equal(models[0]?.maxOut, "64K");
  assert.equal(models[1]?.id, "openai/gpt-5");
});

test("resolvePiBinary honors PI_BIN when the file exists", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-pibin-"));
  const prev = process.env.PI_BIN;
  try {
    const fake = path.join(dir, "pi");
    fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PI_BIN = fake;
    assert.equal(resolvePiBinary(), fake);
  } finally {
    if (prev === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

function feedAll(parser: { feedLine: (line: string) => unknown }, events: unknown[]): unknown[] {
  return events.map((e) => parser.feedLine(JSON.stringify(e)));
}

test("ClaudeJsonStreamParser tracks init, tool calls, usage, cost, and success result", () => {
  const parser = new ClaudeJsonStreamParser();

  const entries = feedAll(parser, [
    { type: "system", subtype: "init", session_id: "claude-sess-1", model: "sonnet" },
    {
      type: "assistant",
      session_id: "claude-sess-1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Let me inspect the repo." },
          { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/index.ts" } },
        ],
        usage: { input_tokens: 120, output_tokens: 30 },
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "file contents", is_error: false },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "All good.",
      session_id: "claude-sess-1",
      total_cost_usd: 0.0123,
      usage: {
        input_tokens: 200,
        output_tokens: 80,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 10,
      },
    },
  ]);

  const [initEv, toolEv, resultEv, finalEv] = entries as Array<{ kind?: string } | null>;
  assert.equal(initEv?.kind, "session");
  assert.equal(toolEv?.kind, "tool_start");
  assert.equal(resultEv?.kind, "tool_end");
  assert.equal(finalEv, null);

  const summary = parser.getSummary();
  assert.equal(summary.sessionId, "claude-sess-1");
  assert.equal(summary.toolCallCount, 1);
  assert.equal(summary.toolErrorCount, 0);
  assert.equal(summary.finalResponse, "All good.");
  assert.equal(summary.lastStopReason, "stop");
  assert.equal(summary.isError, false);
  assert.equal(summary.errorSubtype, "success");
  assert.equal(summary.usage.input, 200);
  assert.equal(summary.usage.output, 80);
  assert.equal(summary.usage.cacheRead, 50);
  assert.equal(summary.usage.cacheWrite, 10);
  assert.equal(summary.usage.totalTokens, 340);
  assert.equal(summary.usage.costTotal, 0.0123);

  const outcome = new ClaudeAdapter().evaluateOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "completed");
});

test("ClaudeJsonStreamParser marks tool errors and failed result subtypes", () => {
  const parser = new ClaudeJsonStreamParser();
  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } }],
      },
    }),
  );
  const toolEnd = parser.feedLine(
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_9", content: "permission denied", is_error: true },
        ],
      },
    }),
  );
  assert.equal(toolEnd?.isError, true);

  const resultEv = parser.feedLine(
    JSON.stringify({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      result: "Hit max turns",
      session_id: "claude-sess-2",
    }),
  );
  assert.equal(resultEv?.kind, "system");
  assert.equal(resultEv?.isError, true);

  const summary = parser.getSummary();
  assert.equal(summary.toolErrorCount, 1);
  assert.equal(summary.isError, true);
  assert.equal(summary.errorSubtype, "error_max_turns");

  const outcome = new ClaudeAdapter().evaluateOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /Hit max turns/);
});

test("ClaudeAdapter builds read-only dispatch argv without ever passing --bare", () => {
  const spec = new ClaudeAdapter().buildDispatchCommand(
    dispatchCtx({ toolProfile: "read_only", model: "sonnet", thinking: "minimal" }),
  );

  const argv = spec.argv;
  assert.equal(argv[0], "-p");
  assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
  assert.ok(argv.includes("--verbose"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(argv[argv.indexOf("--model") + 1], "sonnet");
  assert.equal(argv[argv.indexOf("--effort") + 1], "low");
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "plan");
  assert.equal(argv[argv.indexOf("--permission-prompts") + 1], "none");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--disable-slash-commands"));
  assert.ok(!argv.includes("--bare"));
  assert.equal(argv[argv.length - 2], "--");
  assert.equal(argv[argv.length - 1], "Fix the failing test");
});

test("ClaudeAdapter code profile uses bypassPermissions, model default omitted, and omits --bare", () => {
  const spec = new ClaudeAdapter().buildDispatchCommand(
    dispatchCtx({ toolProfile: "code", model: "default", thinking: "off" }),
  );
  assert.equal(spec.argv[spec.argv.indexOf("--tools") + 1], "default");
  assert.equal(spec.argv[spec.argv.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.ok(!spec.argv.includes("--model"));
  assert.ok(!spec.argv.includes("--effort"));
  assert.ok(!spec.argv.includes("--bare"));
  assert.ok(spec.argv.includes("--verbose"));

  const custom = new ClaudeAdapter().buildDispatchCommand(
    dispatchCtx({ toolProfile: "custom", tools: "Read,Write" }),
  );
  assert.equal(custom.argv[custom.argv.indexOf("--tools") + 1], "Read,Write");
});

test("ClaudeAdapter maps max effort, skips isolation flags when not isolated, and builds resume argv", () => {
  const spec = new ClaudeAdapter().buildDispatchCommand(
    dispatchCtx({ model: "opus", thinking: "max", isolateContext: false }),
  );
  assert.equal(spec.argv[spec.argv.indexOf("--effort") + 1], "max");
  assert.ok(!spec.argv.includes("--strict-mcp-config"));
  assert.ok(!spec.argv.includes("--disable-slash-commands"));

  const resume = new ClaudeAdapter().buildResumeCommand(
    resumeCtx({ sessionId: "claude-sess-9", model: "haiku", thinking: "high" }),
  );
  assert.ok(resume.argv.includes("--verbose"));
  assert.equal(resume.argv[resume.argv.indexOf("--resume") + 1], "claude-sess-9");
  assert.equal(resume.argv[resume.argv.indexOf("--model") + 1], "haiku");
  assert.equal(resume.argv[resume.argv.indexOf("--effort") + 1], "high");
  assert.ok(!resume.argv.includes("--bare"));
  assert.equal(resume.argv[resume.argv.length - 1], "Address review findings");
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

test("CodexJsonStreamParser tracks threads, tool items, assistant message, and turn usage", () => {
  const parser = new CodexJsonStreamParser();

  const entries = feedAll(parser, [
    { type: "thread.started", thread_id: "codex-thread-1" },
    { type: "turn.started" },
    {
      type: "item.started",
      item: { id: "item_0", type: "command_execution", command: "npm test" },
    },
    {
      type: "item.completed",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "npm test",
        exit_code: 0,
        status: "completed",
        aggregated_output: "2 passing",
      },
    },
    {
      type: "item.completed",
      item: { id: "item_1", type: "agent_message", text: "Build is green." },
    },
    {
      type: "turn.completed",
      usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 },
    },
  ]);

  const [threadEv, , startEv, endEv, msgEv, turnEv] = entries as Array<{ kind?: string } | null>;
  assert.equal(threadEv?.kind, "session");
  assert.equal(startEv?.kind, "tool_start");
  assert.equal(endEv?.kind, "tool_end");
  assert.equal(msgEv?.kind, "assistant");
  assert.equal(turnEv, null);

  const summary = parser.getSummary();
  assert.equal(summary.sessionId, "codex-thread-1");
  assert.equal(summary.toolCallCount, 1);
  assert.equal(summary.toolErrorCount, 0);
  assert.equal(summary.finalResponse, "Build is green.");
  assert.equal(summary.lastStopReason, "stop");
  assert.equal(summary.usage.input, 1000);
  assert.equal(summary.usage.output, 100);
  assert.equal(summary.usage.cacheRead, 200);
  assert.equal(summary.usage.totalTokens, 1300);

  const outcome = new CodexAdapter().evaluateOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "completed");
});

test("CodexJsonStreamParser reports failed turns and failed commands", () => {
  const parser = new CodexJsonStreamParser();
  parser.feedLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "item_0", type: "command_execution", command: "npm test" },
    }),
  );
  const endEv = parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "npm test",
        exit_code: 1,
        status: "failed",
      },
    }),
  );
  assert.equal(endEv?.isError, true);

  const errEv = parser.feedLine(
    JSON.stringify({ type: "turn.failed", error: { message: "model overloaded" } }),
  );
  assert.equal(errEv?.isError, true);

  const summary = parser.getSummary();
  assert.equal(summary.toolErrorCount, 1);
  assert.equal(summary.lastStopReason, "error");
  assert.equal(summary.lastErrorMessage, "model overloaded");

  const outcome = new CodexAdapter().evaluateOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /model overloaded/);
});

test("CodexJsonStreamParser handles mcp_tool_call, file_change, web_search, and error events", () => {
  const parser = new CodexJsonStreamParser();
  const mcpStart = parser.feedLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "i1", type: "mcp_tool_call", tool: "search_docs", arguments: { q: "x" } },
    }),
  );
  const fileEnd = parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "i2", type: "file_change", path: "src/a.ts", status: "completed" },
    }),
  );
  const searchStart = parser.feedLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "i3", type: "web_search", query: "node test runner" },
    }),
  );
  const errEv = parser.feedLine(JSON.stringify({ type: "error", message: "boom" }));

  assert.equal(mcpStart?.kind, "tool_start");
  assert.equal(mcpStart?.toolName, "search_docs");
  assert.equal(fileEnd?.kind, "tool_end");
  assert.equal(fileEnd?.toolName, "file_change");
  assert.equal(searchStart?.kind, "tool_start");
  assert.equal(searchStart?.toolName, "web_search");
  assert.equal(errEv?.kind, "system");
  assert.equal(errEv?.isError, true);

  const summary = parser.getSummary();
  assert.equal(summary.toolCallCount, 2);
  assert.equal(summary.lastStopReason, "error");
});

test("CodexAdapter builds dispatch argv with sandbox profile, reasoning effort, and -- prompt separator", () => {
  const readOnly = new CodexAdapter().buildDispatchCommand(
    dispatchCtx({ toolProfile: "read_only", model: "o3", thinking: "minimal" }),
  );
  assert.deepEqual(readOnly.argv, [
    "exec",
    "--json",
    "--sandbox",
    "read-only",
    "--model",
    "o3",
    "-c",
    'model_reasoning_effort="low"',
    "--",
    "Fix the failing test",
  ]);

  const code = new CodexAdapter().buildDispatchCommand(
    dispatchCtx({ toolProfile: "code", model: "gpt-5-codex", thinking: "max" }),
  );
  assert.equal(code.argv[code.argv.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(code.argv[code.argv.indexOf("-c") + 1], 'model_reasoning_effort="xhigh"');
  assert.equal(code.argv[code.argv.length - 2], "--");
  assert.equal(code.argv[code.argv.length - 1], "Fix the failing test");

  const flagPrompt = new CodexAdapter().buildDispatchCommand(
    dispatchCtx({ prompt: "--dangerously-bypass-approvals-and-sandbox" }),
  );
  assert.equal(flagPrompt.argv[flagPrompt.argv.length - 2], "--");
  assert.equal(
    flagPrompt.argv[flagPrompt.argv.length - 1],
    "--dangerously-bypass-approvals-and-sandbox",
  );

  const noModel = new CodexAdapter().buildDispatchCommand(
    dispatchCtx({ model: "default", thinking: "off" }),
  );
  assert.ok(!noModel.argv.includes("--model"));
  assert.ok(!noModel.argv.includes("-c"));
});

test("CodexAdapter builds resume argv with -- prompt separator", () => {
  const spec = new CodexAdapter().buildResumeCommand(
    resumeCtx({ sessionId: "codex-thread-9", model: "o4-mini" }),
  );
  assert.deepEqual(spec.argv, [
    "exec",
    "resume",
    "codex-thread-9",
    "--json",
    "--model",
    "o4-mini",
    "--",
    "Address review findings",
  ]);

  const flagPrompt = new CodexAdapter().buildResumeCommand(
    resumeCtx({
      sessionId: "codex-thread-9",
      prompt: "--dangerously-bypass-approvals-and-sandbox",
    }),
  );
  assert.equal(flagPrompt.argv[flagPrompt.argv.length - 2], "--");
  assert.equal(
    flagPrompt.argv[flagPrompt.argv.length - 1],
    "--dangerously-bypass-approvals-and-sandbox",
  );
});

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

test("registry exposes pi, claude, codex adapters plus the agy host engine", () => {
  assert.equal(getCliAdapter("pi").engine, "pi");
  assert.equal(getCliAdapter("claude").engine, "claude");
  assert.equal(getCliAdapter("codex").engine, "codex");

  const engines = listAllEngines();
  assert.deepEqual(
    engines.map((e) => e.engine),
    ["pi", "claude", "codex", "agy"],
  );

  const agy = engines.find((e) => e.engine === "agy");
  assert.ok(agy);
  assert.equal(agy.kind, "host");
  assert.equal(agy.installed, true);
  assert.equal(agy.supportsThinking, false);
  assert.equal(agy.supportsModelDiscovery, false);
  assert.deepEqual(
    agy.models.map((m) => m.id),
    ["auto", "inherit", "pro", "flash", "flash_lite"],
  );

  const claude = engines.find((e) => e.engine === "claude");
  assert.ok(claude);
  assert.equal(claude.kind, "cli");
  assert.equal(claude.supportsThinking, true);
  assert.equal(typeof claude.supportsModelDiscovery, "boolean");
  const claudeIds = claude.models.map((m) => m.id);
  for (const alias of ["sonnet", "opus", "haiku", "fable", "best"]) {
    assert.ok(claudeIds.includes(alias), `claude models should include ${alias}`);
  }

  const codex = engines.find((e) => e.engine === "codex");
  assert.ok(codex);
  assert.equal(codex.kind, "cli");
  assert.equal(typeof codex.installed, "boolean");
  if (!codex.installed) assert.ok(codex.error);
  const codexIds = codex.models.map((m) => m.id);
  for (const preset of ["gpt-5-codex", "o3", "o4-mini", "gpt-4.1"]) {
    assert.ok(codexIds.includes(preset), `codex models should include ${preset}`);
  }
});

// ---------------------------------------------------------------------------
// Claude local config model discovery
// ---------------------------------------------------------------------------

interface TempFixture {
  root: string;
  home: string;
  cwd: string;
}

function makeTempFixture(t: { after: (fn: () => void) => void }): TempFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-adapters-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home, cwd };
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function writeText(filePath: string, value: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, value, "utf8");
}

test("discoverClaudeLocalModels reads model, availableModels and allowlisted env keys", (t) => {
  const fx = makeTempFixture(t);
  writeJson(path.join(fx.cwd, ".claude", "settings.local.json"), {
    model: "claude-local-model",
    availableModels: ["claude-extra-a", "claude-extra-b"],
    env: {
      ANTHROPIC_MODEL: "env-main-model",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "env-sonnet-model",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "env-opus-model",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "env-haiku-model",
      ANTHROPIC_SMALL_FAST_MODEL: "env-small-fast-model",
    },
  });

  const models = discoverClaudeLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  const ids = models.map((m) => m.id);
  assert.deepEqual(ids, [
    "claude-local-model",
    "claude-extra-a",
    "claude-extra-b",
    "env-main-model",
    "env-sonnet-model",
    "env-opus-model",
    "env-haiku-model",
    "env-small-fast-model",
  ]);
  for (const model of models) {
    assert.equal(model.provider, "local-config");
    assert.equal(model.label, `${model.id} (settings.local.json)`);
  }
});

test("discoverClaudeLocalModels honors precedence and dedupes by trimmed id", (t) => {
  const fx = makeTempFixture(t);
  writeJson(path.join(fx.cwd, ".claude", "settings.local.json"), {
    model: "  shared-model  ",
    availableModels: ["local-only"],
  });
  writeJson(path.join(fx.cwd, ".claude", "settings.json"), {
    model: "shared-model",
    availableModels: ["project-only", "  shared-model "],
  });
  writeJson(path.join(fx.home, ".claude", "settings.json"), {
    model: "shared-model",
    availableModels: ["global-only"],
    env: { ANTHROPIC_MODEL: "global-env-model" },
  });

  const models = discoverClaudeLocalModels({
    homeDir: fx.home,
    cwd: fx.cwd,
    env: { ANTHROPIC_MODEL: "process-env-model", ANTHROPIC_SMALL_FAST_MODEL: "shared-model" },
  });

  assert.deepEqual(
    models.map((m) => m.id),
    ["shared-model", "local-only", "project-only", "global-only", "global-env-model", "process-env-model"],
  );
  // First (highest precedence) occurrence wins for both id and label.
  assert.equal(models[0]?.label, "shared-model (settings.local.json)");
  assert.equal(models[3]?.label, "global-only (settings.json)");
  assert.equal(models[4]?.label, "global-env-model (settings.json)");
  assert.equal(models[5]?.label, "process-env-model (env)");
});

test("discoverClaudeLocalModels ignores secret keys and skips empty/default ids", (t) => {
  const fx = makeTempFixture(t);
  writeJson(path.join(fx.home, ".claude", "settings.json"), {
    model: "default",
    availableModels: ["", "   ", "default", "valid-model"],
    env: {
      ANTHROPIC_API_KEY: "sk-secret-value",
      ANTHROPIC_AUTH_TOKEN: "token-secret-value",
      ANTHROPIC_BASE_URL: "https://secret.example",
      ANTHROPIC_MODEL: "valid-model",
    },
    apiKey: "top-level-secret",
  });

  const models = discoverClaudeLocalModels({
    homeDir: fx.home,
    cwd: fx.cwd,
    env: { ANTHROPIC_API_KEY: "env-secret", ANTHROPIC_AUTH_TOKEN: "env-token" },
  });

  assert.deepEqual(
    models.map((m) => m.id),
    ["valid-model"],
  );
  const serialized = JSON.stringify(models);
  assert.ok(!serialized.includes("secret"));
  assert.ok(!serialized.includes("token"));
  assert.ok(!serialized.includes("sk-"));
});

test("discoverClaudeLocalModels tolerates missing and malformed config files", (t) => {
  const fx = makeTempFixture(t);
  writeText(path.join(fx.cwd, ".claude", "settings.local.json"), "{ not valid json");
  writeJson(path.join(fx.cwd, ".claude", "settings.json"), ["array", "not", "object"]);
  // No user-global settings file at all.

  assert.deepEqual(discoverClaudeLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} }), []);
  assert.deepEqual(
    discoverClaudeLocalModels({
      homeDir: path.join(fx.root, "does-not-exist"),
      cwd: path.join(fx.root, "also-missing"),
      env: {},
    }),
    [],
  );
});

test("ClaudeAdapter.listModels merges discovered models ahead of expanded aliases", (t) => {
  const fx = makeTempFixture(t);
  writeJson(path.join(fx.cwd, ".claude", "settings.json"), {
    availableModels: ["custom-sonnet-model", "sonnet"],
  });

  const prevHome = process.env.HOME;
  process.env.HOME = fx.home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  const adapter = new ClaudeAdapter();
  const models = adapter.listModels(fx.cwd);
  const ids = models.map((m) => m.id);

  assert.deepEqual(ids, ["custom-sonnet-model", "sonnet", "opus", "haiku", "fable", "best"]);
  // Discovered entry wins on a duplicate id.
  assert.equal(models[1]?.provider, "local-config");
  assert.equal(models[2]?.provider, "anthropic");

  const probe = adapter.probe(fx.cwd);
  assert.equal(probe.supportsModelDiscovery, true);
  assert.deepEqual(probe.models.map((m) => m.id), ids);
});

// ---------------------------------------------------------------------------
// Codex local config model discovery
// ---------------------------------------------------------------------------

test("discoverCodexLocalModels parses top-level and [profiles.*] model values", (t) => {
  const fx = makeTempFixture(t);
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    [
      'model = "gpt-5-codex"',
      "",
      "[profiles.fast]",
      "model = 'o4-mini'",
      "",
      "[profiles.deep]",
      'model = "o3"',
    ].join("\n"),
  );
  writeText(
    path.join(fx.home, ".codex", "config.toml"),
    ['model = "global-model"', "", "[profiles.home]", 'model = "home-profile-model"'].join(
      "\n",
    ),
  );

  const models = discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-5-codex", "o4-mini", "o3", "global-model", "home-profile-model"],
  );
  for (const model of models) {
    assert.equal(model.provider, "local-config");
    assert.equal(model.label, `${model.id} (config.toml)`);
  }
});

test("discoverCodexLocalModels ignores comments, unrelated sections and missing files", (t) => {
  const fx = makeTempFixture(t);
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    [
      "# model = \"commented-out\"",
      'model = "real-model" # trailing comment',
      "model_provider = \"not-a-model\"",
      "",
      "[desktop]",
      'model = "ignored-section-model"',
      "",
      "[marketplaces.openai-bundled]",
      'source = "model = fake"',
    ].join("\n"),
  );

  const models = discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  assert.deepEqual(
    models.map((m) => m.id),
    ["real-model"],
  );

  assert.deepEqual(
    discoverCodexLocalModels({
      homeDir: path.join(fx.root, "missing-home"),
      cwd: path.join(fx.root, "missing-cwd"),
      env: {},
    }),
    [],
  );
});

test("discoverCodexLocalModels reads CODEX_MODEL / OPENAI_MODEL env and dedupes", (t) => {
  const fx = makeTempFixture(t);
  writeText(path.join(fx.cwd, ".codex", "config.toml"), 'model = "shared-model"\n');

  const models = discoverCodexLocalModels({
    homeDir: fx.home,
    cwd: fx.cwd,
    env: { CODEX_MODEL: "shared-model", OPENAI_MODEL: "env-only-model" },
  });

  assert.deepEqual(
    models.map((m) => m.id),
    ["shared-model", "env-only-model"],
  );
  assert.equal(models[0]?.label, "shared-model (config.toml)");
  assert.equal(models[1]?.label, "env-only-model (env)");
});

test("CodexAdapter.listModels merges discovered models ahead of presets", (t) => {
  const fx = makeTempFixture(t);
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    ['model = "custom-codex-model"', 'model = "o3"'].join("\n"),
  );

  const prevHome = process.env.HOME;
  const prevCodex = process.env.CODEX_MODEL;
  const prevOpenai = process.env.OPENAI_MODEL;
  process.env.HOME = fx.home;
  delete process.env.CODEX_MODEL;
  delete process.env.OPENAI_MODEL;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevCodex === undefined) delete process.env.CODEX_MODEL;
    else process.env.CODEX_MODEL = prevCodex;
    if (prevOpenai === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prevOpenai;
  });

  const adapter = new CodexAdapter();
  const models = adapter.listModels(fx.cwd);
  assert.deepEqual(
    models.map((m) => m.id),
    ["custom-codex-model", "o3", "gpt-5-codex", "o4-mini", "gpt-4.1"],
  );
  assert.equal(models[1]?.provider, "local-config");

  const probe = adapter.probe(fx.cwd);
  assert.equal(probe.supportsModelDiscovery, true);
  assert.deepEqual(probe.models.map((m) => m.id), models.map((m) => m.id));
});

test("ClaudeAdapter.probe reports no local model discovery when nothing is configured", (t) => {
  const fx = makeTempFixture(t);
  const prevHome = process.env.HOME;
  process.env.HOME = fx.home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  const adapter = new ClaudeAdapter();
  const probe = adapter.probe(fx.cwd);
  assert.equal(probe.supportsModelDiscovery, false);
  assert.deepEqual(
    probe.models.map((m) => m.id),
    ["sonnet", "opus", "haiku", "fable", "best"],
  );
});

// ---------------------------------------------------------------------------
// Security regressions: ReDoS, bounded reads, model id validation
// ---------------------------------------------------------------------------

test("SEC-1: codex TOML header parsing is not vulnerable to ReDoS", (t) => {
  const fx = makeTempFixture(t);
  // Previously fed `/^\[\[?\s*([^\]]*?)\s*\]\]?$/`, which backtracked
  // cubically on an unterminated header padded with spaces.
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    [
      `[${" ".repeat(10000)}x`,
      `[${" ".repeat(10000)}`,
      `[[${" ".repeat(10000)}x]`,
      `[${" ".repeat(2000)}]`,
      'model = "survivor-model"',
    ].join("\n"),
  );

  const startedAt = Date.now();
  const models = discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  const elapsed = Date.now() - startedAt;

  assert.deepEqual(
    models.map((m) => m.id),
    ["survivor-model"],
  );
  assert.ok(elapsed < 50, `codex TOML scan should be fast, took ${elapsed}ms`);
});

test("SEC-2: oversized claude settings files are skipped without reading them", (t) => {
  const fx = makeTempFixture(t);
  const oversized = JSON.stringify({
    model: "should-never-be-read",
    padding: "x".repeat(1024 * 1024 + 32),
  });
  assert.ok(Buffer.byteLength(oversized, "utf8") > 1024 * 1024);
  writeText(path.join(fx.cwd, ".claude", "settings.local.json"), oversized);
  writeText(path.join(fx.cwd, ".claude", "settings.json"), oversized);
  writeText(path.join(fx.home, ".claude", "settings.json"), oversized);

  const models = discoverClaudeLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  assert.deepEqual(models, []);
});

test("SEC-2: oversized codex config.toml is skipped without reading it", (t) => {
  const fx = makeTempFixture(t);
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    ['model = "should-never-be-read"', `# ${"x".repeat(1024 * 1024 + 32)}`].join("\n"),
  );

  const models = discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  assert.deepEqual(models, []);
});

test("SEC-2: non-regular config files (devices / symlinks to devices) are skipped", (t) => {
  const fx = makeTempFixture(t);
  if (!fs.existsSync("/dev/zero")) return;

  fs.mkdirSync(path.join(fx.cwd, ".claude"), { recursive: true });
  fs.symlinkSync("/dev/zero", path.join(fx.cwd, ".claude", "settings.json"));
  fs.mkdirSync(path.join(fx.cwd, ".codex"), { recursive: true });
  fs.symlinkSync("/dev/zero", path.join(fx.cwd, ".codex", "config.toml"));

  const startedAt = Date.now();
  assert.deepEqual(
    discoverClaudeLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} }),
    [],
  );
  assert.deepEqual(
    discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} }),
    [],
  );
  assert.ok(Date.now() - startedAt < 50, "device files must not be read");
});

test("SEC-NB-1: claude discovery rejects flag-like, whitespace, control and overlong ids", (t) => {
  const fx = makeTempFixture(t);
  writeJson(path.join(fx.cwd, ".claude", "settings.json"), {
    model: "--dangerously-skip-permissions",
    availableModels: [
      "-c",
      "has space",
      "has\ttab",
      "has\nnewline",
      "nul\u0000byte",
      "del\u007fchar",
      "a".repeat(257),
      "a".repeat(256),
      "valid-model",
    ],
    env: { ANTHROPIC_MODEL: "--injected-flag", ANTHROPIC_SMALL_FAST_MODEL: "valid-model" },
  });

  const models = discoverClaudeLocalModels({
    homeDir: fx.home,
    cwd: fx.cwd,
    env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "-o" },
  });

  assert.deepEqual(
    models.map((m) => m.id),
    ["a".repeat(256), "valid-model"],
  );
});

test("SEC-NB-1: codex discovery rejects unsafe ids and ignores nested profile subtables", (t) => {
  const fx = makeTempFixture(t);
  writeText(
    path.join(fx.cwd, ".codex", "config.toml"),
    [
      'model = "--version"',
      "",
      "[profiles.safe]",
      'model = "profile-model"',
      "",
      "[profiles.foo.headers]",
      'model = "nested-subtable-model"',
      "",
      "[profiles.bad]",
      'model = "has space"',
      "",
      "[profiles.also-bad]",
      `model = "${"b".repeat(257)}"`,
    ].join("\n"),
  );

  const models = discoverCodexLocalModels({ homeDir: fx.home, cwd: fx.cwd, env: {} });
  assert.deepEqual(
    models.map((m) => m.id),
    ["profile-model"],
  );
});

