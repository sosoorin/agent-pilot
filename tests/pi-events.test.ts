import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRunOutcome, PiJsonStreamParser } from "../src/pi-events.js";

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

  const outcome = evaluateRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary,
  });
  assert.equal(outcome.status, "completed");
});

test("evaluateRunOutcome catches exitCode=0 when pi assistant stopped with error or aborted", () => {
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

  const outcome = evaluateRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary: parser.getSummary(),
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /403 not allowed by policy/);
});

test("evaluateRunOutcome handles manual stop and length truncation", () => {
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

  const lenOutcome = evaluateRunOutcome({
    exitCode: 0,
    signal: null,
    manuallyStopped: false,
    timedOut: false,
    summary: parser.getSummary(),
  });
  assert.equal(lenOutcome.status, "failed");
  assert.match(lenOutcome.reason ?? "", /length/);

  const stopOutcome = evaluateRunOutcome({
    exitCode: null,
    signal: "SIGTERM",
    manuallyStopped: true,
    timedOut: false,
    summary: parser.getSummary(),
  });
  assert.equal(stopOutcome.status, "stopped");
});
