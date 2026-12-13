import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type { ThinkingLevel, TimelineEntry, UsageSummary } from "../types.js";
import {
  emptyUsage,
  extractResultPreview,
  isAcceptableModelId,
  MAX_ARGS_LEN,
  MAX_MSG_LEN,
  mergeUsage,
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

export const AGY_CLI_MODELS_TIMEOUT_MS = 12_000;
export const AGY_CLI_MODELS_CACHE_TTL_MS = 5 * 60_000;
export const AGY_CLI_MODELS_FAILURE_CACHE_TTL_MS = 30_000;
const MAX_MODELS_CACHE_ENTRIES = 16;

export interface AgyCliAdapterOptions {
  modelsTimeoutMs?: number;
  modelsCacheTtlMs?: number;
  modelsFailureCacheTtlMs?: number;
  now?: () => number;
}

export const AGY_CLI_PRESET_MODELS: EngineModelOption[] = [
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (xhigh)", provider: "google" },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (high)", provider: "google" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (medium)", provider: "google" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (low)", provider: "google" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (high)", provider: "google" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (medium)", provider: "google" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (high)", provider: "google" },
  { id: "gemini-pro-orchestrator-neon", label: "Gemini Pro Orchestrator Neon", provider: "google" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (high)", provider: "anthropic" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (medium)", provider: "anthropic" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (high)", provider: "anthropic" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (medium)", provider: "anthropic" },
];

const AGY_CLI_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      "write_file(*)",
      "command(*)",
      "mcp(*)",
      "read_url(*)",
      "execute_url(*)",
    ],
  },
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
});

const MAX_RESPONSE_BUFFER_CHARS = 512 * 1024;
const MAX_MODEL_LABEL_LEN = 256;
const MODEL_LABEL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

const AGY_SUMMARY_KEYS = [
  "CommandLine",
  "AbsolutePath",
  "TargetFile",
  "DirectoryPath",
  "Path",
  "Query",
] as const;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function inferAgyCliProvider(id: string): string {
  const lower = id.toLowerCase();
  if (lower.startsWith("claude-")) return "anthropic";
  if (lower.startsWith("gemini-")) return "google";
  return "antigravity";
}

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

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveAgyCliBinary(): string {
  const override = process.env.AGY_CLI_BIN;
  if (override && isExistingFile(override)) {
    return override;
  }
  const candidates = ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return candidate;
  }
  try {
    const found = execFileSync("which", ["agy"], { encoding: "utf8" }).trim();
    if (found && isExistingFile(found)) return found;
  } catch {
    // Fall through to bare command name.
  }
  return "agy";
}

function sanitizeAgyCliLabel(rawLabel: string, fallbackId: string): string {
  const cleaned = rawLabel
    .replace(MODEL_LABEL_CONTROL_RE, "")
    .trim()
    .slice(0, MAX_MODEL_LABEL_LEN)
    .trim();
  return cleaned || fallbackId;
}

/**
 * Parse `agy models` stdout (both piped `<id>\t<label>` and TTY `<id>  +<label>`).
 * Strips ANSI escapes and `\r` spinner prefixes, skips progress noise,
 * validates model IDs, deduplicates, and infers provider metadata.
 */
export function parseAgyCliModels(raw: string): EngineModelOption[] {
  const models: EngineModelOption[] = [];
  const seen = new Set<string>();

  for (const rawLine of raw.replace(/\r\n/g, "\n").split("\n")) {
    const crSegments = rawLine
      .split("\r")
      .map((seg) => stripAnsi(seg).trim())
      .filter(Boolean);
    const line = crSegments[crSegments.length - 1] ?? "";
    if (!line) continue;
    if (/fetching\s+available\s+models/i.test(line)) continue;
    if (/^(?:[\u2800-\u28ff]|[|/\\-])(?:\s|$)/.test(line)) continue;
    if (/^[-=_]+$/.test(line)) continue;
    if (/^(?:id|model)\s+(?:name|label|description)$/i.test(line)) continue;

    let id: string;
    let label: string;
    const tabIdx = line.indexOf("\t");
    if (tabIdx >= 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const ttyMatch = /^(\S+)\s{2,}(.+)$/.exec(line);
      if (!ttyMatch || ttyMatch[1] === undefined || ttyMatch[2] === undefined) {
        continue;
      }
      id = ttyMatch[1].trim();
      label = ttyMatch[2].trim();
    }

    if (!isAcceptableModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: sanitizeAgyCliLabel(label, id),
      provider: inferAgyCliProvider(id),
    });
  }

  return models;
}

export function agyCliEffort(thinking?: ThinkingLevel): string | undefined {
  if (!thinking) return undefined;
  if (thinking === "off") return "none";
  if (thinking === "minimal") return "low";
  return thinking;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function extractErrorText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  const rec = asRecord(value);
  if (!rec) return undefined;
  const direct = firstString(rec.message, rec.error, rec.detail, rec.reason);
  if (direct) return direct;
  try {
    const serialized = JSON.stringify(rec);
    return serialized && serialized !== "{}" ? serialized : undefined;
  } catch {
    return undefined;
  }
}

function hasTruthyError(err: unknown): boolean {
  if (err === undefined || err === null || err === false) return false;
  if (typeof err === "string") return err.trim().length > 0;
  return true;
}

function summarizeAgyToolArgs(params: unknown): string | undefined {
  const rec = asRecord(params);
  if (rec) {
    for (const key of AGY_SUMMARY_KEYS) {
      const value = rec[key];
      if (typeof value === "string" && value.trim()) {
        return truncate(value, MAX_ARGS_LEN);
      }
    }
  }
  return summarizeArgs(params);
}

function parseAgyUsage(raw: unknown): UsageSummary | null {
  const u = asRecord(raw);
  if (!u) return null;
  const input = numOrZero(u.input_tokens);
  const output = numOrZero(u.output_tokens);
  const cacheRead = numOrZero(u.cache_read_tokens);
  const cacheWrite = numOrZero(u.cache_write_tokens);
  const totalTokens =
    numOrZero(u.total_tokens) || input + output + cacheRead + cacheWrite;
  const costTotal = numOrZero(u.cost_total ?? u.total_cost_usd ?? u.cost);
  return { input, output, cacheRead, cacheWrite, totalTokens, costTotal };
}

/**
 * Line parser for `agy --output-format stream-json`.
 * Tracks `init`, `step_update` (`tool`, `agent_response`, error states),
 * `error`, and `result` events including `denied_actions` failures.
 */
export class AgyCliJsonStreamParser implements StreamParser {
  private seq = 0;
  private sessionId?: string;
  private lastStopReason?: string;
  private lastErrorMessage?: string;
  private finalResponse?: string;
  private isError?: boolean;
  private toolCallCount = 0;
  private toolErrorCount = 0;
  private usage: UsageSummary = emptyUsage();
  private readonly startedToolSteps = new Set<number>();
  private readonly endedToolSteps = new Set<number>();
  private readonly usageRecordedSteps = new Set<number>();
  private readonly responseBuffers = new Map<number, string>();

  feedLine(rawLine: string): TimelineEntry | null {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return null;

    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(line);
      const rec = asRecord(raw);
      if (!rec) return null;
      parsed = rec;
    } catch {
      return null;
    }

    const now = new Date().toISOString();
    this.updateSessionId(parsed.conversation_id);

    const eventType = parsed.event;

    if (eventType === "init") {
      const initObj = asRecord(parsed.init);
      this.updateSessionId(initObj?.conversation_id, parsed.conversation_id);
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "session",
        message: `Session initialized (${this.sessionId ?? "unknown"})`,
      };
    }

    if (eventType === "step_update") {
      const step = asRecord(parsed.step_update) ?? parsed;
      this.updateSessionId(step.conversation_id, parsed.conversation_id);

      const hasStepIndex =
        typeof step.step_index === "number" && Number.isFinite(step.step_index);
      const stepIndex = hasStepIndex ? (step.step_index as number) : -1;
      const stepType = typeof step.step_type === "string" ? step.step_type : "";
      const state = typeof step.state === "string" ? step.state : "";
      const toolInfo = asRecord(step.tool_info);

      if (stepType === "tool") {
        const toolName = firstString(step.tool_name, toolInfo?.name) ?? "tool";
        const toolCallId = hasStepIndex ? `step-${stepIndex}` : undefined;
        const isTerminal =
          state === "DONE" ||
          state === "ERROR" ||
          state === "FAILED" ||
          state === "CANCELLED";

        if (isTerminal) {
          if (hasStepIndex && this.endedToolSteps.has(stepIndex)) {
            return null;
          }
          if (hasStepIndex) {
            this.endedToolSteps.add(stepIndex);
            if (!this.startedToolSteps.has(stepIndex)) {
              this.startedToolSteps.add(stepIndex);
              this.toolCallCount += 1;
            }
          } else {
            this.toolCallCount += 1;
          }

          const isToolError =
            state === "ERROR" ||
            state === "FAILED" ||
            hasTruthyError(toolInfo?.error);
          if (isToolError) this.toolErrorCount += 1;

          const durationMs =
            typeof step.duration_seconds === "number" &&
            Number.isFinite(step.duration_seconds)
              ? Math.round(step.duration_seconds * 1000)
              : undefined;
          const resultPreview = hasTruthyError(toolInfo?.error)
            ? extractResultPreview(toolInfo?.error)
            : extractResultPreview(toolInfo?.output);

          return {
            seq: ++this.seq,
            timestamp: now,
            kind: "tool_end",
            toolCallId,
            toolName,
            durationMs,
            isError: isToolError,
            resultPreview,
          };
        }

        if (hasStepIndex && this.startedToolSteps.has(stepIndex)) {
          return null;
        }
        if (hasStepIndex) this.startedToolSteps.add(stepIndex);
        this.toolCallCount += 1;
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "tool_start",
          toolCallId,
          toolName,
          argsSummary: summarizeAgyToolArgs(toolInfo?.parameters ?? step.parameters),
        };
      }

      if (state === "ERROR" || state === "FAILED") {
        this.responseBuffers.delete(stepIndex);
        const errMsg =
          extractErrorText(step.error) ??
          extractErrorText(step.error_message) ??
          extractErrorText(step.message) ??
          extractErrorText(toolInfo?.error) ??
          `agy-cli ${stepType || "step"} failed (${state})`;
        this.lastErrorMessage = errMsg;
        this.lastStopReason = "error";
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "system",
          isError: true,
          message: truncate(errMsg, MAX_MSG_LEN),
        };
      }

      if (stepType === "agent_response") {
        if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
          const existing = this.responseBuffers.get(stepIndex) ?? "";
          const remaining = MAX_RESPONSE_BUFFER_CHARS - existing.length;
          if (remaining > 0) {
            const delta =
              step.text_delta.length > remaining
                ? step.text_delta.slice(0, remaining)
                : step.text_delta;
            this.responseBuffers.set(stepIndex, existing + delta);
          }
        }
        if (state === "DONE") {
          this.accumulateStepUsage(
            stepIndex,
            hasStepIndex,
            step.usage ?? step.stats ?? parsed.usage ?? parsed.stats,
          );
          const buffered = this.responseBuffers.get(stepIndex) ?? "";
          this.responseBuffers.delete(stepIndex);
          const text = buffered.trim();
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
        }
        return null;
      }

      if (state === "DONE") {
        this.accumulateStepUsage(
          stepIndex,
          hasStepIndex,
          step.usage ?? step.stats ?? parsed.usage ?? parsed.stats,
        );
      }
      return null;
    }

    if (eventType === "error") {
      const errObj = asRecord(parsed.error);
      this.updateSessionId(errObj?.conversation_id, parsed.conversation_id);
      const errMsg =
        extractErrorText(parsed.error) ??
        extractErrorText(parsed.message) ??
        "agy-cli error";
      this.lastErrorMessage = errMsg;
      this.isError = true;
      this.lastStopReason = "error";
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "system",
        isError: true,
        message: truncate(errMsg, MAX_MSG_LEN),
      };
    }

    if (eventType === "result") {
      const res = asRecord(parsed.result) ?? parsed;
      this.updateSessionId(res.conversation_id, parsed.conversation_id);

      const resUsage = parseAgyUsage(res.usage ?? res.stats ?? parsed.usage ?? parsed.stats);
      if (resUsage) {
        this.usage = mergeUsage(this.usage, resUsage);
      }

      const status = typeof res.status === "string" ? res.status : undefined;
      const responseText = typeof res.response === "string" ? res.response.trim() : "";
      const deniedActions = Array.isArray(res.denied_actions) ? res.denied_actions : [];

      if (status !== "SUCCESS") {
        if (responseText) this.finalResponse = responseText;
        const errMsg =
          extractErrorText(res.error) ??
          extractErrorText(res.message) ??
          (responseText || undefined) ??
          extractErrorText(parsed.error) ??
          extractErrorText(parsed.message) ??
          `agy-cli result status was "${status ?? "unknown"}"`;
        this.lastErrorMessage = errMsg;
        this.isError = true;
        this.lastStopReason = "error";
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "system",
          isError: true,
          message: truncate(errMsg, MAX_MSG_LEN),
        };
      }

      if (deniedActions.length > 0 && !responseText) {
        const deniedLabels = deniedActions
          .map((item) => {
            if (typeof item === "string") return item.trim() || undefined;
            const rec = asRecord(item);
            if (!rec) return undefined;
            return firstString(rec.display_name, rec.action);
          })
          .filter((label): label is string => Boolean(label));
        const errMsg =
          deniedLabels.length > 0
            ? `agy-cli blocked by denied action(s): ${deniedLabels.join(", ")}`
            : "agy-cli reported denied actions with empty response";
        this.lastErrorMessage = errMsg;
        this.isError = true;
        this.lastStopReason = "error";
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "system",
          isError: true,
          message: truncate(errMsg, MAX_MSG_LEN),
        };
      }

      this.isError = false;
      this.lastStopReason = "stop";
      if (responseText) this.finalResponse = responseText;
      return null;
    }

    return null;
  }

  private updateSessionId(...values: unknown[]): void {
    const cid = firstString(...values);
    if (cid && isAcceptableModelId(cid)) {
      this.sessionId = cid;
    }
  }

  private accumulateStepUsage(
    stepIndex: number,
    hasStepIndex: boolean,
    rawUsage: unknown,
  ): void {
    if (hasStepIndex && this.usageRecordedSteps.has(stepIndex)) return;
    const stepUsage = parseAgyUsage(rawUsage);
    if (!stepUsage) return;
    if (hasStepIndex) this.usageRecordedSteps.add(stepIndex);
    this.usage = {
      input: this.usage.input + stepUsage.input,
      output: this.usage.output + stepUsage.output,
      cacheRead: this.usage.cacheRead + stepUsage.cacheRead,
      cacheWrite: this.usage.cacheWrite + stepUsage.cacheWrite,
      totalTokens: this.usage.totalTokens + stepUsage.totalTokens,
      costTotal: this.usage.costTotal + stepUsage.costTotal,
    };
  }

  getSummary(): ParsedSummary {
    return {
      sessionId: this.sessionId,
      lastStopReason: this.lastStopReason,
      lastErrorMessage: this.lastErrorMessage,
      finalResponse: this.finalResponse,
      isError: this.isError,
      usage: { ...this.usage },
      toolCallCount: this.toolCallCount,
      toolErrorCount: this.toolErrorCount,
    };
  }
}

export function evaluateAgyCliRunOutcome(input: RunOutcomeInput): RunOutcome {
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
        input.summary.lastErrorMessage ||
        `agy-cli exited with code ${String(input.exitCode)}`,
    };
  }
  if (input.summary.isError === true) {
    return {
      status: "failed",
      reason: input.summary.lastErrorMessage || "agy-cli reported an error",
    };
  }
  if (input.summary.lastStopReason === "error") {
    return {
      status: "failed",
      reason: input.summary.lastErrorMessage || "agy-cli ended with error",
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

function assertSafePrompt(prompt: string): void {
  if (prompt.includes("\0")) {
    throw new Error("Invalid agy-cli prompt: embedded NUL byte is not allowed");
  }
}

function agyCliPermissionFlags(toolProfile: BuildDispatchContext["toolProfile"]): string[] {
  if (toolProfile === "read_only") {
    return ["--sandbox", "--settings", AGY_CLI_READ_ONLY_SETTINGS];
  }
  if (toolProfile === "code") {
    return ["--dangerously-skip-permissions"];
  }
  throw new Error(
    'agy-cli does not support toolProfile="custom" because the agy CLI has no per-tool allowlist flag. Use toolProfile="code" or "read_only", or run with pi/claude.',
  );
}

function buildSharedArgs(ctx: {
  model?: string;
  thinking?: ThinkingLevel;
  toolProfile: BuildDispatchContext["toolProfile"];
  isolateContext: boolean;
}): string[] {
  const argv: string[] = ["--output-format", "stream-json"];
  const model = ctx.model?.trim();
  if (model && model !== "default") {
    if (!isAcceptableModelId(model)) {
      throw new Error(`Invalid agy-cli model ID: ${model}`);
    }
    argv.push("--model", model);
  }
  const effort = agyCliEffort(ctx.thinking);
  if (effort) argv.push("--effort", effort);
  argv.push(...agyCliPermissionFlags(ctx.toolProfile));
  if (ctx.isolateContext) argv.push("--disable-slash-commands");
  return argv;
}

interface ModelsCacheEntry {
  models: EngineModelOption[];
  expiresAt: number;
}

function resolvePositiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function resolveNonNegativeMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

export class AgyCliAdapter implements CliAdapter {
  readonly engine = "agy-cli" as const;
  readonly displayName = "Antigravity CLI";

  private readonly modelsTimeoutMs: number;
  private readonly modelsCacheTtlMs: number;
  private readonly modelsFailureCacheTtlMs: number;
  private readonly now: () => number;
  private readonly modelsCache = new Map<string, ModelsCacheEntry>();

  constructor(options: AgyCliAdapterOptions = {}) {
    this.modelsTimeoutMs = resolvePositiveMs(
      options.modelsTimeoutMs,
      AGY_CLI_MODELS_TIMEOUT_MS,
    );
    this.modelsCacheTtlMs = resolveNonNegativeMs(
      options.modelsCacheTtlMs,
      AGY_CLI_MODELS_CACHE_TTL_MS,
    );
    this.modelsFailureCacheTtlMs = resolveNonNegativeMs(
      options.modelsFailureCacheTtlMs,
      AGY_CLI_MODELS_FAILURE_CACHE_TTL_MS,
    );
    this.now = typeof options.now === "function" ? options.now : Date.now;
  }

  resolveBinary(): string {
    return resolveAgyCliBinary();
  }

  private discoverCliModels(binary: string): EngineModelOption[] {
    const cached = this.modelsCache.get(binary);
    if (cached) {
      if (this.now() < cached.expiresAt) {
        return cached.models.map((m) => ({ ...m }));
      }
      this.modelsCache.delete(binary);
    }

    let discovered: EngineModelOption[];
    try {
      const raw = execFileSync(binary, ["models"], {
        encoding: "utf8",
        timeout: this.modelsTimeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      });
      discovered = parseAgyCliModels(raw);
    } catch {
      discovered = [];
    }

    const ttl =
      discovered.length > 0 ? this.modelsCacheTtlMs : this.modelsFailureCacheTtlMs;
    if (ttl > 0) {
      if (!this.modelsCache.has(binary) && this.modelsCache.size >= MAX_MODELS_CACHE_ENTRIES) {
        const oldestKey = this.modelsCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.modelsCache.delete(oldestKey);
        }
      }
      this.modelsCache.set(binary, {
        models: discovered.map((m) => ({ ...m })),
        expiresAt: this.now() + ttl,
      });
    }

    return discovered.map((m) => ({ ...m }));
  }

  listModels(_cwd?: string): EngineModelOption[] {
    const discovered = this.discoverCliModels(this.resolveBinary());
    if (discovered.length > 0) {
      return mergeWithPresets(discovered, AGY_CLI_PRESET_MODELS);
    }
    return AGY_CLI_PRESET_MODELS.map((m) => ({ ...m }));
  }

  fallbackAutoModel(): string {
    return "default";
  }

  probe(_cwd?: string): EngineInfo {
    const binary = this.resolveBinary();
    const info: EngineInfo = {
      engine: "agy-cli",
      displayName: this.displayName,
      kind: "cli",
      installed: false,
      binary,
      supportsThinking: true,
      supportsModelDiscovery: false,
      models: AGY_CLI_PRESET_MODELS.map((m) => ({ ...m })),
    };

    try {
      info.version = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      info.installed = true;
    } catch (err) {
      info.error = err instanceof Error ? err.message : String(err);
      return info;
    }

    const discovered = this.discoverCliModels(binary);
    if (discovered.length > 0) {
      info.supportsModelDiscovery = true;
      info.models = mergeWithPresets(discovered, AGY_CLI_PRESET_MODELS);
    }
    return info;
  }

  buildDispatchCommand(ctx: BuildDispatchContext): CliCommandSpec {
    assertSafePrompt(ctx.prompt);
    const argv = buildSharedArgs(ctx);
    argv.push(`--print=${ctx.prompt}`);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  buildResumeCommand(ctx: BuildResumeContext): CliCommandSpec {
    assertSafePrompt(ctx.prompt);
    const sessionRef = ctx.sessionId?.trim() || ctx.sessionFile?.trim();
    if (!sessionRef) {
      throw new Error("agy-cli resume requires a sessionId");
    }
    if (!isAcceptableModelId(sessionRef)) {
      throw new Error(`Invalid agy-cli sessionId: ${sessionRef}`);
    }
    const argv = buildSharedArgs(ctx);
    argv.push("--resume", sessionRef, `--print=${ctx.prompt}`);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  createParser(): StreamParser {
    return new AgyCliJsonStreamParser();
  }

  evaluateOutcome(input: RunOutcomeInput): RunOutcome {
    return evaluateAgyCliRunOutcome(input);
  }
}
