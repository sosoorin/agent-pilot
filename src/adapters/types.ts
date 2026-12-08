import type {
  ExecutionEngine,
  CliEngine,
  TaskStatus,
  ThinkingLevel,
  TimelineEntry,
  ToolProfile,
  UsageSummary,
} from "../types.js";

/**
 * Normalized per-engine summary of a CLI run's JSON stream output.
 * Every adapter parser accumulates into this shape so the runner can
 * evaluate run outcomes uniformly across engines.
 */
export interface ParsedSummary {
  sessionId?: string;
  lastStopReason?: string;
  lastErrorMessage?: string;
  settledAborted?: boolean;
  finalResponse?: string;
  /** Claude-style hard error flag (`result.is_error`). */
  isError?: boolean;
  /** Engine-reported error subtype (e.g. Claude `result.subtype`). */
  errorSubtype?: string;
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

export interface StreamParser {
  feedLine(rawLine: string): TimelineEntry | null;
  getSummary(): ParsedSummary;
}

export interface EngineModelOption {
  id: string;
  label: string;
  provider?: string;
  context?: string;
  maxOut?: string;
  thinking?: string;
  images?: string;
}

export interface EngineInfo {
  engine: ExecutionEngine;
  displayName: string;
  kind: "cli" | "host";
  installed: boolean;
  binary?: string;
  version?: string;
  error?: string;
  supportsThinking: boolean;
  supportsModelDiscovery: boolean;
  models: EngineModelOption[];
}

export interface BuildDispatchContext {
  prompt: string;
  workdir: string;
  tools: string;
  toolProfile: ToolProfile;
  model?: string;
  thinking?: ThinkingLevel;
  sessionDir: string;
  isolateContext: boolean;
  keepProjectContext: boolean;
}

export interface BuildResumeContext {
  prompt: string;
  workdir: string;
  tools: string;
  toolProfile: ToolProfile;
  sessionId?: string;
  sessionFile?: string;
  sessionDir?: string;
  model?: string;
  thinking?: ThinkingLevel;
  isolateContext: boolean;
  keepProjectContext: boolean;
}

export interface CliCommandSpec {
  binary: string;
  argv: string[];
  env?: NodeJS.ProcessEnv;
}

export interface CliAdapter {
  readonly engine: CliEngine;
  readonly displayName: string;
  resolveBinary(): string;
  /** Probe engine availability and models; `cwd` scopes local config discovery. */
  probe(cwd?: string): EngineInfo;
  listModels(cwd?: string): EngineModelOption[];
  fallbackAutoModel(): string;
  buildDispatchCommand(ctx: BuildDispatchContext): CliCommandSpec;
  buildResumeCommand(ctx: BuildResumeContext): CliCommandSpec;
  createParser(): StreamParser;
  evaluateOutcome(input: RunOutcomeInput): RunOutcome;
}
