import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel, TimelineEntry, UsageSummary } from "../types.js";
import {
  emptyUsage,
  extractResultPreview,
  isAcceptableModelId,
  MAX_MSG_LEN,
  numOrZero,
  readBoundedTextFile,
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

const CLAUDE_PRESET_MODELS: EngineModelOption[] = [
  { id: "sonnet", label: "Sonnet", provider: "anthropic" },
  { id: "opus", label: "Opus", provider: "anthropic" },
  { id: "haiku", label: "Haiku", provider: "anthropic" },
  { id: "fable", label: "Fable", provider: "anthropic" },
  { id: "best", label: "Best", provider: "anthropic" },
];

/**
 * Env keys that name a model. Everything else in `env` (API keys, auth tokens,
 * base URLs, ...) is deliberately never read or surfaced.
 */
const CLAUDE_ENV_MODEL_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
] as const;

const LOCAL_CONFIG_PROVIDER = "local-config";

function readJsonObjectFile(filePath: string): Record<string, unknown> | null {
  const raw = readBoundedTextFile(filePath);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    // Malformed JSON: silently ignore.
    return null;
  }
}

function pushModelCandidate(
  out: EngineModelOption[],
  seen: Set<string>,
  value: unknown,
  sourceLabel: string,
): void {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (!isAcceptableModelId(id)) return;
  if (id === "default" || seen.has(id)) return;
  seen.add(id);
  out.push({
    id,
    label: `${id} (${sourceLabel})`,
    provider: LOCAL_CONFIG_PROVIDER,
  });
}

/** Merge discovered models ahead of the built-in aliases (first id wins). */
function mergeWithPresets(
  discovered: EngineModelOption[],
  presets: EngineModelOption[],
): EngineModelOption[] {
  const merged = [...discovered];
  const seen = new Set(discovered.map((m) => m.id));
  for (const preset of presets) {
    if (seen.has(preset.id)) continue;
    seen.add(preset.id);
    merged.push({ ...preset });
  }
  return merged;
}

/**
 * Read-only discovery of Claude Code model configuration from local settings.
 *
 * Precedence (first wins): project-local settings -> project settings ->
 * user-global settings -> process env. Only non-secret model fields are read;
 * credentials are never inspected or returned.
 */
export function discoverClaudeLocalModels(options: {
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
} = {}): EngineModelOption[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const models: EngineModelOption[] = [];
  const seen = new Set<string>();

  const sources: { filePath: string; label: string }[] = [];
  if (options.cwd) {
    sources.push({
      filePath: path.join(options.cwd, ".claude", "settings.local.json"),
      label: "settings.local.json",
    });
    sources.push({
      filePath: path.join(options.cwd, ".claude", "settings.json"),
      label: "settings.json",
    });
  }
  sources.push({
    filePath: path.join(homeDir, ".claude", "settings.json"),
    label: "settings.json",
  });

  for (const source of sources) {
    const data = readJsonObjectFile(source.filePath);
    if (!data) continue;

    pushModelCandidate(models, seen, data.model, source.label);

    if (Array.isArray(data.availableModels)) {
      for (const candidate of data.availableModels) {
        pushModelCandidate(models, seen, candidate, source.label);
      }
    }

    const envBlock = data.env;
    if (envBlock && typeof envBlock === "object" && !Array.isArray(envBlock)) {
      const block = envBlock as Record<string, unknown>;
      for (const key of CLAUDE_ENV_MODEL_KEYS) {
        pushModelCandidate(models, seen, block[key], source.label);
      }
    }
  }

  for (const key of CLAUDE_ENV_MODEL_KEYS) {
    pushModelCandidate(models, seen, env[key], "env");
  }

  return models;
}

const READ_ONLY_TOOLS = "Read,Grep,Glob";

export function resolveClaudeBinary(): string {
  if (process.env.CLAUDE_BIN && fs.existsSync(process.env.CLAUDE_BIN)) {
    return process.env.CLAUDE_BIN;
  }
  const candidates = ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
    if (found) return found;
  } catch {
    // Fall through to bare command name.
  }
  return "claude";
}

function claudeToolsFor(profile: BuildDispatchContext["toolProfile"], tools: string): string {
  if (profile === "read_only") return READ_ONLY_TOOLS;
  if (profile === "code") return "default";
  return tools;
}

function claudeEffort(thinking?: ThinkingLevel): string | undefined {
  if (!thinking || thinking === "off") return undefined;
  if (thinking === "minimal") return "low";
  return thinking;
}

function claudePermissionFlags(profile: BuildDispatchContext["toolProfile"]): string[] {
  if (profile === "read_only") {
    return ["--permission-mode", "plan", "--permission-prompts", "none"];
  }
  return ["--permission-mode", "bypassPermissions", "--permission-prompts", "none"];
}

/**
 * NOTE: isolation deliberately uses `--strict-mcp-config` +
 * `--disable-slash-commands`. We must never pass `--bare`, because that flag
 * disables OAuth/keychain auth and breaks headless runs.
 */
function claudeIsolationFlags(ctx: { isolateContext: boolean }): string[] {
  return ctx.isolateContext ? ["--strict-mcp-config", "--disable-slash-commands"] : [];
}

/**
 * Line parser for `claude -p --output-format stream-json --verbose`.
 * Claude emits `system` (init), `assistant`, `user` (tool results), and a
 * final `result` event that carries cost/usage and the success subtype.
 */
export class ClaudeJsonStreamParser implements StreamParser {
  private seq = 0;
  private sessionId?: string;
  private lastStopReason?: string;
  private lastErrorMessage?: string;
  private finalResponse?: string;
  private isError?: boolean;
  private errorSubtype?: string;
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

    if (type === "system") {
      if (typeof event.session_id === "string") this.sessionId = event.session_id;
      if (event.subtype === "init") {
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "session",
          message: `Session initialized (${this.sessionId ?? "unknown"})`,
        };
      }
      return null;
    }

    if (type === "assistant" && event.message && typeof event.message === "object") {
      const msg = event.message as Record<string, unknown>;
      if (typeof event.session_id === "string") this.sessionId = event.session_id;
      this.applyUsage(msg.usage);

      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let toolEntry: TimelineEntry | null = null;
      const texts: string[] = [];

      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use" && typeof b.name === "string") {
          this.toolCallCount += 1;
          if (!toolEntry) {
            toolEntry = {
              seq: ++this.seq,
              timestamp: now,
              kind: "tool_start",
              toolCallId: typeof b.id === "string" ? b.id : undefined,
              toolName: b.name,
              argsSummary: summarizeArgs(b.input),
            };
          }
        } else if (b.type === "text" && typeof b.text === "string") {
          texts.push(b.text);
        }
      }

      const text = texts.join("\n").trim();
      if (text) this.finalResponse = text;
      if (toolEntry) return toolEntry;
      if (text) {
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "assistant",
          stopReason: this.lastStopReason,
          message: truncate(text, MAX_MSG_LEN),
        };
      }
      return null;
    }

    if (type === "user" && event.message && typeof event.message === "object") {
      const msg = event.message as Record<string, unknown>;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let resultEntry: TimelineEntry | null = null;
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "tool_result") continue;
        const isError = Boolean(b.is_error);
        if (isError) this.toolErrorCount += 1;
        if (!resultEntry) {
          resultEntry = {
            seq: ++this.seq,
            timestamp: now,
            kind: "tool_end",
            toolCallId: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined,
            isError,
            resultPreview: extractResultPreview(b.content),
          };
        }
      }
      return resultEntry;
    }

    if (type === "result") {
      if (typeof event.session_id === "string") this.sessionId = event.session_id;
      if (typeof event.subtype === "string") {
        this.errorSubtype = event.subtype;
        this.lastStopReason = event.subtype === "success" ? "stop" : "error";
      }
      this.isError = event.is_error === true;
      const cost = numOrZero(event.total_cost_usd);
      this.applyUsage(event.usage, cost);
      if (typeof event.result === "string" && event.result.trim()) {
        this.finalResponse = event.result.trim();
      }
      if (this.isError) {
        this.lastErrorMessage =
          typeof event.result === "string" && event.result.trim()
            ? event.result.trim()
            : `Claude result is_error=true (subtype: ${this.errorSubtype ?? "unknown"})`;
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "system",
          isError: true,
          message: truncate(this.lastErrorMessage, MAX_MSG_LEN),
        };
      }
      return null;
    }

    return null;
  }

  private applyUsage(raw: unknown, costTotal = 0): void {
    if (!raw || typeof raw !== "object") {
      if (costTotal > 0) {
        this.usage = { ...this.usage, costTotal: Math.max(this.usage.costTotal, costTotal) };
      }
      return;
    }
    const u = raw as Record<string, unknown>;
    const input = numOrZero(u.input_tokens);
    const output = numOrZero(u.output_tokens);
    const cacheRead = numOrZero(u.cache_read_input_tokens);
    const cacheWrite = numOrZero(u.cache_creation_input_tokens);
    const totalTokens =
      numOrZero(u.total_tokens) || input + output + cacheRead + cacheWrite;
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
      finalResponse: this.finalResponse,
      isError: this.isError,
      errorSubtype: this.errorSubtype,
      usage: { ...this.usage },
      toolCallCount: this.toolCallCount,
      toolErrorCount: this.toolErrorCount,
    };
  }
}

export function evaluateClaudeRunOutcome(input: RunOutcomeInput): RunOutcome {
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
      reason:
        input.summary.lastErrorMessage || `claude exited with code ${String(input.exitCode)}`,
    };
  }
  if (input.summary.isError === true) {
    return {
      status: "failed",
      reason: input.summary.lastErrorMessage || "claude reported is_error=true",
    };
  }
  const subtype = input.summary.errorSubtype;
  if (subtype !== undefined && subtype !== "success") {
    return {
      status: "failed",
      reason:
        input.summary.lastErrorMessage ||
        `claude result subtype was "${subtype}"${input.summary.lastErrorMessage ? `: ${input.summary.lastErrorMessage}` : ""}`,
    };
  }
  if (input.summary.finalResponse || input.summary.lastStopReason === "stop") {
    return { status: "completed" };
  }
  return {
    status: "failed",
    reason: input.summary.lastErrorMessage || "No completed assistant message observed",
  };
}

export class ClaudeAdapter implements CliAdapter {
  readonly engine = "claude" as const;
  readonly displayName = "Claude Code";

  resolveBinary(): string {
    return resolveClaudeBinary();
  }

  listModels(cwd?: string): EngineModelOption[] {
    return mergeWithPresets(discoverClaudeLocalModels({ cwd }), CLAUDE_PRESET_MODELS);
  }

  fallbackAutoModel(): string {
    return "default";
  }

  probe(cwd?: string): EngineInfo {
    const binary = this.resolveBinary();
    const discovered = discoverClaudeLocalModels({ cwd });
    const info: EngineInfo = {
      engine: "claude",
      displayName: this.displayName,
      kind: "cli",
      installed: false,
      binary,
      supportsThinking: true,
      supportsModelDiscovery: discovered.length > 0,
      models: mergeWithPresets(discovered, CLAUDE_PRESET_MODELS),
    };
    try {
      info.version = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      info.installed = true;
    } catch (err) {
      info.error = err instanceof Error ? err.message : String(err);
    }
    return info;
  }

  private baseArgs(ctx: {
    tools: string;
    toolProfile: BuildDispatchContext["toolProfile"];
    thinking?: ThinkingLevel;
    isolateContext: boolean;
  }): string[] {
    const argv: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      claudeToolsFor(ctx.toolProfile, ctx.tools),
    ];
    return argv;
  }

  buildDispatchCommand(ctx: BuildDispatchContext): CliCommandSpec {
    const argv = this.baseArgs(ctx);
    const model = ctx.model?.trim();
    if (model && model !== "default") {
      argv.push("--model", model);
    }
    const effort = claudeEffort(ctx.thinking);
    if (effort) argv.push("--effort", effort);
    argv.push(...claudePermissionFlags(ctx.toolProfile));
    argv.push(...claudeIsolationFlags(ctx));
    argv.push("--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  buildResumeCommand(ctx: BuildResumeContext): CliCommandSpec {
    const sessionRef = ctx.sessionId ?? ctx.sessionFile;
    if (!sessionRef) {
      throw new Error("claude resume requires a sessionId");
    }
    const argv = this.baseArgs(ctx);
    const model = ctx.model?.trim();
    if (model && model !== "default") {
      argv.push("--model", model);
    }
    const effort = claudeEffort(ctx.thinking);
    if (effort) argv.push("--effort", effort);
    argv.push(...claudePermissionFlags(ctx.toolProfile));
    argv.push(...claudeIsolationFlags(ctx));
    argv.push("--resume", sessionRef, "--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  createParser(): StreamParser {
    return new ClaudeJsonStreamParser();
  }

  evaluateOutcome(input: RunOutcomeInput): RunOutcome {
    return evaluateClaudeRunOutcome(input);
  }
}
