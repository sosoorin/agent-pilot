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

const CODEX_PRESET_MODELS: EngineModelOption[] = [
  { id: "gpt-5-codex", label: "GPT-5 Codex", provider: "openai" },
  { id: "o3", label: "o3", provider: "openai" },
  { id: "o4-mini", label: "o4-mini", provider: "openai" },
  { id: "gpt-4.1", label: "GPT-4.1", provider: "openai" },
];

const CODEX_ENV_MODEL_KEYS = ["CODEX_MODEL", "OPENAI_MODEL"] as const;

const LOCAL_CONFIG_PROVIDER = "local-config";

/** Strip a TOML `#` comment while respecting quoted strings. */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Parse a quoted TOML string value (`"x"` or `'x'`); ignore anything else. */
function parseQuotedTomlValue(raw: string): string | null {
  const value = raw.trim();
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return null;
  const end = value.indexOf(quote, 1);
  if (end < 0) return null;
  const inner = value.slice(1, end).trim();
  return inner || null;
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

/** Merge discovered models ahead of the built-in presets (first id wins). */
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
 * Parse a TOML table header without regex backtracking: plain bracket slicing
 * on the already-trimmed line. Returns `null` when the line is not a header.
 */
function parseTomlSectionHeader(line: string): string | null {
  if (line.startsWith("[[") && line.endsWith("]]") && line.length >= 4) {
    const inner = line.slice(2, -2);
    if (inner.includes("[") || inner.includes("]")) return null;
    const name = inner.trim();
    return name || null;
  }
  if (line.startsWith("[") && line.endsWith("]") && line.length >= 2) {
    const inner = line.slice(1, -1);
    if (inner.includes("[") || inner.includes("]")) return null;
    const name = inner.trim();
    return name || null;
  }
  return null;
}

/**
 * `[profiles.<name>]` only: nested sub-tables such as
 * `[profiles.foo.headers]` do not qualify.
 */
function isProfileSection(section: string): boolean {
  const prefix = "profiles.";
  if (!section.startsWith(prefix)) return false;
  const name = section.slice(prefix.length);
  return name.length > 0 && !name.includes(".");
}

interface CodexConfigScan {
  /** Models declared at the top level (no section). */
  topLevel: string[];
  /** Models declared inside `[profiles.*]` sections. */
  profiles: string[];
}

function scanCodexConfigToml(filePath: string): CodexConfigScan | null {
  const raw = readBoundedTextFile(filePath);
  if (raw === null) return null;

  const scan: CodexConfigScan = { topLevel: [], profiles: [] };
  let section = "";

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const header = parseTomlSectionHeader(line);
    if (header !== null) {
      section = header;
      continue;
    }

    const assignment = /^model\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const rawValue = assignment[1];
    if (rawValue === undefined) continue;

    const isTopLevel = section === "";
    const isProfile = isProfileSection(section);
    if (!isTopLevel && !isProfile) continue;

    const value = parseQuotedTomlValue(rawValue);
    if (!value) continue;
    (isTopLevel ? scan.topLevel : scan.profiles).push(value);
  }

  return scan;
}

/**
 * Read-only discovery of Codex CLI model configuration from local `config.toml`.
 *
 * Precedence (first wins): project config -> user-global config -> process env.
 * Only `model` keys are read; credentials and other TOML values are never
 * inspected or returned.
 */
export function discoverCodexLocalModels(options: {
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
} = {}): EngineModelOption[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const models: EngineModelOption[] = [];
  const seen = new Set<string>();

  const files: string[] = [];
  if (options.cwd) files.push(path.join(options.cwd, ".codex", "config.toml"));
  files.push(path.join(homeDir, ".codex", "config.toml"));

  for (const filePath of files) {
    const scan = scanCodexConfigToml(filePath);
    if (!scan) continue;
    // Top-level `model` is what codex actually uses; profile models are
    // alternative overrides that are still worth surfacing.
    for (const value of scan.topLevel) {
      pushModelCandidate(models, seen, value, "config.toml");
    }
    for (const value of scan.profiles) {
      pushModelCandidate(models, seen, value, "config.toml");
    }
  }

  for (const key of CODEX_ENV_MODEL_KEYS) {
    pushModelCandidate(models, seen, env[key], "env");
  }

  return models;
}

export function resolveCodexBinary(): string {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  const candidates = ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
    if (found) return found;
  } catch {
    // Fall through to bare command name.
  }
  return "codex";
}

function codexEffort(thinking?: ThinkingLevel): string | undefined {
  if (!thinking || thinking === "off") return undefined;
  if (thinking === "minimal") return "low";
  if (thinking === "max") return "xhigh";
  return thinking;
}

interface CodexItem {
  id?: string;
  type?: string;
  command?: string;
  text?: string;
  query?: string;
  tool?: string;
  name?: string;
  arguments?: unknown;
  path?: string;
  changes?: unknown;
  status?: string;
  exit_code?: number;
  error?: unknown;
  aggregated_output?: string;
}

function codexToolMeta(item: CodexItem): { toolName: string; argsSummary?: string } | null {
  switch (item.type) {
    case "command_execution":
      return { toolName: "shell", argsSummary: summarizeArgs(item.command) };
    case "mcp_tool_call":
      return {
        toolName: item.tool ?? item.name ?? "mcp_tool_call",
        argsSummary: summarizeArgs(item.arguments),
      };
    case "file_change":
      return {
        toolName: "file_change",
        argsSummary: summarizeArgs(item.path ?? item.changes),
      };
    case "web_search":
      return { toolName: "web_search", argsSummary: summarizeArgs(item.query) };
    default:
      return null;
  }
}

/**
 * Line parser for `codex exec --json`. Codex emits `thread.started`,
 * `item.started` / `item.completed` pairs, and `turn.completed` / `turn.failed`.
 */
export class CodexJsonStreamParser implements StreamParser {
  private seq = 0;
  private sessionId?: string;
  private lastStopReason?: string;
  private lastErrorMessage?: string;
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

    if (type === "thread.started") {
      if (typeof event.thread_id === "string") this.sessionId = event.thread_id;
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "session",
        message: `Session initialized (${this.sessionId ?? "unknown"})`,
      };
    }

    if (type === "item.started" || type === "item.completed") {
      const item = (event.item ?? {}) as CodexItem;
      if (item.type === "agent_message") {
        if (type !== "item.completed") return null;
        if (typeof item.text === "string" && item.text.trim()) {
          this.finalResponse = item.text.trim();
          return {
            seq: ++this.seq,
            timestamp: now,
            kind: "assistant",
            stopReason: this.lastStopReason,
            message: truncate(item.text.trim(), MAX_MSG_LEN),
          };
        }
        return null;
      }

      const meta = codexToolMeta(item);
      if (!meta) return null;

      if (type === "item.started") {
        this.toolCallCount += 1;
        return {
          seq: ++this.seq,
          timestamp: now,
          kind: "tool_start",
          toolCallId: item.id,
          toolName: meta.toolName,
          argsSummary: meta.argsSummary,
        };
      }

      const isError =
        item.status === "failed" ||
        (typeof item.exit_code === "number" && item.exit_code !== 0) ||
        item.error !== undefined;
      if (isError) this.toolErrorCount += 1;
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "tool_end",
        toolCallId: item.id,
        toolName: meta.toolName,
        isError,
        resultPreview: extractResultPreview(item.aggregated_output ?? item.error),
      };
    }

    if (type === "turn.completed") {
      this.lastStopReason = "stop";
      this.applyUsage(event.usage);
      return null;
    }

    if (type === "turn.failed") {
      this.lastStopReason = "error";
      const err = event.error;
      if (err && typeof err === "object") {
        const msg = (err as Record<string, unknown>).message;
        if (typeof msg === "string" && msg.trim()) this.lastErrorMessage = msg.trim();
      } else if (typeof err === "string" && err.trim()) {
        this.lastErrorMessage = err.trim();
      }
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "system",
        isError: true,
        message: truncate(this.lastErrorMessage ?? "codex turn failed", MAX_MSG_LEN),
      };
    }

    if (type === "error") {
      this.lastStopReason = "error";
      if (typeof event.message === "string" && event.message.trim()) {
        this.lastErrorMessage = event.message.trim();
      }
      return {
        seq: ++this.seq,
        timestamp: now,
        kind: "system",
        isError: true,
        message: truncate(this.lastErrorMessage ?? "codex error", MAX_MSG_LEN),
      };
    }

    return null;
  }

  private applyUsage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const u = raw as Record<string, unknown>;
    const input = numOrZero(u.input_tokens);
    const output = numOrZero(u.output_tokens);
    const cacheRead = numOrZero(u.cached_input_tokens);
    const totalTokens = numOrZero(u.total_tokens) || input + output + cacheRead;
    this.usage = {
      input: Math.max(this.usage.input, input),
      output: Math.max(this.usage.output, output),
      cacheRead: Math.max(this.usage.cacheRead, cacheRead),
      cacheWrite: this.usage.cacheWrite,
      totalTokens: Math.max(this.usage.totalTokens, totalTokens),
      costTotal: this.usage.costTotal,
    };
  }

  getSummary(): ParsedSummary {
    return {
      sessionId: this.sessionId,
      lastStopReason: this.lastStopReason,
      lastErrorMessage: this.lastErrorMessage,
      finalResponse: this.finalResponse,
      usage: { ...this.usage },
      toolCallCount: this.toolCallCount,
      toolErrorCount: this.toolErrorCount,
    };
  }
}

export function evaluateCodexRunOutcome(input: RunOutcomeInput): RunOutcome {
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
        input.summary.lastErrorMessage || `codex exited with code ${String(input.exitCode)}`,
    };
  }
  if (input.summary.lastStopReason !== "stop") {
    const reason = input.summary.lastStopReason
      ? `codex turn ended with "${input.summary.lastStopReason}"${input.summary.lastErrorMessage ? `: ${input.summary.lastErrorMessage}` : ""}`
      : input.summary.lastErrorMessage || "No completed codex turn observed";
    return { status: "failed", reason };
  }
  return { status: "completed" };
}

export class CodexAdapter implements CliAdapter {
  readonly engine = "codex" as const;
  readonly displayName = "Codex CLI";

  resolveBinary(): string {
    return resolveCodexBinary();
  }

  listModels(cwd?: string): EngineModelOption[] {
    return mergeWithPresets(discoverCodexLocalModels({ cwd }), CODEX_PRESET_MODELS);
  }

  fallbackAutoModel(): string {
    return "default";
  }

  probe(cwd?: string): EngineInfo {
    const binary = this.resolveBinary();
    const discovered = discoverCodexLocalModels({ cwd });
    const info: EngineInfo = {
      engine: "codex",
      displayName: this.displayName,
      kind: "cli",
      installed: false,
      binary,
      supportsThinking: true,
      supportsModelDiscovery: discovered.length > 0,
      models: mergeWithPresets(discovered, CODEX_PRESET_MODELS),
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

  buildDispatchCommand(ctx: BuildDispatchContext): CliCommandSpec {
    const sandbox = ctx.toolProfile === "read_only" ? "read-only" : "workspace-write";
    const argv: string[] = ["exec", "--json", "--sandbox", sandbox];
    const model = ctx.model?.trim();
    if (model && model !== "default") {
      argv.push("--model", model);
    }
    const effort = codexEffort(ctx.thinking);
    if (effort) {
      argv.push("-c", `model_reasoning_effort="${effort}"`);
    }
    argv.push("--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  buildResumeCommand(ctx: BuildResumeContext): CliCommandSpec {
    const sessionRef = ctx.sessionId ?? ctx.sessionFile;
    if (!sessionRef) {
      throw new Error("codex resume requires a sessionId");
    }
    const argv: string[] = ["exec", "resume", sessionRef, "--json"];
    const model = ctx.model?.trim();
    if (model && model !== "default") {
      argv.push("--model", model);
    }
    argv.push("--", ctx.prompt);
    return { binary: this.resolveBinary(), argv, env: { ...process.env } };
  }

  createParser(): StreamParser {
    return new CodexJsonStreamParser();
  }

  evaluateOutcome(input: RunOutcomeInput): RunOutcome {
    return evaluateCodexRunOutcome(input);
  }
}
