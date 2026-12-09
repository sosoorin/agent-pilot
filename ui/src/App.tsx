import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod/v4";
import {
  buildSendToChatMessage,
  getPollIntervalMs,
  projectOptionLabel,
  resolveSelectedProjectId,
  resolveSelectedTaskId,
  shouldRefreshTaskDetail,
} from "./polling";
import {
  aggregateTaskUsage,
  canDeleteTask,
  collectEnginesUsed,
  doneTaskTrailingLabel,
  filterEventsByRun,
  filterTasksByView,
  formatLiveStageBadge,
  formatModelDisplay,
  formatRelativeTime,
  formatStageLabel,
  formatTasksTabLabel,
  getAdditionalEngines,
  isTaskArchived,
  isTaskSettled,
  resolveRunStage,
  shouldExpandDoneSection,
  splitTasksByLifecycle,
  type TaskFilterKind,
} from "./task-list";

type TaskStatus = "planning" | "running" | "blocked" | "completed" | "failed" | "stopped";
type FilterKind = TaskFilterKind;
type BlockedReasonKind =
  | "forbidden_file"
  | "ambiguous_requirement"
  | "missing_prerequisite"
  | "other";

interface BlockedInfo {
  reason: BlockedReasonKind;
  question: string;
  options: string[];
  affectedFiles?: string[];
  detectedAt: string;
}
type TabKind = "timeline" | "diff" | "brief" | "plan" | "review";
type ViewMode = "tasks" | "settings";

interface ProjectSummary {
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

type ExecutionEngine = "pi" | "claude" | "codex" | "agy";
type AgyModelTier = "auto" | "inherit" | "pro" | "flash" | "flash_lite";
type RunStage =
  | "implement"
  | "rework"
  | "pmqa"
  | "security"
  | "plan"
  | "plan_review"
  | "research";
type ModelTier = "small" | "large" | "research";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type MergeStrategy = "merge" | "squash" | "ff-only";

interface UsageSummary {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens: number;
  costTotal: number;
}

type ReviewPolicy = "auto" | "required" | "skip";
type ReviewVerdict = "PASS" | "FAIL" | "N/A";
type ReviewRoleStatus = "pending" | "passed" | "failed" | "na";
type ReviewRole = "PMQA" | "Security";
type PlanPolicy = "auto" | "required" | "skip";
type PlanStatus =
  | "none"
  | "planning"
  | "drafted"
  | "review_failed"
  | "reviewed"
  | "approved"
  | "skipped";
type PlanReviewVerdict = "PASS" | "FAIL";

interface StageEngineConfig {
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
}

interface PlanStageConfig extends StageEngineConfig {
  policy?: PlanPolicy;
  requireApproval?: boolean;
  requirePlanReview?: boolean;
  reviewEngine?: ExecutionEngine;
  reviewModel?: string;
  reviewThinking?: ThinkingLevel;
  reviewAgyModel?: AgyModelTier;
  maxPlanReviewRounds?: number;
}

interface ReviewStageConfig extends StageEngineConfig {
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
type StageValue = Omit<StageEngineConfig, "engine"> & {
  engine: ExecutionEngine | "";
  policy?: ReviewPolicy;
  requiredForCompletion?: boolean;
  maxRounds?: number;
};

interface AgentPilotConfig {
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

interface EngineModelOption {
  id: string;
  label: string;
  provider?: string;
  thinking?: string;
}

interface EngineInfo {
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

interface TaskSummary {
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

interface TimelineEntry {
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

interface ChangedFile {
  path: string;
  absolutePath?: string;
  added: number;
  deleted: number;
  binary: boolean;
  status: string;
  forbidden: boolean;
}

interface TaskGitState {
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

interface ReviewFinding {
  id: string;
  severity: string;
  location: string;
  description: string;
  mechanical?: string;
}

interface ReviewRound {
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

interface ReviewRoleGateState {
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

interface ReviewGateUnresolvedItem {
  role: ReviewRole;
  id: string;
  severity: string;
  location: string;
  description: string;
  kind: "open_finding" | "non_blocking";
}

interface ReviewGateSummary {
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

interface ReviewDisposition {
  findingId: string;
  status: string;
  basis: string;
}

interface PlanStep {
  title: string;
  description: string;
  files?: string[];
}

interface PlanSpec {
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

interface PlanReviewRound {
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

interface PlanApproval {
  status: "approved" | "rejected";
  decidedAt: string;
  planVersion: number;
  note?: string;
  approvedBy: "user" | "auto";
}

interface PlanRecord {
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

interface PlanUnresolvedItem {
  role: "PlanReview";
  id: string;
  severity: string;
  location: string;
  description: string;
  kind: "open_finding" | "non_blocking" | "retained_risk";
}

interface PlanGateSummary {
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

interface TaskDetailPayload {
  task: TaskSummary & {
    runs: Array<{
      runNumber: number;
      kind: "dispatch" | "resume" | "stage" | string;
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
    }>;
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

type StageSlot =
  | "plan"
  | "plan_review"
  | "small"
  | "large"
  | "research"
  | "pmqa"
  | "security";

const ENGINE_OPTIONS: Array<{ value: ExecutionEngine; label: string }> = [
  { value: "pi", label: "pi" },
  { value: "claude", label: "claude" },
  { value: "codex", label: "codex" },
  { value: "agy", label: "agy" },
];

const AGY_MODEL_OPTIONS: Array<{ value: AgyModelTier; label: string }> = [
  { value: "auto", label: "auto (by complexity)" },
  { value: "inherit", label: "inherit (host default)" },
  { value: "pro", label: "pro" },
  { value: "flash", label: "flash" },
  { value: "flash_lite", label: "flash_lite" },
];

const PI_THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const CLAUDE_EFFORT_LEVELS: ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];

const CODEX_EFFORT_LEVELS: ThinkingLevel[] = ["low", "medium", "high", "xhigh"];

const TogglePaneResponseSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

function statusBadgeClass(status: TaskStatus): string {
  switch (status) {
    case "planning":
      return "badge badge-planning";
    case "running":
      return "badge badge-running";
    case "blocked":
      return "badge badge-blocked";
    case "completed":
      return "badge badge-completed";
    case "failed":
      return "badge badge-failed";
    case "stopped":
      return "badge badge-stopped";
  }
}

function blockedReasonLabel(reason: BlockedReasonKind): string {
  switch (reason) {
    case "forbidden_file":
      return "Forbidden file";
    case "ambiguous_requirement":
      return "Ambiguous requirement";
    case "missing_prerequisite":
      return "Missing prerequisite";
    case "other":
    default:
      return "Escalation";
  }
}

function engineBadgeClass(engine: ExecutionEngine, extra = false): string {
  const base =
    engine === "agy" ? "badge badge-engine badge-engine-agy" : "badge badge-engine";
  return extra ? `${base} badge-engine-extra` : base;
}

function stageBadgeClass(stage: string): string {
  switch (stage) {
    case "pmqa":
      return "badge badge-stage badge-stage-pmqa";
    case "security":
      return "badge badge-stage badge-stage-security";
    case "rework":
      return "badge badge-stage badge-stage-rework";
    case "plan":
      return "badge badge-stage badge-stage-plan";
    case "plan_review":
      return "badge badge-stage badge-stage-plan-review";
    case "research":
      return "badge badge-stage badge-stage-research";
    default:
      return "badge badge-stage";
  }
}

/**
 * Only render a pull-request link when the server-supplied URL is a well-formed
 * http(s) URL; anything else (javascript:, data:, relative, malformed) is shown
 * as inert text instead of a clickable href.
 */
function isSafeHttpUrl(url?: string): boolean {
  if (!url) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function reviewVerdictBadgeClass(verdict: string): string {
  switch (verdict) {
    case "PASS":
      return "badge badge-completed";
    case "FAIL":
      return "badge badge-failed";
    case "N/A":
    default:
      return "badge badge-neutral";
  }
}

function reviewStatusBadgeClass(status: ReviewRoleStatus): string {
  switch (status) {
    case "passed":
      return "badge badge-completed";
    case "failed":
      return "badge badge-failed";
    case "pending":
      return "badge badge-stopped";
    case "na":
      return "badge badge-neutral";
  }
}

function effectiveReviewPolicy(
  role: "pmqa" | "security",
  stage: ReviewStageConfig,
): ReviewPolicy {
  return stage.policy ?? (role === "pmqa" ? "required" : "auto");
}

function effectiveMaxRounds(stage: ReviewStageConfig, fallback = 3): number {
  if (typeof stage.maxRounds === "number" && Number.isFinite(stage.maxRounds)) {
    return Math.min(5, Math.max(1, Math.trunc(stage.maxRounds)));
  }
  return Math.min(5, Math.max(1, Math.trunc(fallback)));
}

function resolveRoleMaxRounds(
  role: ReviewRole,
  state: ReviewRoleGateState | undefined,
  task: Pick<TaskSummary, "maxPmqaRounds" | "maxSecurityRounds" | "maxReviewRounds">,
): number {
  const fromState = state?.maxRounds;
  if (typeof fromState === "number" && Number.isFinite(fromState) && fromState >= 1) {
    return fromState;
  }
  const fromTask = role === "PMQA" ? task.maxPmqaRounds : task.maxSecurityRounds;
  if (typeof fromTask === "number" && Number.isFinite(fromTask) && fromTask >= 1) {
    return fromTask;
  }
  if (
    typeof task.maxReviewRounds === "number" &&
    Number.isFinite(task.maxReviewRounds) &&
    task.maxReviewRounds >= 1
  ) {
    return task.maxReviewRounds;
  }
  return 3;
}

const REVIEW_ROLES: ReviewRole[] = ["PMQA", "Security"];

function planStatusBadgeClass(status: PlanStatus): string {
  switch (status) {
    case "approved":
      return "badge badge-completed";
    case "reviewed":
      return "badge badge-planning";
    case "review_failed":
      return "badge badge-failed";
    case "drafted":
      return "badge badge-stopped";
    case "planning":
      return "badge badge-planning";
    case "skipped":
    case "none":
    default:
      return "badge badge-neutral";
  }
}

/** Compact Plan Gate badge for the task card list. */
function taskPlanBadge(t: TaskSummary): { label: string; className: string } | null {
  const gate = t.planGate;
  if (!gate) return null;
  if (gate.status === "skipped" || gate.status === "none") return null;
  if (t.status !== "planning" && gate.readyForExecution) return null;

  if (gate.circuitBreakerHit && !gate.approved) {
    return { label: "Plan review failed", className: "badge badge-failed" };
  }
  if (gate.status === "review_failed") {
    return { label: "Plan review failed", className: "badge badge-failed" };
  }
  if (gate.currentVersion === 0) {
    return { label: "Drafting plan", className: "badge badge-planning" };
  }
  if (gate.requirePlanReview && !gate.planReviewPassed && !(gate.approved && gate.circuitBreakerHit)) {
    return { label: "Plan review needed", className: "badge badge-stopped" };
  }
  if (gate.requireApproval && !gate.approved) {
    return { label: "Awaiting approval", className: "badge badge-blocked" };
  }
  if (gate.readyForExecution && t.status === "planning") {
    return { label: "Ready to dispatch", className: "badge badge-completed" };
  }
  return null;
}

/** Compact two-key gate badge for the task card list. */
function taskGateBadge(t: TaskSummary): { label: string; className: string } | null {
  const gate = t.reviewGate;
  if (!gate) return null;
  if (!(t.reviewCount > 0 || gate.securityTriggered)) return null;
  // Fallback keeps older servers (pre-requiredRoles) rendering both keys.
  const required = gate.requiredRoles ?? ["PMQA", "Security"];
  const pmqaClosed =
    gate.pmqaClosed ?? (gate.pmqaStatus === "passed" || gate.pmqaStatus === "na");
  if (
    (required.includes("PMQA") && gate.pmqaStatus === "failed") ||
    (required.includes("Security") && gate.securityStatus === "failed")
  ) {
    return { label: "Gate failed", className: "badge badge-failed" };
  }
  if (
    required.includes("Security") &&
    pmqaClosed &&
    gate.securityStatus === "pending"
  ) {
    return { label: "Security pending", className: "badge badge-stopped" };
  }
  if (gate.closed) {
    return { label: "Gate closed", className: "badge badge-completed" };
  }
  return null;
}

function shortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

function getStage(config: AgentPilotConfig, slot: StageSlot): StageValue {
  switch (slot) {
    case "plan":
      return config.plan;
    case "plan_review":
      return {
        engine: config.plan.reviewEngine ?? "",
        model: config.plan.reviewModel,
        thinking: config.plan.reviewThinking,
        agyModel: config.plan.reviewAgyModel,
      };
    case "small":
      return config.tiers.small;
    case "large":
      return config.tiers.large;
    case "research":
      return config.tiers.research;
    case "pmqa":
      return config.review.pmqa;
    case "security":
      return config.review.security;
  }
}

function withStage(
  config: AgentPilotConfig,
  slot: StageSlot,
  next: StageValue,
): AgentPilotConfig {
  const concreteEngine = (next.engine || "agy") as ExecutionEngine;
  const asConcrete: StageEngineConfig = {
    engine: concreteEngine,
    model: next.model,
    thinking: next.thinking,
    agyModel: next.agyModel,
  };
  switch (slot) {
    case "plan":
      return {
        ...config,
        plan: {
          ...config.plan,
          engine: concreteEngine,
          model: next.model,
          thinking: next.thinking,
          agyModel: next.agyModel,
        },
      };
    case "plan_review":
      return {
        ...config,
        plan: {
          ...config.plan,
          reviewEngine: next.engine ? (next.engine as ExecutionEngine) : undefined,
          reviewModel: next.engine ? next.model : undefined,
          reviewThinking: next.engine ? next.thinking : undefined,
          reviewAgyModel: next.engine === "agy" ? (next.agyModel ?? "inherit") : undefined,
        },
      };
    case "small":
      return { ...config, tiers: { ...config.tiers, small: asConcrete } };
    case "large":
      return { ...config, tiers: { ...config.tiers, large: asConcrete } };
    case "research":
      return { ...config, tiers: { ...config.tiers, research: asConcrete } };
    case "pmqa":
      return {
        ...config,
        review: {
          ...config.review,
          pmqa: {
            ...asConcrete,
            policy: next.policy,
            requiredForCompletion: next.requiredForCompletion,
            maxRounds: next.maxRounds,
          },
        },
      };
    case "security":
      return {
        ...config,
        review: {
          ...config.review,
          security: {
            ...asConcrete,
            policy: next.policy,
            requiredForCompletion: next.requiredForCompletion,
            maxRounds: next.maxRounds,
          },
        },
      };
  }
}

function modelsFor(engines: EngineInfo[], engine: ExecutionEngine): EngineModelOption[] {
  return engines.find((e) => e.engine === engine)?.models ?? [];
}

interface StageRowProps {
  slot: StageSlot;
  label: string;
  sub: string;
  value: StageValue;
  engines: EngineInfo[];
  onChange: (slot: StageSlot, next: StageValue) => void;
  /** Optional: allow empty engine selection to inherit another stage's routing (e.g. plan_review -> pmqa). */
  allowInheritEngine?: boolean;
  inheritEngineLabel?: string;
  /** Review stages only: two-key accounting policy. */
  policy?: ReviewPolicy;
  onPolicyChange?: (slot: StageSlot, policy: ReviewPolicy) => void;
  /** Review stages only: failed-round circuit-breaker limit (1-5). */
  maxRounds?: number;
  onMaxRoundsChange?: (slot: StageSlot, maxRounds: number) => void;
  /** Review stages only: whether this role blocks task completion. */
  requiredForCompletion?: boolean;
  onRequiredChange?: (slot: StageSlot, required: boolean) => void;
}

function StageRow({
  slot,
  label,
  sub,
  value,
  engines,
  onChange,
  allowInheritEngine,
  inheritEngineLabel,
  policy,
  onPolicyChange,
  maxRounds,
  onMaxRoundsChange,
  requiredForCompletion,
  onRequiredChange,
}: StageRowProps) {
  const engine = value.engine;
  const piModels = modelsFor(engines, "pi");
  const claudeModels = modelsFor(engines, "claude");
  const codexModels = modelsFor(engines, "codex");

  const modelListId = `${slot}-model-presets`;

  const renderPiControls = () => {
    const hasModels = piModels.length > 0;
    const isCustomModel =
      Boolean(value.model) && !piModels.some((m) => m.id === value.model);
    const useTextInput = !hasModels || isCustomModel;
    return (
      <>
        {useTextInput ? (
          <input
            type="text"
            className="text-input"
            value={value.model ?? ""}
            placeholder={hasModels ? "Saved model ID" : "No pi models discovered — type a model ID"}
            list={hasModels ? modelListId : undefined}
            onChange={(e) =>
              onChange(slot, { ...value, model: e.target.value || undefined })
            }
          />
        ) : (
          <select
            className="select-input"
            value={value.model ?? ""}
            onChange={(e) =>
              onChange(slot, { ...value, model: e.target.value || undefined })
            }
          >
            <option value="">Auto (first available pi model)</option>
            {piModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label && m.label !== m.id ? `${m.label} — ${m.id}` : m.id}
              </option>
            ))}
          </select>
        )}
        {hasModels && (
          <datalist id={modelListId}>
            {piModels.map((m) => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>
        )}
        <select
          className="select-input"
          value={value.thinking ?? ""}
          onChange={(e) =>
            onChange(slot, {
              ...value,
              thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
            })
          }
        >
          <option value="">Thinking: Default</option>
          {PI_THINKING_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl}>
              thinking: {lvl}
            </option>
          ))}
        </select>
      </>
    );
  };

  const renderClaudeControls = () => (
    <>
      <input
        type="text"
        className="text-input"
        value={value.model ?? ""}
        list={modelListId}
        placeholder="Default (CLI configured)"
        onChange={(e) =>
          onChange(slot, { ...value, model: e.target.value || undefined })
        }
      />
      <datalist id={modelListId}>
        {(claudeModels.length > 0
          ? claudeModels
          : ["sonnet", "opus", "haiku", "fable", "best"].map((id) => ({ id, label: id }))
        ).map((m) => (
          <option
            key={m.id}
            value={m.id}
            label={m.label && m.label !== m.id ? m.label : undefined}
          />
        ))}
      </datalist>
      <select
        className="select-input"
        value={value.thinking ?? ""}
        onChange={(e) =>
          onChange(slot, {
            ...value,
            thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
          })
        }
      >
        <option value="">Effort: Default</option>
        {CLAUDE_EFFORT_LEVELS.map((lvl) => (
          <option key={lvl} value={lvl}>
            effort: {lvl}
          </option>
        ))}
      </select>
    </>
  );

  const renderCodexControls = () => (
    <>
      <input
        type="text"
        className="text-input"
        value={value.model ?? ""}
        list={modelListId}
        placeholder="Default (CLI configured)"
        onChange={(e) =>
          onChange(slot, { ...value, model: e.target.value || undefined })
        }
      />
      <datalist id={modelListId}>
        {(codexModels.length > 0
          ? codexModels
          : ["gpt-5-codex", "o3", "o4-mini", "gpt-4.1"].map((id) => ({ id, label: id }))
        ).map((m) => (
          <option
            key={m.id}
            value={m.id}
            label={m.label && m.label !== m.id ? m.label : undefined}
          />
        ))}
      </datalist>
      <select
        className="select-input"
        value={value.thinking ?? ""}
        onChange={(e) =>
          onChange(slot, {
            ...value,
            thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
          })
        }
      >
        <option value="">Reasoning effort: Default</option>
        {CODEX_EFFORT_LEVELS.map((lvl) => (
          <option key={lvl} value={lvl}>
            effort: {lvl}
          </option>
        ))}
      </select>
    </>
  );

  const renderAgyControls = () => (
    <>
      <select
        className="select-input"
        value={value.agyModel ?? "inherit"}
        onChange={(e) =>
          onChange(slot, { ...value, agyModel: e.target.value as AgyModelTier })
        }
      >
        {AGY_MODEL_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <span className="field-sub stage-host-note">
        {value.agyModel === "auto" ? "Host subagent · complexity routing" : "Host subagent"}
      </span>
    </>
  );

  return (
    <div className="stage-row">
      <span className="field-label">
        {label}
        <span className="field-sub">{sub}</span>
      </span>
      <select
        className="select-input"
        value={engine}
        onChange={(e) => {
          const nextEngine = e.target.value as ExecutionEngine | "";
          const carryPolicy = {
            ...(value.policy !== undefined ? { policy: value.policy } : {}),
            ...(requiredForCompletion !== undefined ? { requiredForCompletion } : {}),
            ...(maxRounds !== undefined ? { maxRounds } : {}),
          };
          onChange(
            slot,
            nextEngine === ""
              ? { engine: "", ...carryPolicy }
              : nextEngine === "agy"
                ? {
                    engine: nextEngine,
                    agyModel: value.agyModel ?? (slot === "plan" ? "pro" : "inherit"),
                    ...carryPolicy,
                  }
                : { engine: nextEngine, ...carryPolicy },
          );
        }}
      >
        {allowInheritEngine && (
          <option value="">{inheritEngineLabel ?? "Inherit from PMQA"}</option>
        )}
        {ENGINE_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <div className="stage-controls">
        {engine === "" && (
          <span className="field-sub stage-host-note">
            Inherits PMQA reviewer routing unless overridden.
          </span>
        )}
        {engine === "agy" && renderAgyControls()}
        {engine === "pi" && renderPiControls()}
        {engine === "claude" && renderClaudeControls()}
        {engine === "codex" && renderCodexControls()}
      </div>
      {(onPolicyChange || onMaxRoundsChange) && (
        <div className="stage-review-controls">
          {onPolicyChange && (
            <label className="stage-policy">
              <span className="field-sub">Review policy</span>
              <select
                className="select-input"
                value={policy ?? "auto"}
                onChange={(e) =>
                  onPolicyChange(slot, e.target.value as ReviewPolicy)
                }
                title="Two-key accounting: required never allows N/A, auto runs when triggered, skip allows explicit N/A"
              >
                <option value="auto">auto — run when triggered</option>
                <option value="required">required — never N/A</option>
                <option value="skip">skip — explicit N/A allowed</option>
              </select>
            </label>
          )}
          {onMaxRoundsChange && (
            <label className="stage-max-rounds" htmlFor={`${slot}-max-rounds-input`}>
              <span className="field-sub">Max rounds</span>
              <input
                id={`${slot}-max-rounds-input`}
                type="number"
                min={1}
                max={5}
                className="number-input stage-rounds-input"
                value={maxRounds ?? 3}
                onChange={(e) => {
                  const val = Math.min(5, Math.max(1, Number(e.target.value) || 3));
                  onMaxRoundsChange(slot, val);
                }}
              />
              <span className="field-sub">failed rounds (1–5)</span>
            </label>
          )}
        </div>
      )}
      {onRequiredChange && (
        <label className="stage-required">
          <input
            type="checkbox"
            checked={requiredForCompletion ?? true}
            onChange={(e) => onRequiredChange(slot, e.target.checked)}
          />
          <span className="field-sub">Required for task completion</span>
        </label>
      )}
    </div>
  );
}

function ReviewGateBanner({
  gate,
  pmqaMaxRounds,
  securityMaxRounds,
}: {
  gate?: ReviewGateSummary;
  pmqaMaxRounds: number;
  securityMaxRounds: number;
}) {
  if (!gate) return null;
  const requiredRoles = gate.requiredRoles ?? REVIEW_ROLES;
  const hasOpenAdvisory = [gate.pmqa, gate.security].some(
    (state) => !state.requiredForCompletion && !state.closed,
  );
  const showNextAction = Boolean(gate.nextAction) && (!gate.closed || hasOpenAdvisory);
  const roleRows: Array<{ state: ReviewRoleGateState; fallbackMax: number }> = [
    { state: gate.pmqa, fallbackMax: pmqaMaxRounds },
    { state: gate.security, fallbackMax: securityMaxRounds },
  ];
  const hitRoles = roleRows
    .filter(({ state }) => state.circuitBreakerHit)
    .map(({ state, fallbackMax }) => {
      const limit = state.maxRounds ?? fallbackMax;
      return `${state.role} (${state.failCount}/${limit})`;
    });
  return (
    <div className={`review-gate-banner ${gate.closed ? "closed" : "open"}`}>
      <div className="review-gate-head">
        <strong>Review Gate</strong>
        <span className={`badge ${gate.closed ? "badge-completed" : "badge-stopped"}`}>
          {gate.closed ? "Gate closed" : "Gate open"}
        </span>
        <span className="review-gate-required">
          Required: {requiredRoles.length > 0 ? requiredRoles.join(" + ") : "none"}
        </span>
      </div>
      <div className="review-gate-roles">
        {roleRows.map(({ state, fallbackMax }) => {
          const limit = state.maxRounds ?? fallbackMax;
          const recordedRounds = state.roundCount ?? state.latestRound ?? 0;
          return (
            <span key={state.role} className="review-gate-role">
              <span className="gate-role-label">{state.role}:</span>
              <span className={reviewStatusBadgeClass(state.status)}>{state.status}</span>
              <span className="field-sub">
                rounds: {recordedRounds} · fails: {state.failCount}/{limit}
              </span>
            </span>
          );
        })}
      </div>
      {showNextAction && (
        <div className="review-gate-next">Next action: {gate.nextAction}</div>
      )}
      {gate.circuitBreakerHit && (
        <div className="review-gate-line danger">
          Circuit breaker hit{hitRoles.length > 0 ? ` (${hitRoles.join(", ")})` : ""} — escalate
          the model tier, accept the risk explicitly, or take over manually.
        </div>
      )}
    </div>
  );
}

interface ReviewRolePanelProps {
  role: ReviewRole;
  gate?: ReviewGateSummary;
  state?: ReviewRoleGateState;
  maxRounds: number;
  rounds: ReviewRound[];
  unresolvedItems: ReviewGateUnresolvedItem[];
  onSelectRun?: (runNumber: number) => void;
}

function ReviewRolePanel({
  role,
  gate,
  state,
  maxRounds,
  rounds,
  unresolvedItems,
  onSelectRun,
}: ReviewRolePanelProps) {
  const latestRound = rounds.length > 0 ? rounds[rounds.length - 1] : undefined;
  const roleRoundCount = state?.roundCount ?? rounds.length;
  return (
    <div className="review-role-panel">
      {state ? (
        <div className={`role-gate-card ${state.closed ? "closed" : "open"}`}>
          <div className="role-gate-head">
            <span className="role-gate-title">{role} gate</span>
            <span className={reviewStatusBadgeClass(state.status)}>{state.status}</span>
            <span className={`req-pill ${state.requiredForCompletion ? "required" : "advisory"}`}>
              {state.requiredForCompletion ? "required" : "advisory"}
            </span>
            <span className={`req-pill ${state.closed ? "closed" : "open"}`}>
              {state.closed ? "Closed" : "Open"}
            </span>
          </div>
          <div className="role-gate-meta">
            <span>policy: {state.policy}</span>
            <span>rounds: {roleRoundCount}</span>
            <span className={state.circuitBreakerHit ? "role-meta-danger" : undefined}>
              fails: {state.failCount}/{maxRounds}
            </span>
            {state.reviewedCommit && (
              <span className="mono">commit: {state.reviewedCommit.slice(0, 12)}</span>
            )}
          </div>
          {state.nextAction && (
            <div className="review-gate-next">Next action: {state.nextAction}</div>
          )}
          {state.status === "na" && state.summary && (
            <div className="review-gate-line">
              {role} N/A: {state.summary}
            </div>
          )}
          {role === "Security" && gate?.securityTriggered && (
            <div className="review-gate-line">
              Stage 2 triggered:{" "}
              {gate.securityTriggerReason ?? "security surface detected"}
            </div>
          )}
          {role === "PMQA" && latestRound?.securitySurface !== undefined && (
            <div className="review-security-surface">
              Security surface:{" "}
              <strong>{latestRound.securitySurface ? "Yes" : "No"}</strong>
              {latestRound.securitySurface && latestRound.securitySurfaceReason
                ? ` — ${latestRound.securitySurfaceReason}`
                : ""}
            </div>
          )}
        </div>
      ) : (
        <div className="role-gate-card open">
          <span className="field-sub">No {role} gate state reported by the server.</span>
        </div>
      )}

      {unresolvedItems.length > 0 && (
        <div className="review-card review-unresolved">
          <strong>Unresolved / Non-Blocking Items ({unresolvedItems.length})</strong>
          <ul className="finding-list">
            {unresolvedItems.map((item) => (
              <li key={`${item.role}-${item.kind}-${item.id}-${item.location}`}>
                <code>[{item.id}]</code> <strong>{item.severity}</strong>{" "}
                <code>{item.location}</code> — {item.description}
                {item.kind === "non_blocking" && (
                  <span className="finding-meta"> · non-blocking</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rounds.length === 0 ? (
        <div className="empty-state">No {role} rounds recorded yet.</div>
      ) : (
        rounds.map((r) => (
          <div key={`${r.round}-${r.role}`} className="review-card">
            <div className="task-card-head">
              <strong>
                Round {r.round}
                {r.reviewerEngine
                  ? ` · ${r.reviewerEngine}${
                      r.reviewerModel ? ` (${r.reviewerModel})` : ""
                    }`
                  : ""}
              </strong>
              <div className="review-round-badges">
                {r.runNumber !== undefined && (
                  <button
                    type="button"
                    className="run-jump-chip mono"
                    title={`Inspect Run #${r.runNumber} in Timeline`}
                    onClick={() => onSelectRun?.(r.runNumber!)}
                  >
                    Run #{r.runNumber}
                  </button>
                )}
                <span className={reviewVerdictBadgeClass(r.verdict)}>{r.verdict}</span>
              </div>
            </div>
            <div style={{ marginTop: 4 }}>{r.summary}</div>
            {r.role === "PMQA" && r.securitySurface !== undefined && (
              <div className="review-security-surface">
                Security surface: <strong>{r.securitySurface ? "Yes" : "No"}</strong>
                {r.securitySurface && r.securitySurfaceReason
                  ? ` — ${r.securitySurfaceReason}`
                  : ""}
              </div>
            )}
            {r.findings.length > 0 && (
              <>
                <div className="review-subsection-title">Findings</div>
                <ul className="finding-list">
                  {r.findings.map((f) => (
                    <li key={f.id}>
                      <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                      <code>{f.location}</code> — {f.description}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {(r.nonBlocking ?? []).length > 0 && (
              <>
                <div className="review-subsection-title">Non-blocking</div>
                <ul className="finding-list">
                  {(r.nonBlocking ?? []).map((f) => (
                    <li key={f.id}>
                      <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                      <code>{f.location}</code> — {f.description}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {r.reviewedCommit && (
              <div className="finding-meta mono">
                Reviewed commit: {r.reviewedCommit.slice(0, 12)}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

export function AppView() {
  const appRef = useRef<App | null>(null);
  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("tasks");
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  // Either a projectId or the cross-project "all" view.
  const [selectedProjectId, setSelectedProjectId] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [filter, setFilter] = useState<FilterKind>("active");
  // Set to a task ID while its two-step permanent-delete confirmation is open.
  const [deleteConfirmTaskId, setDeleteConfirmTaskId] = useState<string | null>(null);
  // null = auto (expanded only when no active tasks); true/false = manual toggle.
  const [doneExpandedOverride, setDoneExpandedOverride] = useState<boolean | null>(
    null,
  );
  const [tab, setTab] = useState<TabKind>("timeline");
  // Persists across task switches so the chosen review role stays selected.
  const [reviewRoleTab, setReviewRoleTab] = useState<ReviewRole>("PMQA");
  // null = show all timeline events (with latest run output); number = filter to that run.
  const [selectedRunNumber, setSelectedRunNumber] = useState<number | null>(null);
  const [selectedPlanVersion, setSelectedPlanVersion] = useState<number | null>(null);
  const [planApprovalNote, setPlanApprovalNote] = useState("");
  const [planOverrideBreaker, setPlanOverrideBreaker] = useState(false);
  const [resumeText, setResumeText] = useState("");
  const [resumeTier, setResumeTier] = useState<"" | ModelTier>("");
  const [commitMessage, setCommitMessage] = useState("");
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>("merge");
  const [mergeCommitMessage, setMergeCommitMessage] = useState("");
  const [mergeCleanup, setMergeCleanup] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [banner, setBanner] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [configDraft, setConfigDraft] = useState<AgentPilotConfig | null>(null);
  const [globalConfigPath, setGlobalConfigPath] = useState<string>("");
  const [engines, setEngines] = useState<EngineInfo[]>([]);

  const selectedIdRef = useRef<string | undefined>(undefined);
  selectedIdRef.current = selectedId;
  const selectedProjectIdRef = useRef<string>("all");
  selectedProjectIdRef.current = selectedProjectId;
  const tasksRef = useRef<TaskSummary[]>([]);
  const detailRef = useRef<TaskDetailPayload | null>(null);
  detailRef.current = detail;
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;
  const refreshInFlightRef = useRef(false);
  // Monotonic sequence for task-list fetches: any newer list request (or an
  // ontoolresult snapshot) invalidates in-flight responses so a stale fetch
  // can never overwrite another project's tasks.
  const listRequestSeqRef = useRef(0);
  const pollErrorActiveRef = useRef(false);
  const manualTabByTaskRef = useRef<Set<string>>(new Set());
  const lastAutoSwitchedTaskIdRef = useRef<string | undefined>(undefined);

  const selectTabManual = useCallback(
    (nextTab: TabKind) => {
      if (selectedIdRef.current) {
        manualTabByTaskRef.current.add(selectedIdRef.current);
      }
      setTab(nextTab);
    },
    [],
  );

  const showBanner = useCallback(
    (next: { kind: "error" | "info"; text: string } | null, background = false) => {
      pollErrorActiveRef.current = next !== null && background;
      setBanner(next);
    },
    [],
  );

  const loadDetail = useCallback(
    async (taskId: string, options?: { background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const background = Boolean(options?.background);
      const projectId = tasksRef.current.find((t) => t.taskId === taskId)?.projectId;
      try {
        const res = await app.callServerTool({
          name: "app_get_task_detail",
          arguments: {
            taskId,
            includePatch: true,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (selectedIdRef.current !== taskId) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ?? "Failed to load task detail";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        if (res.structuredContent) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          setDetail(res.structuredContent as unknown as TaskDetailPayload);
        }
      } catch (err) {
        if (selectedIdRef.current !== taskId) {
          return;
        }
        showBanner(
          {
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          },
          background,
        );
      }
    },
    [showBanner],
  );

  const refreshList = useCallback(
    async (options?: { forceDetail?: boolean; background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const forceDetail = options?.forceDetail ?? true;
      const background = Boolean(options?.background);
      if (background && refreshInFlightRef.current) return;

      refreshInFlightRef.current = true;
      const requestedProjectId = selectedProjectIdRef.current;
      const requestSeq = ++listRequestSeqRef.current;
      // A newer list request (or an ontoolresult snapshot) superseded this one:
      // never apply its projects/tasks/selection/banner state.
      const superseded = () =>
        selectedProjectIdRef.current !== requestedProjectId ||
        requestSeq !== listRequestSeqRef.current;
      try {
        const res = await app.callServerTool({
          name: "app_list_tasks",
          arguments: { projectId: requestedProjectId },
        });
        if (superseded()) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ?? "Failed to load tasks";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        if (res.structuredContent && Array.isArray(res.structuredContent.tasks)) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          const payload = res.structuredContent as {
            tasks: TaskSummary[];
            projects?: ProjectSummary[];
            activeProjectId?: string;
          };
          if (Array.isArray(payload.projects)) {
            setProjects(payload.projects);
            // Self-heal the selection when the current project vanished.
            const reconciled = resolveSelectedProjectId(
              selectedProjectIdRef.current,
              payload.projects,
              payload.activeProjectId ?? "all",
            );
            if (reconciled !== selectedProjectIdRef.current) {
              setDoneExpandedOverride(null);
              selectedProjectIdRef.current = reconciled;
              setSelectedProjectId(reconciled);
            }
          }
          const prevTasks = tasksRef.current;
          const next = payload.tasks;
          tasksRef.current = next;
          setTasks(next);

          const cur = selectedIdRef.current;
          // The auto-selection fallback must prefer the highest-priority active
          // task over a settled task that merely happens to be newest, and never
          // jump to an archived task unless only archived tasks remain.
          const { active, done, archived } = splitTasksByLifecycle(next);
          const nextSelectedId = resolveSelectedTaskId(cur, [
            ...active,
            ...done,
            ...archived,
          ]);
          if (nextSelectedId !== cur) {
            setSelectedId(nextSelectedId);
            // The selected task left the filtered project view (or the list is
            // empty): drop any detail payload rendered for the old selection.
            if (!nextSelectedId || nextSelectedId !== detailRef.current?.task.taskId) {
              setDetail(null);
            }
          } else if (nextSelectedId) {
            const prevTask = prevTasks.find((t) => t.taskId === nextSelectedId);
            const nextTask = next.find((t) => t.taskId === nextSelectedId);
            if (
              shouldRefreshTaskDetail({
                forceDetail,
                inTasksView: viewModeRef.current === "tasks",
                selectedId: nextSelectedId,
                prevTask,
                nextTask,
                loadedDetailTaskId: detailRef.current?.task.taskId,
              })
            ) {
              await loadDetail(nextSelectedId, { background });
            }
          }
        }
      } catch (err) {
        if (!superseded()) {
          showBanner(
            {
              kind: "error",
              text: err instanceof Error ? err.message : String(err),
            },
            background,
          );
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [loadDetail, showBanner],
  );

  useEffect(() => {
    const app = new App({ name: "Agent Pilot", version: "0.2.0" }, {});
    appRef.current = app;

    app.ontoolinput = (params) => {
      const argId = (params.arguments as { selectedTaskId?: string } | undefined)?.selectedTaskId;
      if (argId) setSelectedId(argId);
    };

    app.ontoolresult = (result) => {
      const sc = result.structuredContent as
        | {
            tasks?: TaskSummary[];
            projects?: ProjectSummary[];
            selectedProjectId?: string;
            selectedTaskId?: string;
          }
        | undefined;
      // Invalidate any in-flight list fetch (e.g. the connect-time refreshList)
      // so it cannot overwrite this authoritative console snapshot afterwards.
      listRequestSeqRef.current += 1;
      if (Array.isArray(sc?.projects)) {
        setProjects(sc.projects);
      }
      if (sc?.tasks) {
        tasksRef.current = sc.tasks;
        setTasks(sc.tasks);
        if (sc.selectedProjectId) {
          if (sc.selectedProjectId !== selectedProjectIdRef.current) {
            setDoneExpandedOverride(null);
          }
          selectedProjectIdRef.current = sc.selectedProjectId;
          setSelectedProjectId(sc.selectedProjectId);
        }
        // Host-provided selection wins; the auto fallback prefers active tasks
        // over done, and archived tasks only as a last resort.
        const { active, done, archived } = splitTasksByLifecycle(sc.tasks);
        const targetId =
          sc.selectedTaskId ??
          resolveSelectedTaskId(selectedIdRef.current, [
            ...active,
            ...done,
            ...archived,
          ]);
        if (targetId !== selectedIdRef.current) {
          setSelectedId(targetId);
          if (!targetId || targetId !== detailRef.current?.task.taskId) setDetail(null);
        }
      }
    };

    app.ontoolcancelled = () => {
      showBanner({ kind: "info", text: "Console refresh cancelled." });
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void (async () => {
      try {
        await app.connect();
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        setCanMessage(Boolean(app.getHostCapabilities()?.message));
        await refreshList();
      } catch (err) {
        showBanner({
          kind: "error",
          text: `Failed to connect to host: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();

    return () => {
      appRef.current = null;
    };
  }, [refreshList, showBanner]);

  useEffect(() => {
    if (!connected || !selectedId) return;
    void loadDetail(selectedId);
  }, [connected, selectedId, loadDetail]);

  // Inspecting a different task always closes any open permanent-delete
  // confirmation and resets the timeline run filter and plan revision selection.
  useEffect(() => {
    setDeleteConfirmTaskId(null);
    setSelectedRunNumber(null);
    setSelectedPlanVersion(null);
    setPlanApprovalNote("");
    setPlanOverrideBreaker(false);
  }, [selectedId]);

  useEffect(() => {
    if (!detail) return;
    const taskId = detail.task.taskId;
    if (
      detail.task.status === "planning" &&
      !manualTabByTaskRef.current.has(taskId) &&
      lastAutoSwitchedTaskIdRef.current !== taskId
    ) {
      lastAutoSwitchedTaskIdRef.current = taskId;
      setTab("plan");
    } else if (detail.task.status !== "planning") {
      lastAutoSwitchedTaskIdRef.current = taskId;
      if (!detail.task.plan && !manualTabByTaskRef.current.has(taskId) && tab === "plan") {
        setTab("timeline");
      }
    }
  }, [detail, tab]);

  const anyRunning = useMemo(() => tasks.some((t) => t.status === "running"), [tasks]);
  // Status-pill counts (and the topbar badge) never include archived tasks:
  // they are hidden from every non-Archived view.
  const statusCounts = useMemo(() => {
    const counts = { planning: 0, running: 0, blocked: 0, failed: 0, stopped: 0 };
    for (const t of tasks) {
      if (isTaskArchived(t) || !(t.status in counts)) continue;
      counts[t.status as keyof typeof counts] += 1;
    }
    return counts;
  }, [tasks]);
  const blockedCount = statusCounts.blocked;

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void tick();
      }, getPollIntervalMs(anyRunning));
    };

    const tick = async () => {
      if (cancelled) return;
      if (!document.hidden) {
        await refreshList({ forceDetail: false, background: true });
      }
      scheduleNext();
    };

    const handleVisibilityOrFocus = () => {
      if (cancelled || document.hidden) return;
      void refreshList({ forceDetail: false, background: true });
    };

    scheduleNext();
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
    };
  }, [connected, anyRunning, refreshList]);

  const filteredTasks = useMemo(
    () => filterTasksByView(tasks, filter),
    [tasks, filter],
  );

  const lifecycle = useMemo(() => splitTasksByLifecycle(tasks), [tasks]);
  // Never let the auto-collapsed drawer hide the task the user is inspecting;
  // an explicit manual collapse is still respected.
  const selectedInDone = useMemo(
    () =>
      selectedId !== undefined &&
      lifecycle.done.some((t) => t.taskId === selectedId),
    [lifecycle, selectedId],
  );
  const doneExpanded = shouldExpandDoneSection(
    lifecycle.active.length,
    lifecycle.done.length,
    doneExpandedOverride ?? (selectedInDone ? true : null),
  );

  const selectedSummary = useMemo(
    () => tasks.find((t) => t.taskId === selectedId),
    [tasks, selectedId],
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.projectId === selectedProjectId),
    [projects, selectedProjectId],
  );
  const selectedProjectExists = useMemo(
    () => selectedProjectId === "all" || projects.some((p) => p.projectId === selectedProjectId),
    [projects, selectedProjectId],
  );
  const totalProjectTasks = useMemo(
    () => projects.reduce((acc, p) => acc + p.taskCount, 0),
    [projects],
  );

  const handleProjectChange = useCallback(
    async (nextProjectId: string) => {
      selectedProjectIdRef.current = nextProjectId;
      setSelectedProjectId(nextProjectId);
      setDoneExpandedOverride(null);
      setDeleteConfirmTaskId(null);
      const app = appRef.current;
      if (!app) return;
      // Invalidate any in-flight list fetch, then claim the newest sequence so
      // an older response can never overwrite this project's tasks.
      const requestSeq = ++listRequestSeqRef.current;
      const superseded = () => requestSeq !== listRequestSeqRef.current;
      try {
        const res = await app.callServerTool({
          name: "app_list_tasks",
          arguments: { projectId: nextProjectId },
        });
        if (superseded()) {
          return;
        }
        if (res.isError) {
          showBanner({
            kind: "error",
            text: res.content.find((c) => c.type === "text")?.text ?? "Failed to load project",
          });
          return;
        }
        const sc = res.structuredContent as
          | { tasks?: TaskSummary[]; projects?: ProjectSummary[] }
          | undefined;
        if (Array.isArray(sc?.projects)) {
          setProjects(sc.projects);
        }
        const next = Array.isArray(sc?.tasks) ? sc.tasks : [];
        tasksRef.current = next;
        setTasks(next);
        const { active, done, archived } = splitTasksByLifecycle(next);
        const nextSelectedId = resolveSelectedTaskId(selectedIdRef.current, [
          ...active,
          ...done,
          ...archived,
        ]);
        setSelectedId(nextSelectedId);
        if (!nextSelectedId || nextSelectedId !== detailRef.current?.task.taskId) {
          setDetail(null);
        }
      } catch (err) {
        if (!superseded()) {
          showBanner({
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [showBanner],
  );

  const handleStop = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_stop_task",
        arguments: {
          taskId: selectedId,
          ...(selectedSummary?.projectId ? { projectId: selectedSummary.projectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Stop failed",
        });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleArchiveTask = useCallback(
    async (taskId: string, archived: boolean, projectId?: string) => {
      const app = appRef.current;
      if (!app) return;
      setBusyAction(true);
      showBanner(null);
      try {
        const res = await app.callServerTool({
          name: "app_archive_task",
          arguments: {
            taskId,
            archived,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (res.isError) {
          showBanner({
            kind: "error",
            text:
              res.content.find((c) => c.type === "text")?.text ??
              (archived ? "Archive failed" : "Unarchive failed"),
          });
        } else {
          showBanner({
            kind: "info",
            text: archived
              ? "Task archived. It stays hidden but keeps its audit history."
              : "Task unarchived.",
          });
        }
        setDeleteConfirmTaskId(null);
        await refreshList();
      } finally {
        setBusyAction(false);
      }
    },
    [refreshList, showBanner],
  );

  const handleArchiveCompleted = useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await app.callServerTool({
        name: "app_archive_completed",
        arguments: { projectId: selectedProjectId },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            "Archive all done failed",
        });
      } else {
        const sc = res.structuredContent as
          | { archivedCount?: number; archivedTaskIds?: string[] }
          | undefined;
        showBanner({
          kind: "info",
          text: `Archived ${sc?.archivedCount ?? 0} settled done task(s).`,
        });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  }, [refreshList, selectedProjectId, showBanner]);

  const handleConfirmDeleteTask = useCallback(
    async (taskId: string, projectId?: string) => {
      const app = appRef.current;
      if (!app) return;
      setBusyAction(true);
      showBanner(null);
      try {
        const res = await app.callServerTool({
          name: "app_delete_task",
          arguments: {
            taskId,
            confirmDelete: true,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (res.isError) {
          showBanner({
            kind: "error",
            text:
              res.content.find((c) => c.type === "text")?.text ??
              "Permanent delete failed",
          });
        } else {
          const sc = res.structuredContent as { deleted?: boolean } | undefined;
          setDeleteConfirmTaskId(null);
          if (sc?.deleted) {
            setDetail(null);
          }
          showBanner({ kind: "info", text: "Task permanently deleted." });
        }
        await refreshList();
      } finally {
        setBusyAction(false);
      }
    },
    [refreshList, showBanner],
  );

  const loadConfig = useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    try {
      const res = await app.callServerTool({
        name: "app_get_config",
        arguments: {},
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Failed to load config",
        });
        return;
      }
      const sc = res.structuredContent as
        | { config?: AgentPilotConfig; globalPath?: string; engines?: EngineInfo[] }
        | undefined;
      if (sc?.config) setConfigDraft(sc.config);
      if (sc?.globalPath) setGlobalConfigPath(sc.globalPath);
      setEngines(Array.isArray(sc?.engines) ? sc.engines : []);
    } catch (err) {
      showBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }, [showBanner]);

  const handleReturnToTasks = () => {
    setViewMode("tasks");
    void refreshList({ forceDetail: true });
  };

  const handleOpenSettings = async () => {
    if (viewMode === "settings") {
      handleReturnToTasks();
      return;
    }
    setViewMode("settings");
    await loadConfig();
  };

  const handleSaveConfig = async () => {
    if (!appRef.current || !configDraft) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const toPatch = (entry: StageValue) => ({
        engine: entry.engine,
        model: entry.model ?? "",
        thinking: entry.thinking ?? "",
        ...(entry.engine === "agy" ? { agyModel: entry.agyModel ?? "inherit" } : {}),
      });
      const legacyMax = configDraft.defaults.maxReviewRounds ?? 3;
      const toPlanPatch = (entry: PlanStageConfig) => {
        const rawMax = entry.maxPlanReviewRounds;
        const maxPlanReviewRounds =
          typeof rawMax === "number" && Number.isFinite(rawMax)
            ? Math.min(5, Math.max(1, Math.trunc(rawMax)))
            : 3;
        return {
          ...toPatch(entry),
          policy: entry.policy ?? "auto",
          requireApproval: entry.requireApproval ?? true,
          requirePlanReview: entry.requirePlanReview ?? true,
          maxPlanReviewRounds,
          reviewEngine: entry.reviewEngine ?? "",
          reviewModel: entry.reviewModel ?? "",
          reviewThinking: entry.reviewThinking ?? "",
          reviewAgyModel:
            entry.reviewEngine === "agy"
              ? (entry.reviewAgyModel ?? "inherit")
              : (entry.reviewAgyModel ?? ""),
        };
      };
      const toReviewPatch = (
        role: "pmqa" | "security",
        entry: ReviewStageConfig,
      ) => ({
        ...toPatch(entry),
        policy: effectiveReviewPolicy(role, entry),
        requiredForCompletion: entry.requiredForCompletion ?? true,
        maxRounds: effectiveMaxRounds(entry, legacyMax),
      });
      const res = await appRef.current.callServerTool({
        name: "app_save_config",
        arguments: {
          plan: toPlanPatch(configDraft.plan),
          tiers: {
            small: toPatch(configDraft.tiers.small),
            large: toPatch(configDraft.tiers.large),
            research: toPatch(configDraft.tiers.research),
          },
          review: {
            pmqa: toReviewPatch("pmqa", configDraft.review.pmqa),
            security: toReviewPatch("security", configDraft.review.security),
          },
          // Worktree isolation is mandatory and cannot be disabled: never send
          // worktree: false here.
          defaults: {
            isolateContext: configDraft.defaults.isolateContext,
          },
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Failed to save configuration",
        });
      } else {
        const sc = res.structuredContent as
          | { config?: AgentPilotConfig; globalPath?: string }
          | undefined;
        if (sc?.config) setConfigDraft(sc.config);
        if (sc?.globalPath) setGlobalConfigPath(sc.globalPath);
        showBanner({ kind: "info", text: "Agent Pilot configuration saved." });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const updateStage = (slot: StageSlot, next: StageValue) => {
    setConfigDraft((cur) => (cur ? withStage(cur, slot, next) : cur));
  };

  const updateReviewPolicy = (slot: StageSlot, policy: ReviewPolicy) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: { ...cur.review, pmqa: { ...cur.review.pmqa, policy } },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: { ...cur.review, security: { ...cur.review.security, policy } },
        };
      }
      return cur;
    });
  };

  const updateReviewRequired = (slot: StageSlot, required: boolean) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: {
            ...cur.review,
            pmqa: { ...cur.review.pmqa, requiredForCompletion: required },
          },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: {
            ...cur.review,
            security: { ...cur.review.security, requiredForCompletion: required },
          },
        };
      }
      return cur;
    });
  };

  const updateReviewMaxRounds = (slot: StageSlot, maxRounds: number) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: {
            ...cur.review,
            pmqa: { ...cur.review.pmqa, maxRounds },
          },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: {
            ...cur.review,
            security: { ...cur.review.security, maxRounds },
          },
        };
      }
      return cur;
    });
  };

  const handleResume = async () => {
    if (!appRef.current || !selectedId || !resumeText.trim()) return;
    if (detailRef.current?.task.engine === "agy" || selectedSummary?.engine === "agy") {
      return;
    }
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_resume_task",
        arguments: {
          taskId: selectedId,
          message: resumeText.trim(),
          ...(resumeTier ? { tier: resumeTier } : {}),
          ...(selectedSummary?.projectId ? { projectId: selectedSummary.projectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Resume failed",
        });
      } else {
        setResumeText("");
        setResumeTier("");
        showBanner({ kind: "info", text: "Follow-up dispatched to worker." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleCleanup = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_cleanup_task",
        arguments: {
          taskId: selectedId,
          deleteBranch: false,
          force: false,
          ...(selectedSummary?.projectId ? { projectId: selectedSummary.projectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Cleanup failed",
        });
      } else {
        showBanner({ kind: "info", text: "Worktree cleaned up." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleCommit = async () => {
    if (!appRef.current || !selectedId || !commitMessage.trim()) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_commit_task",
        arguments: {
          taskId: selectedId,
          message: commitMessage.trim(),
          ...(selectedSummary?.projectId ? { projectId: selectedSummary.projectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Commit failed",
        });
      } else {
        setCommitMessage("");
        showBanner({ kind: "info", text: "Worktree changes committed." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleMerge = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_merge_task",
        arguments: {
          taskId: selectedId,
          strategy: mergeStrategy,
          ...(mergeCommitMessage.trim() ? { commitMessage: mergeCommitMessage.trim() } : {}),
          cleanup: mergeCleanup,
          ...(selectedSummary?.projectId ? { projectId: selectedSummary.projectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Merge failed",
        });
      } else {
        showBanner({ kind: "info", text: "Task branch merged." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleOpenFile = async (absPath?: string) => {
    if (!appRef.current || !absPath) return;
    try {
      const res = await appRef.current.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: {
            tabType: "fileView",
            uri: `file://${absPath}`,
          },
        } as unknown as Parameters<App["request"]>[0],
        TogglePaneResponseSchema,
      );
      if (res?.isError) {
        showBanner({
          kind: "info",
          text: `Cannot open file view on this surface: ${absPath}`,
        });
      }
    } catch {
      showBanner({
        kind: "info",
        text: `File view unavailable here. Path: ${absPath}`,
      });
    }
  };

  const handleSendToChat = async () => {
    if (!appRef.current || !selectedSummary || !canMessage) return;
    const filesCount = detail?.diff.files.length ?? 0;
    const blocked = detail?.task.blocked ?? selectedSummary.blocked;
    const rawCwd =
      detail?.task.projectRoot ?? selectedSummary.projectRoot ?? selectedSummary.cwd;
    const msg = buildSendToChatMessage({
      taskId: selectedSummary.taskId,
      title: selectedSummary.title,
      status: selectedSummary.status,
      engine: selectedSummary.engine,
      model: detail?.task.model ?? selectedSummary.model,
      agyModel: detail?.task.agyModel ?? selectedSummary.agyModel,
      activeStage: detail?.task.activeStage ?? selectedSummary.activeStage,
      cwd: rawCwd,
      filesCount,
      blockedReason: blocked?.reason,
      lastError: detail?.task.lastError ?? selectedSummary.lastError,
      planGate: detail?.planGate ?? selectedSummary.planGate,
    });
    await appRef.current.sendMessage({
      role: "user",
      content: [{ type: "text", text: msg }],
    });
  };

  const handleApprovePlan = async (decision: "approve" | "reject", planVersion?: number) => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const note = planApprovalNote.trim();
      const targetProjectId = detail?.task.projectId ?? selectedSummary?.projectId;
      const targetPlanVersion =
        planVersion ?? selectedPlanVersion ?? detail?.task.plan?.currentVersion;
      const res = await appRef.current.callServerTool({
        name: "app_approve_plan",
        arguments: {
          taskId: selectedId,
          decision,
          ...(note ? { note } : {}),
          ...(decision === "approve" && planOverrideBreaker
            ? { overrideCircuitBreaker: true }
            : {}),
          ...(targetPlanVersion !== undefined ? { planVersion: targetPlanVersion } : {}),
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            (decision === "approve" ? "Plan approval failed" : "Revision request failed"),
        });
      } else {
        setPlanApprovalNote("");
        setPlanOverrideBreaker(false);
        showBanner({
          kind: "info",
          text:
            decision === "approve"
              ? "Plan approved. Ready to promote to isolated execution."
              : "Revision requested for the current plan.",
        });
      }
      await refreshList({ forceDetail: true });
    } finally {
      setBusyAction(false);
    }
  };

  const lastRun = detail?.task.runs[detail.task.runs.length - 1];
  const detailEnginesUsed = useMemo(
    () =>
      detail
        ? collectEnginesUsed({
            engine: detail.task.engine,
            enginesUsed: detail.task.enginesUsed ?? selectedSummary?.enginesUsed,
            runs: detail.task.runs,
            reviews: detail.task.reviews,
            plan: detail.task.plan,
          })
        : [],
    [detail, selectedSummary],
  );
  const detailActiveEngine = useMemo(() => {
    if (!detail || detail.task.status !== "running") return undefined;
    const runningRun = [...detail.task.runs].reverse().find((r) => r.status === "running");
    return (
      detail.task.activeEngine ??
      runningRun?.engine ??
      selectedSummary?.activeEngine ??
      lastRun?.engine ??
      detail.task.engine
    );
  }, [detail, selectedSummary, lastRun]);
  const detailTotalUsage = useMemo(() => {
    if (!detail) return null;
    return (
      aggregateTaskUsage({
        totalUsage: detail.task.totalUsage,
        runs: detail.task.runs,
      }) ??
      selectedSummary?.totalUsage ??
      lastRun?.usage ??
      null
    );
  }, [detail, selectedSummary, lastRun]);
  const selectedRunRecord = useMemo(() => {
    if (!detail || selectedRunNumber === null) return undefined;
    return detail.task.runs.find((r) => r.runNumber === selectedRunNumber);
  }, [detail, selectedRunNumber]);
  const outputRun = selectedRunNumber !== null ? selectedRunRecord : lastRun;
  const filteredTimelineEvents = useMemo(
    () => (detail ? filterEventsByRun(detail.events, selectedRunNumber) : []),
    [detail, selectedRunNumber],
  );
  const gitState = detail?.gitState;
  const reviewGate = detail?.reviewGate;
  const planRecord = detail?.task.plan;
  const planGate = detail?.planGate;
  const planRevisions = planRecord?.revisions ?? [];
  const activePlanSpec = useMemo(() => {
    if (planRevisions.length === 0) return undefined;
    const targetVer =
      selectedPlanVersion ?? planRecord?.currentVersion ?? planRevisions[planRevisions.length - 1].version;
    return (
      planRevisions.find((rev) => rev.version === targetVer) ??
      planRevisions[planRevisions.length - 1]
    );
  }, [planRevisions, planRecord?.currentVersion, selectedPlanVersion]);
  const pmqaRoundCount = useMemo(
    () =>
      reviewGate?.pmqa.roundCount ??
      detail?.task.reviews.filter((round) => round.role === "PMQA").length ??
      0,
    [detail, reviewGate],
  );
  const securityRoundCount = useMemo(
    () =>
      reviewGate?.security.roundCount ??
      detail?.task.reviews.filter((round) => round.role === "Security").length ??
      0,
    [detail, reviewGate],
  );
  const pmqaMaxRounds = detail
    ? resolveRoleMaxRounds("PMQA", reviewGate?.pmqa, detail.task)
    : 3;
  const securityMaxRounds = detail
    ? resolveRoleMaxRounds("Security", reviewGate?.security, detail.task)
    : 3;
  const reviewRoleState =
    reviewRoleTab === "PMQA" ? reviewGate?.pmqa : reviewGate?.security;
  const reviewRoleMaxRounds =
    reviewRoleTab === "PMQA" ? pmqaMaxRounds : securityMaxRounds;
  const reviewRoleRounds = useMemo(
    () =>
      detail?.task.reviews.filter((round) => round.role === reviewRoleTab) ?? [],
    [detail, reviewRoleTab],
  );
  const reviewRoleUnresolved = useMemo(
    () =>
      reviewGate?.unresolvedItems.filter((item) => item.role === reviewRoleTab) ?? [],
    [reviewGate, reviewRoleTab],
  );

  const renderTaskCard = (t: TaskSummary) => {
    const gateBadge = taskGateBadge(t);
    const planBadge = taskPlanBadge(t);
    const extraEngines = getAdditionalEngines(t.engine, t.enginesUsed);
    const liveStageLabel =
      t.status === "running" && t.activeStage
        ? formatLiveStageBadge(t.activeStage, t.activeEngine, t.engine)
        : "";
    const modelLabel = formatModelDisplay(
      { engine: t.engine, model: t.model, agyModel: t.agyModel },
      { compact: true },
    );
    const displayedTools = t.totalToolCallCount ?? t.toolCallCount;
    return (
      <button
        key={t.taskId}
        type="button"
        className={`task-card ${t.taskId === selectedId ? "selected" : ""}`}
        onClick={() => setSelectedId(t.taskId)}
      >
        <div className="task-card-head">
          <span className="task-title">{t.title}</span>
          <span className={statusBadgeClass(t.status)}>
            <span className={`dot ${t.status === "running" ? "pulse" : ""}`} />
            {t.status}
          </span>
        </div>
        <div className="task-meta">
          <span className={engineBadgeClass(t.engine)}>{t.engine}</span>
          {extraEngines.map((eng) => (
            <span
              key={eng}
              className={engineBadgeClass(eng as ExecutionEngine, true)}
              title={`Also participated: ${eng}`}
            >
              +{eng}
            </span>
          ))}
          {liveStageLabel && (
            <span
              className="badge badge-stage-live"
              title={`Running stage: ${formatStageLabel(t.activeStage)}${
                t.activeEngine ? ` (${t.activeEngine})` : ""
              }`}
            >
              {liveStageLabel}
            </span>
          )}
          {selectedProjectId === "all" && t.projectName && (
            <span className="badge badge-project" title={t.projectRoot}>
              {t.projectName}
            </span>
          )}
          {t.modelTier && (
            <span
              className="badge badge-neutral"
              title={t.tierReason ? `Tier ${t.modelTier}: ${t.tierReason}` : `Tier: ${t.modelTier}`}
            >
              {t.modelTier}
            </span>
          )}
          {modelLabel && <span className="mono">{modelLabel}</span>}
          {t.worktree && <span className="badge badge-neutral">worktree</span>}
          {t.mergedAt && <span className="badge badge-completed">merged</span>}
          {t.prUrl && <span className="badge badge-neutral">PR</span>}
          <span>R{t.runCount}</span>
          <span>{displayedTools} tools</span>
          {t.reviewGate && (t.reviewCount > 0 || t.reviewGate.securityTriggered) ? (
            <>
              <span
                className={reviewStatusBadgeClass(t.reviewGate.pmqaStatus)}
                title={`PMQA: ${t.reviewGate.pmqaRounds ?? t.pmqaReviewCount ?? 0} round(s), ${t.reviewGate.pmqaFailCount ?? 0}/${t.reviewGate.pmqaMaxRounds ?? t.maxPmqaRounds ?? t.maxReviewRounds ?? 3} failed`}
              >
                PMQA {t.reviewGate.pmqaStatus}{" "}
                {t.reviewGate.pmqaFailCount ?? 0}/
                {t.reviewGate.pmqaMaxRounds ??
                  t.maxPmqaRounds ??
                  t.maxReviewRounds ??
                  3}
              </span>
              <span
                className={reviewStatusBadgeClass(t.reviewGate.securityStatus)}
                title={`Security: ${t.reviewGate.securityRounds ?? t.securityReviewCount ?? 0} round(s), ${t.reviewGate.securityFailCount ?? 0}/${t.reviewGate.securityMaxRounds ?? t.maxSecurityRounds ?? t.maxReviewRounds ?? 3} failed`}
              >
                Sec {t.reviewGate.securityStatus}{" "}
                {t.reviewGate.securityFailCount ?? 0}/
                {t.reviewGate.securityMaxRounds ??
                  t.maxSecurityRounds ??
                  t.maxReviewRounds ??
                  3}
              </span>
            </>
          ) : (
            t.lastReview && (
              <span className={reviewVerdictBadgeClass(t.lastReview.verdict)}>
                {t.lastReview.role} {t.lastReview.verdict}
              </span>
            )
          )}
          {gateBadge && (
            <span className={gateBadge.className}>{gateBadge.label}</span>
          )}
          {planBadge && (
            <span className={planBadge.className} title={t.planGate?.nextAction}>
              {planBadge.label}
            </span>
          )}
          {(t.planVersion ?? 0) > 0 && (
            <span className="badge badge-neutral">Plan v{t.planVersion}</span>
          )}
        </div>
      </button>
    );
  };

  // Settled done tasks collapse to a muted single-row card: outcome label and
  // relative time only; the full badge cluster stays in the detail pane.
  const renderCompactDoneCard = (t: TaskSummary) => {
    const relTime = formatRelativeTime(t.updatedAt ?? t.createdAt);
    return (
      <button
        key={t.taskId}
        type="button"
        className={`task-card task-card-compact ${t.taskId === selectedId ? "selected" : ""}`}
        onClick={() => setSelectedId(t.taskId)}
        title={t.title}
      >
        <div className="task-card-compact-row">
          <span className="task-done-icon" aria-hidden="true">✓</span>
          <span className="task-title task-title-compact">{t.title}</span>
          <span className="task-done-meta">
            {selectedProjectId === "all" && t.projectName && (
              <span className="task-done-project" title={t.projectRoot}>
                {t.projectName}
              </span>
            )}
            <span className="task-done-tag">{doneTaskTrailingLabel(t)}</span>
            {t.archivedAt && (
              <span className="task-done-tag task-done-archived" title={t.archivedAt}>
                archived
              </span>
            )}
            {relTime && (
              <span className="task-done-time" title={t.updatedAt ?? t.createdAt}>
                {relTime}
              </span>
            )}
          </span>
        </div>
      </button>
    );
  };


  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">AP</span>
            <span>Agent Pilot</span>
            {anyRunning && (
              <span className="badge badge-running">
                <span className="dot pulse" />
                Live
              </span>
            )}
            {blockedCount > 0 && (
              <span className="badge badge-blocked">{blockedCount} Needs Input</span>
            )}
          </div>
          <nav className="primary-nav" aria-label="Primary view">
            <button
              type="button"
              className={`primary-tab ${viewMode === "tasks" ? "active" : ""}`}
              title={`${lifecycle.active.length} active · ${lifecycle.done.length} done · ${lifecycle.archived.length} archived`}
              onClick={() => {
                if (viewMode !== "tasks") {
                  handleReturnToTasks();
                }
              }}
            >
              {formatTasksTabLabel(
                lifecycle.active.length,
                lifecycle.active.length + lifecycle.done.length,
              )}
            </button>
            <button
              type="button"
              className={`primary-tab ${viewMode === "settings" ? "active" : ""}`}
              onClick={() => {
                if (viewMode !== "settings") {
                  void handleOpenSettings();
                }
              }}
            >
              Config
            </button>
          </nav>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => void (viewMode === "settings" ? loadConfig() : refreshList())}
        >
          Refresh
        </button>
      </header>

      {banner && (
        <div className={`banner ${banner.kind}`}>
          <span>{banner.text}</span>
          <button
            type="button"
            className="btn"
            onClick={() => showBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {viewMode === "settings" ? (
        <div className="settings-pane">
          {!configDraft ? (
            <div className="empty-state">Loading configuration...</div>
          ) : (
            <>
              <section className="settings-section">
                <h3>Detected Engines</h3>
                <p className="settings-desc">
                  Local CLI engines discovered on this host. `agy` runs natively inside
                  Antigravity via `invoke_subagent`.
                </p>
                <div className="engine-strip">
                  {engines.length === 0 && (
                    <span className="field-sub">No engine information reported.</span>
                  )}
                  {engines.map((info) => (
                    <div key={info.engine} className="engine-card">
                      <div className="engine-card-head">
                        <span className="mono">{info.engine}</span>
                        {info.kind === "host" ? (
                          <span className="badge badge-neutral">Host</span>
                        ) : (
                          <span
                            className={
                              info.installed
                                ? "badge badge-completed"
                                : "badge badge-failed"
                            }
                          >
                            {info.installed ? "installed" : "not installed"}
                          </span>
                        )}
                      </div>
                      <span className="engine-version">
                        {info.kind === "host"
                          ? "Native Antigravity subagent"
                          : info.version
                            ? info.version
                            : (info.error ?? "Not detected")}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              <section className="settings-section">
                <h3>Workflow Stage Routing</h3>
                <p className="settings-desc">
                  Map every workflow stage to an engine (`pi`, `claude`, `codex`, or native
                  `agy`) plus its engine-specific model and effort controls. For each task,
                  the controller autonomously chooses `small`, `large`, or `research`
                  (`large` when uncertain); per-project `.agent-pilot.json` files can
                  override these global stage mappings.
                </p>
                <div className="stage-group-title">Planning</div>
                <p className="settings-desc">
                  Pre-execution Plan Gate (`Plan → Plan Review → User Approval → Implement`).
                  Under `auto`, large/complex write tasks must pass planning first while small or
                  read-only tasks may dispatch directly; `required` enforces planning on all write
                  tasks. Project `.agent-pilot.json` overlays may tighten policies but never weaken them.
                </p>
                <StageRow
                  slot="plan"
                  label="Planner"
                  sub="Task decomposition & contract"
                  value={getStage(configDraft, "plan")}
                  engines={engines}
                  onChange={updateStage}
                />
                <div className="plan-settings-controls">
                  <label className="stage-policy">
                    <span className="field-sub">Plan policy</span>
                    <select
                      className="select-input"
                      value={configDraft.plan.policy ?? "auto"}
                      onChange={(e) =>
                        setConfigDraft({
                          ...configDraft,
                          plan: {
                            ...configDraft.plan,
                            policy: e.target.value as PlanPolicy,
                          },
                        })
                      }
                    >
                      <option value="auto">auto — large write tasks</option>
                      <option value="required">required — all write tasks</option>
                      <option value="skip">skip — direct dispatch allowed</option>
                    </select>
                  </label>
                  <label className="stage-max-rounds" htmlFor="plan-max-rounds-input">
                    <span className="field-sub">Max review rounds</span>
                    <input
                      id="plan-max-rounds-input"
                      type="number"
                      min={1}
                      max={5}
                      className="number-input stage-rounds-input"
                      value={configDraft.plan.maxPlanReviewRounds ?? 3}
                      onChange={(e) => {
                        const val = Math.min(5, Math.max(1, Number(e.target.value) || 3));
                        setConfigDraft({
                          ...configDraft,
                          plan: { ...configDraft.plan, maxPlanReviewRounds: val },
                        });
                      }}
                    />
                    <span className="field-sub">(1–5)</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={configDraft.plan.requirePlanReview ?? true}
                      onChange={(e) =>
                        setConfigDraft({
                          ...configDraft,
                          plan: {
                            ...configDraft.plan,
                            requirePlanReview: e.target.checked,
                          },
                        })
                      }
                    />
                    <span className="field-sub">Require independent Plan Review</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={configDraft.plan.requireApproval ?? true}
                      onChange={(e) =>
                        setConfigDraft({
                          ...configDraft,
                          plan: {
                            ...configDraft.plan,
                            requireApproval: e.target.checked,
                          },
                        })
                      }
                    />
                    <span className="field-sub">Require explicit user approval</span>
                  </label>
                </div>
                <StageRow
                  slot="plan_review"
                  label="Plan Reviewer"
                  sub="Independent CARD_REVIEW gate"
                  value={getStage(configDraft, "plan_review")}
                  engines={engines}
                  onChange={updateStage}
                  allowInheritEngine={true}
                  inheritEngineLabel={`Inherit from PMQA (${configDraft.review.pmqa.engine})`}
                />
                <div className="stage-group-title">Worker Tiers</div>
                <StageRow
                  slot="small"
                  label="Small / Fast"
                  sub="Routine edits & small tasks"
                  value={getStage(configDraft, "small")}
                  engines={engines}
                  onChange={updateStage}
                />
                <StageRow
                  slot="large"
                  label="Large / Strong"
                  sub="Complex work & rework escalation"
                  value={getStage(configDraft, "large")}
                  engines={engines}
                  onChange={updateStage}
                />
                <StageRow
                  slot="research"
                  label="Research"
                  sub="Read-only codebase exploration"
                  value={getStage(configDraft, "research")}
                  engines={engines}
                  onChange={updateStage}
                />
                <div className="stage-group-title">Independent Review</div>
                <p className="settings-desc">
                  PMQA (Stage 1) and Security (Stage 2) close and limit rounds independently —
                  each role has its own `maxRounds` circuit breaker (1–5 failed rounds), records
                  its own rounds, and must reach `passed` or an explicit `N/A` before it counts as
                  closed. Unchecking "Required for task completion" makes a role advisory: it is
                  still evaluated and reported, but it does not block task completion. At least one
                  role must remain required. Security is mandatory when triggered (`required`
                  policy, PMQA `securitySurface`, or a security-sensitive diff).
                </p>
                <StageRow
                  slot="pmqa"
                  label="PMQA Review"
                  sub="Stage 1 — contract & QA verification"
                  value={getStage(configDraft, "pmqa")}
                  engines={engines}
                  onChange={updateStage}
                  policy={effectiveReviewPolicy("pmqa", configDraft.review.pmqa)}
                  onPolicyChange={updateReviewPolicy}
                  maxRounds={effectiveMaxRounds(
                    configDraft.review.pmqa,
                    configDraft.defaults.maxReviewRounds ?? 3,
                  )}
                  onMaxRoundsChange={updateReviewMaxRounds}
                  requiredForCompletion={
                    configDraft.review.pmqa.requiredForCompletion ?? true
                  }
                  onRequiredChange={updateReviewRequired}
                />
                <StageRow
                  slot="security"
                  label="Security Review"
                  sub="Stage 2 — trust-boundary audit"
                  value={getStage(configDraft, "security")}
                  engines={engines}
                  onChange={updateStage}
                  policy={effectiveReviewPolicy("security", configDraft.review.security)}
                  onPolicyChange={updateReviewPolicy}
                  maxRounds={effectiveMaxRounds(
                    configDraft.review.security,
                    configDraft.defaults.maxReviewRounds ?? 3,
                  )}
                  onMaxRoundsChange={updateReviewMaxRounds}
                  requiredForCompletion={
                    configDraft.review.security.requiredForCompletion ?? true
                  }
                  onRequiredChange={updateReviewRequired}
                />
              </section>

              <section className="settings-section">
                <h3>Execution Defaults</h3>
                <label className="checkbox-row">
                  <input type="checkbox" checked={true} disabled={true} />
                  <span>
                    Git worktree isolation is mandatory for all write tasks (read-only tasks run
                    in-place)
                  </span>
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={configDraft.defaults.isolateContext}
                    onChange={(e) =>
                      setConfigDraft({
                        ...configDraft,
                        defaults: { ...configDraft.defaults, isolateContext: e.target.checked },
                      })
                    }
                  />
                  <span>
                    Isolate worker context by default (extensions, MCP servers, context files)
                  </span>
                </label>
                <div className="config-path-row">
                  <span className="config-path-label">Global config file:</span>
                  <code className="mono config-path-value">{globalConfigPath}</code>
                </div>
              </section>

              <div className="settings-actions">
                <button type="button" className="btn" onClick={handleReturnToTasks}>
                  Back to Tasks
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyAction}
                  onClick={() => void handleSaveConfig()}
                >
                  Save Configuration
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="filter-bar">
            <label className="project-switcher" htmlFor="project-switcher">
              <span className="filter-label">Project:</span>
              <select
                id="project-switcher"
                className="select-input project-select"
                value={selectedProjectId}
                onChange={(e) => void handleProjectChange(e.target.value)}
              >
                {!selectedProjectExists && (
                  <option value={selectedProjectId}>{selectedProjectId}</option>
                )}
                {projects.map((p) => (
                  <option key={p.projectId} value={p.projectId} title={p.projectRoot}>
                    {projectOptionLabel(p)}
                  </option>
                ))}
                <option value="all">All Projects ({totalProjectTasks})</option>
              </select>
            </label>
            {selectedProjectId !== "all" && activeProject && (
              <code className="mono project-root" title={activeProject.projectRoot}>
                {activeProject.projectRoot}
              </code>
            )}
            <span className="filter-label">Status:</span>
            <div className="filters">
              {(
                [
                  {
                    kind: "active",
                    label:
                      lifecycle.active.length > 0
                        ? `Active (${lifecycle.active.length})`
                        : "Active",
                  },
                  {
                    kind: "done",
                    label:
                      lifecycle.done.length > 0
                        ? `Done (${lifecycle.done.length})`
                        : "Done",
                  },
                  {
                    kind: "planning",
                    label:
                      statusCounts.planning > 0
                        ? `Planning (${statusCounts.planning})`
                        : "Planning",
                  },
                  {
                    kind: "running",
                    label:
                      statusCounts.running > 0
                        ? `Running (${statusCounts.running})`
                        : "Running",
                  },
                  {
                    kind: "blocked",
                    label:
                      statusCounts.blocked > 0
                        ? `Blocked (${statusCounts.blocked})`
                        : "Blocked",
                  },
                  {
                    kind: "failed",
                    label:
                      statusCounts.failed > 0
                        ? `Failed (${statusCounts.failed})`
                        : "Failed",
                  },
                  {
                    kind: "stopped",
                    label:
                      statusCounts.stopped > 0
                        ? `Stopped (${statusCounts.stopped})`
                        : "Stopped",
                  },
                  {
                    kind: "archived",
                    label:
                      lifecycle.archived.length > 0
                        ? `Archived (${lifecycle.archived.length})`
                        : "Archived",
                  },
                ] as const
              ).map(({ kind, label }) => (
                <button
                  key={kind}
                  type="button"
                  className={`pill-btn ${filter === kind ? "active" : ""}`}
                  onClick={() => setFilter(kind)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="workspace">
            <aside className="task-list">
              {filter === "active" ? (
                lifecycle.active.length === 0 && lifecycle.done.length === 0 ? (
                  <div className="empty-state">
                    {lifecycle.archived.length > 0 ? (
                      <>
                        <p style={{ marginTop: 0 }}>
                          No active or done tasks. {lifecycle.archived.length}{" "}
                          archived task(s) are kept with their audit history.
                        </p>
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={() => setFilter("archived")}
                        >
                          Archived ({lifecycle.archived.length})
                        </button>
                      </>
                    ) : (
                      "No Agent Pilot tasks yet. Ask Antigravity to dispatch a CLI worker or native agy task via pilot_dispatch."
                    )}
                  </div>
                ) : (
                  <>
                    {lifecycle.active.length > 0 && (
                      <div className="task-group-items">
                        {lifecycle.active.map(renderTaskCard)}
                      </div>
                    )}
                    {lifecycle.done.length > 0 && (
                      <section className="task-group task-group-done">
                        <div className="task-group-header">
                          <button
                            type="button"
                            className="task-group-toggle"
                            aria-expanded={doneExpanded}
                            onClick={() => setDoneExpandedOverride(!doneExpanded)}
                          >
                            <span className="task-group-chevron" aria-hidden="true">
                              {doneExpanded ? "▾" : "▸"}
                            </span>
                            <span>Done</span>
                            <span className="task-group-count">
                              ({lifecycle.done.length})
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-inline"
                            disabled={busyAction}
                            title="Archive all settled done tasks (keeps audit history)"
                            onClick={() => void handleArchiveCompleted()}
                          >
                            Archive all
                          </button>
                        </div>
                        {doneExpanded && (
                          <div className="task-group-items">
                            {lifecycle.done.map(renderCompactDoneCard)}
                          </div>
                        )}
                      </section>
                    )}
                  </>
                )
              ) : filter === "done" ? (
                lifecycle.done.length === 0 ? (
                  <div className="empty-state">No done tasks.</div>
                ) : (
                  <>
                    <div className="done-view-bar">
                      <button
                        type="button"
                        className="btn btn-inline"
                        disabled={busyAction}
                        title="Archive all settled done tasks (keeps audit history)"
                        onClick={() => void handleArchiveCompleted()}
                      >
                        Archive all done ({lifecycle.done.length})
                      </button>
                    </div>
                    {lifecycle.done.map(renderCompactDoneCard)}
                  </>
                )
              ) : filter === "archived" ? (
                lifecycle.archived.length === 0 ? (
                  <div className="empty-state">No archived tasks.</div>
                ) : (
                  lifecycle.archived.map(renderCompactDoneCard)
                )
              ) : filteredTasks.length === 0 ? (
                <div className="empty-state">No {filter} tasks.</div>
              ) : (
                filteredTasks.map((t) =>
                  isTaskSettled(t) ? renderCompactDoneCard(t) : renderTaskCard(t),
                )
              )}
            </aside>

            <main className="detail-pane">
              {!detail ? (
                <div className="empty-state">
                  {selectedId
                    ? "Loading task details..."
                    : "Select a task to inspect its timeline, diff, and reviews."}
                </div>
              ) : (
                <>
                  <section className="detail-header">
                    <div className="detail-title-row">
                      <h2 className="detail-title">{detail.task.title}</h2>
                      <div className="actions-row">
                        {detail.task.status === "running" && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            disabled={busyAction}
                            onClick={() => void handleStop()}
                          >
                            Stop Worker
                          </button>
                        )}
                        {detail.task.worktree &&
                          !detail.task.cleanedUpAt &&
                          detail.task.status !== "running" && (
                            <button
                              type="button"
                              className="btn"
                              disabled={busyAction}
                              onClick={() => void handleCleanup()}
                            >
                              Cleanup Worktree
                            </button>
                          )}
                        {detail.task.status !== "running" && (
                          <button
                            type="button"
                            className="btn"
                            disabled={busyAction}
                            title={
                              detail.task.archivedAt
                                ? "Unarchive this task"
                                : "Archive this task (keeps audit history)"
                            }
                            onClick={() =>
                              void handleArchiveTask(
                                detail.task.taskId,
                                !detail.task.archivedAt,
                                detail.task.projectId,
                              )
                            }
                          >
                            {detail.task.archivedAt ? "Unarchive" : "Archive"}
                          </button>
                        )}
                        {detail.task.status !== "running" && (
                          <button
                            type="button"
                            className="btn btn-danger-subtle"
                            disabled={busyAction || !canDeleteTask(detail.task)}
                            title={
                              canDeleteTask(detail.task)
                                ? undefined
                                : "Cleanup or merge worktree before permanently deleting this task"
                            }
                            onClick={() =>
                              setDeleteConfirmTaskId((cur) =>
                                cur === detail.task.taskId ? null : detail.task.taskId,
                              )
                            }
                          >
                            Delete…
                          </button>
                        )}
                        {canMessage && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => void handleSendToChat()}
                          >
                            Send to Chat
                          </button>
                        )}
                      </div>
                    </div>

                    {deleteConfirmTaskId === detail.task.taskId && (
                      <div
                        className="delete-confirm-card"
                        role="alertdialog"
                        aria-labelledby="delete-confirm-title"
                      >
                        <div className="delete-confirm-title" id="delete-confirm-title">
                          Permanently delete this task?
                        </div>
                        <div className="delete-confirm-body">
                          This action <strong>cannot be undone</strong>. It permanently
                          removes the task metadata, brief, timeline, and PMQA/Security
                          review audit history from disk. Prefer Archive instead: it
                          hides the task safely while keeping its full history.
                        </div>
                        <div className="delete-confirm-actions">
                          <button
                            type="button"
                            className="btn"
                            disabled={busyAction}
                            onClick={() => setDeleteConfirmTaskId(null)}
                          >
                            Cancel
                          </button>
                          {!detail.task.archivedAt && (
                            <button
                              type="button"
                              className="btn"
                              disabled={busyAction}
                              onClick={() =>
                                void handleArchiveTask(
                                  detail.task.taskId,
                                  true,
                                  detail.task.projectId,
                                )
                              }
                            >
                              Archive Instead
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger-solid"
                            disabled={busyAction}
                            onClick={() =>
                              void handleConfirmDeleteTask(
                                detail.task.taskId,
                                detail.task.projectId,
                              )
                            }
                          >
                            Permanently Delete Task
                          </button>
                        </div>
                      </div>
                    )}

                    {detail.task.status === "blocked" && detail.task.blocked && (
                      <div className="blocked-card">
                        <div className="blocked-card-head">
                          <strong>Worker Needs Input</strong>
                          <span className="badge badge-blocked">
                            {blockedReasonLabel(detail.task.blocked.reason)}
                          </span>
                        </div>
                        <p className="blocked-question">{detail.task.blocked.question}</p>
                        {detail.task.blocked.affectedFiles &&
                          detail.task.blocked.affectedFiles.length > 0 && (
                            <div className="blocked-files">
                              {detail.task.blocked.affectedFiles.map((file, idx) => (
                                <code key={`${file}-${idx}`} className="mono">
                                  {file}
                                </code>
                              ))}
                            </div>
                          )}
                        {detail.task.blocked.options.length > 0 && (
                          <div className="blocked-options">
                            {detail.task.blocked.options.map((opt, idx) => (
                              <button
                                key={`${opt}-${idx}`}
                                type="button"
                                className="blocked-option-btn"
                                disabled={detail.task.engine === "agy"}
                                title={
                                  detail.task.engine === "agy"
                                    ? "Use 'Send to Chat' to answer and resume native AGY tasks"
                                    : undefined
                                }
                                onClick={() => setResumeText(`Decision: ${opt}`)}
                              >
                                {opt}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="kv-grid">
                      <span>
                        ID: <code className="mono">{detail.task.taskId}</code>
                      </span>
                      {detail.task.archivedAt && (
                        <span className="badge badge-neutral" title={detail.task.archivedAt}>
                          archived
                        </span>
                      )}
                      <span title={detail.task.projectRoot}>
                        Project: <code className="mono">{detail.task.projectName}</code>
                      </span>
                      <span>
                        Engine:{" "}
                        <span className={engineBadgeClass(detail.task.engine)}>
                          {detail.task.engine}
                        </span>
                      </span>
                      {detailEnginesUsed.length > 1 && (
                        <span>
                          Engines Used:{" "}
                          <code className="mono">{detailEnginesUsed.join(", ")}</code>
                        </span>
                      )}
                      {detail.task.status === "running" && detail.task.activeStage && (
                        <span>
                          Active Stage:{" "}
                          <span className="badge badge-stage-live">
                            {formatStageLabel(detail.task.activeStage)}
                            {detailActiveEngine ? ` · ${detailActiveEngine}` : ""}
                          </span>
                        </span>
                      )}
                      <span>
                        Model:{" "}
                        <code className="mono">
                          {formatModelDisplay({
                            engine: detail.task.engine,
                            model: detail.task.model,
                            agyModel: detail.task.agyModel,
                          })}
                        </code>
                        {detail.task.modelTier ? (
                          <span title={detail.task.tierReason}>
                            {` (${detail.task.modelTier})`}
                          </span>
                        ) : (
                          ""
                        )}
                        {detail.task.modelSource ? ` · ${detail.task.modelSource}` : ""}
                      </span>
                      {detail.task.tierReason && (
                        <span title={detail.task.tierReason}>
                          Tier Reason: {detail.task.tierReason}
                        </span>
                      )}
                      {planRecord && (
                        <span>
                          Plan:{" "}
                          <span className={planStatusBadgeClass(planRecord.status)}>
                            {planRecord.currentVersion > 0
                              ? `v${planRecord.currentVersion} · ${planRecord.status}`
                              : planRecord.status}
                          </span>
                          {planRecord.frozenAt && (
                            <span className="badge badge-neutral" style={{ marginLeft: 4 }}>
                              frozen
                            </span>
                          )}
                        </span>
                      )}
                      {detail.task.baseCommit && (
                        <span>
                          Base: <code className="mono">{detail.task.baseCommit.slice(0, 8)}</code>
                        </span>
                      )}
                      {detail.task.branch && (
                        <span>
                          Branch: <code className="mono">{detail.task.branch}</code>
                        </span>
                      )}
                      {detail.task.baseBranch && (
                        <span>
                          Base Branch: <code className="mono">{detail.task.baseBranch}</code>
                        </span>
                      )}
                      {typeof detail.gitState?.aheadCount === "number" &&
                        detail.gitState.aheadCount > 0 && (
                          <span>
                            Commits: <strong>+{detail.gitState.aheadCount}</strong>
                          </span>
                        )}
                      {detail.task.worktree && detail.gitState && (
                        <span>
                          {detail.gitState.dirty ? (
                            <span className="badge badge-failed">dirty</span>
                          ) : (
                            <span className="badge badge-completed">clean</span>
                          )}
                        </span>
                      )}
                      {detail.task.mergedAt && detail.task.mergeCommit && (
                        <span>
                          Merged: <code className="mono">{detail.task.mergeCommit.slice(0, 8)}</code> →{" "}
                          <code className="mono">{detail.task.mergedIntoBranch ?? ""}</code>
                          {detail.task.mergeStrategy ? ` (${detail.task.mergeStrategy})` : ""}
                        </span>
                      )}
                      {detail.task.prUrl && (
                        <span>
                          PR:{" "}
                          {isSafeHttpUrl(detail.task.prUrl) ? (
                            <a href={detail.task.prUrl} target="_blank" rel="noreferrer">
                              {detail.task.prUrl}
                            </a>
                          ) : (
                            <code className="mono">{detail.task.prUrl}</code>
                          )}
                        </span>
                      )}
                      <span>
                        Dir: <code className="mono">{detail.task.worktreePath ?? detail.task.cwd}</code>
                      </span>
                      {detailTotalUsage && (
                        <span>
                          Total Tokens:{" "}
                          <strong>{detailTotalUsage.totalTokens.toLocaleString()}</strong>
                          {detailTotalUsage.costTotal > 0
                            ? ` ($${detailTotalUsage.costTotal.toFixed(4)})`
                            : ""}
                        </span>
                      )}
                    </div>

                    {detail.task.lastError && (
                      <div
                        className="banner error"
                        style={{ borderRadius: 6, border: "1px solid" }}
                      >
                        <span>{detail.task.lastError}</span>
                      </div>
                    )}
                  </section>

                  <nav className="tabs">
                    <button
                      type="button"
                      className={`tab-btn ${tab === "timeline" ? "active" : ""}`}
                      onClick={() => selectTabManual("timeline")}
                    >
                      Timeline ({detail.events.length})
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${tab === "diff" ? "active" : ""}`}
                      onClick={() => selectTabManual("diff")}
                    >
                      Diff ({detail.diff.files.length})
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${tab === "brief" ? "active" : ""}`}
                      onClick={() => selectTabManual("brief")}
                    >
                      Brief
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${tab === "plan" ? "active" : ""}`}
                      onClick={() => selectTabManual("plan")}
                    >
                      {planRecord && planRecord.currentVersion > 0
                        ? `Plan (v${planRecord.currentVersion})`
                        : "Plan"}
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${tab === "review" ? "active" : ""}`}
                      onClick={() => selectTabManual("review")}
                    >
                      Review (PMQA {pmqaRoundCount} · Sec {securityRoundCount})
                    </button>
                  </nav>

                  <div className="tab-body">
                    {tab === "timeline" && (
                      <div>
                        {detail.task.runs.length > 0 && (
                          <div className="runs-panel">
                            <div className="runs-panel-head">
                              <span className="runs-panel-title">
                                Runs / Stages ({detail.task.runs.length})
                              </span>
                              <button
                                type="button"
                                className={`pill-btn ${selectedRunNumber === null ? "active" : ""}`}
                                onClick={() => setSelectedRunNumber(null)}
                              >
                                All ({detail.events.length})
                              </button>
                            </div>
                            <div className="runs-list">
                              {detail.task.runs.map((run) => {
                                const stage = resolveRunStage(run);
                                const isSelected = selectedRunNumber === run.runNumber;
                                const runModelLabel = formatModelDisplay(
                                  {
                                    engine: run.engine,
                                    model: run.model,
                                    agyModel: run.agyModel,
                                  },
                                  { compact: true },
                                );
                                return (
                                  <button
                                    key={run.runNumber}
                                    type="button"
                                    className={`run-item ${isSelected ? "active" : ""}`}
                                    aria-pressed={isSelected}
                                    onClick={() => setSelectedRunNumber(run.runNumber)}
                                  >
                                    <span className="run-item-left">
                                      <span className="run-number mono">Run #{run.runNumber}</span>
                                      <span className={stageBadgeClass(stage)}>
                                        {formatStageLabel(stage)}
                                      </span>
                                      <span className={engineBadgeClass(run.engine)}>
                                        {run.engine}
                                      </span>
                                      {runModelLabel && (
                                        <span className="run-model mono" title={run.model}>
                                          {runModelLabel}
                                        </span>
                                      )}
                                      <span className={statusBadgeClass(run.status)}>
                                        {run.status}
                                      </span>
                                    </span>
                                    <span className="run-item-right">
                                      <span>{run.toolCallCount} tools</span>
                                      {run.usage && (
                                        <span>
                                          {run.usage.totalTokens.toLocaleString()} tok
                                          {run.usage.costTotal > 0
                                            ? ` ($${run.usage.costTotal.toFixed(4)})`
                                            : ""}
                                        </span>
                                      )}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {outputRun?.finalResponse && (
                          <div className="review-card">
                            <strong>
                              {selectedRunNumber !== null
                                ? `Run #${outputRun.runNumber} Output · ${formatStageLabel(
                                    resolveRunStage(outputRun),
                                  )} · ${outputRun.engine}`
                                : `Latest Output (Run #${outputRun.runNumber} · ${formatStageLabel(
                                    resolveRunStage(outputRun),
                                  )} · ${outputRun.engine})`}
                            </strong>
                            <pre className="code-block">{outputRun.finalResponse}</pre>
                          </div>
                        )}
                        {filteredTimelineEvents.length === 0 ? (
                          <div className="empty-state">
                            {selectedRunNumber !== null
                              ? `No timeline events recorded for Run #${selectedRunNumber}.`
                              : "No events recorded yet."}
                          </div>
                        ) : (
                          filteredTimelineEvents.map((ev, idx) => (
                            <div
                              key={`${ev.seq}-${ev.timestamp}-${idx}`}
                              className={`timeline-item ${ev.isError ? "error" : ""}`}
                            >
                              <div className="timeline-head">
                                <span className="mono">{shortTime(ev.timestamp)}</span>
                                {ev.runNumber !== undefined && (
                                  <span className="badge badge-run-tag mono">
                                    R{ev.runNumber}
                                  </span>
                                )}
                                {ev.stage && (
                                  <span className={stageBadgeClass(ev.stage)}>
                                    {formatStageLabel(ev.stage, true)}
                                  </span>
                                )}
                                {ev.engine && (
                                  <span className={engineBadgeClass(ev.engine, true)}>
                                    {ev.engine}
                                  </span>
                                )}
                                <span className="badge badge-neutral">{ev.kind}</span>
                                {ev.toolName && <strong className="mono">{ev.toolName}</strong>}
                                {ev.durationMs !== undefined && <span>{ev.durationMs}ms</span>}
                              </div>
                              {(ev.argsSummary || ev.message || ev.resultPreview) && (
                                <div className="timeline-body mono">
                                  {ev.argsSummary ?? ev.message ?? ev.resultPreview}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                        {detail.stderrTail && (
                          <details style={{ marginTop: 12 }}>
                            <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                              Stderr Tail
                            </summary>
                            <pre className="code-block">{detail.stderrTail}</pre>
                          </details>
                        )}
                      </div>
                    )}

                    {tab === "diff" && (
                      <div>
                        {detail.diff.forbiddenViolations.length > 0 && (
                          <div
                            className="banner error"
                            style={{ borderRadius: 6, marginBottom: 10 }}
                          >
                            Forbidden files modified:{" "}
                            {detail.diff.forbiddenViolations.join(", ")}
                          </div>
                        )}

                        {detail.task.worktree && detail.task.status !== "running" && (
                          <div className="review-card">
                            <strong>Git Workflow</strong>
                            {gitState?.dirty ? (
                              <div style={{ marginTop: 8 }}>
                                <div className="actions-row">
                                  <input
                                    type="text"
                                    className="text-input"
                                    placeholder="Commit message (e.g. feat: add ...)"
                                    value={commitMessage}
                                    onChange={(e) => setCommitMessage(e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    disabled={
                                      busyAction ||
                                      detail.diff.forbiddenViolations.length > 0 ||
                                      !commitMessage.trim()
                                    }
                                    onClick={() => void handleCommit()}
                                  >
                                    Commit Worktree
                                  </button>
                                </div>
                                {detail.diff.forbiddenViolations.length > 0 && (
                                  <div className="review-gate-line danger">
                                    Fix forbidden files before committing.
                                  </div>
                                )}
                              </div>
                            ) : typeof gitState?.aheadCount === "number" &&
                              gitState.aheadCount > 0 &&
                              !gitState.merged ? (
                              <div style={{ marginTop: 8 }}>
                                <div className="actions-row">
                                  <select
                                    className="select-input"
                                    value={mergeStrategy}
                                    onChange={(e) =>
                                      setMergeStrategy(e.target.value as MergeStrategy)
                                    }
                                  >
                                    <option value="merge">merge</option>
                                    <option value="squash">squash</option>
                                    <option value="ff-only">ff-only</option>
                                  </select>
                                  <input
                                    type="text"
                                    className="text-input"
                                    placeholder="Merge commit message (optional)"
                                    value={mergeCommitMessage}
                                    onChange={(e) => setMergeCommitMessage(e.target.value)}
                                  />
                                  <label className="checkbox-row">
                                    <input
                                      type="checkbox"
                                      checked={mergeCleanup}
                                      onChange={(e) => setMergeCleanup(e.target.checked)}
                                    />
                                    <span>Cleanup worktree & branch after merge</span>
                                  </label>
                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    disabled={busyAction || !reviewGate?.closed}
                                    title={reviewGate?.closed ? undefined : reviewGate?.nextAction}
                                    onClick={() => void handleMerge()}
                                  >
                                    Merge to{" "}
                                    {detail.task.baseBranch ?? gitState?.baseBranch ?? "target branch"}
                                  </button>
                                </div>
                                {!reviewGate?.closed && (
                                  <div className="review-gate-line danger">
                                    Gate open: {reviewGate?.nextAction}
                                  </div>
                                )}
                              </div>
                            ) : null}
                          </div>
                        )}

                        <div className="review-card">
                          <strong>Review Whitelist:</strong>{" "}
                          {detail.diff.reviewWhitelist.required ? "Triggered" : "Not triggered"} (
                          {detail.diff.reviewWhitelist.codeFiles} code files,{" "}
                          {detail.diff.reviewWhitelist.codeLines} lines)
                          {detail.diff.reviewWhitelist.reasons.length > 0 && (
                            <div style={{ marginTop: 4, fontSize: 12 }}>
                              Reasons: {detail.diff.reviewWhitelist.reasons.join("; ")}
                            </div>
                          )}
                          {detail.diff.reviewWhitelist.securitySuggested && (
                            <div className="review-security-surface">
                              Security stage suggested:{" "}
                              {(detail.diff.reviewWhitelist.securityReasons ?? []).join("; ") ||
                                "security-sensitive files changed"}
                            </div>
                          )}
                        </div>

                        {detail.diff.files.length === 0 ? (
                          <div className="empty-state">
                            No changes relative to frozen baseCommit.
                          </div>
                        ) : (
                          detail.diff.files.map((f) => (
                            <div key={f.path} className="file-row">
                              <button
                                type="button"
                                className="file-link"
                                onClick={() => void handleOpenFile(f.absolutePath)}
                                title="Open file in side pane"
                              >
                                {f.path}
                              </button>
                              <div className="actions-row">
                                {f.forbidden && (
                                  <span className="badge badge-failed">forbidden</span>
                                )}
                                <span className="badge badge-neutral">{f.status}</span>
                                {!f.binary && (
                                  <span className="mono" style={{ fontSize: 11.5 }}>
                                    <span className="stat-add">+{f.added}</span>{" "}
                                    <span className="stat-del">-{f.deleted}</span>
                                  </span>
                                )}
                              </div>
                            </div>
                          ))
                        )}

                        {detail.diff.patch && (
                          <details style={{ marginTop: 10 }}>
                            <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                              Unified Patch {detail.diff.patchTruncated ? "(truncated)" : ""}
                            </summary>
                            <pre className="code-block">{detail.diff.patch}</pre>
                          </details>
                        )}
                      </div>
                    )}

                    {tab === "brief" && (
                      <pre className="code-block">{detail.brief || "No brief found."}</pre>
                    )}

                    {tab === "plan" && (
                      <div>
                        {planGate && (
                          <div
                            className={`review-gate-banner ${
                              planGate.readyForExecution ? "closed" : "open"
                            }`}
                          >
                            <div className="review-gate-head">
                              <strong>Plan Gate</strong>
                              <span className={planStatusBadgeClass(planGate.status)}>
                                {planGate.status}
                              </span>
                              <span className="review-gate-required">
                                Policy: {planGate.policy} ·{" "}
                                {planGate.readyForExecution
                                  ? "Ready for execution"
                                  : "Blocked before dispatch"}
                              </span>
                            </div>
                            <div className="review-gate-roles">
                              <span className="review-gate-role">
                                <span className="gate-role-label">Plan Review:</span>
                                <span
                                  className={`badge ${
                                    !planGate.requirePlanReview
                                      ? "badge-neutral"
                                      : planGate.planReviewPassed
                                        ? "badge-completed"
                                        : planGate.status === "review_failed"
                                          ? "badge-failed"
                                          : "badge-stopped"
                                  }`}
                                >
                                  {!planGate.requirePlanReview
                                    ? "optional"
                                    : planGate.planReviewPassed
                                      ? "passed"
                                      : planGate.status === "review_failed"
                                        ? "failed"
                                        : "pending"}
                                </span>
                                <span className="field-sub">
                                  rounds: {planGate.reviewRoundCount} · fails:{" "}
                                  {planGate.reviewFailCount}/{planGate.maxPlanReviewRounds}
                                </span>
                              </span>
                              <span className="review-gate-role">
                                <span className="gate-role-label">User Approval:</span>
                                <span
                                  className={`badge ${
                                    !planGate.requireApproval
                                      ? "badge-neutral"
                                      : planGate.approved
                                        ? "badge-completed"
                                        : "badge-blocked"
                                  }`}
                                >
                                  {!planGate.requireApproval
                                    ? "auto"
                                    : planGate.approved
                                      ? "approved"
                                      : "pending"}
                                </span>
                              </span>
                              {planRecord?.frozenAt && (
                                <span className="field-sub mono">
                                  Frozen: {shortTime(planRecord.frozenAt)}
                                </span>
                              )}
                            </div>
                            {planGate.nextAction && (
                              <div className="review-gate-next">
                                Next action: {planGate.nextAction}
                              </div>
                            )}
                            {planGate.circuitBreakerHit && !planGate.approved && (
                              <div className="review-gate-line danger">
                                Plan Review circuit breaker hit ({planGate.reviewFailCount}/
                                {planGate.maxPlanReviewRounds}) — revise the plan significantly or
                                approve with a documented override note.
                              </div>
                            )}
                          </div>
                        )}

                        {!planRecord ? (
                          <div className="empty-state">
                            No execution plan recorded for this task.
                          </div>
                        ) : planRecord.status === "skipped" ? (
                          <div className="review-card">
                            <div className="task-card-head">
                              <strong>Plan Skipped</strong>
                              <span className="badge badge-neutral">skipped</span>
                            </div>
                            <div style={{ marginTop: 4 }}>
                              {planRecord.skipReason || "Direct dispatch without a planning card."}
                            </div>
                            {planRecord.skippedAt && (
                              <div className="finding-meta mono" style={{ marginTop: 4 }}>
                                Skipped at: {planRecord.skippedAt}
                              </div>
                            )}
                          </div>
                        ) : (
                          <>
                            {planRecord.approval && (
                              <div className="review-card">
                                <div className="task-card-head">
                                  <strong>User Intake Gate Decision</strong>
                                  <span
                                    className={`badge ${
                                      planRecord.approval.status === "approved"
                                        ? "badge-completed"
                                        : "badge-failed"
                                    }`}
                                  >
                                    {planRecord.approval.status} (v{planRecord.approval.planVersion} ·{" "}
                                    {planRecord.approval.approvedBy})
                                  </span>
                                </div>
                                {planRecord.approval.note && (
                                  <div style={{ marginTop: 4 }}>{planRecord.approval.note}</div>
                                )}
                                <div className="finding-meta mono" style={{ marginTop: 4 }}>
                                  Decided at: {planRecord.approval.decidedAt}
                                </div>
                              </div>
                            )}

                            {planRecord.currentVersion > 0 &&
                              !planRecord.frozenAt &&
                              detail.task.status !== "running" && (
                                <div className="review-card plan-approval-card">
                                  <strong>
                                    Confirm Plan v{planRecord.currentVersion} (Intake Gate)
                                  </strong>
                                  <textarea
                                    className="plan-note-input"
                                    rows={2}
                                    placeholder={
                                      planGate?.circuitBreakerHit && !planGate.approved
                                        ? "Required when overriding circuit breaker, or specify requested revisions..."
                                        : "Optional approval note or revision instructions..."
                                    }
                                    value={planApprovalNote}
                                    disabled={busyAction}
                                    onChange={(e) => setPlanApprovalNote(e.target.value)}
                                  />
                                  {planGate?.circuitBreakerHit &&
                                    !planGate.approved &&
                                    planGate.requirePlanReview && (
                                      <label className="checkbox-row" style={{ marginTop: 6 }}>
                                        <input
                                          type="checkbox"
                                          checked={planOverrideBreaker}
                                          disabled={busyAction}
                                          onChange={(e) =>
                                            setPlanOverrideBreaker(e.target.checked)
                                          }
                                        />
                                        <span className="field-sub">
                                          Override Plan Review circuit breaker (requires non-empty note)
                                        </span>
                                      </label>
                                    )}
                                  <div className="actions-row" style={{ marginTop: 8 }}>
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      disabled={
                                        busyAction ||
                                        Boolean(
                                          planGate?.requirePlanReview &&
                                            !planGate.planReviewPassed &&
                                            !(
                                              planGate.circuitBreakerHit &&
                                              planOverrideBreaker &&
                                              planApprovalNote.trim()
                                            ),
                                        )
                                      }
                                      onClick={() =>
                                        void handleApprovePlan(
                                          "approve",
                                          activePlanSpec?.version ?? planRecord.currentVersion,
                                        )
                                      }
                                    >
                                      Approve Plan v{planRecord.currentVersion}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn"
                                      disabled={busyAction}
                                      onClick={() =>
                                        void handleApprovePlan(
                                          "reject",
                                          activePlanSpec?.version ?? planRecord.currentVersion,
                                        )
                                      }
                                    >
                                      Request Revision
                                    </button>
                                  </div>
                                </div>
                              )}

                            {planRevisions.length === 0 ? (
                              <div className="empty-state">
                                Waiting for planner to record Plan v1...
                              </div>
                            ) : (
                              <>
                                {planRevisions.length > 1 && (
                                  <div className="plan-version-tabs">
                                    {planRevisions.map((rev) => (
                                      <button
                                        key={rev.version}
                                        type="button"
                                        className={`pill-btn ${
                                          activePlanSpec?.version === rev.version ? "active" : ""
                                        }`}
                                        onClick={() => setSelectedPlanVersion(rev.version)}
                                      >
                                        v{rev.version}
                                        {rev.version === planRecord.currentVersion
                                          ? " (current)"
                                          : ""}
                                      </button>
                                    ))}
                                  </div>
                                )}

                                {activePlanSpec && (
                                  <div className="review-card">
                                    <div className="task-card-head">
                                      <strong>
                                        Plan v{activePlanSpec.version}
                                        {activePlanSpec.plannerEngine
                                          ? ` · ${activePlanSpec.plannerEngine}${
                                              activePlanSpec.plannerModel
                                                ? ` (${activePlanSpec.plannerModel})`
                                                : ""
                                            }`
                                          : ""}
                                      </strong>
                                      <div className="review-round-badges">
                                        {activePlanSpec.runNumber !== undefined && (
                                          <button
                                            type="button"
                                            className="run-jump-chip mono"
                                            title={`Inspect Run #${activePlanSpec.runNumber} in Timeline`}
                                            onClick={() => {
                                              setSelectedRunNumber(activePlanSpec.runNumber!);
                                              selectTabManual("timeline");
                                            }}
                                          >
                                            Run #{activePlanSpec.runNumber}
                                          </button>
                                        )}
                                        <span className="badge badge-neutral">
                                          {activePlanSpec.recommendedTier}
                                        </span>
                                      </div>
                                    </div>
                                    <div className="finding-meta" style={{ marginTop: 4 }}>
                                      Tier Reason: {activePlanSpec.tierReason}
                                    </div>
                                    <div style={{ marginTop: 6 }}>{activePlanSpec.summary}</div>

                                    <div className="review-subsection-title">Goal</div>
                                    <div className="plan-prose">{activePlanSpec.goal}</div>

                                    <div className="review-subsection-title">
                                      Steps ({activePlanSpec.steps.length})
                                    </div>
                                    <ol className="plan-step-list">
                                      {activePlanSpec.steps.map((step, idx) => (
                                        <li key={`${idx}-${step.title}`}>
                                          <strong>{step.title}</strong> — {step.description}
                                          {step.files && step.files.length > 0 && (
                                            <div className="plan-step-files">
                                              {step.files.map((f) => (
                                                <code key={f} className="mono">
                                                  {f}
                                                </code>
                                              ))}
                                            </div>
                                          )}
                                        </li>
                                      ))}
                                    </ol>

                                    <div className="review-subsection-title">Allowed Files</div>
                                    <ul className="finding-list">
                                      {activePlanSpec.allowedFiles.length > 0 ? (
                                        activePlanSpec.allowedFiles.map((f) => (
                                          <li key={f}>
                                            <code className="mono">{f}</code>
                                          </li>
                                        ))
                                      ) : (
                                        <li>Only files strictly required for the goal</li>
                                      )}
                                    </ul>

                                    <div className="review-subsection-title">Forbidden Files</div>
                                    <ul className="finding-list">
                                      {activePlanSpec.forbiddenFiles.length > 0 ? (
                                        activePlanSpec.forbiddenFiles.map((f) => (
                                          <li key={f}>
                                            <code className="mono">{f}</code>
                                          </li>
                                        ))
                                      ) : (
                                        <li>Unrelated modules and lockfiles</li>
                                      )}
                                    </ul>

                                    <div className="review-subsection-title">Contract</div>
                                    <pre className="code-block">{activePlanSpec.contract}</pre>

                                    <div className="review-subsection-title">
                                      Acceptance Criteria
                                    </div>
                                    <ul className="finding-list">
                                      {activePlanSpec.acceptanceCriteria.map((c, idx) => (
                                        <li key={`${idx}-${c}`}>{c}</li>
                                      ))}
                                    </ul>

                                    {activePlanSpec.verificationCommand && (
                                      <>
                                        <div className="review-subsection-title">
                                          Verification Command
                                        </div>
                                        <pre className="code-block">
                                          {activePlanSpec.verificationCommand}
                                        </pre>
                                      </>
                                    )}

                                    {activePlanSpec.designDecisions &&
                                      activePlanSpec.designDecisions.length > 0 && (
                                        <>
                                          <div className="review-subsection-title">
                                            Design Decisions
                                          </div>
                                          <ul className="finding-list">
                                            {activePlanSpec.designDecisions.map((d, idx) => (
                                              <li key={`${idx}-${d}`}>{d}</li>
                                            ))}
                                          </ul>
                                        </>
                                      )}

                                    {activePlanSpec.risks && activePlanSpec.risks.length > 0 && (
                                      <>
                                        <div className="review-subsection-title">Risks</div>
                                        <ul className="finding-list">
                                          {activePlanSpec.risks.map((r, idx) => (
                                            <li key={`${idx}-${r}`}>{r}</li>
                                          ))}
                                        </ul>
                                      </>
                                    )}

                                    {activePlanSpec.openQuestions &&
                                      activePlanSpec.openQuestions.length > 0 && (
                                        <>
                                          <div className="review-subsection-title">
                                            Open Questions
                                          </div>
                                          <ul className="finding-list">
                                            {activePlanSpec.openQuestions.map((q, idx) => (
                                              <li key={`${idx}-${q}`}>{q}</li>
                                            ))}
                                          </ul>
                                        </>
                                      )}

                                    {activePlanSpec.selfCheckSummary && (
                                      <>
                                        <div className="review-subsection-title">
                                          Planner Self-Check
                                        </div>
                                        <div className="plan-prose">
                                          {activePlanSpec.selfCheckSummary}
                                        </div>
                                      </>
                                    )}
                                  </div>
                                )}
                              </>
                            )}

                            {planGate && planGate.unresolvedItems.length > 0 && (
                              <div className="review-card review-unresolved">
                                <strong>
                                  Unresolved Plan Review Items ({planGate.unresolvedItems.length})
                                </strong>
                                <ul className="finding-list">
                                  {planGate.unresolvedItems.map((item) => (
                                    <li key={`${item.kind}-${item.id}-${item.location}`}>
                                      <code>[{item.id}]</code> <strong>{item.severity}</strong>{" "}
                                      <code>{item.location}</code> — {item.description}
                                      {item.kind !== "open_finding" && (
                                        <span className="finding-meta"> · {item.kind}</span>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {planRecord.reviews.length > 0 && (
                              <>
                                <div className="review-subsection-title" style={{ marginBottom: 6 }}>
                                  CARD_REVIEW Rounds ({planRecord.reviews.length})
                                </div>
                                {planRecord.reviews.map((r) => (
                                  <div key={`plan-review-${r.round}`} className="review-card">
                                    <div className="task-card-head">
                                      <strong>
                                        Round {r.round} (Plan v{r.planVersion})
                                        {r.reviewerEngine
                                          ? ` · ${r.reviewerEngine}${
                                              r.reviewerModel ? ` (${r.reviewerModel})` : ""
                                            }`
                                          : ""}
                                      </strong>
                                      <div className="review-round-badges">
                                        {r.runNumber !== undefined && (
                                          <button
                                            type="button"
                                            className="run-jump-chip mono"
                                            title={`Inspect Run #${r.runNumber} in Timeline`}
                                            onClick={() => {
                                              setSelectedRunNumber(r.runNumber!);
                                              selectTabManual("timeline");
                                            }}
                                          >
                                            Run #{r.runNumber}
                                          </button>
                                        )}
                                        <span className={reviewVerdictBadgeClass(r.verdict)}>
                                          {r.verdict}
                                        </span>
                                      </div>
                                    </div>
                                    <div style={{ marginTop: 4 }}>{r.summary}</div>
                                    {r.findings.length > 0 && (
                                      <>
                                        <div className="review-subsection-title">Findings</div>
                                        <ul className="finding-list">
                                          {r.findings.map((f) => (
                                            <li key={f.id}>
                                              <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                                              <code>{f.location}</code> — {f.description}
                                            </li>
                                          ))}
                                        </ul>
                                      </>
                                    )}
                                    {(r.nonBlocking ?? []).length > 0 && (
                                      <>
                                        <div className="review-subsection-title">Non-blocking</div>
                                        <ul className="finding-list">
                                          {(r.nonBlocking ?? []).map((f) => (
                                            <li key={f.id}>
                                              <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                                              <code>{f.location}</code> — {f.description}
                                            </li>
                                          ))}
                                        </ul>
                                      </>
                                    )}
                                    {r.dispositions && r.dispositions.length > 0 && (
                                      <>
                                        <div className="review-subsection-title">Dispositions</div>
                                        <ul className="finding-list">
                                          {r.dispositions.map((d) => (
                                            <li key={d.findingId}>
                                              <code>[{d.findingId}]</code>{" "}
                                              <strong>{d.status}</strong> — {d.basis}
                                            </li>
                                          ))}
                                        </ul>
                                      </>
                                    )}
                                  </div>
                                ))}
                              </>
                            )}

                            {detail.planMarkdown && (
                              <details style={{ marginTop: 10 }}>
                                <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                                  Rendered plan.md
                                </summary>
                                <pre className="code-block">{detail.planMarkdown}</pre>
                              </details>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {tab === "review" && (
                      <div>
                        <ReviewGateBanner
                          gate={reviewGate}
                          pmqaMaxRounds={pmqaMaxRounds}
                          securityMaxRounds={securityMaxRounds}
                        />
                        <div
                          className="review-role-tabs"
                          role="tablist"
                          aria-label="Review role"
                        >
                          {REVIEW_ROLES.map((role) => {
                            const roleState =
                              role === "PMQA" ? reviewGate?.pmqa : reviewGate?.security;
                            const roleRounds =
                              role === "PMQA" ? pmqaRoundCount : securityRoundCount;
                            const roleMax =
                              role === "PMQA" ? pmqaMaxRounds : securityMaxRounds;
                            const roleFails = roleState?.failCount ?? 0;
                            return (
                              <button
                                key={role}
                                type="button"
                                role="tab"
                                aria-selected={reviewRoleTab === role}
                                className={`review-role-tab ${
                                  reviewRoleTab === role ? "active" : ""
                                }`}
                                onClick={() => setReviewRoleTab(role)}
                              >
                                <span className="review-role-tab-label">{role}</span>
                                <span
                                  className="review-role-tab-count"
                                  title="Recorded rounds · failed rounds / max failed rounds"
                                >
                                  {roleRounds}r · {roleFails}/{roleMax}
                                </span>
                                {roleState ? (
                                  <span className={reviewStatusBadgeClass(roleState.status)}>
                                    {roleState.status}
                                  </span>
                                ) : (
                                  <span className="badge badge-neutral">n/a</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        <ReviewRolePanel
                          role={reviewRoleTab}
                          gate={reviewGate}
                          state={reviewRoleState}
                          maxRounds={reviewRoleMaxRounds}
                          rounds={reviewRoleRounds}
                          unresolvedItems={reviewRoleUnresolved}
                          onSelectRun={(runNum) => {
                            setSelectedRunNumber(runNum);
                            selectTabManual("timeline");
                          }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="resume-bar">
                    <select
                      className="select-input"
                      value={detail.task.engine === "agy" ? "" : resumeTier}
                      disabled={
                        detail.task.engine === "agy" ||
                        detail.task.status === "running" ||
                        detail.task.status === "planning" ||
                        busyAction
                      }
                      onChange={(e) => setResumeTier(e.target.value as "" | ModelTier)}
                      title={
                        detail.task.status === "planning"
                          ? "Task is in planning — use the Plan tab or 'Send to Chat' to review, approve, and dispatch."
                          : detail.task.engine === "agy"
                            ? "AGY tasks run natively in Antigravity — use 'Send to Chat' to continue or rework."
                            : "Optional tier override for this resume round"
                      }
                    >
                      <option value="">Keep model</option>
                      <option value="small">Tier: small</option>
                      <option value="large">Tier: large</option>
                      <option value="research">Tier: research</option>
                    </select>
                    <input
                      type="text"
                      className="resume-input"
                      placeholder={
                        detail.task.status === "planning"
                          ? "Task is in planning — review/approve in Plan tab or Send to Chat..."
                          : detail.task.engine === "agy"
                            ? "AGY tasks run natively in Antigravity — use 'Send to Chat' to continue or rework."
                            : detail.task.status === "running"
                              ? "Worker is currently running..."
                              : detail.task.status === "blocked"
                                ? "Answer the worker's question to resume..."
                                : "Send follow-up or rework instructions to worker..."
                      }
                      value={
                        detail.task.engine === "agy" || detail.task.status === "planning"
                          ? ""
                          : resumeText
                      }
                      disabled={
                        detail.task.engine === "agy" ||
                        detail.task.status === "running" ||
                        detail.task.status === "planning" ||
                        busyAction
                      }
                      onChange={(e) => setResumeText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleResume();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={
                        detail.task.engine === "agy" ||
                        detail.task.status === "running" ||
                        detail.task.status === "planning" ||
                        busyAction ||
                        !resumeText.trim()
                      }
                      onClick={() => void handleResume()}
                    >
                      {detail.task.status === "blocked" ? "Answer & Resume" : "Resume"}
                    </button>
                  </div>
                </>
              )}
            </main>
          </div>
        </>
      )}
    </div>
  );
}
