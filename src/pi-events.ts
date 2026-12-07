import type { TaskStatus, TimelineEntry, UsageSummary } from "./types.js";

export interface ParsedSummary {
  sessionId?: string;
  lastStopReason?: string;
  lastErrorMessage?: string;
  settledAborted?: boolean;
  finalResponse?: string;
  usage: UsageSummary;
  toolCallCount: number;
  toolErrorCount: number;
}

export interface RunOutcomeInput {
  exitCode: number | null;
  signal: string | null;
  manuallyStopped: boolean;
  timedOut: boolean;
  summary: ParsedSummary;
}

export interface RunOutcome {
  status: Exclude<TaskStatus, "running">;
  reason?: string;
}

const MAX_ARGS_LEN = 220;
const MAX_RESULT_LEN = 320;
const MAX_MSG_LEN = 400;

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function summarizeArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === "string") return truncate(args, MAX_ARGS_LEN);
  if (typeof args === "object") {
    const obj = args as Record<string, unknown>;
    // Prefer compact path/command display for standard pi tools.
    if (typeof obj.path === "string") {
      const range =
        obj.offset !== undefined || obj.limit !== undefined
          ? ` (${obj.offset ?? 1}:${obj.limit ?? "end"})`
          : "";
      return truncate(`${obj.path}${range}`, MAX_ARGS_LEN);
    }
    if (typeof obj.command === "string") {
      return truncate(obj.command, MAX_ARGS_LEN);
    }
    if (typeof obj.pattern === "string") {
      return truncate(
        obj.path ? `${obj.pattern} in ${String(obj.path)}` : obj.pattern,
        MAX_ARGS_LEN,
      );
    }
  }
  try {
    return truncate(JSON.stringify(args), MAX_ARGS_LEN);
  } catch {
    return undefined;
  }
}

function extractResultPreview(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === "string") return truncate(result, MAX_RESULT_LEN);
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      const texts = obj.content
        .filter((c): c is { type: string; text: string } =>
          Boolean(c && typeof c === "object" && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string"),
        )
        .map((c) => c.text);
      if (texts.length > 0) return truncate(texts.join("\n"), MAX_RESULT_LEN);
    }
    if (typeof obj.text === "string") return truncate(obj.text, MAX_RESULT_LEN);
  }
  try {
    return truncate(JSON.stringify(result), MAX_RESULT_LEN);
  } catch {
    return undefined;
  }
}

function extractAssistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      parts.push((item as { text: string }).text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined || undefined;
}

/**
 * Stateful line-by-line parser for `pi --mode json` stdout events.
 * Tracks true completion semantics (`stopReason`, `agent_settled.aborted`)
 * because `pi --mode json` exits with status 0 even on model/API errors.
 */
export class PiJsonStreamParser {
  private seq = 0;
  private sessionId?: string;
  private lastStopReason?: string;
  private lastErrorMessage?: string;
  private settledAborted?: boolean;
  private finalResponse?: string;
  private toolCallCount = 0;
  private toolErrorCount = 0;
  private usage: UsageSummary = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costTotal: 0,
  };

  feedLine(rawLine: string): TimelineEntry | null {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return null;

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return null;
    }

    const now = new Date().toISOString();
    const type = event.type;

    if (type === "session" && typeof event.id === "string") {
      this.sessionId = event.id;
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "session",
        message: `Session initialized (${event.id})`,
      };
    }

    if (type === "tool_execution_start" && typeof event.toolName === "string") {
      this.toolCallCount += 1;
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "tool_start",
        toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
        toolName: event.toolName,
        argsSummary: summarizeArgs(event.args),
      };
    }

    if (type === "tool_execution_end" && typeof event.toolName === "string") {
      const isError = Boolean(event.isError);
      if (isError) this.toolErrorCount += 1;
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "tool_end",
        toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
        toolName: event.toolName,
        durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
        isError,
        resultPreview: extractResultPreview(event.result),
      };
    }

    if (type === "message_update" && event.usage && typeof event.usage === "object") {
      this.applyUsage(event.usage as Record<string, unknown>);
      return null;
    }

    if (type === "message_end" && event.message && typeof event.message === "object") {
      const msg = event.message as Record<string, unknown>;
      if (msg.usage && typeof msg.usage === "object") {
        this.applyUsage(msg.usage as Record<string, unknown>);
      }
      if (msg.role === "assistant") {
        if (typeof msg.stopReason === "string") {
          this.lastStopReason = msg.stopReason;
        }
        if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
          this.lastErrorMessage = msg.errorMessage.trim();
        }
        const text = extractAssistantText(msg);
        if (text) {
          this.finalResponse = text;
          return {
            seq: ++this.seq,
            timestamp: now,
            kind: "assistant",
            stopReason: this.lastStopReason,
            message: truncate(text, MAX_MSG_LEN),
          };
        }
        if (this.lastErrorMessage) {
          return {
            seq: ++this.seq,
            timestamp: now,
            kind: "assistant",
            stopReason: this.lastStopReason,
            isError: true,
            message: truncate(this.lastErrorMessage, MAX_MSG_LEN),
          };
        }
      }
      return null;
    }

    if (type === "agent_settled") {
      this.settledAborted = Boolean(event.aborted);
      if (this.settledAborted) {
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "system",
          isError: true,
          message: "Agent settled with aborted=true",
        };
      }
      return null;
    }

    if (type === "auto_retry_start") {
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "retry",
        message: `Auto-retry attempt ${String(event.attempt ?? "?")}/${String(event.maxAttempts ?? "?")}: ${String(event.errorMessage ?? "")}`,
      };
    }

    if (type === "auto_retry_end") {
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "retry",
        isError: event.success === false,
        message:
          event.success === true
            ? "Auto-retry succeeded"
            : `Auto-retry failed: ${String(event.finalError ?? "")}`,
      };
    }

    return null;
  }

  private applyUsage(raw: Record<string, unknown>): void {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const input = num(raw.input);
    const output = num(raw.output);
    const cacheRead = num(raw.cacheRead);
    const cacheWrite = num(raw.cacheWrite);
    const totalTokens = num(raw.totalTokens) || input + output + cacheRead + cacheWrite;
    let costTotal = 0;
    if (raw.cost && typeof raw.cost === "object") {
      costTotal = num((raw.cost as Record<string, unknown>).total);
    } else {
      costTotal = num(raw.cost);
    }
    this.usage = {
      input: Math.max(this.usage.input, input),
      output: Math.max(this.usage.output, output),
      cacheRead: Math.max(this.usage.cacheRead, cacheRead),
      cacheWrite: Math.max(this.usage.cacheWrite, cacheWrite),
      totalTokens: Math.max(this.usage.totalTokens, totalTokens),
      costTotal: Math.max(this.usage.costTotal, costTotal),
    };
  }

  getSummary(): ParsedSummary {
    return {
      sessionId: this.sessionId,
      lastStopReason: this.lastStopReason,
      lastErrorMessage: this.lastErrorMessage,
      settledAborted: this.settledAborted,
      finalResponse: this.finalResponse,
      usage: { ...this.usage },
      toolCallCount: this.toolCallCount,
      toolErrorCount: this.toolErrorCount,
    };
  }
}

/**
 * Evaluate true run completion using process exit + pi JSON stream state.
 */
export function evaluateRunOutcome(input: RunOutcomeInput): RunOutcome {
  if (input.manuallyStopped) {
    return { status: "stopped", reason: "Stopped by user or controller" };
  }
  if (input.timedOut) {
    return { status: "failed", reason: "Execution exceeded maxRuntimeSeconds" };
  }
  if (input.signal) {
    return { status: "failed", reason: `Terminated by signal ${input.signal}` };
  }
  if (input.exitCode !== 0) {
    return {
      status: "failed",
      reason: input.summary.lastErrorMessage || `pi exited with code ${String(input.exitCode)}`,
    };
  }
  if (input.summary.settledAborted) {
    return {
      status: "failed",
      reason: input.summary.lastErrorMessage || "pi agent_settled reported aborted=true",
    };
  }
  if (input.summary.lastStopReason !== "stop") {
    const reason = input.summary.lastStopReason
      ? `Assistant stopReason was "${input.summary.lastStopReason}"${input.summary.lastErrorMessage ? `: ${input.summary.lastErrorMessage}` : ""}`
      : input.summary.lastErrorMessage || "No completed assistant message observed";
    return { status: "failed", reason };
  }
  return { status: "completed" };
}
