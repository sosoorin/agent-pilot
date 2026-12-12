import type { TaskFilterKind } from "./task-list.js";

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

export type FilterKind = TaskFilterKind;

export type BlockedReasonKind =
  | "forbidden_file"
  | "ambiguous_requirement"
  | "missing_prerequisite"
  | "other";

export interface BlockedInfo {
  reason: BlockedReasonKind;
  question: string;
  options: string[];
  affectedFiles?: string[];
  detectedAt: string;
}

export type TabKind = "timeline" | "diff" | "brief" | "plan" | "review";
export type ViewMode = "tasks" | "compare" | "settings";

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
  files: ChangedFile[];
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
  brief: {
    goal: string;
    allowedFiles?: string[];
    forbiddenFiles?: string[];
    contract?: string;
    acceptanceCriteria?: string[];
    verificationCommand?: string;
    evidenceRequirement?: string;
    extraContext?: string;
    taskKind?: TaskKind | (string & {});
  };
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

export interface CompareEntry {
  compare: CompareRecord;
  candidates: CompareCandidateSummary[];
}

export interface AgyCompareResumePayload {
  taskId: string;
  agyExecution: {
    engine: "agy";
    stage: RunStage;
    agyModel: AgyModelTier;
    model: string;
    workdir: string;
    branch?: string;
    instructions: string;
  };
  prompt: string;
}

export interface ProjectSummary {
  projectId: string;
  projectName: string;
  projectRoot: string;
  isGitRepo: boolean;
  taskCount: number;
  runningCount: number;
  blockedCount: number;
  archivedCount?: number;
  lastUpdatedAt?: string;
}

export type ExecutionEngine = "pi" | "claude" | "codex" | "agy-cli" | "agy";
export type AgyModelTier = "auto" | "inherit" | "pro" | "flash" | "flash_lite";
export type RunStage =
  | "implement"
  | "rework"
  | "pmqa"
  | "security"
  | "plan"
  | "plan_review"
  | "research";
export type ModelTier = "small" | "large" | "research";
export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";
export type MergeStrategy = "merge" | "squash" | "ff-only";

export interface UsageSummary {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens: number;
  costTotal: number;
}

export type ReviewPolicy = "auto" | "required" | "skip";
export type ReviewVerdict = "PASS" | "FAIL" | "N/A";
export type ReviewRoleStatus = "pending" | "passed" | "failed" | "na";
export type ReviewRole = "PMQA" | "Security";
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

export interface StageEngineConfig {
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
}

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

export interface ReviewStageConfig extends StageEngineConfig {
  policy?: ReviewPolicy;
  /** Whether this role blocks task completion (defaults to true). */
  requiredForCompletion?: boolean;
  /** Circuit-breaker limit for failed review rounds for this role (1-5, default 3). */
  maxRounds?: number;
}

/**
 * Stage value used by the settings editor. Review stages additionally carry a
 * policy, `requiredForCompletion` flag, and per-role `maxRounds` limit.
 * `plan_review` allows `engine: ""` to represent inheriting `review.pmqa`.
 */
export type StageValue = Omit<StageEngineConfig, "engine"> & {
  engine: ExecutionEngine | "";
  policy?: ReviewPolicy;
  requiredForCompletion?: boolean;
  maxRounds?: number;
};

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
    maxReviewRounds?: number;
  };
}

export interface EngineModelOption {
  id: string;
  label: string;
  provider?: string;
  thinking?: string;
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

export interface TaskSummary {
  taskId: string;
  title: string;
  status: TaskStatus;
  engine: ExecutionEngine;
  model: string;
  modelTier?: ModelTier;
  tierReason?: string;
  modelSource?: string;
  agyModel?: AgyModelTier;
  activeStage?: RunStage;
  activeEngine?: ExecutionEngine;
  enginesUsed?: ExecutionEngine[];
  thinking?: ThinkingLevel;
  taskKind: string;
  cwd: string;
  projectId: string;
  projectName: string;
  projectRoot: string;
  repoRoot?: string;
  workdir: string;
  worktree: boolean;
  worktreePath?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  mergedAt?: string;
  mergeCommit?: string;
  mergeStrategy?: MergeStrategy;
  mergedIntoBranch?: string;
  pushedAt?: string;
  pushedRemote?: string;
  pushedBranch?: string;
  prUrl?: string;
  createdAt: string;
  updatedAt: string;
  runCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  totalToolCallCount?: number;
  stopReason?: string;
  usage?: UsageSummary | null;
  totalUsage?: UsageSummary | null;
  finalResponsePreview?: string;
  lastError?: string;
  blocked?: BlockedInfo;
  overlapWarnings?: string[];
  cleanedUpAt?: string;
  archivedAt?: string;
  compareGroupId?: string;
  compareRole?: CompareCandidateRole;
  reviewCount: number;
  pmqaReviewCount?: number;
  securityReviewCount?: number;
  maxPmqaRounds?: number;
  maxSecurityRounds?: number;
  maxReviewRounds?: number;
  lastReview?: {
    round: number;
    role: string;
    verdict: string;
    findingsCount: number;
    reviewerEngine?: ExecutionEngine;
  } | null;
  reviewGate?: {
    closed: boolean;
    pmqaStatus: ReviewRoleStatus;
    securityStatus: ReviewRoleStatus;
    pmqaClosed: boolean;
    securityClosed: boolean;
    pmqaRounds?: number;
    pmqaFailCount?: number;
    pmqaMaxRounds?: number;
    securityRounds?: number;
    securityFailCount?: number;
    securityMaxRounds?: number;
    requiredRoles: ReviewRole[];
    securityTriggered: boolean;
    nextAction: string;
    unresolvedCount: number;
  };
  planVersion?: number;
  planStatus?: PlanStatus;
  planGate?: {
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
    unresolvedCount?: number;
  };
}

export interface TimelineEntry {
  seq: number;
  timestamp: string;
  kind: string;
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

export interface ChangedFile {
  path: string;
  absolutePath?: string;
  added: number;
  deleted: number;
  binary: boolean;
  status: string;
  forbidden: boolean;
}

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

export interface ReviewFinding {
  id: string;
  severity: string;
  location: string;
  description: string;
  mechanical?: string;
}

export interface ReviewRound {
  round: number;
  role: ReviewRole;
  verdict: ReviewVerdict;
  reviewedCommit?: string;
  recordedAt: string;
  summary: string;
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  runNumber?: number;
  findings: ReviewFinding[];
  nonBlocking: ReviewFinding[];
  /** PMQA only: whether this round exposed a security-sensitive surface. */
  securitySurface?: boolean;
  securitySurfaceReason?: string;
}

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
  roundCount?: number;
  failCount: number;
  maxRounds?: number;
  reviewedCommit?: string;
  summary?: string;
}

export interface ReviewGateUnresolvedItem {
  role: ReviewRole;
  id: string;
  severity: string;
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

export interface ReviewDisposition {
  findingId: string;
  status: string;
  basis: string;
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
  taskKind?: string;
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
  severity: string;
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

export interface TaskRunRecord {
  runNumber: number;
  kind: "dispatch" | "resume" | "stage" | (string & {});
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
  stopReason?: string;
  failureReason?: string;
  finalResponse?: string;
  blocked?: BlockedInfo;
  toolCallCount: number;
  toolErrorCount: number;
  usage: UsageSummary;
}

export interface TaskDetailPayload {
  task: TaskSummary & {
    runs: TaskRunRecord[];
    reviews: ReviewRound[];
    plan?: PlanRecord;
  };
  events: TimelineEntry[];
  brief: string;
  planMarkdown?: string;
  stderrTail: string;
  diff: {
    isGitRepo: boolean;
    baseCommit?: string;
    headCommit?: string;
    files: ChangedFile[];
    forbiddenViolations: string[];
    reviewWhitelist: {
      required: boolean;
      reasons: string[];
      codeFiles: number;
      codeLines: number;
      securitySuggested?: boolean;
      securityReasons?: string[];
    };
    patch?: string;
    patchTruncated?: boolean;
  };
  gitState?: TaskGitState;
  reviewGate?: ReviewGateSummary;
  planGate?: PlanGateSummary;
}

export type StageSlot =
  | "plan"
  | "plan_review"
  | "small"
  | "large"
  | "research"
  | "pmqa"
  | "security";

export interface BannerState {
  kind: "error" | "info";
  text: string;
}
