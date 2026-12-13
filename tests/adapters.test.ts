import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AGY_CLI_MODELS_CACHE_TTL_MS,
  AGY_CLI_MODELS_FAILURE_CACHE_TTL_MS,
  AGY_CLI_MODELS_TIMEOUT_MS,
  AGY_CLI_PRESET_MODELS,
  AgyCliAdapter,
  type AgyCliAdapterOptions,
  AgyCliJsonStreamParser,
  agyCliEffort,
  evaluateAgyCliRunOutcome,
  parseAgyCliModels,
  resolveAgyCliBinary,
} from "../src/adapters/agy-cli.js";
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

test("registry exposes pi, claude, codex, agy-cli adapters plus the agy host engine", () => {
  assert.equal(getCliAdapter("pi").engine, "pi");
  assert.equal(getCliAdapter("claude").engine, "claude");
  assert.equal(getCliAdapter("codex").engine, "codex");
  assert.equal(getCliAdapter("agy-cli").engine, "agy-cli");

  const engines = listAllEngines();
  assert.deepEqual(
    engines.map((e) => e.engine),
    ["pi", "claude", "codex", "agy-cli", "agy"],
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

  const agyCli = engines.find((e) => e.engine === "agy-cli");
  assert.ok(agyCli);
  assert.equal(agyCli.kind, "cli");
  assert.equal(agyCli.supportsThinking, true);
  assert.equal(typeof agyCli.supportsModelDiscovery, "boolean");
  const agyCliIds = agyCli.models.map((m) => m.id);
  for (const preset of AGY_CLI_PRESET_MODELS) {
    assert.ok(agyCliIds.includes(preset.id), `agy-cli models should include ${preset.id}`);
  }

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

// ---------------------------------------------------------------------------
// agy-cli
// ---------------------------------------------------------------------------

test("resolveAgyCliBinary honors AGY_CLI_BIN when the file exists", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  const fake = path.join(fx.root, "agy");
  writeText(fake, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fake, 0o755);
  process.env.AGY_CLI_BIN = fake;
  assert.equal(resolveAgyCliBinary(), fake);
});

test("parseAgyCliModels strips ANSI/spinner noise, parses TSV and TTY rows, validates, dedupes, and infers provider", () => {
  const raw = [
    "\u001b[?25l\r\u001b[2K⠋ Fetching available models...\r\u001b[2K⠙ Fetching available models...",
    "Fetching available models...",
    "⠸ Loading models...",
    "\u001b[36mgemini-4-neon-high\u001b[0m\tGemini 4 Neon (High)",
    "claude-opus-5-5-high   Claude Opus 5.5 (High)",
    "gemini-4-neon-high\tDuplicate Should Be Ignored",
    "custom-swe-model\tCustom Model",
    "--flag-like\tRejected",
    "bad space\tRejected",
    `${"x".repeat(257)}\tRejected Too Long`,
    "---   ---",
  ].join("\n");

  const models = parseAgyCliModels(raw);
  assert.deepEqual(models, [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", provider: "google" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", provider: "anthropic" },
    { id: "custom-swe-model", label: "Custom Model", provider: "antigravity" },
  ]);
});

test("AgyCliAdapter.probe discovers CLI models ahead of 12 presets and falls back silently when agy models fails", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  assert.equal(AGY_CLI_PRESET_MODELS.length, 12);
  const adapter = new AgyCliAdapter();
  assert.equal(adapter.fallbackAutoModel(), "default");

  // 1. Successful discovery merges ahead of presets.
  const okBin = path.join(fx.root, "agy-ok.mjs");
  writeText(
    okBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-test");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("Fetching available models...");
  console.log("custom-discovered-model\\tCustom Discovered");
  console.log("gemini-4-neon-high\\tGemini 4 Neon Live");
  process.exit(0);
}
process.exit(1);
`,
  );
  fs.chmodSync(okBin, 0o755);
  process.env.AGY_CLI_BIN = okBin;

  const discoveredProbe = adapter.probe(fx.cwd);
  assert.equal(discoveredProbe.installed, true);
  assert.equal(discoveredProbe.version, "1.5.28-test");
  assert.equal(discoveredProbe.supportsModelDiscovery, true);
  assert.equal(discoveredProbe.error, undefined);
  assert.equal(discoveredProbe.models[0]?.id, "custom-discovered-model");
  assert.equal(discoveredProbe.models[0]?.provider, "antigravity");
  assert.equal(discoveredProbe.models[1]?.id, "gemini-4-neon-high");
  assert.equal(discoveredProbe.models[1]?.label, "Gemini 4 Neon Live");
  assert.equal(
    discoveredProbe.models.filter((m) => m.id === "gemini-4-neon-high").length,
    1,
  );

  // 2. Failing `agy models` falls back silently to presets while keeping installed: true.
  const failModelsBin = path.join(fx.root, "agy-fail-models.mjs");
  writeText(
    failModelsBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-test");
  process.exit(0);
}
console.error("Failed to start: operation not permitted");
process.exit(1);
`,
  );
  fs.chmodSync(failModelsBin, 0o755);
  process.env.AGY_CLI_BIN = failModelsBin;

  const fallbackProbe = adapter.probe(fx.cwd);
  assert.equal(fallbackProbe.installed, true);
  assert.equal(fallbackProbe.version, "1.5.28-test");
  assert.equal(fallbackProbe.supportsModelDiscovery, false);
  assert.equal(fallbackProbe.error, undefined);
  assert.deepEqual(
    fallbackProbe.models.map((m) => m.id),
    AGY_CLI_PRESET_MODELS.map((m) => m.id),
  );
});

test("agyCliEffort maps ThinkingLevel values to agy --effort flags", () => {
  assert.equal(agyCliEffort(undefined), undefined);
  assert.equal(agyCliEffort("off"), "none");
  assert.equal(agyCliEffort("minimal"), "low");
  assert.equal(agyCliEffort("low"), "low");
  assert.equal(agyCliEffort("medium"), "medium");
  assert.equal(agyCliEffort("high"), "high");
  assert.equal(agyCliEffort("xhigh"), "xhigh");
  assert.equal(agyCliEffort("max"), "max");
});

test("AgyCliAdapter builds dispatch and resume argv with = prompt binding, read_only sandbox settings, and PLAN-10 validation", () => {
  const adapter = new AgyCliAdapter();

  const ro = adapter.buildDispatchCommand(
    dispatchCtx({
      toolProfile: "read_only",
      model: "gemini-4-neon-high",
      thinking: "off",
      isolateContext: true,
      prompt: "Inspect repo",
    }),
  );
  assert.equal(ro.argv[0], "--output-format");
  assert.equal(ro.argv[1], "stream-json");
  assert.ok(!ro.argv.includes("-p"));
  assert.ok(!ro.argv.includes("--"));
  assert.equal(ro.argv[ro.argv.indexOf("--model") + 1], "gemini-4-neon-high");
  assert.equal(ro.argv[ro.argv.indexOf("--effort") + 1], "none");
  assert.ok(ro.argv.includes("--sandbox"));
  const settingsRaw = ro.argv[ro.argv.indexOf("--settings") + 1];
  assert.ok(settingsRaw);
  assert.deepEqual(JSON.parse(settingsRaw), {
    permissions: {
      deny: ["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"],
    },
    toolPermission: "request-review",
    allowNonWorkspaceAccess: false,
  });
  assert.ok(ro.argv.includes("--disable-slash-commands"));
  assert.equal(ro.argv[ro.argv.length - 1], "--print=Inspect repo");

  // code omits --model when "default", uses --dangerously-skip-permissions, and supports leading-dash/empty prompts.
  const code = adapter.buildDispatchCommand(
    dispatchCtx({
      toolProfile: "code",
      model: "default",
      thinking: "minimal",
      isolateContext: false,
      prompt: "--dangerously-skip-permissions",
    }),
  );
  assert.ok(!code.argv.includes("--model"));
  assert.equal(code.argv[code.argv.indexOf("--effort") + 1], "low");
  assert.ok(code.argv.includes("--dangerously-skip-permissions"));
  assert.ok(!code.argv.includes("--sandbox"));
  assert.ok(!code.argv.includes("--disable-slash-commands"));
  assert.equal(code.argv[code.argv.length - 1], "--print=--dangerously-skip-permissions");

  const codeEmpty = adapter.buildDispatchCommand(
    dispatchCtx({ toolProfile: "code", model: "claude-opus-5-5-high", prompt: "" }),
  );
  assert.ok(codeEmpty.argv.includes("--dangerously-skip-permissions"));
  assert.equal(codeEmpty.argv[codeEmpty.argv.length - 1], "--print=");

  // Invalid model ID throws.
  assert.throws(
    () => adapter.buildDispatchCommand(dispatchCtx({ model: "--injected" })),
    /Invalid agy-cli model ID/,
  );

  // Resume falls back to sessionFile when sessionId is empty string (PLAN-10).
  const resumeFallback = adapter.buildResumeCommand(
    resumeCtx({
      sessionId: "",
      sessionFile: "conv-fallback-99",
      model: "gemini-4-neon-medium",
      thinking: "xhigh",
      prompt: "-leading-dash-followup",
    }),
  );
  assert.equal(resumeFallback.argv[resumeFallback.argv.indexOf("--resume") + 1], "conv-fallback-99");
  assert.equal(resumeFallback.argv[resumeFallback.argv.indexOf("--effort") + 1], "xhigh");
  assert.equal(resumeFallback.argv[resumeFallback.argv.length - 1], "--print=-leading-dash-followup");

  // Missing or flag-like sessionRef throws.
  assert.throws(
    () => adapter.buildResumeCommand(resumeCtx({ sessionId: "   ", sessionFile: "" })),
    /agy-cli resume requires a sessionId/,
  );
  assert.throws(
    () => adapter.buildResumeCommand(resumeCtx({ sessionId: "--resume-bad" })),
    /Invalid agy-cli sessionId/,
  );
});

test("AgyCliJsonStreamParser handles init, deduplicated tools, buffered agent_response, usage, and result", () => {
  const parser = new AgyCliJsonStreamParser();

  const entries = feedAll(parser, [
    { event: "init", conversation_id: "conv-1", init: { conversation_id: "conv-1" } },
    {
      event: "step_update",
      conversation_id: "conv-1",
      step_update: {
        step_index: 0,
        step_type: "tool",
        state: "RUNNING",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "pnpm test" } },
      },
    },
    {
      event: "step_update",
      conversation_id: "conv-1",
      step_update: {
        step_index: 0,
        step_type: "tool",
        state: "RUNNING",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "pnpm test" } },
      },
    },
    {
      event: "step_update",
      conversation_id: "conv-1",
      step_update: {
        step_index: 0,
        step_type: "tool",
        state: "DONE",
        tool_name: "run_command",
        duration_seconds: 1.25,
        tool_info: { name: "run_command", output: "all green" },
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 1,
        step_type: "tool",
        state: "ERROR",
        tool_name: "view_file",
        tool_info: { name: "view_file", parameters: { AbsolutePath: "/missing.ts" }, error: "ENOENT" },
      },
    },
    {
      event: "step_update",
      step_update: { step_index: 2, step_type: "agent_response", state: "RUNNING", text_delta: "Hello " },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "world.",
        usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 10 },
      },
    },
    {
      event: "step_update",
      step_update: {
        step_index: 2,
        step_type: "agent_response",
        state: "DONE",
        usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 10 },
      },
    },
    {
      event: "result",
      result: {
        conversation_id: "conv-1-final",
        status: "SUCCESS",
        response: "Hello world.",
        usage: { input_tokens: 120, output_tokens: 25, cache_read_tokens: 15, total_tokens: 160 },
      },
    },
  ]) as Array<{ kind?: string; argsSummary?: string; durationMs?: number; isError?: boolean; message?: string } | null>;

  assert.equal(entries[0]?.kind, "session");
  assert.equal(entries[1]?.kind, "tool_start");
  assert.equal(entries[1]?.argsSummary, "pnpm test");
  assert.equal(entries[2], null); // deduplicated RUNNING
  assert.equal(entries[3]?.kind, "tool_end");
  assert.equal(entries[3]?.durationMs, 1250);
  assert.equal(entries[3]?.isError, false);
  assert.equal(entries[4]?.kind, "tool_end");
  assert.equal(entries[4]?.isError, true);
  assert.equal(entries[5], null); // buffered delta
  assert.equal(entries[6]?.kind, "assistant");
  assert.equal(entries[6]?.message, "Hello world.");
  assert.equal(entries[7], null); // duplicate DONE ignored
  assert.equal(entries[8], null); // success result

  const summary = parser.getSummary();
  assert.equal(summary.sessionId, "conv-1-final");
  assert.equal(summary.toolCallCount, 2);
  assert.equal(summary.toolErrorCount, 1);
  assert.equal(summary.finalResponse, "Hello world.");
  assert.equal(summary.lastStopReason, "stop");
  assert.equal(summary.isError, false);
  assert.equal(summary.usage.input, 120);
  assert.equal(summary.usage.output, 25);
  assert.equal(summary.usage.cacheRead, 15);
  assert.equal(summary.usage.totalTokens, 160);

  const outcome = evaluateAgyCliRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "completed");
});

test("AgyCliJsonStreamParser and evaluateAgyCliRunOutcome catch error events, non-tool errors, and denied_actions", () => {
  // 1. PLAN-9 top-level error event
  const errParser = new AgyCliJsonStreamParser();
  const errEntry = errParser.feedLine(
    JSON.stringify({ event: "error", conversation_id: "conv-err", error: "quota exceeded" }),
  );
  assert.equal(errEntry?.kind, "system");
  assert.equal(errEntry?.isError, true);
  const errOutcome = evaluateAgyCliRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary: errParser.getSummary(),
  });
  assert.equal(errOutcome.status, "failed");
  assert.match(errOutcome.reason ?? "", /quota exceeded/);

  // 2. Non-tool step ERROR
  const stepErrParser = new AgyCliJsonStreamParser();
  const stepErrEntry = stepErrParser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: { step_index: 0, step_type: "agent_response", state: "FAILED", error: "stream reset" },
    }),
  );
  assert.equal(stepErrEntry?.kind, "system");
  assert.equal(stepErrEntry?.isError, true);
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: 0,
      signal: null,
      manuallyStopped: false,
      timedOut: false,
      summary: stepErrParser.getSummary(),
    }).status,
    "failed",
  );

  // 3. SUCCESS with denied_actions and empty response
  const deniedParser = new AgyCliJsonStreamParser();
  const deniedEntry = deniedParser.feedLine(
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "write_file", display_name: "Write File" }],
      },
    }),
  );
  assert.equal(deniedEntry?.kind, "system");
  assert.equal(deniedEntry?.isError, true);
  const deniedOutcome = evaluateAgyCliRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary: deniedParser.getSummary(),
  });
  assert.equal(deniedOutcome.status, "failed");
  assert.match(deniedOutcome.reason ?? "", /Write File/);

  // 4. Empty output, exitCode != 0, signal, timeout, manual stop
  const emptySummary = new AgyCliJsonStreamParser().getSummary();
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: 0,
      signal: null,
      manuallyStopped: false,
      timedOut: false,
      summary: emptySummary,
    }).status,
    "failed",
  );
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: 1,
      signal: null,
      manuallyStopped: false,
      timedOut: false,
      summary: emptySummary,
    }).status,
    "failed",
  );
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: null,
      signal: "SIGKILL",
      manuallyStopped: false,
      timedOut: false,
      summary: emptySummary,
    }).status,
    "failed",
  );
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: null,
      signal: "SIGTERM",
      manuallyStopped: false,
      timedOut: true,
      summary: emptySummary,
    }).status,
    "failed",
  );
  assert.equal(
    evaluateAgyCliRunOutcome({
      exitCode: null,
      signal: "SIGTERM",
      manuallyStopped: true,
      timedOut: false,
      summary: emptySummary,
    }).status,
    "stopped",
  );
});

test("agy-cli SEC-3: toolProfile='custom' fails closed in dispatch and resume", () => {
  const adapter = new AgyCliAdapter();
  const expectedMessage =
    'agy-cli does not support toolProfile="custom" because the agy CLI has no per-tool allowlist flag. Use toolProfile="code" or "read_only", or run with pi/claude.';

  assert.throws(
    () => adapter.buildDispatchCommand(dispatchCtx({ toolProfile: "custom", tools: "read" })),
    (err: unknown) => err instanceof Error && err.message === expectedMessage,
  );
  assert.throws(
    () => adapter.buildResumeCommand(resumeCtx({ toolProfile: "custom", tools: "read" })),
    (err: unknown) => err instanceof Error && err.message === expectedMessage,
  );
});

test("agy-cli SEC-4: AgyCliJsonStreamParser rejects malformed conversation_id at ingest and accepts valid ones", () => {
  const malformedIds = ["--bad", "has space", "bad\tcontrol", "   ", "a".repeat(257)];

  for (const badId of malformedIds) {
    const parser = new AgyCliJsonStreamParser();
    const initEntry = parser.feedLine(
      JSON.stringify({ event: "init", conversation_id: badId, init: { conversation_id: badId } }),
    );
    assert.equal(initEntry?.kind, "session");
    assert.equal(initEntry?.message, "Session initialized (unknown)");
    assert.equal(parser.getSummary().sessionId, undefined);

    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        conversation_id: badId,
        step_update: { step_index: 0, step_type: "agent_response", state: "RUNNING", conversation_id: badId },
      }),
    );
    assert.equal(parser.getSummary().sessionId, undefined);

    parser.feedLine(
      JSON.stringify({ event: "error", conversation_id: badId, error: { conversation_id: badId, message: "err" } }),
    );
    assert.equal(parser.getSummary().sessionId, undefined);

    parser.feedLine(
      JSON.stringify({
        event: "result",
        conversation_id: badId,
        result: { conversation_id: badId, status: "SUCCESS", response: "ok" },
      }),
    );
    assert.equal(parser.getSummary().sessionId, undefined);
  }

  const validParser = new AgyCliJsonStreamParser();
  const validInit = validParser.feedLine(
    JSON.stringify({ event: "init", init: { conversation_id: "conv-valid-1" } }),
  );
  assert.equal(validInit?.kind, "session");
  assert.equal(validInit?.message, "Session initialized (conv-valid-1)");
  assert.equal(validParser.getSummary().sessionId, "conv-valid-1");

  // Subsequent malformed conversation_id must not overwrite a valid sessionId.
  validParser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: { step_index: 0, step_type: "agent_response", state: "RUNNING", conversation_id: "--bad" },
    }),
  );
  assert.equal(validParser.getSummary().sessionId, "conv-valid-1");

  validParser.feedLine(
    JSON.stringify({
      event: "result",
      result: { conversation_id: "conv-valid-2", status: "SUCCESS", response: "done" },
    }),
  );
  assert.equal(validParser.getSummary().sessionId, "conv-valid-2");
});

test("agy-cli SEC-4: AgyCliJsonStreamParser caps responseBuffers per stepIndex at 512 KiB", () => {
  const cap = 512 * 1024;
  const parser = new AgyCliJsonStreamParser();

  assert.equal(
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 0,
          step_type: "agent_response",
          state: "RUNNING",
          text_delta: "a".repeat(300 * 1024),
        },
      }),
    ),
    null,
  );
  assert.equal(
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 0,
          step_type: "agent_response",
          state: "RUNNING",
          text_delta: "b".repeat(300 * 1024),
        },
      }),
    ),
    null,
  );
  assert.equal(
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 0,
          step_type: "agent_response",
          state: "RUNNING",
          text_delta: "c".repeat(1024),
        },
      }),
    ),
    null,
  );
  const doneEntry = parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 0,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "d".repeat(64),
      },
    }),
  );
  assert.equal(doneEntry?.kind, "assistant");

  const final = parser.getSummary().finalResponse;
  assert.ok(final);
  assert.equal(final.length, cap);
  assert.ok(final.startsWith("a".repeat(300 * 1024)));
  assert.ok(final.endsWith("b".repeat(212 * 1024)));
  assert.ok(!final.includes("c"));
  assert.ok(!final.includes("d"));

  // Single oversized delta on a subsequent step is also capped cleanly.
  const singleDone = parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "z".repeat(cap + 4096),
      },
    }),
  );
  assert.equal(singleDone?.kind, "assistant");
  assert.equal(parser.getSummary().finalResponse?.length, cap);
});

test("agy-cli SEC-5: buildDispatchCommand and buildResumeCommand reject embedded NUL in prompt", () => {
  const adapter = new AgyCliAdapter();
  const expectedMessage = "Invalid agy-cli prompt: embedded NUL byte is not allowed";

  assert.throws(
    () => adapter.buildDispatchCommand(dispatchCtx({ prompt: "hello\0world" })),
    (err: unknown) => err instanceof Error && err.message === expectedMessage,
  );
  assert.throws(
    () => adapter.buildResumeCommand(resumeCtx({ prompt: "\0leading-nul" })),
    (err: unknown) => err instanceof Error && err.message === expectedMessage,
  );
});

test("agy-cli SEC-5: parseAgyCliModels strips C0/C1/bidi control chars and caps label at 256 chars", () => {
  const longLabel = "L".repeat(300);
  const raw = [
    "model-ctl\tSafe\u0007 \u001f\u007f\u0085\u009f\u202a\u202eEvil\u2066Label\u2069",
    "model-tty-ctl   TTY\u0000\u009b\u202eClean",
    "model-only-ctl\t\u0007\u009b\u202e\u2066",
    `model-long\t${longLabel}`,
  ].join("\n");

  const models = parseAgyCliModels(raw);
  assert.deepEqual(models, [
    { id: "model-ctl", label: "Safe EvilLabel", provider: "antigravity" },
    { id: "model-tty-ctl", label: "TTYClean", provider: "antigravity" },
    { id: "model-only-ctl", label: "model-only-ctl", provider: "antigravity" },
    { id: "model-long", label: "L".repeat(256), provider: "antigravity" },
  ]);
  assert.equal(models[3]?.label.length, 256);
});

test("agy-cli SEC-5: resolveAgyCliBinary ignores directory paths in AGY_CLI_BIN", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  process.env.AGY_CLI_BIN = fx.root;
  const resolved = resolveAgyCliBinary();
  assert.notEqual(resolved, fx.root);
  assert.ok(resolved.length > 0);
});

test("AgyCliAdapter exports default timeout/TTL constants, handles slow discovery and timeout fallback, and validates options", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  assert.equal(AGY_CLI_MODELS_TIMEOUT_MS, 12_000);
  assert.equal(AGY_CLI_MODELS_CACHE_TTL_MS, 300_000);
  assert.equal(AGY_CLI_MODELS_FAILURE_CACHE_TTL_MS, 30_000);

  const slowBin = path.join(fx.root, "agy-slow.mjs");
  writeText(
    slowBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-slow");
  process.exit(0);
}
if (args[0] === "models") {
  setTimeout(() => {
    console.log("slow-discovered\\tSlow Discovered");
    process.exit(0);
  }, 250);
}
`,
  );
  fs.chmodSync(slowBin, 0o755);
  process.env.AGY_CLI_BIN = slowBin;

  const tightTimeoutAdapter = new AgyCliAdapter({ modelsTimeoutMs: 50 });
  const timedOutProbe = tightTimeoutAdapter.probe(fx.cwd);
  assert.equal(timedOutProbe.installed, true);
  assert.equal(timedOutProbe.version, "1.5.28-slow");
  assert.equal(timedOutProbe.supportsModelDiscovery, false);
  assert.equal(timedOutProbe.error, undefined);
  assert.deepEqual(
    timedOutProbe.models.map((m) => m.id),
    AGY_CLI_PRESET_MODELS.map((m) => m.id),
  );

  const generousTimeoutAdapter = new AgyCliAdapter({ modelsTimeoutMs: 2_000 });
  const slowOkProbe = generousTimeoutAdapter.probe(fx.cwd);
  assert.equal(slowOkProbe.installed, true);
  assert.equal(slowOkProbe.supportsModelDiscovery, true);
  assert.equal(slowOkProbe.error, undefined);
  assert.equal(slowOkProbe.models[0]?.id, "slow-discovered");

  // Non-finite / out-of-range options fall back to safe defaults rather than breaking discovery.
  const invalidOpts: AgyCliAdapterOptions = {
    modelsTimeoutMs: 0,
    modelsCacheTtlMs: -5,
    modelsFailureCacheTtlMs: Number.NaN,
  };
  const fallbackOptsAdapter = new AgyCliAdapter(invalidOpts);
  const fallbackOptsProbe = fallbackOptsAdapter.probe(fx.cwd);
  assert.equal(fallbackOptsProbe.supportsModelDiscovery, true);
  assert.equal(fallbackOptsProbe.models[0]?.id, "slow-discovered");
});

test("AgyCliAdapter caches positive discovery across probe/listModels, clones returned options, and re-discovers after TTL expiry", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  const countFile = path.join(fx.root, "count.txt");
  const versionFile = path.join(fx.root, "model-version.txt");
  writeText(versionFile, "v1");

  const bin = path.join(fx.root, "agy-counted.mjs");
  writeText(
    bin,
    `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-cache");
  process.exit(0);
}
if (args[0] === "models") {
  const count = fs.existsSync(${JSON.stringify(countFile)})
    ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8"))
    : 0;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(count + 1));
  const ver = fs.readFileSync(${JSON.stringify(versionFile)}, "utf8").trim();
  console.log(\`cached-model-\${ver}\\tCached Model \${ver}\`);
  process.exit(0);
}
process.exit(1);
`,
  );
  fs.chmodSync(bin, 0o755);
  process.env.AGY_CLI_BIN = bin;

  let clock = 1_000_000;
  const adapter = new AgyCliAdapter({
    modelsCacheTtlMs: 5_000,
    modelsFailureCacheTtlMs: 1_000,
    now: () => clock,
  });

  const firstProbe = adapter.probe(fx.cwd);
  assert.equal(firstProbe.supportsModelDiscovery, true);
  assert.equal(firstProbe.models[0]?.id, "cached-model-v1");
  assert.equal(firstProbe.models[0]?.label, "Cached Model v1");
  assert.equal(fs.readFileSync(countFile, "utf8"), "1");

  // Mutate returned objects to ensure cached EngineModelOption instances are defensively cloned.
  if (firstProbe.models[0]) {
    firstProbe.models[0].id = "mutated-id";
    firstProbe.models[0].label = "Mutated Label";
  }

  clock += 4_999;
  const cachedList = adapter.listModels(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "1");
  assert.equal(cachedList[0]?.id, "cached-model-v1");
  assert.equal(cachedList[0]?.label, "Cached Model v1");

  if (cachedList[0]) {
    cachedList[0].label = "Mutated Again";
  }
  const secondCachedList = adapter.listModels(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "1");
  assert.equal(secondCachedList[0]?.label, "Cached Model v1");

  // Advance clock to exact expiry boundary (now >= expiresAt) and verify re-discovery.
  writeText(versionFile, "v2");
  clock += 1;
  const refreshedProbe = adapter.probe(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "2");
  assert.equal(refreshedProbe.models[0]?.id, "cached-model-v2");
  assert.equal(refreshedProbe.models[0]?.label, "Cached Model v2");

  // ttl = 0 disables caching.
  const noCacheAdapter = new AgyCliAdapter({ modelsCacheTtlMs: 0, now: () => clock });
  noCacheAdapter.listModels(fx.cwd);
  noCacheAdapter.listModels(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "4");
});

test("AgyCliAdapter caches failed discovery for failure TTL and recovers after expiry", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  const countFile = path.join(fx.root, "count.txt");
  const failFlag = path.join(fx.root, "should-fail");
  writeText(failFlag, "1");

  const bin = path.join(fx.root, "agy-flaky.mjs");
  writeText(
    bin,
    `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-flaky");
  process.exit(0);
}
if (args[0] === "models") {
  const count = fs.existsSync(${JSON.stringify(countFile)})
    ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8"))
    : 0;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(count + 1));
  if (fs.existsSync(${JSON.stringify(failFlag)})) {
    console.error("temporary failure");
    process.exit(1);
  }
  console.log("recovered-model\\tRecovered Model");
  process.exit(0);
}
process.exit(1);
`,
  );
  fs.chmodSync(bin, 0o755);
  process.env.AGY_CLI_BIN = bin;

  let clock = 2_000_000;
  const adapter = new AgyCliAdapter({
    modelsCacheTtlMs: 60_000,
    modelsFailureCacheTtlMs: 2_000,
    now: () => clock,
  });

  const failedProbe = adapter.probe(fx.cwd);
  assert.equal(failedProbe.installed, true);
  assert.equal(failedProbe.supportsModelDiscovery, false);
  assert.equal(failedProbe.error, undefined);
  assert.equal(fs.readFileSync(countFile, "utf8"), "1");

  // Even if the binary would now succeed, failure cache prevents re-invocation before expiry.
  fs.unlinkSync(failFlag);
  clock += 1_999;
  const stillCachedFailure = adapter.listModels(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "1");
  assert.deepEqual(
    stillCachedFailure.map((m) => m.id),
    AGY_CLI_PRESET_MODELS.map((m) => m.id),
  );

  // Past modelsFailureCacheTtlMs, the adapter re-runs discovery and caches the recovered result.
  clock += 1;
  const recoveredProbe = adapter.probe(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "2");
  assert.equal(recoveredProbe.supportsModelDiscovery, true);
  assert.equal(recoveredProbe.models[0]?.id, "recovered-model");

  clock += 5_000;
  const cachedRecovery = adapter.listModels(fx.cwd);
  assert.equal(fs.readFileSync(countFile, "utf8"), "2");
  assert.equal(cachedRecovery[0]?.id, "recovered-model");
});

test("AgyCliAdapter isolates cache entries per AGY_CLI_BIN path and caps cache at 16 entries", (t) => {
  const fx = makeTempFixture(t);
  const prev = process.env.AGY_CLI_BIN;
  t.after(() => {
    if (prev === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prev;
  });

  const makeCountedBin = (name: string, modelId: string) => {
    const countFile = path.join(fx.root, `${name}.count`);
    const binPath = path.join(fx.root, `${name}.mjs`);
    writeText(
      binPath,
      `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.5.28-iso");
  process.exit(0);
}
if (args[0] === "models") {
  const count = fs.existsSync(${JSON.stringify(countFile)})
    ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8"))
    : 0;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(count + 1));
  console.log(${JSON.stringify(`${modelId}\t${modelId}`)});
  process.exit(0);
}
process.exit(1);
`,
    );
    fs.chmodSync(binPath, 0o755);
    return { binPath, countFile };
  };

  const clock = 3_000_000;
  const adapter = new AgyCliAdapter({ modelsCacheTtlMs: 60_000, now: () => clock });

  const bins = Array.from({ length: 17 }, (_, i) =>
    makeCountedBin(`agy-${i}`, `isolated-model-${i}`),
  );

  process.env.AGY_CLI_BIN = bins[0]!.binPath;
  assert.equal(adapter.probe(fx.cwd).models[0]?.id, "isolated-model-0");
  assert.equal(fs.readFileSync(bins[0]!.countFile, "utf8"), "1");

  process.env.AGY_CLI_BIN = bins[1]!.binPath;
  assert.equal(adapter.listModels(fx.cwd)[0]?.id, "isolated-model-1");
  assert.equal(fs.readFileSync(bins[1]!.countFile, "utf8"), "1");
  assert.equal(fs.readFileSync(bins[0]!.countFile, "utf8"), "1");

  // Fill remaining 14 slots (bins[2..15]) to reach capacity 16.
  for (let i = 2; i < 16; i += 1) {
    process.env.AGY_CLI_BIN = bins[i]!.binPath;
    assert.equal(adapter.listModels(fx.cwd)[0]?.id, `isolated-model-${i}`);
  }

  // Inserting 17th key (bins[16]) should evict oldest inserted key (bins[0]) while keeping bins[1].
  process.env.AGY_CLI_BIN = bins[16]!.binPath;
  assert.equal(adapter.listModels(fx.cwd)[0]?.id, "isolated-model-16");

  process.env.AGY_CLI_BIN = bins[1]!.binPath;
  assert.equal(adapter.listModels(fx.cwd)[0]?.id, "isolated-model-1");
  assert.equal(fs.readFileSync(bins[1]!.countFile, "utf8"), "1");

  process.env.AGY_CLI_BIN = bins[0]!.binPath;
  assert.equal(adapter.listModels(fx.cwd)[0]?.id, "isolated-model-0");
  assert.equal(fs.readFileSync(bins[0]!.countFile, "utf8"), "2");
});

