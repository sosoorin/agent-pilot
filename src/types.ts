export type TaskStatus = "running" | "completed" | "failed" | "stopped";

export type ToolProfile = "code" | "read_only" | "custom";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelTier = "small" | "large" | "research";

export interface TierModelConfig {
  model?: string;
  thinking?: ThinkingLevel;
}

export interface PiPilotConfig {
  defaultTier: ModelTier;
  tiers: {
    small: TierModelConfig;
    large: TierModelConfig;
    research: TierModelConfig;
  };
  review: {
    pmqa: TierModelConfig;
    security: TierModelConfig;
  };
  defaults: {
    worktree: boolean;
    isolateContext: boolean;
    maxReviewRounds: number;
  };
}

export type ReviewRole = "PMQA" | "Security";
export type ReviewVerdict = "PASS" | "FAIL";
export type ReviewSeverity = "blocking" | "high" | "medium" | "low" | "recommend" | "suggest";

export interface UsageSummary {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costTotal: number;
}

export interface TimelineEntry {
  seq: number;
  timestamp: string;
  kind: "session" | "tool_start" | "tool_end" | "retry" | "assistant" | "system";
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  durationMs?: number;
  isError?: boolean;
  resultPreview?: string;
  message?: string;
  stopReason?: string;
}

export interface RunRecord {
  runNumber: number;
  kind: "dispatch" | "resume";
  startedAt: string;
  endedAt?: string;
  status: TaskStatus;
  model: string;
  modelTier?: ModelTier;
  modelSource?: string;
  thinking?: ThinkingLevel;
  exitCode?: number | null;
  signal?: string | null;
  stopReason?: string;
  settledAborted?: boolean;
  failureReason?: string;
  sessionId?: string;
  sessionFile?: string;
  finalResponse?: string;
  usage: UsageSummary;
  toolCallCount: number;
  toolErrorCount: number;
}

export interface ReviewFinding {
  id: string;
  severity: ReviewSeverity;
  location: string;
  description: string;
  mechanical?: "documentation" | "dead-code" | "redundant-test";
  resolved?: boolean;
}

export interface ReviewRound {
  round: number;
  role: ReviewRole;
  verdict: ReviewVerdict;
  reviewedCommit?: string;
  recordedAt: string;
  summary: string;
  findings: ReviewFinding[];
  nonBlocking: ReviewFinding[];
}

export interface BriefInput {
  goal: string;
  allowedFiles?: string[];
  forbiddenFiles?: string[];
  contract?: string;
  acceptanceCriteria?: string[];
  verificationCommand?: string;
  extraContext?: string;
  taskKind?: "feature" | "bug" | "refactor" | "chore" | "research";
}

export interface TaskRecord {
  taskId: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  worktree: boolean;
  worktreePath?: string;
  branch?: string;
  repoRoot?: string;
  isGitRepo: boolean;
  baseCommit?: string;
  model: string;
  modelTier?: ModelTier;
  modelSource?: string;
  toolProfile: ToolProfile;
  tools: string;
  thinking?: ThinkingLevel;
  isolateContext: boolean;
  keepProjectContext: boolean;
  sessionDir: string;
  sessionId?: string;
  sessionFile?: string;
  taskKind: "feature" | "bug" | "refactor" | "chore" | "research";
  allowedFiles: string[];
  forbiddenFiles: string[];
  verificationCommand?: string;
  overlapWarnings: string[];
  maxReviewRounds: number;
  runs: RunRecord[];
  reviews: ReviewRound[];
  lastError?: string;
  cleanedUpAt?: string;
}

export interface ChangedFileStat {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  forbidden: boolean;
}

export interface ReviewWhitelistResult {
  required: boolean;
  reasons: string[];
  codeFiles: number;
  codeLines: number;
}

export interface DiffSummary {
  taskId: string;
  isGitRepo: boolean;
  workdir: string;
  baseCommit?: string;
  headCommit?: string;
  files: ChangedFileStat[];
  forbiddenViolations: string[];
  reviewWhitelist: ReviewWhitelistResult;
  patch?: string;
  patchTruncated?: boolean;
}
