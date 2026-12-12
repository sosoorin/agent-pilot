export type ExecutionEngine = "pi" | "claude" | "codex" | "agy-cli" | "agy";

export type CliEngine = "pi" | "claude" | "codex" | "agy-cli";

export type AgyModelTier = "auto" | "inherit" | "pro" | "flash" | "flash_lite";

export type TaskStatus =
  | "planning"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "stopped";

export type TaskKind =
  | "feature"
  | "bug"
  | "refactor"
  | "perf"
  | "chore"
  | "research";

export type RunStage =
  | "implement"
  | "rework"
  | "pmqa"
  | "security"
  | "plan"
  | "plan_review"
  | "research";

export type AttachableStage = "pmqa" | "security" | "plan" | "plan_review" | "research";

export interface AgyExecutionContext {
  engine: "agy";
  stage: RunStage;
  agyModel: AgyModelTier;
  model: string;
  workdir: string;
  branch?: string;
  instructions: string;
}

export type BlockedReasonKind =
  | "forbidden_file"
  | "ambiguous_requirement"
  | "missing_prerequisite"
  | "other";

/**
 * Structured escalation payload emitted by a CLI worker when it cannot
 * continue without a controller/user decision. Parsed from the final
 * response and surfaced to the controller and desktop console.
 */
export interface BlockedInfo {
  reason: BlockedReasonKind;
  question: string;
  options: string[];
  affectedFiles?: string[];
  detectedAt: string;
}

export type ToolProfile = "code" | "read_only" | "custom";

export type MergeStrategy = "merge" | "squash" | "ff-only";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelTier = "small" | "large" | "research";

export interface StageEngineConfig {
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
}

/**
 * Two-key review accounting policy for a review role.
 * - `required`: the role must always produce a verdict (never N/A).
 * - `auto`: the role runs whenever it is triggered (PMQA flag / diff whitelist).
 * - `skip`: the role is optional and may be recorded as N/A.
 */
export type ReviewPolicy = "auto" | "required" | "skip";

export interface ReviewStageConfig extends StageEngineConfig {
  policy?: ReviewPolicy;
  /**
   * Whether this review role must close (`passed` or `na`) before task
   * completion / cleanup. When `false`, the role is advisory: still evaluated
   * and surfaced, but does not block overall `reviewGate.closed`. Defaults to `true`.
   */
  requiredForCompletion?: boolean;
  /** Circuit-breaker limit for failed review rounds for this role (1-5, default 3). */
  maxRounds?: number;
}

/**
 * Pre-execution planning gate policy.
 * - `auto`: large/complex write tasks require a plan; small/routine or read-only tasks may dispatch directly.
 * - `required`: every write-capable task must pass through Plan -> Plan Review -> User Approval before implementation.
 * - `skip`: planning is optional and may be skipped on direct dispatch.
 */
export type PlanPolicy = "auto" | "required" | "skip";

export type PlanStatus =
  | "none"
  | "planning"
  | "drafted"
  | "review_failed"
  | "reviewed"
  | "approved"
  | "skipped";

export type PlanReviewVerdict = "PASS" | "FAIL";

export interface PlanStageConfig extends StageEngineConfig {
  policy?: PlanPolicy;
  requireApproval?: boolean;
  requirePlanReview?: boolean;
  reviewEngine?: ExecutionEngine;
  reviewModel?: string;
  reviewThinking?: ThinkingLevel;
  reviewAgyModel?: AgyModelTier;
  maxPlanReviewRounds?: number;
}

export interface AgentPilotConfig {
  plan: PlanStageConfig;
  tiers: {
    small: StageEngineConfig;
    large: StageEngineConfig;
    research: StageEngineConfig;
  };
  review: {
    pmqa: ReviewStageConfig;
    security: ReviewStageConfig;
  };
  defaults: {
    worktree: boolean;
    isolateContext: boolean;
  };
}

export interface PlanStep {
  title: string;
  description: string;
  files?: string[];
}

export interface PlanSpec {
  version: number;
  summary: string;
  recommendedTier: ModelTier;
  tierReason: string;
  goal: string;
  taskKind?: TaskRecord["taskKind"];
  steps: PlanStep[];
  allowedFiles: string[];
  forbiddenFiles: string[];
  contract: string;
  acceptanceCriteria: string[];
  verificationCommand?: string;
  evidenceRequirement?: string;
  risks?: string[];
  openQuestions?: string[];
  designDecisions?: string[];
  extraContext?: string;
  plannerEngine?: ExecutionEngine;
  plannerModel?: string;
  runNumber?: number;
  createdAt: string;
  selfCheckSummary?: string;
}

export interface PlanReviewRound {
  round: number;
  planVersion: number;
  verdict: PlanReviewVerdict;
  recordedAt: string;
  summary: string;
  findings: ReviewFinding[];
  nonBlocking: ReviewFinding[];
  dispositions?: ReviewDisposition[];
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  runNumber?: number;
}

export interface PlanApproval {
  status: "approved" | "rejected";
  decidedAt: string;
  planVersion: number;
  note?: string;
  approvedBy: "user" | "auto";
}

export interface PlanRecord {
  status: PlanStatus;
  policy: PlanPolicy;
  requireApproval: boolean;
  requirePlanReview: boolean;
  maxPlanReviewRounds: number;
  skipReason?: string;
  skippedAt?: string;
  currentVersion: number;
  revisions: PlanSpec[];
  reviews: PlanReviewRound[];
  approval?: PlanApproval;
  frozenAt?: string;
}

export interface PlanUnresolvedItem {
  role: "PlanReview";
  id: string;
  severity: ReviewSeverity;
  location: string;
  description: string;
  kind: "open_finding" | "non_blocking" | "retained_risk";
}

export interface PlanGateSummary {
  required: boolean;
  policy: PlanPolicy;
  requireApproval: boolean;
  requirePlanReview: boolean;
  status: PlanStatus;
  readyForExecution: boolean;
  planReviewPassed: boolean;
  approved: boolean;
  currentVersion: number;
  reviewRoundCount: number;
  reviewFailCount: number;
  maxPlanReviewRounds: number;
  circuitBreakerHit: boolean;
  nextAction: string;
  unresolvedItems: PlanUnresolvedItem[];
}

export type ReviewRole = "PMQA" | "Security";
export type ReviewVerdict = "PASS" | "FAIL" | "N/A";
export type ReviewSeverity = "blocking" | "high" | "medium" | "low" | "recommend" | "suggest";

/** How a previously reported finding was resolved after a rework round. */
export type ReviewDispositionStatus = "fixed" | "deferred" | "rejected" | "waived";

export interface ReviewDisposition {
  findingId: string;
  status: ReviewDispositionStatus;
  basis: string;
}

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
  runNumber?: number;
  stage?: RunStage;
  engine?: ExecutionEngine;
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
  kind: "dispatch" | "resume" | "stage";
  stage?: RunStage;
  engine: ExecutionEngine;
  startedAt: string;
  endedAt?: string;
  status: TaskStatus;
  model: string;
  modelTier?: ModelTier;
  modelSource?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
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
  blocked?: BlockedInfo;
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
  /** Per-role 1-based ordinal (1..n within `role`). */
  round: number;
  role: ReviewRole;
  verdict: ReviewVerdict;
  reviewedCommit?: string;
  recordedAt: string;
  summary: string;
  findings: ReviewFinding[];
  nonBlocking: ReviewFinding[];
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  runNumber?: number;
  /** PMQA only: whether this round exposed a security-sensitive surface. */
  securitySurface?: boolean;
  securitySurfaceReason?: string;
  /** Dispositions for findings carried over from earlier rounds. */
  dispositions?: ReviewDisposition[];
}

export interface BriefInput {
  goal: string;
  allowedFiles?: string[];
  forbiddenFiles?: string[];
  contract?: string;
  acceptanceCriteria?: string[];
  verificationCommand?: string;
  evidenceRequirement?: string;
  extraContext?: string;
  taskKind?: TaskKind;
}

/**
 * Canonical identity of a Kander-style project: one Git repository (or plain
 * directory) resolved from a required `cwd`. `projectId` is a stable slug +
 * content hash of the canonical `projectRoot`.
 */
export interface ProjectIdentity {
  projectId: string;
  projectName: string;
  projectRoot: string;
  isGitRepo: boolean;
}

/** Aggregated per-project view used by the console project switcher. */
export interface ProjectSummary extends ProjectIdentity {
  taskCount: number;
  runningCount: number;
  blockedCount: number;
  /** Tasks in this project with `archivedAt` set. */
  archivedCount: number;
  lastUpdatedAt?: string;
}

export interface TaskRecord {
  taskId: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  /** Owning project (Git repository or plain directory) derived from `cwd`. */
  projectId: string;
  projectName: string;
  projectRoot: string;
  worktree: boolean;
  worktreePath?: string;
  branch?: string;
  /** The branch the task worktree was created from (repo HEAD branch at dispatch). */
  baseBranch?: string;
  repoRoot?: string;
  isGitRepo: boolean;
  baseCommit?: string;
  mergedAt?: string;
  mergeCommit?: string;
  mergeBaseCommit?: string;
  mergeStrategy?: MergeStrategy;
  mergedIntoBranch?: string;
  pushedAt?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  prUrl?: string;
  engine: ExecutionEngine;
  model: string;
  modelTier?: ModelTier;
  tierReason?: string;
  modelSource?: string;
  agyModel?: AgyModelTier;
  activeStage?: RunStage;
  stageBaseStatus?: TaskStatus;
  toolProfile: ToolProfile;
  tools: string;
  thinking?: ThinkingLevel;
  isolateContext: boolean;
  keepProjectContext: boolean;
  sessionDir: string;
  sessionId?: string;
  sessionFile?: string;
  taskKind: TaskKind;
  allowedFiles: string[];
  forbiddenFiles: string[];
  verificationCommand?: string;
  evidenceRequirement?: string;
  overlapWarnings: string[];
  maxPmqaRounds: number;
  maxSecurityRounds: number;
  /** @deprecated Legacy shared limit retained only for reading old task.json records. */
  maxReviewRounds?: number;
  runs: RunRecord[];
  reviews: ReviewRound[];
  plan?: PlanRecord;
  lastError?: string;
  blocked?: BlockedInfo;
  cleanedUpAt?: string;
  /** Soft-archive timestamp; absent while the task is active/unarchived. */
  archivedAt?: string;
  compareGroupId?: string;
  compareRole?: CompareCandidateRole;
}

export type CompareStatus = "running" | "ready" | "selected" | "cancelled";

export type CompareCandidateRole = "candidate" | "winner" | "loser";

export interface CompareCandidateSpec {
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
  tier?: ModelTier;
}

export interface CompareJudgeNote {
  recordedAt: string;
  note: string;
  criterion?: string;
  candidateTaskId?: string;
}

export interface CompareCandidateSummary {
  taskId: string;
  role: CompareCandidateRole;
  engine: ExecutionEngine;
  model: string;
  modelTier?: ModelTier;
  agyModel?: AgyModelTier;
  thinking?: ThinkingLevel;
  status: TaskStatus;
  branch?: string;
  workdir: string;
  worktree: boolean;
  cleanedUpAt?: string;
  archivedAt?: string;
  mergedAt?: string;
  runCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  usage: UsageSummary | null;
  changedFiles: number;
  addedLines: number;
  deletedLines: number;
  forbiddenViolations: string[];
  files: ChangedFileStat[];
  patch?: string;
  patchTruncated?: boolean;
  finalResponsePreview?: string;
  verificationCommand?: string;
  lastError?: string;
  blocked?: BlockedInfo;
  updatedAt: string;
  loserSummary?: string;
}

export interface CompareRecord {
  compareId: string;
  title: string;
  status: CompareStatus;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  projectId: string;
  projectName: string;
  projectRoot: string;
  baseCommit?: string;
  baseBranch?: string;
  sourcePlanTaskId?: string;
  brief: BriefInput;
  rubric: string[];
  candidateTaskIds: string[];
  candidateSpecs: CompareCandidateSpec[];
  winnerTaskId?: string;
  selectedAt?: string;
  graftNotes?: string;
  cancelledAt?: string;
  cancelReason?: string;
  judgeNotes: CompareJudgeNote[];
  loserSummaries?: Record<string, string>;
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
  /** True when the diff touches a security-sensitive surface (Stage 2 trigger). */
  securitySuggested: boolean;
  securityReasons: string[];
}

export type ReviewRoleStatus = "pending" | "passed" | "failed" | "na";

export interface ReviewRoleGateState {
  role: ReviewRole;
  policy: ReviewPolicy;
  status: ReviewRoleStatus;
  closed: boolean;
  requiredForCompletion: boolean;
  circuitBreakerHit: boolean;
  nextAction: string;
  latestRound?: number;
  lastVerdict?: ReviewVerdict;
  roundCount: number;
  failCount: number;
  maxRounds: number;
  reviewedCommit?: string;
  summary?: string;
}

export interface ReviewGateUnresolvedItem {
  role: ReviewRole;
  id: string;
  severity: ReviewSeverity;
  location: string;
  description: string;
  kind: "open_finding" | "non_blocking";
}

export interface ReviewGateSummary {
  closed: boolean;
  requiredRoles: ReviewRole[];
  pmqa: ReviewRoleGateState;
  security: ReviewRoleGateState;
  securityTriggered: boolean;
  securityTriggerReason?: string;
  circuitBreakerHit: boolean;
  nextAction: string;
  unresolvedItems: ReviewGateUnresolvedItem[];
}

/**
 * Snapshot of a task's Git lifecycle state used by the pre-review commit gate,
 * the merge gate, and the desktop console.
 */
export interface TaskGitState {
  isGitRepo: boolean;
  worktree: boolean;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  headCommit?: string;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  aheadCount: number;
  readyForReview: boolean;
  merged: boolean;
  mergedAt?: string;
  mergeCommit?: string;
  mergeStrategy?: MergeStrategy;
  mergedIntoBranch?: string;
  pushedAt?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  prUrl?: string;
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
