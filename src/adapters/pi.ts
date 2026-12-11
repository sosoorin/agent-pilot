import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TimelineEntry, UsageSummary } from "../types.js";
import {
  emptyUsage,
  extractAssistantText,
  extractResultPreview,
  MAX_MSG_LEN,
  numOrZero,
  summarizeArgs,
  truncate,
} from "./stream-utils.js";
import type {
  BuildDispatchContext,
  BuildResumeContext,
  CliAdapter,
  CliCommandSpec,
  EngineInfo,
  EngineModelOption,
  ParsedSummary,
  RunOutcome,
  RunOutcomeInput,
  StreamParser,
} from "./types.js";

/**
 * Stateful line-by-line parser for `pi --mode json` stdout events.
 * Tracks true completion semantics (`stopReason`, `agent_settled.aborted`)
 * because `pi --mode json` exits with status 0 even on model/API errors.
 */
export class PiJsonStreamParser implements StreamParser {
  private seq = 0;
  private sessionId?: string;
  private lastStopReason?: string;
  private lastErrorMessage?: string;
  private settledAborted?: boolean;
  private finalResponse?: string;
  private toolCallCount = 0;
  private toolErrorCount = 0;
  private usage: UsageSummary = emptyUsage();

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
      const attempt = typeof event.attempt === "number" || typeof event.attempt === "string" ? String(event.attempt) : "?";
      const maxAttempts =
        typeof event.maxAttempts === "number" || typeof event.maxAttempts === "string"
          ? String(event.maxAttempts)
          : "?";
      const errMsg = typeof event.errorMessage === "string" ? event.errorMessage : "";
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "retry",
        message: `Auto-retry attempt ${attempt}/${maxAttempts}: ${errMsg}`,
      };
    }

    if (type === "auto_retry_end") {
      const finalError = typeof event.finalError === "string" ? event.finalError : "";
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "retry",
        isError: event.success === false,
        message:
          event.success === true
            ? "Auto-retry succeeded"
            : `Auto-retry failed: ${finalError}`,
      };
    }

    return null;
  }

  private applyUsage(raw: Record<string, unknown>): void {
    const input = numOrZero(raw.input);
    const output = numOrZero(raw.output);
    const cacheRead = numOrZero(raw.cacheRead);
    const cacheWrite = numOrZero(raw.cacheWrite);
    const totalTokens = numOrZero(raw.totalTokens) || input + output + cacheRead + cacheWrite;
    const costTotal =
      raw.cost && typeof raw.cost === "object"
        ? numOrZero((raw.cost as Record<string, unknown>).total)
        : numOrZero(raw.cost);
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
 * `pi --mode json` may exit 0 while the assistant actually errored, so the
 * assistant `stopReason` and `agent_settled.aborted` are authoritative.
 */
export function evaluatePiRunOutcome(input: RunOutcomeInput): RunOutcome {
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

export function resolvePiBinary(): string {
  if (process.env.PI_BIN && fs.existsSync(process.env.PI_BIN)) {
    return process.env.PI_BIN;
  }
  const candidates = ["/opt/homebrew/bin/pi", "/usr/local/bin/pi"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    if (found) return found;
  } catch {
    // Fall through to bare command name.
  }
  return "pi";
}

/** Parse the fixed-width-ish table printed by `pi --list-models`. */
export function parsePiListModels(raw: string): EngineModelOption[] {
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const models: EngineModelOption[] = [];

  for (const line of lines) {
    if (/^provider\s+model\s+/i.test(line)) continue;
    if (/^[-\s]+$/.test(line)) continue;
    const cols = line.split(/\s{2,}/).map((c) => c.trim());
    if (cols.every((c) => /^-+$/.test(c))) continue;
    if (cols.length >= 2) {
      const provider = cols[0];
      const model = cols[1];
      if (!provider || !model) continue;
      models.push({
        id: `${provider}/${model}`,
        label: model,
        provider,
        context: cols[2]?.trim(),
        maxOut: cols[3]?.trim(),
        thinking: cols[4]?.trim(),
        images: cols[5]?.trim(),
      });
    }
  }
  return models;
}

const PROFILE_TOOLS: Record<Exclude<BuildDispatchContext["toolProfile"], "custom">, string> = {
  code: "read,write,edit,bash,grep,find,ls",
  read_only: "read,grep,find,ls",
};

export function piProfileTools(profile: BuildDispatchContext["toolProfile"]): string {
  if (profile === "custom") return "";
  return PROFILE_TOOLS[profile];
}

export class PiAdapter implements CliAdapter {
  readonly engine = "pi" as const;
  readonly displayName = "Pi CLI";

  resolveBinary(): string {
    return resolvePiBinary();
  }

  listModels(_cwd?: string): EngineModelOption[] {
    const binary = this.resolveBinary();
    const raw = execFileSync(binary, ["--list-models"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parsePiListModels(raw);
  }

  fallbackAutoModel(): string {
    const models = this.listModels();
    if (models[0]?.id) return models[0].id;
    throw new Error(
      "No default pi model found. Pass 'model' explicitly, configure a tier via pilot_config_set, set AGENT_PILOT_DEFAULT_MODEL (or PI_PILOT_DEFAULT_MODEL), or configure a model in pi.",
    );
  }

  probe(_cwd?: string): EngineInfo {
    const binary = this.resolveBinary();
    const info: EngineInfo = {
      engine: "pi",
      displayName: this.displayName,
      kind: "cli",
      installed: false,
      binary,
      supportsThinking: true,
      supportsModelDiscovery: true,
      models: [],
    };
    try {
      info.version = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      info.installed = true;
    } catch (err) {
      info.error = err instanceof Error ? err.message : String(err);
      return info;
    }
    try {
      info.models = this.listModels();
    } catch (err) {
      info.error = err instanceof Error ? err.message : String(err);
    }
    return info;
  }

  buildDispatchCommand(ctx: BuildDispatchContext): CliCommandSpec {
    const model = ctx.model?.trim() || this.fallbackAutoModel();
    const tools = ctx.toolProfile === "custom" ? ctx.tools : piProfileTools(ctx.toolProfile);
    const argv: string[] = [
      "-p",
      "--mode",
      "json",
      "--model",
      model,
      "--tools",
      tools,
      "--session-dir",
      ctx.sessionDir,
    ];
    if (ctx.thinking) argv.push("--thinking", ctx.thinking);
    if (ctx.isolateContext) {
      argv.push("--no-extensions", "--no-mcp");
      if (!ctx.keepProjectContext) argv.push("--no-context-files");
    }
    argv.push("--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: this.buildEnv(ctx) };
  }

  buildResumeCommand(ctx: BuildResumeContext): CliCommandSpec {
    const model = ctx.model?.trim() || this.fallbackAutoModel();
    const tools = ctx.toolProfile === "custom" ? ctx.tools : piProfileTools(ctx.toolProfile);
    const sessionRef = ctx.sessionFile ?? ctx.sessionId;
    if (!sessionRef) {
      throw new Error("pi resume requires a sessionId or sessionFile");
    }
    const argv: string[] = ["-p", "--mode", "json", "--model", model, "--tools", tools];
    const sessionDir = ctx.sessionFile ? path.dirname(ctx.sessionFile) : ctx.sessionDir;
    if (sessionDir) {
      argv.push("--session-dir", sessionDir);
    }
    if (ctx.thinking) argv.push("--thinking", ctx.thinking);
    argv.push("--session", sessionRef);
    if (ctx.isolateContext) {
      argv.push("--no-extensions", "--no-mcp");
      if (!ctx.keepProjectContext) argv.push("--no-context-files");
    }
    argv.push("--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: this.buildEnv(ctx) };
  }

  private buildEnv(ctx: {
    isolateContext: boolean;
    keepProjectContext: boolean;
  }): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (ctx.keepProjectContext || !ctx.isolateContext) {
      env.PI_KANDER_RULES = "0";
    }
    return env;
  }

  createParser(): StreamParser {
    return new PiJsonStreamParser();
  }

  evaluateOutcome(input: RunOutcomeInput): RunOutcome {
    return evaluatePiRunOutcome(input);
  }
}
