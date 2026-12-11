import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  AcceptableModelIdSchema,
  AgyModelTierSchema,
  DEFAULT_MAX_REVIEW_ROUNDS,
  loadEffectiveConfig,
  resolveExecutionTarget,
  resolveStageExecutionTarget,
  saveGlobalConfig,
  type AgentPilotConfigPatch,
  type EffectiveConfigResult,
} from "./config.js";
import {
  assertSafeCompareId,
  assertValidCandidateSpecs,
  buildGraftPrompt,
  deriveCompareStatus,
  makeCompareId,
  normalizeRubric,
  summarizeLoserCandidateForGraft,
} from "./compare.js";
import {
  evaluatePlanGate,
  planPolicyFor,
  renderMarkdownCodeFence,
  renderPlanMarkdown,
  requirePlanApprovalFor,
  requirePlanReviewFor,
  validatePlanReviewInput,
} from "./plan-gate.js";
import {
  assertSafeGitRefName,
  assertWorktreeOnTaskBranch,
  canonicalizeExistingPath,
  cleanupWorktree,
  commitWorktreeChanges,
  computeDiff,
  createGitHubPr,
  createWorktree,
  findOverlappingActiveTasks,
  inspectRepo,
  inspectTaskGitState,
  isAncestorCommit,
  mergeWorktreeBranch,
  pushBranch,
} from "./git.js";
import { assertSafeProjectId, resolveProject } from "./project.js";
import { isTaskSettled } from "./store.js";
import { getCliAdapter, listAllEngines, type CliAdapter } from "./adapters/registry.js";
import { BLOCKED_SENTINEL, parseBlockedResponse, sanitizeWorkerText } from "./blocked.js";
import { renderExecutionDisciplineSection } from "./brief-discipline.js";
import type { EngineInfo } from "./adapters/types.js";
import { evaluateReviewGate, latestIndexFor, validateReviewRecord } from "./review-gate.js";
import type { TaskStore } from "./store.js";
import type {
  AgentPilotConfig,
  AgyExecutionContext,
  AgyModelTier,
  AttachableStage,
  BlockedInfo,
  BlockedReasonKind,
  BriefInput,
  CliEngine,
  CompareCandidateSpec,
  CompareCandidateSummary,
  CompareRecord,
  DiffSummary,
  ExecutionEngine,
  MergeStrategy,
  ModelTier,
  PlanGateSummary,
  PlanRecord,
  PlanReviewRound,
  PlanReviewVerdict,
  PlanSpec,
  PlanStep,
  ProjectIdentity,
  ReviewDisposition,
  ReviewFinding,
  ReviewGateSummary,
  ReviewRound,
  ReviewWhitelistResult,
  RunRecord,
  RunStage,
  TaskGitState,
  TaskRecord,
  TaskStatus,
  ThinkingLevel,
  ToolProfile,
  UsageSummary,
} from "./types.js";

export interface DispatchParams {
  taskId?: string;
  title?: string;
  cwd: string;
  engine?: ExecutionEngine;
  tier?: ModelTier;
  tierReason?: string;
  model?: string;
  toolProfile?: ToolProfile;
  customTools?: string;
  thinking?: ThinkingLevel;
  worktree?: boolean;
  isolateContext?: boolean;
  keepProjectContext?: boolean;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
  maxPmqaRounds?: number;
  maxSecurityRounds?: number;
  /** @deprecated Legacy shared circuit-breaker limit; applies to both roles if per-role limits are omitted. */
  maxReviewRounds?: number;
  planSkipReason?: string;
  brief?: Partial<BriefInput>;
}

export interface StartPlanParams {
  title: string;
  cwd: string;
  goal: string;
  engine?: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  extraContext?: string;
  taskKind?: BriefInput["taskKind"];
  evidenceRequirement?: string;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
}

export interface StartPlanResult {
  task: TaskRecord;
  lastRun?: RunRecord;
  workdir: string;
  agyExecution?: AgyExecutionContext;
  planGate: PlanGateSummary;
}

export interface RecordPlanParams extends TaskScope {
  taskId: string;
  summary: string;
  recommendedTier: ModelTier;
  tierReason: string;
  goal?: string;
  taskKind?: TaskRecord["taskKind"];
  steps: PlanStep[];
  allowedFiles?: string[];
  forbiddenFiles?: string[];
  contract: string;
  acceptanceCriteria: string[];
  verificationCommand?: string;
  evidenceRequirement?: string;
  risks?: string[];
  openQuestions?: string[];
  designDecisions?: string[];
  extraContext?: string;
  selfCheckSummary?: string;
  plannerEngine?: ExecutionEngine;
  plannerModel?: string;
  runNumber?: number;
}

export interface RecordPlanReviewParams extends TaskScope {
  taskId: string;
  verdict: PlanReviewVerdict;
  summary: string;
  findings?: ReviewFinding[];
  nonBlocking?: ReviewFinding[];
  dispositions?: ReviewDisposition[];
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  runNumber?: number;
}

export interface ApprovePlanParams extends TaskScope {
  taskId: string;
  decision: "approve" | "reject";
  note?: string;
  overrideCircuitBreaker?: boolean;
  planVersion?: number;
}

/**
 * Optional project-ownership guard for task-scoped operations: pass `cwd`
 * (resolved to a canonical project) or `projectId`; omit both for legacy
 * unscoped lookups.
 */
export interface TaskScope {
  cwd?: string;
  projectId?: string;
}

export interface ResumeParams extends TaskScope {
  taskId: string;
  message: string;
  tier?: ModelTier;
  model?: string;
  thinking?: ThinkingLevel;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
}

export interface RunStageParams extends TaskScope {
  taskId: string;
  stage: AttachableStage;
  prompt: string;
  engine?: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  isolateContext?: boolean;
  keepProjectContext?: boolean;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
}

export interface RunStageResult {
  task: TaskRecord;
  run: RunRecord;
  workdir: string;
  agyExecution?: AgyExecutionContext;
}

export interface UpdateTaskParams extends TaskScope {
  taskId: string;
  status?: TaskStatus;
  stage?: RunStage;
  model?: string;
  summary?: string;
  finalResponse?: string;
  error?: string;
  eventMessage?: string;
  blocked?: {
    reason?: BlockedReasonKind;
    question: string;
    options?: string[];
    affectedFiles?: string[];
  };
}

export interface UpdateTaskResult {
  task: TaskRecord;
  run?: RunRecord;
}

export interface MergeTaskParams {
  targetBranch?: string;
  strategy?: MergeStrategy;
  commitMessage?: string;
  cleanup?: boolean;
  push?: boolean;
  remote?: string;
  createPr?: boolean;
  prTitle?: string;
  prBody?: string;
  prDraft?: boolean;
  prBase?: string;
}

export interface CreateCompareParams {
  cwd: string;
  title?: string;
  planTaskId?: string;
  tier?: "small" | "large";
  tierReason?: string;
  candidates: CompareCandidateSpec[];
  rubric?: string[];
  brief?: Partial<BriefInput>;
  isolateContext?: boolean;
  keepProjectContext?: boolean;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
  maxPmqaRounds?: number;
  maxSecurityRounds?: number;
  planSkipReason?: string;
}

export interface AgyCompareCandidateInfo {
  taskId: string;
  agyExecution: AgyExecutionContext;
  brief: string;
}

export interface CreateCompareResult {
  compare: CompareRecord;
  candidates: CompareCandidateSummary[];
  agyCandidates: AgyCompareCandidateInfo[];
  timedOut?: boolean;
  sourcePlanTask?: TaskRecord;
}

export interface CompareJudgeNoteInput {
  note: string;
  criterion?: string;
  candidateTaskId?: string;
}

export interface GetCompareStatusParams extends TaskScope {
  compareId: string;
  includePatches?: boolean;
  judgeNote?: CompareJudgeNoteInput;
  cancel?: boolean;
  cancelReason?: string;
}

export interface CompareStatusResult {
  compare: CompareRecord;
  candidates: CompareCandidateSummary[];
}

export interface SelectCompareWinnerParams extends TaskScope {
  compareId: string;
  winnerTaskId: string;
  graftNotes?: string;
  cleanupLosers?: boolean;
  archiveLosers?: boolean;
}

export interface AgyCompareResumePayload {
  taskId: string;
  agyExecution: AgyExecutionContext;
  prompt: string;
}

export interface SelectCompareWinnerResult {
  compare: CompareRecord;
  winner: TaskRecord;
  candidates: CompareCandidateSummary[];
  cleanedLoserIds: string[];
  archivedLoserIds: string[];
  graftPrompt?: string;
  agyResume?: AgyCompareResumePayload;
}

interface ActiveProcess {
  child: ChildProcess;
  manuallyStopped: boolean;
  timedOut: boolean;
  completionPromise: Promise<TaskRecord>;
}

const PROFILE_TOOLS: Record<Exclude<ToolProfile, "custom">, string> = {
  code: "read,write,edit,bash,grep,find,ls",
  read_only: "read,grep,find,ls",
};

function sanitizeTierReason(raw?: string): string | undefined {
  if (!raw) return undefined;
  return (
    sanitizeWorkerText(raw.replace(/[\r\n]+/g, " "), false)
      .trim()
      .slice(0, 300) || undefined
  );
}

function sanitizeEvidenceRequirement(raw?: string): string | undefined {
  return raw ? sanitizeWorkerText(raw, true).trim() || undefined : undefined;
}

function sameStringList(a?: string[], b?: string[]): boolean {
  const na = (a ?? []).map((item) => item.trim());
  const nb = (b ?? []).map((item) => item.trim());
  return na.length === nb.length && na.every((item, idx) => item === nb[idx]);
}

function findPlanContractConflicts(
  brief: Partial<BriefInput> | undefined,
  spec: PlanSpec,
  existingTaskKind: TaskRecord["taskKind"],
): string[] {
  const conflicts: string[] = [];
  if (!brief) return conflicts;
  const approvedTaskKind = spec.taskKind ?? existingTaskKind;
  if (brief.goal !== undefined && brief.goal.trim() !== spec.goal.trim()) {
    conflicts.push("goal");
  }
  if (
    brief.taskKind !== undefined &&
    approvedTaskKind !== undefined &&
    brief.taskKind !== approvedTaskKind
  ) {
    conflicts.push("taskKind");
  }
  if (brief.allowedFiles !== undefined && !sameStringList(brief.allowedFiles, spec.allowedFiles)) {
    conflicts.push("allowedFiles");
  }
  if (
    brief.forbiddenFiles !== undefined &&
    !sameStringList(brief.forbiddenFiles, spec.forbiddenFiles)
  ) {
    conflicts.push("forbiddenFiles");
  }
  if (brief.contract !== undefined && brief.contract.trim() !== spec.contract.trim()) {
    conflicts.push("contract");
  }
  if (
    brief.acceptanceCriteria !== undefined &&
    !sameStringList(brief.acceptanceCriteria, spec.acceptanceCriteria)
  ) {
    conflicts.push("acceptanceCriteria");
  }
  if (
    brief.verificationCommand !== undefined &&
    (brief.verificationCommand.trim() || undefined) !== (spec.verificationCommand?.trim() || undefined)
  ) {
    conflicts.push("verificationCommand");
  }
  if (
    brief.evidenceRequirement !== undefined &&
    sanitizeEvidenceRequirement(brief.evidenceRequirement) !==
      sanitizeEvidenceRequirement(spec.evidenceRequirement)
  ) {
    conflicts.push("evidenceRequirement");
  }
  return conflicts;
}

function extractGoalFromBrief(briefMarkdown: string): string | undefined {
  const marker = "## 1. Goal\n";
  const start = briefMarkdown.indexOf(marker);
  if (start === -1) return undefined;
  const bodyStart = start + marker.length;
  const nextHeading = briefMarkdown.indexOf("\n## ", bodyStart);
  const section = nextHeading === -1 ? briefMarkdown.slice(bodyStart) : briefMarkdown.slice(bodyStart, nextHeading);
  const trimmed = section.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function renderBriefMarkdown(
  title: string,
  brief: BriefInput,
  gitContext?: {
    worktree?: boolean;
    branch?: string;
    baseBranch?: string;
    tier?: ModelTier;
    tierReason?: string;
    planVersion?: number;
  },
): string {
  const listOrNone = (items?: string[], fallback = "None specified") =>
    items && items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : `- ${fallback}`;

  const cleanTierReason = sanitizeTierReason(gitContext?.tierReason);
  const cleanEvidenceRequirement = sanitizeEvidenceRequirement(brief.evidenceRequirement) ?? "";

  const tierLineParts: string[] = [];
  if (gitContext?.planVersion !== undefined && gitContext.planVersion > 0) {
    tierLineParts.push(`**Plan:** \`Plan v${gitContext.planVersion}\``);
  }
  if (gitContext?.tier) tierLineParts.push(`**Tier:** \`${gitContext.tier}\``);
  if (cleanTierReason) tierLineParts.push(`**Tier Reason:** ${cleanTierReason}`);

  const sections = [
    `# Task Brief: ${title}`,
    ...(tierLineParts.length > 0 ? ["", tierLineParts.join(" — ")] : []),
    "",
    "## 1. Goal",
    brief.goal.trim(),
    "",
    "## 2. Allowed & Forbidden Files",
    "### Allowed to create/modify",
    listOrNone(brief.allowedFiles, "Only files strictly required for the goal"),
    "",
    "### Forbidden to modify",
    listOrNone(
      brief.forbiddenFiles,
      "Do not modify unrelated modules, lockfiles, or add unrequested dependencies",
    ),
    "",
    "## 3. Interface & Behavior Contract",
    brief.contract?.trim() || "Follow existing codebase conventions and preserve public contracts.",
    "",
    "## 4. Acceptance Criteria",
    listOrNone(
      brief.acceptanceCriteria,
      "Implement the goal cleanly and add/update tests covering happy path and edge cases",
    ),
    "",
    "## 5. Verification Command & Reporting",
    brief.verificationCommand?.trim()
      ? `Run before finishing:\n${renderMarkdownCodeFence(brief.verificationCommand, "sh")}`
      : "Run the relevant project build/test checks before finishing.",
    ...(cleanEvidenceRequirement
      ? ["", "### Required Behavioral Evidence", cleanEvidenceRequirement]
      : []),
    "",
    "When done, report:",
    "1. Files created or modified;",
    "2. Exact verification commands run, exit codes, and test counts, plus concrete behavioral evidence (observed before/after behavior, reproduction proof, or benchmark comparison; never infer completion from unexecuted checks or static reading alone);",
    "3. Any remaining assumptions or risks (or 'None').",
    "",
    "## 6. Escalation & Uncertainty Protocol",
    "You MUST stop and escalate (do NOT guess, and never edit a forbidden path) when any of:",
    "1. Completing the goal would require editing a `forbiddenFiles` path or adding an unapproved dependency;",
    "2. Requirements or public contracts are contradictory or materially ambiguous;",
    "3. A required external credential, secret, or environment prerequisite is missing.",
    "",
    "For routine internal implementation details that stay inside the contract and `allowedFiles`, proceed without escalating, and document your assumptions in section 3 of the final summary.",
    "",
    "When escalating, end your response with exactly this block (and nothing after it):",
    "",
    "```",
    BLOCKED_SENTINEL,
    "reason: forbidden_file | ambiguous_requirement | missing_prerequisite | other",
    "question: <one concrete question for the controller>",
    "options:",
    "- <option 1>",
    "- <option 2>",
    "affected_files: path/to/file.ts, path/to/other.ts",
    "```",
    "",
    "The controller will answer your question and resume this same session. Do not fabricate an answer or continue past the escalation point.",
    "",
    renderExecutionDisciplineSection(brief.taskKind),
  ];

  if (gitContext?.worktree) {
    sections.push(
      "",
      "## Git Hygiene & Branch Rules",
      `Work only on branch \`${gitContext.branch}\` (branched from \`${gitContext.baseBranch ?? "<base branch>"}\`). Never switch branches, never touch \`main\` (or any base branch), never force-push, and never push to a remote. Leave changes cleanly committed on \`${gitContext.branch}\` with Conventional Commit messages and no stray untracked files, so the controller's \`pilot_commit\` and the review gate can audit an exact snapshot.`,
    );
  }

  if (brief.extraContext?.trim()) {
    sections.push("", "## 7. Additional Context", brief.extraContext.trim());
  }

  return sections.join("\n");
}

function makeTaskId(title: string): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "task";
  const rand = crypto.randomBytes(2).toString("hex");
  return `${date}-${slug}-${rand}`;
}

function resolveToolsArg(profile: ToolProfile, customTools?: string): string {
  if (profile === "custom") {
    const clean = customTools?.trim();
    if (!clean) {
      throw new Error("customTools is required when toolProfile is 'custom'");
    }
    return clean;
  }
  return PROFILE_TOOLS[profile];
}

export function zeroUsage(): UsageSummary {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costTotal: 0,
  };
}

export function agyInstruction(tier: string, agyModel?: string): string {
  const modelGuidance =
    agyModel === "auto"
      ? 'agyModel="auto" (choose concrete Model="flash_lite" | "flash" | "pro" | "inherit" based on task complexity; do not pass "auto" literally to invoke_subagent)'
      : `agyModel="${agyModel ?? "inherit"}"`;
  return [
    `Stage/tier "${tier}" is configured for engine "agy" (Antigravity native subagent), which cannot be spawned from the Agent Pilot MCP server.`,
    `Execute this stage natively via Antigravity / invoke_subagent using ${modelGuidance}.`,
    `Alternatively pass an explicit CLI engine ("pi" | "claude" | "codex") to pilot_dispatch.`,
  ].join(" ");
}

export function buildAgyExecutionContext(task: TaskRecord, run: RunRecord): AgyExecutionContext {
  const stage: RunStage =
    run.stage ??
    (run.kind === "resume"
      ? "rework"
      : task.toolProfile === "read_only"
        ? "research"
        : "implement");
  const agyModel: AgyModelTier = run.agyModel ?? task.agyModel ?? "inherit";
  const model = run.model || agyModel;
  const workdir = task.worktreePath ?? task.cwd;
  const modelGuidance =
    agyModel === "auto"
      ? 'agyModel="auto" (choose concrete Model="flash_lite" | "flash" | "pro" | "inherit" based on task complexity; do not pass "auto" literally to invoke_subagent)'
      : `agyModel="${agyModel}"`;
  const settleHint =
    stage === "pmqa"
      ? "Record the review verdict via pilot_record_pmqa (which auto-settles this stage run) or settle via pilot_update_task."
      : stage === "security"
        ? "Record the review verdict via pilot_record_security (which auto-settles this stage run) or settle via pilot_update_task."
        : stage === "plan"
          ? "Record the drafted plan via pilot_record_plan (which auto-settles this stage run) or settle via pilot_update_task."
          : stage === "plan_review"
            ? "Record the Plan Review verdict via pilot_record_plan_review (which auto-settles this stage run) or settle via pilot_update_task."
            : `Report completion, failure, or blocked status via pilot_update_task(taskId="${task.taskId}", cwd="${task.cwd}", ...).`;
  const branchNote = task.branch ? ` on branch "${task.branch}"` : "";
  const instructions = [
    `Execute stage "${stage}" (run #${run.runNumber}) for task "${task.taskId}" natively via Antigravity / invoke_subagent using ${modelGuidance}.`,
    `Operate inside workdir "${workdir}"${branchNote}.`,
    settleHint,
  ].join(" ");
  return {
    engine: "agy",
    stage,
    agyModel,
    model,
    workdir,
    branch: task.branch,
    instructions,
  };
}

export class AgentRunner {
  readonly store: TaskStore;
  private readonly active = new Map<string, ActiveProcess>();

  constructor(store: TaskStore) {
    this.store = store;
  }

  /**
   * Active-process handles are keyed by `projectId:taskId` so two projects can
   * never collide on an active run of the same task id.
   */
  private activeKey(projectId: string, taskId: string): string {
    return `${projectId}:${taskId}`;
  }

  /** Adapter for a CLI engine (throws for the host-only `agy` engine). */
  adapter(engine: CliEngine): CliAdapter {
    return getCliAdapter(engine);
  }

  listEngines(cwd?: string): EngineInfo[] {
    return listAllEngines(cwd);
  }

  getEffectiveConfig(cwd?: string): EffectiveConfigResult {
    let repoRoot: string | undefined;
    if (cwd) {
      const resolved = path.resolve(cwd);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        repoRoot = inspectRepo(resolved).repoRoot;
      }
    }
    return loadEffectiveConfig(this.store.dataDir, repoRoot);
  }

  updateGlobalConfig(patch: AgentPilotConfigPatch): {
    config: AgentPilotConfig;
    globalPath: string;
  } {
    const config = saveGlobalConfig(this.store.dataDir, patch);
    const effective = loadEffectiveConfig(this.store.dataDir);
    return { config, globalPath: effective.globalPath };
  }

  /** Resolves the canonical Kander-style project identity for a `cwd`. */
  resolveProjectScope(cwd: string): ProjectIdentity {
    return resolveProject(cwd);
  }

  /**
   * Strict Kander-style project-ownership guard: when `scope.cwd` is given the
   * task must live in `cwd`'s project; when only `scope.projectId` is given
   * the task must live in that project. Cross-project hits are reported
   * without leaking the other project's name or path.
   */
  assertTaskInProject(taskId: string, scope: TaskScope = {}): TaskRecord {
    if (typeof scope.cwd === "string" && scope.cwd.trim().length > 0) {
      const project = resolveProject(scope.cwd);
      const task = this.store.getTaskInProject(project.projectId, taskId);
      if (task) return task;
      if (this.store.getTask(taskId)) {
        throw new Error(
          `Task "${taskId}" does not belong to project "${project.projectName}" (${project.projectRoot}).`,
        );
      }
      throw new Error(`Task not found: ${taskId}`);
    }
    if (typeof scope.projectId === "string" && scope.projectId.length > 0) {
      assertSafeProjectId(scope.projectId);
      const task = this.store.getTaskInProject(scope.projectId, taskId);
      if (task) return task;
      if (this.store.getTask(taskId)) {
        const meta = this.store.getProject(scope.projectId);
        throw new Error(
          `Task "${taskId}" does not belong to project "${
            meta?.projectName ?? scope.projectId
          }" (${meta?.projectRoot ?? "unknown project root"}).`,
        );
      }
      throw new Error(`Task not found: ${taskId}`);
    }
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  private fallbackAutoModel(engine: CliEngine): string {
    return getCliAdapter(engine).fallbackAutoModel();
  }

  private resolveLinkedRunNumber(
    existing: TaskRecord,
    opts: {
      explicitRunNumber?: number;
      matchingActiveAgyRun: boolean;
      latestRun?: RunRecord;
      expectedStage: RunStage;
      usedRunNumbers: Set<number>;
      targetLabel: string;
      rejectReusedExplicit?: boolean;
    },
  ): number | undefined {
    const {
      explicitRunNumber,
      matchingActiveAgyRun,
      latestRun,
      expectedStage,
      usedRunNumbers,
      targetLabel,
      rejectReusedExplicit,
    } = opts;
    if (explicitRunNumber !== undefined) {
      if (!existing.runs.some((r) => r.runNumber === explicitRunNumber)) {
        throw new Error(
          `Invalid runNumber ${explicitRunNumber}: task "${existing.taskId}" has no matching run.`,
        );
      }
      if (rejectReusedExplicit && usedRunNumbers.has(explicitRunNumber)) {
        throw new Error(
          `Run #${explicitRunNumber} is already bound to another ${targetLabel}.`,
        );
      }
      return explicitRunNumber;
    }
    if (matchingActiveAgyRun && latestRun) {
      return latestRun.runNumber;
    }
    for (let i = existing.runs.length - 1; i >= 0; i -= 1) {
      const run = existing.runs[i];
      if (!run) continue;
      if (run.kind === "dispatch" || run.kind === "resume") {
        break;
      }
      if (run.stage === expectedStage && !usedRunNumbers.has(run.runNumber)) {
        return run.runNumber;
      }
    }
    return undefined;
  }

  /** Evaluate the pre-execution Plan Gate for a persisted task. */
  getPlanGate(task: TaskRecord): PlanGateSummary {
    const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
    return evaluatePlanGate(task, effective.config);
  }

  /**
   * Open a task card in the Planning stage (1 Task = 1 Card) using the
   * configured `plan` engine/model (`agyModel: "pro"` by default). Runs in-place
   * with `read_only` tools until Plan Review + User Approval promote it to an
   * isolated implementation worktree via `dispatch({ taskId, cwd })`.
   */
  async startPlan(params: StartPlanParams): Promise<StartPlanResult> {
    const title = params.title.trim();
    const goal = params.goal.trim();
    if (!title) throw new Error("title is required.");
    if (!goal) throw new Error("goal is required.");

    if (!path.isAbsolute(params.cwd.trim())) {
      throw new Error("cwd must be an absolute path inside the project.");
    }
    const cwd = canonicalizeExistingPath(path.resolve(params.cwd.trim()));
    const project = resolveProject(cwd);
    const taskId = makeTaskId(title);
    const repo = inspectRepo(cwd);
    const effective = loadEffectiveConfig(this.store.dataDir, repo.repoRoot);

    const target = resolveStageExecutionTarget({
      stage: "plan",
      explicitEngine: params.engine,
      explicitModel: params.model,
      explicitThinking: params.thinking,
      effective,
      fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
    });

    const now = new Date().toISOString();
    const isolateContext = effective.config.defaults.isolateContext;
    const baseBranch = repo.branch && repo.branch !== "HEAD" ? repo.branch : undefined;
    const initialPlan: PlanRecord = {
      status: "planning",
      policy: planPolicyFor(effective.config),
      requireApproval: requirePlanApprovalFor(effective.config),
      requirePlanReview: requirePlanReviewFor(effective.config),
      maxPlanReviewRounds:
        effective.config.plan.maxPlanReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
      currentVersion: 0,
      revisions: [],
      reviews: [],
    };

    const evidenceRequirement = sanitizeEvidenceRequirement(params.evidenceRequirement);
    const briefMarkdown = renderBriefMarkdown(
      title,
      {
        goal,
        taskKind: params.taskKind,
        evidenceRequirement,
        extraContext: params.extraContext,
      },
      { worktree: false },
    );
    const planMarkdown = renderPlanMarkdown(title, initialPlan);

    if (target.engine === "agy") {
      const agyModel: AgyModelTier = target.agyModel ?? "inherit";
      const explicitModel = params.model?.trim();
      const model = explicitModel || agyModel;
      const modelSource = explicitModel ? "explicit" : target.modelSource;
      const initialRun: RunRecord = {
        runNumber: 1,
        kind: "stage",
        stage: "plan",
        engine: "agy",
        startedAt: now,
        status: "running",
        model,
        modelSource,
        agyModel,
        usage: zeroUsage(),
        toolCallCount: 0,
        toolErrorCount: 0,
      };
      const task: TaskRecord = {
        taskId,
        title,
        status: "running",
        createdAt: now,
        updatedAt: now,
        cwd,
        projectId: project.projectId,
        projectName: project.projectName,
        projectRoot: project.projectRoot,
        worktree: false,
        baseBranch,
        repoRoot: repo.repoRoot,
        isGitRepo: repo.isGitRepo,
        baseCommit: repo.headCommit,
        engine: "agy",
        model,
        modelSource,
        agyModel,
        activeStage: "plan",
        stageBaseStatus: "planning",
        toolProfile: "read_only",
        tools: PROFILE_TOOLS.read_only,
        isolateContext,
        keepProjectContext: false,
        sessionDir: this.store.sessionsDir(taskId, project.projectId),
        taskKind: params.taskKind ?? "feature",
        allowedFiles: [],
        forbiddenFiles: [],
        ...(evidenceRequirement ? { evidenceRequirement } : {}),
        overlapWarnings: [],
        maxPmqaRounds: effective.config.review.pmqa.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
        maxSecurityRounds:
          effective.config.review.security.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
        runs: [initialRun],
        reviews: [],
        plan: initialPlan,
      };
      this.store.createTask(task, briefMarkdown);
      this.store.writePlanMarkdown(taskId, planMarkdown, project.projectId);
      this.store.appendEvent(
        taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber: 1,
          stage: "plan",
          engine: "agy",
          message: `Opened host-managed AGY planning task (stage: plan, model: ${model}) in ${cwd}`,
        },
        project.projectId,
      );
      const created = this.store.getTask(taskId, project.projectId)!;
      const lastRun = created.runs[0];
      if (!lastRun) {
        throw new Error(`Opened AGY planning task "${taskId}" without a run record.`);
      }
      return {
        task: created,
        lastRun,
        workdir: cwd,
        agyExecution: buildAgyExecutionContext(created, lastRun),
        planGate: evaluatePlanGate(created, effective.config),
      };
    }

    const cliEngine: CliEngine = target.engine;
    const model = target.model ?? this.fallbackAutoModel(cliEngine);
    const task: TaskRecord = {
      taskId,
      title,
      status: "planning",
      createdAt: now,
      updatedAt: now,
      cwd,
      projectId: project.projectId,
      projectName: project.projectName,
      projectRoot: project.projectRoot,
      worktree: false,
      baseBranch,
      repoRoot: repo.repoRoot,
      isGitRepo: repo.isGitRepo,
      baseCommit: repo.headCommit,
      engine: cliEngine,
      model,
      modelSource: target.modelSource,
      activeStage: "plan",
      stageBaseStatus: "planning",
      toolProfile: "read_only",
      tools: PROFILE_TOOLS.read_only,
      thinking: target.thinking,
      isolateContext,
      keepProjectContext: false,
      sessionDir: this.store.sessionsDir(taskId, project.projectId),
      taskKind: params.taskKind ?? "feature",
      allowedFiles: [],
      forbiddenFiles: [],
      ...(evidenceRequirement ? { evidenceRequirement } : {}),
      overlapWarnings: [],
      maxPmqaRounds: effective.config.review.pmqa.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
      maxSecurityRounds:
        effective.config.review.security.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
      runs: [],
      reviews: [],
      plan: initialPlan,
    };

    this.store.createTask(task, briefMarkdown);
    this.store.writePlanMarkdown(taskId, planMarkdown, project.projectId);

    const stageSessionDir = path.join(task.sessionDir, "stage-plan-run-1");
    fs.mkdirSync(stageSessionDir, { recursive: true });

    const prompt = [
      briefMarkdown,
      "",
      "You are in the read-only Planning stage for this task. Inspect the repository without modifying files and produce a complete, concrete implementation plan covering:",
      "- Summary and recommended worker tier ('small' or 'large' with concise tierReason)",
      "- Ordered implementation steps with target files",
      "- Allowed files and forbidden files",
      "- Interface/behavior contract, acceptance criteria, verificationCommand, and evidenceRequirement (concrete behavioral proof)",
      "- Key design decisions, risks, and open questions (plus a self-check summary).",
    ].join("\n");

    const proc = this.guardSpawn(
      task,
      () =>
        this.spawnRun(task, {
          kind: "stage",
          stage: "plan",
          engine: cliEngine,
          prompt,
          model,
          modelSource: target.modelSource,
          thinking: target.thinking,
          maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
          priorStatus: "planning",
          stageSessionDir,
          isolateContext,
          keepProjectContext: false,
        }),
      { stage: "plan", engine: cliEngine, priorStatus: "planning" },
    );

    const finalTask =
      params.wait === false
        ? this.store.getTask(taskId, project.projectId)!
        : await this.awaitWithTimeout(
            taskId,
            proc.completionPromise,
            params.waitTimeoutSeconds ?? 300,
            project.projectId,
          );
    return {
      task: finalTask,
      lastRun: finalTask.runs[finalTask.runs.length - 1],
      workdir: cwd,
      planGate: evaluatePlanGate(finalTask, effective.config),
    };
  }

  /**
   * Record a new drafted/revised plan revision (`v1`, `v2`, ...) on a planning
   * task, auto-settling any active AGY `plan` stage run and invalidating any
   * prior approval/review on older versions.
   */
  recordPlan(params: RecordPlanParams): {
    task: TaskRecord;
    plan: PlanRecord;
    spec: PlanSpec;
    planGate: PlanGateSummary;
  } {
    const existing = this.assertTaskInProject(params.taskId, params);
    if (this.active.has(this.activeKey(existing.projectId, existing.taskId))) {
      throw new Error(
        `Cannot record plan while task "${params.taskId}" has an active running process. Wait for it to finish or stop it first.`,
      );
    }
    if (existing.plan?.frozenAt) {
      throw new Error(
        `Cannot record plan for task "${params.taskId}": plan v${existing.plan.currentVersion} is already frozen at ${existing.plan.frozenAt}.`,
      );
    }

    const latestRun = existing.runs[existing.runs.length - 1];
    const matchingActiveAgyPlan =
      existing.status === "running" &&
      latestRun?.kind === "stage" &&
      latestRun.engine === "agy" &&
      latestRun.status === "running" &&
      latestRun.stage === "plan";

    if (existing.status === "running" && !matchingActiveAgyPlan) {
      throw new Error(
        `Cannot record plan while task "${params.taskId}" is running (${existing.activeStage ?? "implement"}). Settle or stop the running stage first.`,
      );
    }

    const baseStatus = matchingActiveAgyPlan
      ? (existing.stageBaseStatus ?? existing.status)
      : existing.status;
    if (baseStatus !== "planning") {
      throw new Error(
        `Cannot record plan for task "${params.taskId}": task status is "${baseStatus}", expected "planning".`,
      );
    }

    const cleanTierReason = sanitizeTierReason(params.tierReason);
    if (!cleanTierReason) {
      throw new Error("tierReason must be a non-empty string.");
    }

    const summary = params.summary.trim();
    const contract = params.contract.trim();
    if (!summary) throw new Error("summary must be a non-empty string.");
    if (!contract) throw new Error("contract must be a non-empty string.");

    const usedRunNumbers = new Set(
      (existing.plan?.revisions ?? [])
        .map((r) => r.runNumber)
        .filter((n): n is number => n !== undefined),
    );
    const linkedRunNumber = this.resolveLinkedRunNumber(existing, {
      explicitRunNumber: params.runNumber,
      matchingActiveAgyRun: matchingActiveAgyPlan,
      latestRun,
      expectedStage: "plan",
      usedRunNumbers,
      targetLabel: "plan revision",
      rejectReusedExplicit: true,
    });
    const linkedRun =
      linkedRunNumber !== undefined
        ? existing.runs.find((r) => r.runNumber === linkedRunNumber)
        : undefined;

    const effective = loadEffectiveConfig(this.store.dataDir, existing.repoRoot);
    const previousRevisions = existing.plan?.revisions ?? [];
    const previousSpec = previousRevisions[previousRevisions.length - 1];
    const resolvedGoal =
      params.goal?.trim() ||
      previousSpec?.goal ||
      extractGoalFromBrief(this.store.readBrief(existing.taskId, existing.projectId)) ||
      existing.title;

    const plannerEngine = params.plannerEngine ?? linkedRun?.engine;
    const plannerModel = params.plannerModel?.trim() || linkedRun?.model;
    const resolvedEvidenceRequirement =
      params.evidenceRequirement !== undefined
        ? sanitizeEvidenceRequirement(params.evidenceRequirement)
        : previousSpec
          ? sanitizeEvidenceRequirement(previousSpec.evidenceRequirement)
          : sanitizeEvidenceRequirement(existing.evidenceRequirement);
    const now = new Date().toISOString();
    const nextVersion = (existing.plan?.currentVersion ?? 0) + 1;

    const spec: PlanSpec = {
      version: nextVersion,
      summary,
      recommendedTier: params.recommendedTier,
      tierReason: cleanTierReason,
      goal: resolvedGoal,
      taskKind: params.taskKind ?? previousSpec?.taskKind ?? existing.taskKind,
      steps: params.steps.map((step) => ({
        title: step.title.trim(),
        description: step.description.trim(),
        ...(step.files && step.files.length > 0 ? { files: step.files } : {}),
      })),
      allowedFiles: params.allowedFiles ?? [],
      forbiddenFiles: params.forbiddenFiles ?? [],
      contract,
      acceptanceCriteria: params.acceptanceCriteria,
      ...(params.verificationCommand?.trim()
        ? { verificationCommand: params.verificationCommand.trim() }
        : {}),
      ...(resolvedEvidenceRequirement ? { evidenceRequirement: resolvedEvidenceRequirement } : {}),
      ...(params.risks && params.risks.length > 0 ? { risks: params.risks } : {}),
      ...(params.openQuestions && params.openQuestions.length > 0
        ? { openQuestions: params.openQuestions }
        : {}),
      ...(params.designDecisions && params.designDecisions.length > 0
        ? { designDecisions: params.designDecisions }
        : {}),
      ...(params.extraContext?.trim() ? { extraContext: params.extraContext.trim() } : {}),
      ...(plannerEngine ? { plannerEngine } : {}),
      ...(plannerModel ? { plannerModel } : {}),
      ...(linkedRunNumber !== undefined ? { runNumber: linkedRunNumber } : {}),
      createdAt: now,
      ...(params.selfCheckSummary?.trim()
        ? { selfCheckSummary: params.selfCheckSummary.trim() }
        : {}),
    };

    const updated = this.store.updateTask(
      existing.taskId,
      (task) => {
        if (matchingActiveAgyPlan) {
          const run = task.runs[task.runs.length - 1];
          if (run && run.status === "running") {
            run.status = "completed";
            run.endedAt = now;
            if (params.plannerModel?.trim()) {
              run.model = params.plannerModel.trim();
            }
            if (!run.finalResponse) {
              run.finalResponse = summary;
            }
          }
          task.status = "planning";
          task.activeStage = undefined;
          task.stageBaseStatus = undefined;
          task.lastError = undefined;
        }

        const plan: PlanRecord = task.plan ?? {
          status: "planning",
          policy: planPolicyFor(effective.config),
          requireApproval: requirePlanApprovalFor(effective.config),
          requirePlanReview: requirePlanReviewFor(effective.config),
          maxPlanReviewRounds:
            effective.config.plan.maxPlanReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
          currentVersion: 0,
          revisions: [],
          reviews: [],
        };
        plan.currentVersion = nextVersion;
        plan.revisions.push(spec);
        plan.status = "drafted";
        plan.approval = undefined;
        task.plan = plan;

        task.allowedFiles = [...spec.allowedFiles];
        task.forbiddenFiles = [...spec.forbiddenFiles];
        task.verificationCommand = spec.verificationCommand;
        task.evidenceRequirement = spec.evidenceRequirement;
        if (spec.taskKind) task.taskKind = spec.taskKind;
        task.modelTier = spec.recommendedTier;
        task.tierReason = spec.tierReason;
      },
      existing.projectId,
    );

    this.store.writePlanMarkdown(
      updated.taskId,
      renderPlanMarkdown(updated.title, updated.plan!),
      updated.projectId,
    );

    if (matchingActiveAgyPlan && latestRun) {
      this.store.appendEvent(
        updated.taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber: latestRun.runNumber,
          stage: "plan",
          engine: "agy",
          message: `Stage "plan" run #${latestRun.runNumber} (agy) completed via Plan v${nextVersion}`,
        },
        updated.projectId,
      );
    }

    this.store.appendEvent(
      updated.taskId,
      {
        seq: Date.now() + 1,
        timestamp: now,
        kind: "system",
        ...(linkedRunNumber !== undefined ? { runNumber: linkedRunNumber } : {}),
        stage: "plan",
        ...(plannerEngine ? { engine: plannerEngine } : {}),
        message: `Recorded Plan v${nextVersion} (recommended tier: ${spec.recommendedTier})`,
      },
      updated.projectId,
    );

    return {
      task: updated,
      plan: updated.plan!,
      spec,
      planGate: evaluatePlanGate(updated, effective.config),
    };
  }

  /**
   * Record an independent read-only Plan Review (`CARD_REVIEW`) round against
   * the current plan revision. Auto-settles any active AGY `plan_review` stage run.
   */
  recordPlanReview(params: RecordPlanReviewParams): {
    task: TaskRecord;
    plan: PlanRecord;
    planGate: PlanGateSummary;
    circuitBreakerHit: boolean;
  } {
    const existing = this.assertTaskInProject(params.taskId, params);
    if (this.active.has(this.activeKey(existing.projectId, existing.taskId))) {
      throw new Error(
        `Cannot record Plan Review while task "${params.taskId}" has an active running process. Wait for it to finish or stop it first.`,
      );
    }
    if (!existing.plan || existing.plan.currentVersion <= 0) {
      throw new Error(
        `Cannot record Plan Review for task "${params.taskId}": no plan revision has been recorded yet. Call pilot_record_plan first.`,
      );
    }
    if (existing.plan.frozenAt) {
      throw new Error(
        `Cannot record Plan Review for task "${params.taskId}": plan v${existing.plan.currentVersion} is already frozen at ${existing.plan.frozenAt}.`,
      );
    }

    const latestRun = existing.runs[existing.runs.length - 1];
    const matchingActiveAgyPlanReview =
      existing.status === "running" &&
      latestRun?.kind === "stage" &&
      latestRun.engine === "agy" &&
      latestRun.status === "running" &&
      latestRun.stage === "plan_review";

    if (existing.status === "running" && !matchingActiveAgyPlanReview) {
      throw new Error(
        `Cannot record Plan Review while task "${params.taskId}" is running (${existing.activeStage ?? "implement"}). Settle or stop the running stage first.`,
      );
    }

    validatePlanReviewInput({
      verdict: params.verdict,
      findings: params.findings,
      nonBlocking: params.nonBlocking,
    });

    const usedRunNumbers = new Set(
      existing.plan.reviews
        .map((r) => r.runNumber)
        .filter((n): n is number => n !== undefined),
    );
    const linkedRunNumber = this.resolveLinkedRunNumber(existing, {
      explicitRunNumber: params.runNumber,
      matchingActiveAgyRun: matchingActiveAgyPlanReview,
      latestRun,
      expectedStage: "plan_review",
      usedRunNumbers,
      targetLabel: "plan review round",
      rejectReusedExplicit: true,
    });
    const linkedRun =
      linkedRunNumber !== undefined
        ? existing.runs.find((r) => r.runNumber === linkedRunNumber)
        : undefined;

    const effective = loadEffectiveConfig(this.store.dataDir, existing.repoRoot);
    const requireApproval = requirePlanApprovalFor(effective.config);
    const reviewerEngine = params.reviewerEngine ?? linkedRun?.engine;
    const reviewerModel = params.reviewerModel?.trim() || linkedRun?.model;
    const now = new Date().toISOString();
    const summary = params.summary.trim();

    const updated = this.store.updateTask(
      existing.taskId,
      (task) => {
        if (matchingActiveAgyPlanReview) {
          const run = task.runs[task.runs.length - 1];
          if (run && run.status === "running") {
            run.status = "completed";
            run.endedAt = now;
            if (params.reviewerModel?.trim()) {
              run.model = params.reviewerModel.trim();
            }
            if (!run.finalResponse) {
              run.finalResponse = summary;
            }
          }
          const restoredStatus =
            task.stageBaseStatus && task.stageBaseStatus !== "running"
              ? task.stageBaseStatus
              : "planning";
          task.status = restoredStatus;
          task.activeStage = undefined;
          task.stageBaseStatus = undefined;
          if (restoredStatus === "planning" || restoredStatus === "completed") {
            task.lastError = undefined;
          }
        }

        const plan = task.plan!;
        const roundNumber = plan.reviews.length + 1;
        const round: PlanReviewRound = {
          round: roundNumber,
          planVersion: plan.currentVersion,
          verdict: params.verdict,
          recordedAt: now,
          summary,
          findings: params.findings ?? [],
          nonBlocking: params.nonBlocking ?? [],
          ...(params.dispositions && params.dispositions.length > 0
            ? { dispositions: params.dispositions }
            : {}),
          ...(reviewerEngine ? { reviewerEngine } : {}),
          ...(reviewerModel ? { reviewerModel } : {}),
          ...(linkedRunNumber !== undefined ? { runNumber: linkedRunNumber } : {}),
        };
        plan.reviews.push(round);

        if (params.verdict === "FAIL") {
          plan.status = "review_failed";
          plan.approval = undefined;
        } else if (
          plan.approval?.status === "rejected" &&
          plan.approval.planVersion === plan.currentVersion
        ) {
          plan.status = "drafted";
        } else if (!requireApproval) {
          plan.status = "approved";
          plan.approval = {
            status: "approved",
            decidedAt: now,
            planVersion: plan.currentVersion,
            approvedBy: "auto",
            note: "Auto-approved after Plan Review PASS (requireApproval=false)",
          };
        } else {
          plan.status = "reviewed";
        }
      },
      existing.projectId,
    );

    this.store.writePlanMarkdown(
      updated.taskId,
      renderPlanMarkdown(updated.title, updated.plan!),
      updated.projectId,
    );

    const latestRound = updated.plan!.reviews[updated.plan!.reviews.length - 1];
    if (matchingActiveAgyPlanReview && latestRun) {
      this.store.appendEvent(
        updated.taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber: latestRun.runNumber,
          stage: "plan_review",
          engine: "agy",
          message: `Stage "plan_review" run #${latestRun.runNumber} (agy) completed via Plan Review (${params.verdict})`,
        },
        updated.projectId,
      );
    }

    this.store.appendEvent(
      updated.taskId,
      {
        seq: Date.now() + 1,
        timestamp: now,
        kind: "system",
        ...(linkedRunNumber !== undefined ? { runNumber: linkedRunNumber } : {}),
        stage: "plan_review",
        ...(reviewerEngine ? { engine: reviewerEngine } : {}),
        isError: params.verdict === "FAIL",
        message: latestRound
          ? `Plan Review round #${latestRound.round} (Plan v${latestRound.planVersion}): ${params.verdict}`
          : `Plan Review: ${params.verdict}`,
      },
      updated.projectId,
    );

    const planGate = evaluatePlanGate(updated, effective.config);
    return {
      task: updated,
      plan: updated.plan!,
      planGate,
      circuitBreakerHit: planGate.circuitBreakerHit,
    };
  }

  /**
   * Record the user's explicit Intake Gate confirmation (`approve` or `reject`)
   * on the current plan revision.
   */
  approvePlan(params: ApprovePlanParams): {
    task: TaskRecord;
    plan: PlanRecord;
    planGate: PlanGateSummary;
  } {
    const existing = this.assertTaskInProject(params.taskId, params);
    if (
      this.active.has(this.activeKey(existing.projectId, existing.taskId)) ||
      existing.status === "running"
    ) {
      throw new Error(
        `Cannot ${params.decision} plan while task "${params.taskId}" is running (${existing.activeStage ?? "plan"}). Wait for it to settle or stop it first.`,
      );
    }
    if (!existing.plan || existing.plan.currentVersion <= 0) {
      throw new Error(
        `Cannot ${params.decision} plan for task "${params.taskId}": no plan revision has been recorded yet.`,
      );
    }
    if (existing.plan.frozenAt) {
      throw new Error(
        `Cannot ${params.decision} plan for task "${params.taskId}": plan v${existing.plan.currentVersion} is already frozen at ${existing.plan.frozenAt}.`,
      );
    }
    if (params.planVersion !== undefined && params.planVersion !== existing.plan.currentVersion) {
      throw new Error(
        `Plan version mismatch: expected v${params.planVersion}, current is v${existing.plan.currentVersion}. Refresh and review the latest plan first.`,
      );
    }

    const effective = loadEffectiveConfig(this.store.dataDir, existing.repoRoot);
    const currentGate = evaluatePlanGate(existing, effective.config);
    const note = params.note?.trim() || undefined;

    if (params.decision === "approve" && currentGate.requirePlanReview && !currentGate.planReviewPassed) {
      if (currentGate.circuitBreakerHit) {
        if (params.overrideCircuitBreaker !== true) {
          throw new Error(
            `Plan Review circuit breaker hit (${currentGate.reviewFailCount}/${currentGate.maxPlanReviewRounds} failed rounds). Pass overrideCircuitBreaker=true with a non-empty note to override, or revise the plan.`,
          );
        }
        if (!note) {
          throw new Error(
            "Overriding the Plan Review circuit breaker requires a non-empty note documenting the rationale.",
          );
        }
      } else {
        throw new Error(
          `Cannot approve Plan v${currentGate.currentVersion}: Plan Review must pass first (${currentGate.nextAction}).`,
        );
      }
    }

    const now = new Date().toISOString();
    const updated = this.store.updateTask(
      existing.taskId,
      (task) => {
        const plan = task.plan!;
        plan.approval = {
          status: params.decision === "approve" ? "approved" : "rejected",
          decidedAt: now,
          planVersion: plan.currentVersion,
          ...(note ? { note } : {}),
          approvedBy: "user",
        };
        plan.status = params.decision === "approve" ? "approved" : "drafted";
      },
      existing.projectId,
    );

    this.store.writePlanMarkdown(
      updated.taskId,
      renderPlanMarkdown(updated.title, updated.plan!),
      updated.projectId,
    );

    this.store.appendEvent(
      updated.taskId,
      {
        seq: Date.now(),
        timestamp: now,
        kind: "system",
        stage: "plan",
        message:
          params.decision === "approve"
            ? `User approved Plan v${updated.plan!.currentVersion}${note ? `: ${note.slice(0, 240)}` : ""}`
            : `User requested revision for Plan v${updated.plan!.currentVersion}${note ? `: ${note.slice(0, 240)}` : ""}`,
      },
      updated.projectId,
    );

    return {
      task: updated,
      plan: updated.plan!,
      planGate: evaluatePlanGate(updated, effective.config),
    };
  }

  async dispatch(params: DispatchParams): Promise<TaskRecord> {
    if (!path.isAbsolute(params.cwd.trim())) {
      throw new Error("cwd must be an absolute path inside the project.");
    }
    const cwd = canonicalizeExistingPath(path.resolve(params.cwd.trim()));
    const project = resolveProject(cwd);
    const repo = inspectRepo(cwd);
    const effective = loadEffectiveConfig(this.store.dataDir, repo.repoRoot);
    const toolProfile: ToolProfile = params.toolProfile ?? "code";
    const isReadOnly = toolProfile === "read_only";

    let useWorktree: boolean;
    if (isReadOnly) {
      useWorktree = params.worktree ?? false;
    } else {
      if (params.worktree === false) {
        throw new Error(
          `Worktree isolation is mandatory for write-capable tasks (toolProfile='${toolProfile}'). Pass worktree=true (or omit it), or use toolProfile='read_only' for read-only inspection.`,
        );
      }
      useWorktree = true;
    }

    if (useWorktree && (!repo.isGitRepo || !repo.repoRoot || !repo.headCommit)) {
      if (isReadOnly) {
        throw new Error("worktree=true requires a Git repository with at least one commit.");
      }
      throw new Error(
        "Write-capable tasks require a Git repository with at least one commit for mandatory worktree isolation.",
      );
    }

    // Branch A: Promote an approved planning task onto an isolated worktree (1 Task = 1 Card).
    if (params.taskId !== undefined) {
      const existing = this.assertTaskInProject(params.taskId, { cwd });
      if (
        this.active.has(this.activeKey(existing.projectId, existing.taskId)) ||
        existing.status === "running"
      ) {
        throw new Error(
          `Task "${params.taskId}" is currently running (${existing.activeStage ?? "plan"}). Settle or stop it before dispatching execution.`,
        );
      }
      if (existing.status !== "planning" || !existing.plan) {
        throw new Error(
          `Task "${params.taskId}" cannot be promoted from a plan (status: ${existing.status}).`,
        );
      }
      if (existing.plan.frozenAt) {
        throw new Error(
          `Plan for task "${params.taskId}" is already frozen at ${existing.plan.frozenAt}.`,
        );
      }

      const planGate = evaluatePlanGate(existing, effective.config);
      if (!planGate.readyForExecution) {
        throw new Error(planGate.nextAction);
      }

      const spec =
        existing.plan.revisions.find((r) => r.version === existing.plan!.currentVersion) ??
        existing.plan.revisions[existing.plan.revisions.length - 1];
      if (!spec) {
        throw new Error(`Task "${params.taskId}" has no recorded plan revision.`);
      }

      if (!isReadOnly && spec.recommendedTier === "large" && params.tier !== undefined && params.tier !== "large") {
        throw new Error(
          `Cannot downgrade approved Plan v${spec.version} recommendedTier from "large" to "${params.tier}" during pilot_dispatch(taskId). Revise the plan via pilot_record_plan and re-approve instead.`,
        );
      }
      const resolvedTier: ModelTier = isReadOnly
        ? (params.tier ?? "research")
        : (params.tier ?? spec.recommendedTier);
      const tierReason =
        sanitizeTierReason(params.tierReason) ?? sanitizeTierReason(spec.tierReason);
      const target = resolveExecutionTarget({
        explicitEngine: params.engine,
        explicitModel: params.model,
        explicitThinking: params.thinking,
        tier: resolvedTier,
        effective,
        fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
      });

      const approvedTaskKind = spec.taskKind ?? existing.taskKind;
      const contractConflicts = findPlanContractConflicts(
        params.brief,
        spec,
        existing.taskKind,
      );
      if (contractConflicts.length > 0) {
        throw new Error(
          `Cannot override approved Plan v${spec.version} contract field(s) (${contractConflicts.join(", ")}) during pilot_dispatch(taskId). Revise the plan via pilot_record_plan and re-approve instead.`,
        );
      }

      const resolvedTaskKind = params.brief?.taskKind ?? approvedTaskKind;
      if (!isReadOnly && resolvedTaskKind === "research") {
        throw new Error(
          'Cannot dispatch write-capable worktree execution with taskKind "research"; use toolProfile "read_only" or a write taskKind.',
        );
      }

      const title = params.title?.trim() || existing.title;
      const allowedFiles = spec.allowedFiles ?? [];
      const forbiddenFiles = spec.forbiddenFiles ?? [];
      const finalBrief: BriefInput = {
        goal: spec.goal,
        taskKind: resolvedTaskKind,
        allowedFiles,
        forbiddenFiles,
        contract: spec.contract,
        acceptanceCriteria: spec.acceptanceCriteria,
        verificationCommand: spec.verificationCommand,
        evidenceRequirement: sanitizeEvidenceRequirement(spec.evidenceRequirement),
        extraContext: params.brief?.extraContext?.trim() || spec.extraContext,
      };

      const overlapWarnings = findOverlappingActiveTasks(
        this.store.listTasks(project.projectId),
        repo.repoRoot,
        cwd,
        allowedFiles,
        useWorktree,
      );

      let worktreePath: string | undefined;
      let branch: string | undefined;
      if (useWorktree && repo.repoRoot && repo.headCommit) {
        const wt = createWorktree(
          repo.repoRoot,
          repo.headCommit,
          existing.taskId,
          this.store.projectWorktreesRoot(project.projectId),
        );
        worktreePath = wt.worktreePath;
        branch = wt.branch;
      }

      const tools = resolveToolsArg(toolProfile, params.customTools);
      const isolateContext =
        params.isolateContext ?? effective.config.defaults.isolateContext;
      const keepProjectContext = Boolean(params.keepProjectContext);
      const now = new Date().toISOString();
      const baseBranch = repo.branch && repo.branch !== "HEAD" ? repo.branch : undefined;
      const initialStage: RunStage = isReadOnly ? "research" : "implement";

      const briefMarkdown = renderBriefMarkdown(title, finalBrief, {
        worktree: useWorktree,
        branch,
        baseBranch,
        tier: target.tier,
        tierReason,
        planVersion: spec.version,
      });

      fs.writeFileSync(
        this.store.briefPath(existing.taskId, existing.projectId),
        briefMarkdown,
        "utf8",
      );

      if (target.engine === "agy") {
        const agyModel: AgyModelTier = target.agyModel ?? "inherit";
        const explicitModel = params.model?.trim();
        const model = explicitModel || agyModel;
        const modelSource = explicitModel ? "explicit" : target.modelSource;
        const runNumber = existing.runs.length + 1;
        const updated = this.store.updateTask(
          existing.taskId,
          (t) => {
            t.title = title;
            t.cwd = cwd;
            t.status = "running";
            t.worktree = useWorktree;
            t.worktreePath = worktreePath;
            t.branch = branch;
            t.baseBranch = baseBranch;
            t.repoRoot = repo.repoRoot;
            t.isGitRepo = repo.isGitRepo;
            t.baseCommit = repo.headCommit;
            t.engine = "agy";
            t.model = model;
            t.modelTier = target.tier;
            t.tierReason = tierReason;
            t.modelSource = modelSource;
            t.agyModel = agyModel;
            t.thinking = undefined;
            t.activeStage = initialStage;
            t.stageBaseStatus = undefined;
            t.toolProfile = toolProfile;
            t.tools = tools;
            t.isolateContext = isolateContext;
            t.keepProjectContext = keepProjectContext;
            t.taskKind = finalBrief.taskKind ?? t.taskKind;
            t.allowedFiles = allowedFiles;
            t.forbiddenFiles = forbiddenFiles;
            t.verificationCommand = finalBrief.verificationCommand;
            t.evidenceRequirement = finalBrief.evidenceRequirement;
            t.overlapWarnings = overlapWarnings;
            t.maxPmqaRounds =
              params.maxPmqaRounds ??
              params.maxReviewRounds ??
              t.maxPmqaRounds ??
              effective.config.review.pmqa.maxRounds ??
              DEFAULT_MAX_REVIEW_ROUNDS;
            t.maxSecurityRounds =
              params.maxSecurityRounds ??
              params.maxReviewRounds ??
              t.maxSecurityRounds ??
              effective.config.review.security.maxRounds ??
              DEFAULT_MAX_REVIEW_ROUNDS;
            t.lastError = undefined;
            t.blocked = undefined;
            if (t.plan) {
              t.plan.frozenAt = now;
            }
            t.runs.push({
              runNumber,
              kind: "dispatch",
              stage: initialStage,
              engine: "agy",
              startedAt: now,
              status: "running",
              model,
              modelTier: target.tier,
              modelSource,
              agyModel,
              usage: zeroUsage(),
              toolCallCount: 0,
              toolErrorCount: 0,
            });
          },
          existing.projectId,
        );
        this.store.writePlanMarkdown(
          updated.taskId,
          renderPlanMarkdown(updated.title, updated.plan!),
          updated.projectId,
        );
        const workdir = worktreePath ?? cwd;
        this.store.appendEvent(
          updated.taskId,
          {
            seq: Date.now(),
            timestamp: now,
            kind: "system",
            runNumber,
            stage: initialStage,
            engine: "agy",
            message: `Frozen Plan v${spec.version} and opened host-managed AGY implementation (stage: ${initialStage}, model: ${model}) in ${workdir}`,
          },
          updated.projectId,
        );
        return updated;
      }

      const cliEngine: CliEngine = target.engine;
      const model = target.model ?? this.fallbackAutoModel(cliEngine);
      const updated = this.store.updateTask(
        existing.taskId,
        (t) => {
          t.title = title;
          t.cwd = cwd;
          t.worktree = useWorktree;
          t.worktreePath = worktreePath;
          t.branch = branch;
          t.baseBranch = baseBranch;
          t.repoRoot = repo.repoRoot;
          t.isGitRepo = repo.isGitRepo;
          t.baseCommit = repo.headCommit;
          t.engine = cliEngine;
          t.model = model;
          t.modelTier = target.tier;
          t.tierReason = tierReason;
          t.modelSource = target.modelSource;
          t.agyModel = undefined;
          t.thinking = target.thinking;
          t.stageBaseStatus = undefined;
          t.toolProfile = toolProfile;
          t.tools = tools;
          t.isolateContext = isolateContext;
          t.keepProjectContext = keepProjectContext;
          t.taskKind = finalBrief.taskKind ?? t.taskKind;
          t.allowedFiles = allowedFiles;
          t.forbiddenFiles = forbiddenFiles;
          t.verificationCommand = finalBrief.verificationCommand;
          t.evidenceRequirement = finalBrief.evidenceRequirement;
          t.overlapWarnings = overlapWarnings;
          t.maxPmqaRounds =
            params.maxPmqaRounds ??
            params.maxReviewRounds ??
            t.maxPmqaRounds ??
            effective.config.review.pmqa.maxRounds ??
            DEFAULT_MAX_REVIEW_ROUNDS;
          t.maxSecurityRounds =
            params.maxSecurityRounds ??
            params.maxReviewRounds ??
            t.maxSecurityRounds ??
            effective.config.review.security.maxRounds ??
            DEFAULT_MAX_REVIEW_ROUNDS;
          t.lastError = undefined;
          t.blocked = undefined;
          if (t.plan) {
            t.plan.frozenAt = now;
          }
        },
        existing.projectId,
      );
      this.store.writePlanMarkdown(
        updated.taskId,
        renderPlanMarkdown(updated.title, updated.plan!),
        updated.projectId,
      );

      const prompt = [
        briefMarkdown,
        "",
        "Execute the task described above in the current working directory and report the requested summary.",
      ].join("\n");

      const proc = this.guardSpawn(updated, () =>
        this.spawnRun(updated, {
          kind: "dispatch",
          stage: initialStage,
          engine: cliEngine,
          prompt,
          model,
          modelTier: target.tier,
          modelSource: target.modelSource,
          thinking: target.thinking,
          maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
        }),
      );

      if (params.wait === false) {
        return this.store.getTask(updated.taskId, existing.projectId)!;
      }
      return this.awaitWithTimeout(
        updated.taskId,
        proc.completionPromise,
        params.waitTimeoutSeconds ?? 300,
        existing.projectId,
      );
    }

    // Branch B: Direct dispatch without an existing planning card.
    const title = params.title?.trim();
    const goal = params.brief?.goal?.trim();
    if (!title) {
      throw new Error("title is required when taskId is omitted.");
    }
    if (!goal) {
      throw new Error("goal is required when taskId is omitted.");
    }
    if (!isReadOnly && params.brief?.taskKind === "research") {
      throw new Error(
        'Cannot dispatch write-capable worktree execution with taskKind "research"; use toolProfile "read_only" or a write taskKind.',
      );
    }

    let resolvedTier: ModelTier;
    if (isReadOnly) {
      resolvedTier = params.tier ?? "research";
    } else {
      if (!params.tier) {
        throw new Error(
          `tier is required for write-capable tasks (toolProfile='${toolProfile}'). The controller must autonomously choose 'small' or 'large' (choose 'large' when uncertain).`,
        );
      }
      resolvedTier = params.tier;
    }

    const planPolicy = planPolicyFor(effective.config);
    const requireApproval = requirePlanApprovalFor(effective.config);
    const requirePlanReview = requirePlanReviewFor(effective.config);
    const maxPlanReviewRounds =
      effective.config.plan.maxPlanReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;

    if (!isReadOnly) {
      if (planPolicy === "required") {
        throw new Error(
          'Plan policy is "required": start with pilot_plan, complete Plan Review + User Approval, and promote via pilot_dispatch(taskId, cwd).',
        );
      }
      if (planPolicy === "auto" && resolvedTier === "large") {
        throw new Error(
          'Plan policy is "auto" and tier is "large": complex/large write tasks require planning first via pilot_plan -> Plan Review -> User Approval before pilot_dispatch(taskId, cwd).',
        );
      }
    }

    const now = new Date().toISOString();
    const skippedPlan: PlanRecord = {
      status: "skipped",
      policy: planPolicy,
      requireApproval,
      requirePlanReview,
      maxPlanReviewRounds,
      skipReason:
        params.planSkipReason?.trim() ||
        (isReadOnly
          ? "Read-only inspection task"
          : planPolicy === "skip"
            ? "Plan policy is skip"
            : `Small localized task (${resolvedTier}) under auto plan policy`),
      skippedAt: now,
      currentVersion: 0,
      revisions: [],
      reviews: [],
    };

    const taskId = makeTaskId(title);
    const tierReason = sanitizeTierReason(params.tierReason);
    const target = resolveExecutionTarget({
      explicitEngine: params.engine,
      explicitModel: params.model,
      explicitThinking: params.thinking,
      tier: resolvedTier,
      effective,
      fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
    });

    const evidenceRequirement = sanitizeEvidenceRequirement(params.brief?.evidenceRequirement);
    const brief: BriefInput = {
      ...params.brief,
      goal,
      evidenceRequirement,
    };
    const allowedFiles = brief.allowedFiles ?? [];
    const forbiddenFiles = brief.forbiddenFiles ?? [];
    const overlapWarnings = findOverlappingActiveTasks(
      this.store.listTasks(project.projectId),
      repo.repoRoot,
      cwd,
      allowedFiles,
      useWorktree,
    );

    let worktreePath: string | undefined;
    let branch: string | undefined;
    if (useWorktree && repo.repoRoot && repo.headCommit) {
      const wt = createWorktree(
        repo.repoRoot,
        repo.headCommit,
        taskId,
        this.store.projectWorktreesRoot(project.projectId),
      );
      worktreePath = wt.worktreePath;
      branch = wt.branch;
    }

    const tools = resolveToolsArg(toolProfile, params.customTools);
    const isolateContext = params.isolateContext ?? effective.config.defaults.isolateContext;
    const keepProjectContext = Boolean(params.keepProjectContext);
    const baseBranch = repo.branch && repo.branch !== "HEAD" ? repo.branch : undefined;
    const initialStage: RunStage = isReadOnly ? "research" : "implement";

    const briefMarkdown = renderBriefMarkdown(title, brief, {
      worktree: useWorktree,
      branch,
      baseBranch,
      tier: target.tier,
      tierReason,
    });

    if (target.engine === "agy") {
      const agyModel: AgyModelTier = target.agyModel ?? "inherit";
      const explicitModel = params.model?.trim();
      const model = explicitModel || agyModel;
      const modelSource = explicitModel ? "explicit" : target.modelSource;
      const initialRun: RunRecord = {
        runNumber: 1,
        kind: "dispatch",
        stage: initialStage,
        engine: "agy",
        startedAt: now,
        status: "running",
        model,
        modelTier: target.tier,
        modelSource,
        agyModel,
        usage: zeroUsage(),
        toolCallCount: 0,
        toolErrorCount: 0,
      };
      const task: TaskRecord = {
        taskId,
        title,
        status: "running",
        createdAt: now,
        updatedAt: now,
        cwd,
        projectId: project.projectId,
        projectName: project.projectName,
        projectRoot: project.projectRoot,
        worktree: useWorktree,
        worktreePath,
        branch,
        baseBranch,
        repoRoot: repo.repoRoot,
        isGitRepo: repo.isGitRepo,
        baseCommit: repo.headCommit,
        engine: "agy",
        model,
        modelTier: target.tier,
        ...(tierReason ? { tierReason } : {}),
        modelSource,
        agyModel,
        activeStage: initialStage,
        toolProfile,
        tools,
        isolateContext,
        keepProjectContext,
        sessionDir: this.store.sessionsDir(taskId, project.projectId),
        taskKind: brief.taskKind ?? "feature",
        allowedFiles,
        forbiddenFiles,
        verificationCommand: brief.verificationCommand,
        ...(brief.evidenceRequirement ? { evidenceRequirement: brief.evidenceRequirement } : {}),
        overlapWarnings,
        maxPmqaRounds:
          params.maxPmqaRounds ??
          params.maxReviewRounds ??
          effective.config.review.pmqa.maxRounds ??
          DEFAULT_MAX_REVIEW_ROUNDS,
        maxSecurityRounds:
          params.maxSecurityRounds ??
          params.maxReviewRounds ??
          effective.config.review.security.maxRounds ??
          DEFAULT_MAX_REVIEW_ROUNDS,
        runs: [initialRun],
        reviews: [],
        plan: skippedPlan,
      };
      this.store.createTask(task, briefMarkdown);
      const workdir = worktreePath ?? cwd;
      this.store.appendEvent(
        taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber: 1,
          stage: initialStage,
          engine: "agy",
          message: `Opened host-managed AGY task (stage: ${initialStage}, model: ${model}) in ${workdir}`,
        },
        project.projectId,
      );
      return this.store.getTask(taskId, project.projectId)!;
    }

    const engine: CliEngine = target.engine;
    const model = target.model ?? this.fallbackAutoModel(engine);

    const task: TaskRecord = {
      taskId,
      title,
      status: "running",
      createdAt: now,
      updatedAt: now,
      cwd,
      projectId: project.projectId,
      projectName: project.projectName,
      projectRoot: project.projectRoot,
      worktree: useWorktree,
      worktreePath,
      branch,
      baseBranch,
      repoRoot: repo.repoRoot,
      isGitRepo: repo.isGitRepo,
      baseCommit: repo.headCommit,
      engine,
      model,
      modelTier: target.tier,
      ...(tierReason ? { tierReason } : {}),
      modelSource: target.modelSource,
      activeStage: initialStage,
      toolProfile,
      tools,
      thinking: target.thinking,
      isolateContext,
      keepProjectContext,
      sessionDir: this.store.sessionsDir(taskId, project.projectId),
      taskKind: brief.taskKind ?? "feature",
      allowedFiles,
      forbiddenFiles,
      verificationCommand: brief.verificationCommand,
      ...(brief.evidenceRequirement ? { evidenceRequirement: brief.evidenceRequirement } : {}),
      overlapWarnings,
      maxPmqaRounds:
        params.maxPmqaRounds ??
        params.maxReviewRounds ??
        effective.config.review.pmqa.maxRounds ??
        DEFAULT_MAX_REVIEW_ROUNDS,
      maxSecurityRounds:
        params.maxSecurityRounds ??
        params.maxReviewRounds ??
        effective.config.review.security.maxRounds ??
        DEFAULT_MAX_REVIEW_ROUNDS,
      runs: [],
      reviews: [],
      plan: skippedPlan,
    };

    this.store.createTask(task, briefMarkdown);

    const prompt = [
      briefMarkdown,
      "",
      "Execute the task described above in the current working directory and report the requested summary.",
    ].join("\n");

    const proc = this.guardSpawn(task, () =>
      this.spawnRun(task, {
        kind: "dispatch",
        stage: initialStage,
        engine,
        prompt,
        model,
        modelTier: target.tier,
        modelSource: target.modelSource,
        thinking: target.thinking,
        maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
      }),
    );

    if (params.wait === false) {
      return this.store.getTask(taskId, project.projectId)!;
    }
    return this.awaitWithTimeout(
      taskId,
      proc.completionPromise,
      params.waitTimeoutSeconds ?? 300,
      project.projectId,
    );
  }

  async resume(params: ResumeParams): Promise<TaskRecord> {
    const task = this.assertTaskInProject(params.taskId, params);
    if (
      this.active.has(this.activeKey(task.projectId, params.taskId)) ||
      task.status === "running"
    ) {
      throw new Error(
        `Task "${params.taskId}" is currently running. Stop it or wait for it to finish before resuming.`,
      );
    }
    if (task.status === "planning") {
      throw new Error(
        `Cannot resume task "${params.taskId}" while it is in "planning" status. Complete the Plan Gate and promote via pilot_dispatch(taskId, cwd) first.`,
      );
    }

    const workdir = task.worktreePath ?? task.cwd;
    if (!fs.existsSync(workdir)) {
      throw new Error(`Task working directory no longer exists: ${workdir}`);
    }

    if (task.engine === "agy") {
      const explicitModel = params.model?.trim();
      let model = task.model || task.agyModel || "inherit";
      let modelTier = task.modelTier;
      let modelSource = task.modelSource;
      let agyModel: AgyModelTier | undefined = task.agyModel;

      if (explicitModel || params.tier) {
        const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
        const resolved = resolveExecutionTarget({
          explicitEngine: "agy",
          explicitModel: params.model,
          tier:
            params.tier ??
            task.modelTier ??
            (task.toolProfile === "read_only" ? "research" : "large"),
          effective,
          fallbackAutoModel: (target) => this.fallbackAutoModel(target),
        });
        agyModel = resolved.agyModel ?? agyModel ?? "inherit";
        modelTier = resolved.tier;
        if (explicitModel) {
          model = explicitModel;
          modelSource = "explicit";
        } else {
          model = agyModel;
          modelSource = resolved.modelSource;
        }
      }

      const now = new Date().toISOString();
      const runNumber = task.runs.length + 1;
      const updated = this.store.updateTask(
        task.taskId,
        (t) => {
          t.status = "running";
          t.activeStage = "rework";
          t.stageBaseStatus = undefined;
          t.lastError = undefined;
          t.blocked = undefined;
          if (explicitModel || params.tier) {
            t.model = model;
            t.modelTier = modelTier;
            t.modelSource = modelSource;
            t.agyModel = agyModel;
          }
          t.runs.push({
            runNumber,
            kind: "resume",
            stage: "rework",
            engine: "agy",
            startedAt: now,
            status: "running",
            model,
            modelTier,
            modelSource,
            agyModel,
            usage: zeroUsage(),
            toolCallCount: 0,
            toolErrorCount: 0,
          });
        },
        task.projectId,
      );
      this.store.appendEvent(
        task.taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber,
          stage: "rework",
          engine: "agy",
          message: `Resumed host-managed AGY task (run #${runNumber}, stage: rework): ${params.message.slice(0, 240)}`,
        },
        task.projectId,
      );
      return updated;
    }

    const engine: CliEngine = task.engine ?? "pi";

    const sessionFile =
      (task.sessionFile && fs.existsSync(task.sessionFile) ? task.sessionFile : undefined) ??
      this.store.findSessionFile(task.sessionDir, task.sessionId);

    if (!task.sessionId && !sessionFile) {
      throw new Error(`No saved ${engine} session found for task "${params.taskId}"`);
    }

    let model = task.model;
    let modelTier = task.modelTier;
    let modelSource = task.modelSource;
    let thinking = params.thinking ?? task.thinking;

    if (params.model?.trim() || params.tier) {
      const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
      const resolved = resolveExecutionTarget({
        explicitEngine: engine,
        explicitModel: params.model,
        explicitThinking: params.thinking,
        tier:
          params.tier ??
          task.modelTier ??
          (task.toolProfile === "read_only" ? "research" : "large"),
        effective,
        fallbackAutoModel: (target) => this.fallbackAutoModel(target),
      });
      model = resolved.model ?? model;
      modelTier = resolved.tier;
      modelSource = resolved.modelSource;
      thinking = resolved.thinking;

      this.store.updateTask(
        task.taskId,
        (t) => {
          t.model = model;
          t.modelTier = modelTier;
          t.modelSource = modelSource;
          t.thinking = thinking;
        },
        task.projectId,
      );
    }

    const proc = this.guardSpawn(
      { ...task, engine, sessionFile, sessionId: task.sessionId },
      () =>
        this.spawnRun(
          { ...task, engine, sessionFile, sessionId: task.sessionId },
          {
            kind: "resume",
            stage: "rework",
            engine,
            prompt: params.message,
            model,
            modelTier,
            modelSource,
            thinking,
            maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
          },
        ),
    );

    if (params.wait === false) {
      return this.store.getTask(params.taskId, task.projectId)!;
    }
    return this.awaitWithTimeout(
      params.taskId,
      proc.completionPromise,
      params.waitTimeoutSeconds ?? 300,
      task.projectId,
    );
  }

  async runStage(params: RunStageParams): Promise<RunStageResult> {
    const task = this.assertTaskInProject(params.taskId, params);
    if (
      this.active.has(this.activeKey(task.projectId, params.taskId)) ||
      task.status === "running"
    ) {
      throw new Error(
        `Task "${params.taskId}" is currently running (${task.activeStage ?? "implement"}). Stop it or wait for it to finish before attaching stage "${params.stage}".`,
      );
    }

    const workdir = task.worktreePath ?? task.cwd;
    if (!fs.existsSync(workdir)) {
      throw new Error(`Task working directory no longer exists: ${workdir}`);
    }

    const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
    const target = resolveStageExecutionTarget({
      stage: params.stage,
      explicitEngine: params.engine,
      explicitModel: params.model,
      explicitThinking: params.thinking,
      effective,
      fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
    });

    const priorStatus = task.status;

    if (target.engine === "agy") {
      const agyModel: AgyModelTier = target.agyModel ?? "inherit";
      const explicitModel = params.model?.trim();
      const model = explicitModel || agyModel;
      const modelSource = explicitModel ? "explicit" : target.modelSource;
      const now = new Date().toISOString();
      const runNumber = task.runs.length + 1;
      const updated = this.store.updateTask(
        task.taskId,
        (t) => {
          t.status = "running";
          t.activeStage = params.stage;
          t.stageBaseStatus = priorStatus;
          t.runs.push({
            runNumber,
            kind: "stage",
            stage: params.stage,
            engine: "agy",
            startedAt: now,
            status: "running",
            model,
            modelSource,
            agyModel,
            usage: zeroUsage(),
            toolCallCount: 0,
            toolErrorCount: 0,
          });
        },
        task.projectId,
      );
      const latestRun = updated.runs[updated.runs.length - 1];
      this.store.appendEvent(
        task.taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber,
          stage: params.stage,
          engine: "agy",
          message: `Attached host-managed AGY stage "${params.stage}" (run #${runNumber}, model: ${model}) in ${workdir}`,
        },
        task.projectId,
      );
      if (!latestRun) {
        throw new Error(`Attached AGY stage "${params.stage}" did not persist a run record.`);
      }
      return {
        task: updated,
        run: latestRun,
        workdir,
        agyExecution: buildAgyExecutionContext(updated, latestRun),
      };
    }

    const cliEngine: CliEngine = target.engine;
    const model = target.model ?? this.fallbackAutoModel(cliEngine);
    const nextRunNumber = task.runs.length + 1;
    const stageSessionDir = path.join(
      task.sessionDir,
      `stage-${params.stage}-run-${nextRunNumber}`,
    );
    fs.mkdirSync(stageSessionDir, { recursive: true });

    const proc = this.guardSpawn(
      task,
      () =>
        this.spawnRun(task, {
          kind: "stage",
          stage: params.stage,
          engine: cliEngine,
          prompt: params.prompt,
          model,
          modelSource: target.modelSource,
          thinking: target.thinking,
          maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
          priorStatus,
          stageSessionDir,
          isolateContext: params.isolateContext ?? task.isolateContext,
          keepProjectContext: params.keepProjectContext ?? task.keepProjectContext,
        }),
      { stage: params.stage, engine: cliEngine, priorStatus },
    );

    if (params.wait === false) {
      const latest = this.store.getTask(task.taskId, task.projectId)!;
      const run = latest.runs[nextRunNumber - 1];
      if (!run) {
        throw new Error(`Stage "${params.stage}" run #${nextRunNumber} was not persisted.`);
      }
      return { task: latest, run, workdir };
    }
    const settled = await this.awaitWithTimeout(
      task.taskId,
      proc.completionPromise,
      params.waitTimeoutSeconds ?? 300,
      task.projectId,
    );
    const run = settled.runs[nextRunNumber - 1];
    if (!run) {
      throw new Error(`Stage "${params.stage}" run #${nextRunNumber} was not persisted.`);
    }
    return { task: settled, run, workdir };
  }

  updateTask(params: UpdateTaskParams): UpdateTaskResult {
    const existing = this.assertTaskInProject(params.taskId, params);
    if (this.active.has(this.activeKey(existing.projectId, existing.taskId))) {
      throw new Error(
        `Cannot update task "${params.taskId}" while a CLI worker subprocess is actively running.`,
      );
    }

    const eventMsg = params.eventMessage?.trim();
    const summaryText = params.summary?.trim();
    const finalRespText = params.finalResponse;
    const modelText = params.model?.trim();
    const errorText = params.error?.trim();

    const hasUpdate =
      params.status !== undefined ||
      Boolean(eventMsg) ||
      Boolean(summaryText) ||
      (typeof finalRespText === "string" && finalRespText.trim().length > 0) ||
      Boolean(modelText);
    if (!hasUpdate) {
      throw new Error(
        "pilot_update_task requires at least one of status, eventMessage, summary, finalResponse, or model.",
      );
    }

    if (params.status === "planning") {
      throw new Error(
        'Status "planning" cannot be set manually via pilot_update_task; start planning tasks with pilot_plan.',
      );
    }

    const now = new Date().toISOString();
    const lastRun = existing.runs[existing.runs.length - 1];
    const attachableStages: readonly RunStage[] = [
      "pmqa",
      "security",
      "plan",
      "plan_review",
      "research",
    ];
    const isExplicitAttachableStage =
      params.stage !== undefined &&
      attachableStages.includes(params.stage) &&
      !(
        existing.engine === "agy" &&
        existing.toolProfile === "read_only" &&
        params.stage === "research" &&
        lastRun?.kind !== "stage"
      );
    const isActiveAgyStage =
      lastRun?.kind === "stage" && lastRun.engine === "agy" && lastRun.status === "running";
    const isAttachedStageUpdate = isExplicitAttachableStage || isActiveAgyStage;

    if (existing.status === "planning" && !isAttachedStageUpdate) {
      if (params.status !== undefined) {
        throw new Error(
          `Cannot transition planning task "${params.taskId}" directly to status "${params.status}". Record/review/approve the plan and promote via pilot_dispatch, or pass an attachable stage ('plan' | 'plan_review' | 'research').`,
        );
      }
      const hasRunFields =
        Boolean(summaryText) ||
        (typeof finalRespText === "string" && finalRespText.trim().length > 0) ||
        Boolean(modelText);
      if (eventMsg && !hasRunFields) {
        this.store.appendEvent(
          existing.taskId,
          {
            seq: Date.now(),
            timestamp: now,
            kind: "system",
            runNumber: lastRun?.runNumber,
            stage: lastRun?.stage ?? "plan",
            engine: lastRun?.engine ?? existing.engine,
            message: eventMsg,
          },
          existing.projectId,
        );
        return { task: existing, run: lastRun };
      }
      throw new Error(
        `Cannot apply run updates (summary, finalResponse, or model) to planning task "${params.taskId}" without specifying an attachable stage ('plan' | 'plan_review' | 'research').`,
      );
    }

    // Case 1: Attached host-managed stage run.
    if (isAttachedStageUpdate) {
      if (isActiveAgyStage && params.stage !== undefined && params.stage !== lastRun.stage) {
        throw new Error(
          `Stage "${lastRun.stage ?? "stage"}" is currently running on task "${params.taskId}". Settle or stop it before updating stage "${params.stage}".`,
        );
      }

      const targetStage = (
        params.stage && attachableStages.includes(params.stage)
          ? params.stage
          : (lastRun?.stage ?? "research")
      ) as AttachableStage;

      if (existing.status === "running" && !isActiveAgyStage) {
        throw new Error(
          `Cannot attach or update stage "${targetStage}" while primary run (${existing.activeStage ?? "implement"}) is still running. Settle or stop the running primary task first.`,
        );
      }

      if (params.status === "blocked") {
        throw new Error(
          `Attached read-only stage "${targetStage}" cannot transition to status "blocked".`,
        );
      }

      let targetRunNumber = 0;
      const updated = this.store.updateTask(
        existing.taskId,
        (t) => {
          const currentLast = t.runs[t.runs.length - 1];
          let run: RunRecord;
          if (
            currentLast &&
            currentLast.kind === "stage" &&
            currentLast.engine === "agy" &&
            currentLast.status === "running" &&
            (!params.stage || currentLast.stage === targetStage)
          ) {
            run = currentLast;
          } else {
            run = {
              runNumber: t.runs.length + 1,
              kind: "stage",
              stage: targetStage,
              engine: "agy",
              startedAt: now,
              status: params.status ?? "completed",
              model: modelText || "inherit",
              agyModel: "inherit",
              usage: zeroUsage(),
              toolCallCount: 0,
              toolErrorCount: 0,
            };
            if (run.status !== "running") {
              run.endedAt = now;
            }
            t.runs.push(run);
          }

          targetRunNumber = run.runNumber;
          if (modelText) run.model = modelText;
          if (finalRespText !== undefined) {
            run.finalResponse = finalRespText;
          } else if (summaryText !== undefined) {
            run.finalResponse = summaryText;
          }

          if (params.status === "running") {
            const base =
              t.stageBaseStatus && t.stageBaseStatus !== "running"
                ? t.stageBaseStatus
                : t.status === "running"
                  ? "completed"
                  : t.status;
            t.stageBaseStatus = base;
            t.status = "running";
            t.activeStage = targetStage;
            run.status = "running";
            run.endedAt = undefined;
            run.failureReason = undefined;
          } else if (
            params.status === "completed" ||
            params.status === "failed" ||
            params.status === "stopped"
          ) {
            run.status = params.status;
            run.endedAt = now;
            const restoredStatus =
              t.stageBaseStatus && t.stageBaseStatus !== "running"
                ? t.stageBaseStatus
                : t.status === "running"
                  ? "completed"
                  : t.status;
            t.status = restoredStatus;
            t.activeStage = undefined;
            t.stageBaseStatus = undefined;
            if (params.status === "completed") {
              run.failureReason = undefined;
              if (restoredStatus === "completed") t.lastError = undefined;
            } else {
              const reason = errorText || `Stage "${targetStage}" ${params.status}`;
              run.failureReason = reason;
              t.lastError = `Stage "${targetStage}" run #${run.runNumber} (agy) ${params.status}: ${reason}`;
            }
          }
        },
        existing.projectId,
      );

      const targetRun = updated.runs.find((r) => r.runNumber === targetRunNumber);
      const baseSeq = Date.now();
      let seqOffset = 0;
      if (eventMsg) {
        this.store.appendEvent(
          updated.taskId,
          {
            seq: baseSeq + seqOffset,
            timestamp: now,
            kind: "system",
            runNumber: targetRun?.runNumber,
            stage: targetRun?.stage ?? targetStage,
            engine: "agy",
            message: eventMsg,
          },
          updated.projectId,
        );
        seqOffset += 1;
      }
      if (params.status !== undefined) {
        this.store.appendEvent(
          updated.taskId,
          {
            seq: baseSeq + seqOffset,
            timestamp: now,
            kind: "system",
            runNumber: targetRun?.runNumber,
            stage: targetRun?.stage ?? targetStage,
            engine: "agy",
            isError: params.status === "failed" || params.status === "stopped",
            message: `Stage "${targetStage}" run #${targetRun?.runNumber ?? "?"} (agy) ${params.status}${
              summaryText
                ? `: ${summaryText.slice(0, 240)}`
                : errorText
                  ? `: ${errorText.slice(0, 240)}`
                  : ""
            }`,
          },
          updated.projectId,
        );
      }
      return { task: updated, run: targetRun };
    }

    // Case 2: Primary host-managed AGY task.
    if (existing.engine === "agy") {
      let blockedInfo: BlockedInfo | undefined;
      if (params.status === "blocked") {
        const question = sanitizeWorkerText(params.blocked?.question ?? "", true).trim();
        if (!question) {
          throw new Error(
            'Updating a task to status "blocked" requires a non-empty blocked.question.',
          );
        }
        const reason: BlockedReasonKind = params.blocked?.reason ?? "other";
        const options = (params.blocked?.options ?? [])
          .map((o) => sanitizeWorkerText(o, false).trim())
          .filter((o) => o.length > 0)
          .slice(0, 10)
          .map((o) => o.slice(0, 500));
        const affectedFiles = (params.blocked?.affectedFiles ?? [])
          .map((f) => sanitizeWorkerText(f, false).trim())
          .filter((f) => f.length > 0)
          .slice(0, 50)
          .map((f) => f.slice(0, 512));
        blockedInfo = {
          reason,
          question: question.slice(0, 2000),
          options,
          ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
          detectedAt: now,
        };
      }

      let targetRunNumber = 0;
      const updated = this.store.updateTask(
        existing.taskId,
        (t) => {
          let run: RunRecord | undefined;
          for (let i = t.runs.length - 1; i >= 0; i -= 1) {
            const candidate = t.runs[i];
            if (candidate && candidate.kind !== "stage") {
              run = candidate;
              break;
            }
          }
          if (!run) {
            const initialStage: RunStage =
              params.stage ?? (t.toolProfile === "read_only" ? "research" : "implement");
            run = {
              runNumber: t.runs.length + 1,
              kind: "dispatch",
              stage: initialStage,
              engine: "agy",
              startedAt: now,
              status: params.status ?? t.status,
              model: modelText || t.model || t.agyModel || "inherit",
              modelTier: t.modelTier,
              modelSource: t.modelSource,
              agyModel: t.agyModel ?? "inherit",
              usage: zeroUsage(),
              toolCallCount: 0,
              toolErrorCount: 0,
            };
            t.runs.push(run);
          }

          targetRunNumber = run.runNumber;
          if (modelText) {
            run.model = modelText;
            t.model = modelText;
          }
          if (finalRespText !== undefined) {
            run.finalResponse = finalRespText;
          } else if (summaryText !== undefined) {
            run.finalResponse = summaryText;
          }

          if (params.status !== undefined) {
            run.status = params.status;
            t.status = params.status;
            if (params.status === "running") {
              run.endedAt = undefined;
              run.failureReason = undefined;
              run.blocked = undefined;
              t.blocked = undefined;
              t.lastError = undefined;
              t.activeStage =
                run.stage ?? (t.toolProfile === "read_only" ? "research" : "implement");
            } else if (params.status === "blocked") {
              run.endedAt = now;
              run.failureReason = undefined;
              run.blocked = blockedInfo;
              t.blocked = blockedInfo;
              t.lastError = undefined;
              t.activeStage = undefined;
            } else {
              run.endedAt = now;
              run.blocked = undefined;
              t.blocked = undefined;
              t.activeStage = undefined;
              if (params.status === "completed") {
                run.failureReason = undefined;
                t.lastError = undefined;
              } else {
                const reason =
                  errorText ||
                  (params.status === "stopped" ? "Stopped by user or controller" : "Failed");
                run.failureReason = reason;
                t.lastError = reason;
              }
            }
          } else if (errorText) {
            run.failureReason = errorText;
            t.lastError = errorText;
          }
        },
        existing.projectId,
      );

      const targetRun = updated.runs.find((r) => r.runNumber === targetRunNumber);
      const baseSeq = Date.now();
      let seqOffset = 0;
      if (eventMsg) {
        this.store.appendEvent(
          updated.taskId,
          {
            seq: baseSeq + seqOffset,
            timestamp: now,
            kind: "system",
            runNumber: targetRun?.runNumber,
            stage: targetRun?.stage,
            engine: "agy",
            message: eventMsg,
          },
          updated.projectId,
        );
        seqOffset += 1;
      }
      if (params.status !== undefined) {
        this.store.appendEvent(
          updated.taskId,
          {
            seq: baseSeq + seqOffset,
            timestamp: now,
            kind: "system",
            runNumber: targetRun?.runNumber,
            stage: targetRun?.stage,
            engine: "agy",
            isError: params.status === "failed" || params.status === "stopped",
            message:
              params.status === "blocked" && blockedInfo
                ? `Run #${targetRun?.runNumber ?? 1} (agy) blocked (needs input): ${blockedInfo.question.slice(0, 240)}`
                : `Run #${targetRun?.runNumber ?? 1} (agy) ${params.status}${
                    summaryText
                      ? `: ${summaryText.slice(0, 240)}`
                      : errorText
                        ? `: ${errorText.slice(0, 240)}`
                        : ""
                  }`,
          },
          updated.projectId,
        );
      }
      return { task: updated, run: targetRun };
    }

    // Case 3: CLI-managed task with no active AGY stage and no attachable stage.
    if (params.status !== undefined) {
      throw new Error(
        `Cannot manually override status of CLI-managed task "${params.taskId}" (engine: ${existing.engine}). Pass an attachable stage ('pmqa' | 'security' | 'plan' | 'plan_review' | 'research') for host stage updates, or omit status to append an eventMessage.`,
      );
    }
    if (!eventMsg) {
      throw new Error(
        `Cannot manually mutate run metadata of CLI-managed task "${params.taskId}" (engine: ${existing.engine}). Pass eventMessage to append a timeline note, or specify an attachable stage.`,
      );
    }
    this.store.appendEvent(
      existing.taskId,
      {
        seq: Date.now(),
        timestamp: now,
        kind: "system",
        runNumber: lastRun?.runNumber,
        stage: lastRun?.stage,
        engine: lastRun?.engine ?? existing.engine,
        message: eventMsg,
      },
      existing.projectId,
    );
    return { task: existing, run: lastRun };
  }

  async waitForTasks(
    taskIds: string[],
    timeoutSeconds = 300,
    scope: TaskScope = {},
  ): Promise<{ tasks: TaskRecord[]; timedOut: boolean }> {
    // Ownership is asserted for EVERY task before any waiting happens.
    for (const taskId of taskIds) {
      this.assertTaskInProject(taskId, scope);
    }
    let resolvedProjectId: string | undefined;
    if (typeof scope.cwd === "string" && scope.cwd.trim().length > 0) {
      resolvedProjectId = resolveProject(scope.cwd).projectId;
    } else if (typeof scope.projectId === "string" && scope.projectId.length > 0) {
      resolvedProjectId = scope.projectId;
    }
    const records = taskIds.map((id) => this.store.getTask(id, resolvedProjectId));
    const deadline = Date.now() + timeoutSeconds * 1000;
    const pending = records
      .map((record, index) => {
        const taskId = taskIds[index];
        return record && taskId
          ? this.active.get(this.activeKey(record.projectId, taskId))?.completionPromise
          : undefined;
      })
      .filter((p): p is Promise<TaskRecord> => Boolean(p));

    let timedOut = false;
    if (pending.length > 0) {
      const remaining = Math.max(100, deadline - Date.now());
      const sentinel = Symbol("timeout");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          Promise.allSettled(pending).then(() => "settled" as const),
          new Promise<typeof sentinel>((resolve) => {
            timer = setTimeout(() => resolve(sentinel), remaining);
            timer.unref?.();
          }),
        ]);
        timedOut = res === sentinel;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // Re-read AFTER waiting so settled runs report their final status.
    const tasks = taskIds
      .map((id) => this.store.getTask(id, resolvedProjectId))
      .filter((t): t is TaskRecord => Boolean(t));
    return { tasks, timedOut };
  }

  async stopTask(taskId: string, scope: TaskScope = {}): Promise<TaskRecord> {
    const existing = this.assertTaskInProject(taskId, scope);
    const activeProc = this.active.get(this.activeKey(existing.projectId, taskId));
    if (!activeProc) {
      if (existing.status === "running") {
        const now = new Date().toISOString();
        const lastRun = existing.runs[existing.runs.length - 1];
        if (
          lastRun &&
          lastRun.kind === "stage" &&
          lastRun.engine === "agy" &&
          lastRun.status === "running"
        ) {
          const updated = this.store.updateTask(
            existing.taskId,
            (t) => {
              const run = t.runs[t.runs.length - 1];
              if (run && run.status === "running") {
                run.status = "stopped";
                run.endedAt = now;
                run.failureReason = "Stage run stopped by user";
              }
              const restoredStatus =
                t.stageBaseStatus && t.stageBaseStatus !== "running"
                  ? t.stageBaseStatus
                  : "completed";
              t.status = restoredStatus;
              t.activeStage = undefined;
              t.stageBaseStatus = undefined;
              t.lastError = "Stage run stopped by user";
            },
            existing.projectId,
          );
          this.store.appendEvent(
            existing.taskId,
            {
              seq: Date.now(),
              timestamp: now,
              kind: "system",
              isError: true,
              runNumber: lastRun.runNumber,
              stage: lastRun.stage,
              engine: "agy",
              message: `Stage "${lastRun.stage ?? "stage"}" run #${lastRun.runNumber} (agy) stopped by user`,
            },
            existing.projectId,
          );
          return updated;
        }
        if (existing.engine === "agy") {
          const updated = this.store.updateTask(
            existing.taskId,
            (t) => {
              const run = t.runs[t.runs.length - 1];
              if (run && run.status === "running") {
                run.status = "stopped";
                run.endedAt = now;
                run.failureReason = "Stopped by user";
              }
              t.status = "stopped";
              t.activeStage = undefined;
              t.stageBaseStatus = undefined;
              t.lastError = "Stopped by user";
            },
            existing.projectId,
          );
          this.store.appendEvent(
            existing.taskId,
            {
              seq: Date.now(),
              timestamp: now,
              kind: "system",
              isError: true,
              runNumber: lastRun?.runNumber,
              stage: lastRun?.stage,
              engine: "agy",
              message: `Run #${lastRun?.runNumber ?? 1} (agy) stopped by user`,
            },
            existing.projectId,
          );
          return updated;
        }
      }
      return existing;
    }

    activeProc.manuallyStopped = true;
    activeProc.child.kill("SIGTERM");
    const forceKillTimer = setTimeout(() => {
      if (!activeProc.child.killed) {
        try {
          activeProc.child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }, 5000);
    forceKillTimer.unref?.();

    return activeProc.completionPromise;
  }

  getDiff(taskId: string, includePatch = false, scope: TaskScope = {}): DiffSummary {
    const task = this.assertTaskInProject(taskId, scope);
    return computeDiff(task, { includePatch });
  }

  recordReview(
    taskId: string,
    review: Omit<ReviewRound, "round" | "recordedAt">,
    scope: TaskScope = {},
  ): { task: TaskRecord; circuitBreakerHit: boolean; reviewGate: ReviewGateSummary } {
    const existing = this.assertTaskInProject(taskId, scope);
    if (this.active.has(this.activeKey(existing.projectId, taskId))) {
      throw new Error(
        `Cannot record ${review.role} review while task "${taskId}" has an active running process. Wait for it to finish or stop it first.`,
      );
    }
    if (existing.status === "planning") {
      throw new Error(
        `Cannot record ${review.role} review while task "${taskId}" is still in "planning" status. Complete Plan Review + Approval and promote to implementation via pilot_dispatch first.`,
      );
    }

    const expectedStage: AttachableStage = review.role === "PMQA" ? "pmqa" : "security";
    const latestRun = existing.runs[existing.runs.length - 1];
    const matchingActiveAgyReview =
      existing.status === "running" &&
      latestRun?.kind === "stage" &&
      latestRun.engine === "agy" &&
      latestRun.status === "running" &&
      latestRun.stage === expectedStage;

    if (existing.status === "running" && !matchingActiveAgyReview) {
      throw new Error(
        `Cannot record ${review.role} review while task "${taskId}" is still running (${existing.activeStage ?? "implement"}). Settle or stop the running stage first.`,
      );
    }

    // Pre-review commit gate: a worktree-backed task must be cleanly committed
    // on its own task branch before a PASS/FAIL round, so `reviewedCommit` is
    // guaranteed to name the exact audited snapshot.
    let effectiveReview = review;
    if (existing.worktree && existing.isGitRepo && review.verdict !== "N/A") {
      if (!existing.worktreePath) {
        throw new Error(
          `Cannot record ${review.role} review: task "${taskId}" is worktree-backed but has no worktreePath.`,
        );
      }
      assertWorktreeOnTaskBranch(existing.worktreePath, existing.branch);

      const gitState = inspectTaskGitState(existing);
      if (gitState.dirty) {
        throw new Error(
          `Cannot record ${review.role} review while worktree has uncommitted changes (${gitState.stagedCount} staged, ${gitState.unstagedCount} unstaged, ${gitState.untrackedCount} untracked). Commit changes cleanly on branch "${existing.branch}" via pilot_commit first so reviewedCommit matches the audited snapshot.`,
        );
      }
      if (!gitState.headCommit) {
        throw new Error(
          `Cannot record ${review.role} review: worktree HEAD could not be resolved for task "${taskId}".`,
        );
      }
      // A caller-supplied reviewedCommit must name the commit actually audited.
      if (review.reviewedCommit && review.reviewedCommit !== gitState.headCommit) {
        throw new Error(
          `Cannot record ${review.role} review: reviewedCommit "${review.reviewedCommit}" does not match current worktree HEAD "${gitState.headCommit}".`,
        );
      }
      // Always bind the round to the audited HEAD so freshness checks cannot be
      // satisfied by a stale or caller-chosen commit.
      effectiveReview = { ...review, reviewedCommit: gitState.headCommit };
    }

    const effective = loadEffectiveConfig(this.store.dataDir, existing.repoRoot);
    // The diff whitelist is the user/diff override for Stage 2: a security-
    // sensitive diff both triggers the gate and forbids a Security N/A.
    const whitelist = computeDiff(existing).reviewWhitelist;
    validateReviewRecord(existing, effective.config, effectiveReview, whitelist);

    const usedRunNumbers = new Set(
      existing.reviews
        .filter((r) => r.role === effectiveReview.role && r.runNumber !== undefined)
        .map((r) => r.runNumber as number),
    );
    const linkedRunNumber = this.resolveLinkedRunNumber(existing, {
      explicitRunNumber: effectiveReview.runNumber,
      matchingActiveAgyRun: matchingActiveAgyReview,
      latestRun,
      expectedStage,
      usedRunNumbers,
      targetLabel: `${effectiveReview.role} review round`,
    });
    if (linkedRunNumber !== undefined) {
      effectiveReview = { ...effectiveReview, runNumber: linkedRunNumber };
    }

    const now = new Date().toISOString();
    const updated = this.store.updateTask(
      taskId,
      (task) => {
        if (matchingActiveAgyReview) {
          const run = task.runs[task.runs.length - 1];
          if (run && run.status === "running") {
            run.status = "completed";
            run.endedAt = now;
            if (effectiveReview.reviewerModel?.trim()) {
              run.model = effectiveReview.reviewerModel.trim();
            }
            if (!run.finalResponse) {
              run.finalResponse = effectiveReview.summary;
            }
          }
          const restoredStatus =
            task.stageBaseStatus && task.stageBaseStatus !== "running"
              ? task.stageBaseStatus
              : "completed";
          task.status = restoredStatus;
          task.activeStage = undefined;
          task.stageBaseStatus = undefined;
          if (restoredStatus === "completed") {
            task.lastError = undefined;
          }
        }
        // Round numbers are per role (1..n within PMQA or Security), not global.
        const nextRound = task.reviews.filter((r) => r.role === effectiveReview.role).length + 1;
        task.reviews.push({
          ...effectiveReview,
          round: nextRound,
          recordedAt: now,
        });
      },
      existing.projectId,
    );

    if (matchingActiveAgyReview && latestRun) {
      this.store.appendEvent(
        taskId,
        {
          seq: Date.now(),
          timestamp: now,
          kind: "system",
          runNumber: latestRun.runNumber,
          stage: expectedStage,
          engine: "agy",
          message: `Stage "${expectedStage}" run #${latestRun.runNumber} (agy) completed via ${review.role} review (${review.verdict})`,
        },
        existing.projectId,
      );
    }

    const reviewGate = evaluateReviewGate(updated, effective.config, whitelist);
    return { task: updated, circuitBreakerHit: reviewGate.circuitBreakerHit, reviewGate };
  }

  /** Evaluate the two-key (PMQA + Security) review gate for a persisted task. */
  getReviewGate(task: TaskRecord, whitelist?: ReviewWhitelistResult): ReviewGateSummary {
    const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
    return evaluateReviewGate(task, effective.config, whitelist);
  }

  /** Inspect a task's Git lifecycle state by id. */
  getGitState(taskId: string, scope: TaskScope = {}): TaskGitState {
    const task = this.assertTaskInProject(taskId, scope);
    return inspectTaskGitState(task);
  }

  /** Inspect a task's Git lifecycle state from an already-loaded record. */
  getGitStateForTask(task: TaskRecord): TaskGitState {
    return inspectTaskGitState(task);
  }

  /** Pre-review commit gate: commit clean worktree changes on the task branch. */
  commitTask(
    taskId: string,
    params: { message: string; paths?: string[] },
    scope: TaskScope = {},
  ): { task: TaskRecord; commitSha: string; branch?: string; gitState: TaskGitState; diff: DiffSummary } {
    const task = this.assertTaskInProject(taskId, scope);
    if (this.active.has(this.activeKey(task.projectId, taskId)) || task.status === "running") {
      throw new Error(`Cannot commit while task "${taskId}" is still running. Stop it first.`);
    }
    if (!task.isGitRepo || !task.worktree || !task.worktreePath) {
      throw new Error(
        `Task "${taskId}" is not a worktree-backed Git task; pilot_commit requires worktree isolation.`,
      );
    }
    // Never commit onto a detached HEAD or a branch other than the task branch.
    assertWorktreeOnTaskBranch(task.worktreePath, task.branch);

    const diff = computeDiff(task);
    if (diff.forbiddenViolations.length > 0) {
      throw new Error(
        `Refusing to commit: forbidden files modified: ${diff.forbiddenViolations.join(", ")}.`,
      );
    }

    const { commitSha, summary } = commitWorktreeChanges(
      task.worktreePath,
      params.message,
      params.paths,
    );
    this.store.appendEvent(taskId, {
      seq: Date.now(),
      timestamp: new Date().toISOString(),
      kind: "system",
      message: `Committed ${commitSha.slice(0, 8)} on ${task.branch}: ${summary}`,
    }, task.projectId);

    const updated = this.store.getTask(taskId, task.projectId)!;
    const gitState = inspectTaskGitState(updated);
    return { task: updated, commitSha, branch: task.branch, gitState, diff };
  }

  /** Review-gated integration of a worktree branch (local merge or opt-in PR). */
  mergeTask(
    taskId: string,
    params: MergeTaskParams = {},
    scope: TaskScope = {},
  ): {
    task: TaskRecord;
    mode: "merge" | "pr";
    mergeCommit?: string;
    targetBranch?: string;
    strategy?: MergeStrategy;
    prUrl?: string;
    pushedRemote?: string;
    pushedBranch?: string;
    removedWorktree: boolean;
    deletedBranch: boolean;
    gitState: TaskGitState;
    reviewGate: ReviewGateSummary;
  } {
    const task = this.assertTaskInProject(taskId, scope);
    if (this.active.has(this.activeKey(task.projectId, taskId)) || task.status === "running") {
      throw new Error(`Cannot merge while task "${taskId}" is still running. Stop it first.`);
    }
    if (!task.isGitRepo || !task.worktree || !task.repoRoot || !task.worktreePath || !task.branch) {
      throw new Error(`Task "${taskId}" is not a mergeable worktree-backed Git task.`);
    }
    if (task.mergedAt) {
      throw new Error(`Task "${taskId}" is already merged.`);
    }
    if (params.createPr === true && params.push !== true) {
      throw new Error(
        "createPr=true requires push=true so the task branch is explicitly pushed before opening a PR.",
      );
    }
    if (params.targetBranch !== undefined) {
      assertSafeGitRefName(params.targetBranch, "Target branch", task.repoRoot);
    }
    if (params.prBase !== undefined) {
      assertSafeGitRefName(params.prBase, "PR base branch", task.repoRoot);
    }

    const gitState = inspectTaskGitState(task);
    if (gitState.dirty) {
      throw new Error(
        `Cannot merge task "${taskId}" while its worktree has uncommitted changes (${gitState.stagedCount} staged, ${gitState.unstagedCount} unstaged, ${gitState.untrackedCount} untracked). Commit cleanly via pilot_commit first.`,
      );
    }
    if (gitState.aheadCount === 0) {
      throw new Error(
        `Task branch "${task.branch}" has no commits ahead of baseCommit; nothing to merge.`,
      );
    }
    // The commit we are about to integrate must belong to the task branch.
    assertWorktreeOnTaskBranch(task.worktreePath, task.branch);
    const headCommit = gitState.headCommit;
    if (!headCommit) {
      throw new Error(
        `Cannot merge task "${taskId}": worktree HEAD could not be resolved.`,
      );
    }

    const repoBranch = inspectRepo(task.repoRoot).branch;
    const targetBranch =
      params.targetBranch ??
      task.baseBranch ??
      (repoBranch && repoBranch !== "HEAD" ? repoBranch : undefined);
    const diffTargetBranch =
      params.createPr === true ? (params.prBase ?? targetBranch) : targetBranch;
    const diff = computeDiff(task, { targetBranch: diffTargetBranch });
    if (diff.forbiddenViolations.length > 0) {
      throw new Error(
        `Refusing to merge: forbidden files modified: ${diff.forbiddenViolations.join(", ")}.`,
      );
    }

    const reviewGate = this.getReviewGate(task, diff.reviewWhitelist);
    if (!reviewGate.closed) {
      throw new Error(
        `Cannot integrate task "${taskId}" while review gate is open: ${reviewGate.nextAction}.`,
      );
    }

    // Reviewed-commit freshness: every passed required review must cover HEAD.
    const requiredPassed = [reviewGate.pmqa, reviewGate.security].filter(
      (role) => role.requiredForCompletion && role.status === "passed",
    );
    const staleReviewError = (): Error =>
      new Error(
        `Worktree HEAD (${headCommit.slice(0, 8)}) has commits newer than the latest passed review. Run an incremental re-review before merging.`,
      );

    for (const role of requiredPassed) {
      if (!role.reviewedCommit) {
        throw new Error(
          `Cannot merge task "${taskId}": ${role.role} is required and passed but has no reviewedCommit recorded. Run a fresh ${role.role} review on the current HEAD first.`,
        );
      }
      if (!isAncestorCommit(task.worktreePath, role.reviewedCommit, headCommit)) {
        throw staleReviewError();
      }
    }

    // The most recently recorded required+passed review must be exactly HEAD.
    let latestRole: (typeof requiredPassed)[number] | undefined;
    let latestIdx = -1;
    for (const role of requiredPassed) {
      const idx = latestIndexFor(task, role.role);
      if (idx > latestIdx) {
        latestIdx = idx;
        latestRole = role;
      }
    }
    if (latestRole && latestRole.reviewedCommit !== headCommit) {
      throw staleReviewError();
    }

    // Triggered Security is a hard second key: a PMQA pass on a newer commit
    // must never smuggle an un-reviewed Security surface past the gate.
    if (
      reviewGate.securityTriggered &&
      reviewGate.security.requiredForCompletion &&
      reviewGate.security.status === "passed" &&
      reviewGate.security.reviewedCommit !== headCommit
    ) {
      throw new Error(
        `Worktree HEAD (${headCommit.slice(0, 8)}) has commits newer than the latest Security review. Run an incremental Security re-review before merging.`,
      );
    }

    const now = new Date().toISOString();
    let removedWorktree = false;
    let deletedBranch = false;

    if (params.createPr === true) {
      const remote = params.remote ?? "origin";
      const prBase = diffTargetBranch;
      if (!prBase || prBase === "HEAD") {
        throw new Error("Cannot determine a valid PR base branch for createPr.");
      }

      pushBranch(task.repoRoot, remote, task.branch, true);

      const prTitle = params.prTitle?.trim() || task.title;
      const prBody =
        params.prBody?.trim() ||
        [
          "## Summary",
          task.title,
          "",
          "## Branch",
          `\`${task.branch}\` (base: \`${prBase}\`)`,
          "",
          "## Changes",
          `${diff.files.length} file(s) changed`,
          "",
          "## Review",
          `PMQA: ${reviewGate.pmqa.status}${reviewGate.pmqa.reviewedCommit ? ` (${reviewGate.pmqa.reviewedCommit.slice(0, 8)})` : ""}`,
          `Security: ${reviewGate.security.status}${reviewGate.security.reviewedCommit ? ` (${reviewGate.security.reviewedCommit.slice(0, 8)})` : ""}`,
        ].join("\n");

      const prUrl = createGitHubPr(task.repoRoot, {
        base: prBase,
        head: task.branch,
        title: prTitle,
        body: prBody,
        draft: params.prDraft,
      });

      this.store.updateTask(
        taskId,
        (t) => {
          t.pushedAt = now;
          t.pushedRemote = remote;
          t.pushedBranch = task.branch;
          t.prUrl = prUrl;
        },
        task.projectId,
      );
      this.store.appendEvent(taskId, {
        seq: Date.now(),
        timestamp: now,
        kind: "system",
        message: `Pushed ${task.branch} to ${remote} and opened PR: ${prUrl}`,
      }, task.projectId);

      if (params.cleanup === true) {
        const res = cleanupWorktree(task.repoRoot, task.worktreePath, task.branch, {
          deleteBranch: false,
          force: false,
        });
        removedWorktree = res.removedWorktree;
        deletedBranch = res.deletedBranch;
        this.store.updateTask(
          taskId,
          (t) => {
            t.cleanedUpAt = new Date().toISOString();
          },
          task.projectId,
        );
      }

      const updated = this.store.getTask(taskId, task.projectId)!;
      return {
        task: updated,
        mode: "pr",
        prUrl,
        pushedRemote: remote,
        pushedBranch: task.branch,
        removedWorktree,
        deletedBranch,
        gitState: inspectTaskGitState(updated),
        reviewGate,
      };
    }

    // Local merge (default).
    const strategy = params.strategy ?? "merge";
    const commitMessage =
      params.commitMessage?.trim() ||
      (strategy === "squash"
        ? `${task.taskKind}: ${task.title} (${task.taskId})`
        : `Merge ${task.branch}: ${task.title}`);

    const mergeResult = mergeWorktreeBranch(task.repoRoot, task.branch, {
      targetBranch,
      strategy,
      commitMessage,
    });

    this.store.updateTask(
      taskId,
      (t) => {
        t.mergedAt = now;
        t.mergeCommit = mergeResult.mergeCommit;
        if (diff.baseCommit) {
          t.mergeBaseCommit = diff.baseCommit;
        }
        t.mergeStrategy = mergeResult.strategy;
        t.mergedIntoBranch = mergeResult.targetBranch;
      },
      task.projectId,
    );
    this.store.appendEvent(taskId, {
      seq: Date.now(),
      timestamp: now,
      kind: "system",
      message: `Merged ${task.branch} into ${mergeResult.targetBranch} (${mergeResult.strategy}) as ${mergeResult.mergeCommit.slice(0, 8)}`,
    }, task.projectId);

    let pushedRemote: string | undefined;
    let pushedBranch: string | undefined;
    if (params.push === true) {
      const remote = params.remote ?? "origin";
      pushBranch(task.repoRoot, remote, mergeResult.targetBranch, false);
      this.store.updateTask(
        taskId,
        (t) => {
          t.pushedAt = now;
          t.pushedRemote = remote;
          t.pushedBranch = mergeResult.targetBranch;
        },
        task.projectId,
      );
      this.store.appendEvent(taskId, {
        seq: Date.now(),
        timestamp: now,
        kind: "system",
        message: `Pushed ${mergeResult.targetBranch} to ${remote}`,
      }, task.projectId);
      pushedRemote = remote;
      pushedBranch = mergeResult.targetBranch;
    }

    if (params.cleanup !== false) {
      const res = cleanupWorktree(task.repoRoot, task.worktreePath, task.branch, {
        deleteBranch: true,
        force: false,
        forceDeleteBranch: strategy === "squash",
      });
      removedWorktree = res.removedWorktree;
      deletedBranch = res.deletedBranch;
      this.store.updateTask(
        taskId,
        (t) => {
          t.cleanedUpAt = new Date().toISOString();
        },
        task.projectId,
      );
    }

    const updated = this.store.getTask(taskId, task.projectId)!;
    return {
      task: updated,
      mode: "merge",
      mergeCommit: mergeResult.mergeCommit,
      targetBranch: mergeResult.targetBranch,
      strategy: mergeResult.strategy,
      pushedRemote,
      pushedBranch,
      removedWorktree,
      deletedBranch,
      gitState: inspectTaskGitState(updated),
      reviewGate,
    };
  }

  cleanupTask(
    taskId: string,
    options: { deleteBranch?: boolean; force?: boolean } = {},
    scope: TaskScope = {},
  ): { task: TaskRecord; removedWorktree: boolean; deletedBranch: boolean } {
    const task = this.assertTaskInProject(taskId, scope);
    if (this.active.has(this.activeKey(task.projectId, taskId)) || task.status === "running") {
      throw new Error(`Cannot clean up running task "${taskId}". Stop it first.`);
    }

    if (!options.force && task.status === "completed" && task.reviews.length > 0) {
      // Fail closed: computeDiff() throws if the diff cannot be inspected, and
      // a security-sensitive diff must keep the gate open even after a stale
      // `Security: N/A` was recorded.
      const whitelist = computeDiff(task).reviewWhitelist;
      const reviewGate = this.getReviewGate(task, whitelist);
      if (!reviewGate.closed) {
        throw new Error(
          `Cannot clean up task "${taskId}" while review gate is open: ${reviewGate.nextAction}. Close the required review gate(s) (${reviewGate.requiredRoles.join(" + ")}) or pass force=true.`,
        );
      }
    }

    let removedWorktree = false;
    let deletedBranch = false;
    if (task.worktree && task.repoRoot && task.worktreePath) {
      const res = cleanupWorktree(task.repoRoot, task.worktreePath, task.branch, options);
      removedWorktree = res.removedWorktree;
      deletedBranch = res.deletedBranch;
    }

    const updated = this.store.updateTask(
      taskId,
      (t) => {
        t.cleanedUpAt = new Date().toISOString();
      },
      task.projectId,
    );
    return { task: updated, removedWorktree, deletedBranch };
  }

  /** Soft-archives (or unarchives) a task; running tasks are refused. */
  archiveTask(taskId: string, archived: boolean, scope: TaskScope = {}): TaskRecord {
    const task = this.assertTaskInProject(taskId, scope);
    if (task.status === "running") {
      throw new Error(`Cannot archive a running task. Stop it first.`);
    }
    return this.store.archiveTask(task.taskId, archived, task.projectId);
  }

  /**
   * Bulk-archives every settled completed task in scope (the named project, or
   * all projects when the scope names neither cwd nor projectId). Already
   * archived tasks are skipped.
   */
  archiveCompletedTasks(
    scope: TaskScope = {},
  ): { archivedTaskIds: string[]; archivedCount: number } {
    let tasks: TaskRecord[];
    if (typeof scope.cwd === "string" && scope.cwd.trim().length > 0) {
      tasks = this.store.listTasks(resolveProject(scope.cwd).projectId);
    } else if (typeof scope.projectId === "string" && scope.projectId.length > 0) {
      assertSafeProjectId(scope.projectId);
      tasks = this.store.listTasks(scope.projectId);
    } else {
      tasks = this.store.listTasks();
    }
    const archivedTaskIds: string[] = [];
    for (const task of tasks) {
      if (task.archivedAt) continue;
      if (!isTaskSettled(task, this.getReviewGate(task))) continue;
      this.store.archiveTask(task.taskId, true, task.projectId);
      archivedTaskIds.push(task.taskId);
    }
    return { archivedTaskIds, archivedCount: archivedTaskIds.length };
  }

  /**
   * Permanently deletes a task directory behind three fail-closed guards:
   * explicit `confirmDelete: true`, no running process, and no uncleaned
   * worktree.
   */
  deleteTask(
    taskId: string,
    options: { confirmDelete?: boolean },
    scope: TaskScope = {},
  ): { deleted: boolean; taskId: string; projectId: string } {
    const task = this.assertTaskInProject(taskId, scope);
    if (options.confirmDelete !== true) {
      throw new Error(
        "Permanent deletion requires explicit confirmation (confirmDelete: true). Archive the task instead if you want to keep its audit history.",
      );
    }
    if (task.status === "running" || this.active.has(this.activeKey(task.projectId, task.taskId))) {
      throw new Error("Cannot delete a running task. Stop it first.");
    }
    if (task.worktree && !task.cleanedUpAt) {
      throw new Error(
        "Cannot delete a task with an active worktree. Merge or cleanup its worktree first.",
      );
    }
    const deleted = this.store.deleteTask(task.taskId, task.projectId);
    return { deleted, taskId: task.taskId, projectId: task.projectId };
  }

  private async awaitWithTimeout(
    taskId: string,
    completionPromise: Promise<TaskRecord>,
    waitTimeoutSeconds: number,
    projectId?: string,
  ): Promise<TaskRecord> {
    if (waitTimeoutSeconds <= 0) {
      return this.store.getTask(taskId, projectId)!;
    }
    const sentinel = Symbol("wait-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        completionPromise,
        new Promise<typeof sentinel>((resolve) => {
          timer = setTimeout(() => resolve(sentinel), waitTimeoutSeconds * 1000);
          timer.unref?.();
        }),
      ]);
      if (outcome === sentinel) {
        return this.store.getTask(taskId, projectId)!;
      }
      return outcome;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private guardSpawn(
    task: TaskRecord,
    spawnFn: () => ActiveProcess,
    stageMeta?: { stage: AttachableStage; engine: CliEngine; priorStatus: TaskStatus },
  ): ActiveProcess {
    try {
      return spawnFn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.updateTask(
        task.taskId,
        (t) => {
          if (stageMeta) {
            const restoredStatus =
              t.stageBaseStatus && t.stageBaseStatus !== "running"
                ? t.stageBaseStatus
                : stageMeta.priorStatus;
            t.status = restoredStatus;
            t.activeStage = undefined;
            t.stageBaseStatus = undefined;
            t.lastError = `Stage "${stageMeta.stage}" (${stageMeta.engine}) failed: ${message}`;
          } else {
            t.status = "failed";
            t.activeStage = undefined;
            t.stageBaseStatus = undefined;
            t.lastError = message;
            t.blocked = undefined;
          }
          const run = t.runs[t.runs.length - 1];
          if (run && run.status === "running") {
            run.status = "failed";
            run.endedAt = new Date().toISOString();
            run.failureReason = message;
          }
        },
        task.projectId,
      );
      throw err;
    }
  }

  private spawnRun(
    task: TaskRecord,
    opts: {
      kind: "dispatch" | "resume" | "stage";
      stage: RunStage;
      engine: CliEngine;
      prompt: string;
      model: string;
      modelTier?: ModelTier;
      modelSource?: string;
      thinking?: ThinkingLevel;
      maxRuntimeSeconds: number;
      priorStatus?: TaskStatus;
      stageSessionDir?: string;
      isolateContext?: boolean;
      keepProjectContext?: boolean;
    },
  ): ActiveProcess {
    const workdir = task.worktreePath ?? task.cwd;
    const engine: CliEngine = opts.engine;
    const adapter = getCliAdapter(engine);
    const isStageRun = opts.kind === "stage";
    const effectiveToolProfile: ToolProfile = isStageRun ? "read_only" : task.toolProfile;
    const effectiveTools = isStageRun ? PROFILE_TOOLS.read_only : task.tools;
    const effectiveSessionDir = isStageRun
      ? (opts.stageSessionDir ?? task.sessionDir)
      : task.sessionDir;
    const effectiveIsolate = opts.isolateContext ?? task.isolateContext;
    const effectiveKeepProject = opts.keepProjectContext ?? task.keepProjectContext;

    const spec =
      opts.kind === "resume"
        ? adapter.buildResumeCommand({
            prompt: opts.prompt,
            workdir,
            tools: effectiveTools,
            toolProfile: effectiveToolProfile,
            sessionId: task.sessionId,
            sessionFile: task.sessionFile,
            sessionDir: effectiveSessionDir,
            model: opts.model,
            thinking: opts.thinking,
            isolateContext: effectiveIsolate,
            keepProjectContext: effectiveKeepProject,
          })
        : adapter.buildDispatchCommand({
            prompt: opts.prompt,
            workdir,
            tools: effectiveTools,
            toolProfile: effectiveToolProfile,
            model: opts.model,
            thinking: opts.thinking,
            sessionDir: effectiveSessionDir,
            isolateContext: effectiveIsolate,
            keepProjectContext: effectiveKeepProject,
          });

    const runNumber = task.runs.length + 1;
    const startedAt = new Date().toISOString();
    const priorStatus: TaskStatus = opts.priorStatus ?? task.status;

    this.store.updateTask(
      task.taskId,
      (t) => {
        t.status = "running";
        t.activeStage = opts.stage;
        if (isStageRun) {
          t.stageBaseStatus = priorStatus;
        } else {
          t.stageBaseStatus = undefined;
          t.lastError = undefined;
          t.blocked = undefined;
        }
        t.runs.push({
          runNumber,
          kind: opts.kind,
          stage: opts.stage,
          engine,
          startedAt,
          status: "running",
          model: opts.model,
          modelTier: opts.modelTier,
          modelSource: opts.modelSource,
          thinking: opts.thinking,
          usage: zeroUsage(),
          toolCallCount: 0,
          toolErrorCount: 0,
        });
      },
      task.projectId,
    );

    const child = spawn(spec.binary, spec.argv, {
      cwd: workdir,
      env: spec.env ?? { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const activeState: ActiveProcess = {
      child,
      manuallyStopped: false,
      timedOut: false,
      completionPromise: Promise.resolve(task),
    };

    const parser = adapter.createParser();
    const stderrStream = fs.createWriteStream(this.store.stderrPath(task.taskId, task.projectId), { flags: "a" });
    child.stderr.pipe(stderrStream);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const entry = parser.feedLine(line);
      if (entry) {
        this.store.appendEvent(
          task.taskId,
          { ...entry, runNumber, stage: opts.stage, engine },
          task.projectId,
        );
      }
    });

    const runtimeTimer = setTimeout(() => {
      activeState.timedOut = true;
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (!child.killed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }, 5000);
      killTimer.unref?.();
    }, opts.maxRuntimeSeconds * 1000);
    runtimeTimer.unref?.();

    activeState.completionPromise = new Promise<TaskRecord>((resolve) => {
      let settled = false;
      const finalize = (exitCode: number | null, signal: string | null, spawnError?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(runtimeTimer);
        rl.close();
        stderrStream.end();
        this.active.delete(this.activeKey(task.projectId, task.taskId));

        const summary = parser.getSummary();
        const outcome = spawnError
          ? { status: "failed" as const, reason: spawnError.message }
          : adapter.evaluateOutcome({
              exitCode,
              signal,
              manuallyStopped: activeState.manuallyStopped,
              timedOut: activeState.timedOut,
              summary,
            });

        const endedAt = new Date().toISOString();
        const sessionFile =
          engine === "pi"
            ? this.store.findSessionFile(effectiveSessionDir, summary.sessionId)
            : undefined;

        if (isStageRun) {
          const updated = this.store.updateTask(
            task.taskId,
            (t) => {
              const restoredStatus =
                t.stageBaseStatus && t.stageBaseStatus !== "running"
                  ? t.stageBaseStatus
                  : priorStatus;
              t.status = restoredStatus;
              t.activeStage = undefined;
              t.stageBaseStatus = undefined;

              if (outcome.status === "completed") {
                if (restoredStatus === "completed" || restoredStatus === "planning") {
                  t.lastError = undefined;
                }
              } else {
                t.lastError = `Stage "${opts.stage}" run #${runNumber} (${engine}) ${outcome.status}: ${outcome.reason ?? "unknown"}`;
              }

              const run: RunRecord | undefined =
                t.runs.find((r) => r.runNumber === runNumber) ?? t.runs[t.runs.length - 1];
              if (run) {
                run.endedAt = endedAt;
                run.status = outcome.status;
                run.exitCode = exitCode;
                run.signal = signal;
                run.stopReason = summary.lastStopReason;
                run.settledAborted = summary.settledAborted;
                run.failureReason = outcome.reason;
                run.sessionId = summary.sessionId;
                run.sessionFile = sessionFile;
                run.finalResponse = summary.finalResponse;
                run.usage = summary.usage;
                run.toolCallCount = summary.toolCallCount;
                run.toolErrorCount = summary.toolErrorCount;
              }
            },
            task.projectId,
          );

          this.store.appendEvent(
            task.taskId,
            {
              seq: Date.now(),
              timestamp: endedAt,
              kind: "system",
              runNumber,
              stage: opts.stage,
              engine,
              isError: outcome.status !== "completed",
              message:
                outcome.status === "completed"
                  ? `Stage "${opts.stage}" run #${runNumber} (${engine}) completed (${summary.toolCallCount} tool calls)`
                  : `Stage "${opts.stage}" run #${runNumber} (${engine}) ${outcome.status}: ${outcome.reason ?? "unknown"}`,
            },
            task.projectId,
          );

          resolve(updated);
          return;
        }

        // Only a genuinely completed primary run may escalate: a failed/stopped
        // run has no trustworthy final answer to parse.
        const blockedInfo =
          !spawnError && outcome.status === "completed"
            ? parseBlockedResponse(summary.finalResponse, endedAt)
            : null;
        const finalStatus = blockedInfo ? "blocked" : outcome.status;

        const updated = this.store.updateTask(
          task.taskId,
          (t) => {
            t.status = finalStatus;
            t.activeStage = undefined;
            t.stageBaseStatus = undefined;
            t.lastError = blockedInfo ? undefined : outcome.reason;
            t.blocked = blockedInfo ?? undefined;
            if (summary.sessionId) t.sessionId = summary.sessionId;
            if (sessionFile) t.sessionFile = sessionFile;

            const run: RunRecord | undefined =
              t.runs.find((r) => r.runNumber === runNumber) ?? t.runs[t.runs.length - 1];
            if (run) {
              run.endedAt = endedAt;
              run.status = finalStatus;
              run.blocked = blockedInfo ?? undefined;
              run.exitCode = exitCode;
              run.signal = signal;
              run.stopReason = summary.lastStopReason;
              run.settledAborted = summary.settledAborted;
              run.failureReason = blockedInfo ? undefined : outcome.reason;
              run.sessionId = summary.sessionId ?? t.sessionId;
              run.sessionFile = sessionFile ?? t.sessionFile;
              run.finalResponse = summary.finalResponse;
              run.usage = summary.usage;
              run.toolCallCount = summary.toolCallCount;
              run.toolErrorCount = summary.toolErrorCount;
            }
          },
          task.projectId,
        );

        this.store.appendEvent(
          task.taskId,
          {
            seq: Date.now(),
            timestamp: endedAt,
            kind: "system",
            runNumber,
            stage: opts.stage,
            engine,
            isError: blockedInfo ? false : outcome.status !== "completed",
            message: blockedInfo
              ? `Run #${runNumber} (${engine}) blocked (needs input): ${blockedInfo.question.slice(0, 240)}`
              : outcome.status === "completed"
                ? `Run #${runNumber} (${engine}) completed (${summary.toolCallCount} tool calls)`
                : `Run #${runNumber} (${engine}) ${outcome.status}: ${outcome.reason ?? "unknown"}`,
          },
          task.projectId,
        );

        resolve(updated);
      };

      child.on("error", (err) => finalize(null, null, err));
      child.on("close", (code, signal) => finalize(code, signal));
    });

    this.active.set(this.activeKey(task.projectId, task.taskId), activeState);
    return activeState;
  }

  /**
   * Strict project-ownership guard for compare records: resolves `scope.cwd`
   * or `scope.projectId` and rejects cross-project compares without leaking
   * the owning project's name or path.
   */
  assertCompareInProject(compareId: string, scope: TaskScope = {}): CompareRecord {
    assertSafeCompareId(compareId);
    if (typeof scope.cwd === "string" && scope.cwd.trim().length > 0) {
      const project = resolveProject(scope.cwd);
      const compare = this.store.getCompare(compareId, project.projectId);
      if (compare) return compare;
      if (this.store.getCompare(compareId)) {
        throw new Error(
          `Compare "${compareId}" does not belong to project "${project.projectName}" (${project.projectRoot}).`,
        );
      }
      throw new Error(`Compare not found: ${compareId}`);
    }
    if (typeof scope.projectId === "string" && scope.projectId.length > 0) {
      assertSafeProjectId(scope.projectId);
      const compare = this.store.getCompare(compareId, scope.projectId);
      if (compare) return compare;
      if (this.store.getCompare(compareId)) {
        const meta = this.store.getProject(scope.projectId);
        throw new Error(
          `Compare "${compareId}" does not belong to project "${
            meta?.projectName ?? scope.projectId
          }" (${meta?.projectRoot ?? "unknown project root"}).`,
        );
      }
      throw new Error(`Compare not found: ${compareId}`);
    }
    const compare = this.store.getCompare(compareId);
    if (!compare) throw new Error(`Compare not found: ${compareId}`);
    return compare;
  }

  private buildCandidateSummary(
    compare: CompareRecord,
    taskId: string,
    includePatches: boolean,
  ): CompareCandidateSummary {
    const task = this.store.getTaskInProject(compare.projectId, taskId);
    if (!task) {
      return {
        taskId,
        role: compare.winnerTaskId === taskId ? "winner" : compare.winnerTaskId ? "loser" : "candidate",
        engine: "pi",
        model: "",
        status: "failed",
        workdir: compare.cwd,
        worktree: true,
        runCount: 0,
        toolCallCount: 0,
        toolErrorCount: 0,
        usage: null,
        changedFiles: 0,
        addedLines: 0,
        deletedLines: 0,
        forbiddenViolations: [],
        files: [],
        lastError: `Candidate task "${taskId}" not found in project store.`,
        updatedAt: compare.updatedAt,
        ...(compare.loserSummaries?.[taskId]
          ? { loserSummary: compare.loserSummaries[taskId] }
          : {}),
      };
    }

    let diff: DiffSummary | null;
    try {
      diff = computeDiff(task, { includePatch: includePatches });
    } catch {
      diff = null;
    }

    const files = diff?.files ?? [];
    const addedLines = files.reduce((sum, f) => sum + (f.binary ? 0 : f.added), 0);
    const deletedLines = files.reduce((sum, f) => sum + (f.binary ? 0 : f.deleted), 0);
    const lastRun = task.runs[task.runs.length - 1];
    const toolCallCount = task.runs.reduce((sum, r) => sum + (r.toolCallCount ?? 0), 0);
    const toolErrorCount = task.runs.reduce((sum, r) => sum + (r.toolErrorCount ?? 0), 0);
    const usage: UsageSummary | null =
      task.runs.length === 0
        ? null
        : task.runs.reduce<UsageSummary>(
            (acc, r) => ({
              input: acc.input + (r.usage?.input ?? 0),
              output: acc.output + (r.usage?.output ?? 0),
              cacheRead: acc.cacheRead + (r.usage?.cacheRead ?? 0),
              cacheWrite: acc.cacheWrite + (r.usage?.cacheWrite ?? 0),
              totalTokens: acc.totalTokens + (r.usage?.totalTokens ?? 0),
              costTotal: acc.costTotal + (r.usage?.costTotal ?? 0),
            }),
            zeroUsage(),
          );
    const role =
      task.compareRole ??
      (compare.winnerTaskId === task.taskId
        ? "winner"
        : compare.winnerTaskId
          ? "loser"
          : "candidate");

    return {
      taskId: task.taskId,
      role,
      engine: task.engine,
      model: task.model,
      ...(task.modelTier ? { modelTier: task.modelTier } : {}),
      ...(task.agyModel ? { agyModel: task.agyModel } : {}),
      ...(task.thinking ? { thinking: task.thinking } : {}),
      status: task.status,
      ...(task.branch ? { branch: task.branch } : {}),
      workdir: task.worktreePath ?? task.cwd,
      worktree: task.worktree,
      ...(task.cleanedUpAt ? { cleanedUpAt: task.cleanedUpAt } : {}),
      ...(task.archivedAt ? { archivedAt: task.archivedAt } : {}),
      ...(task.mergedAt ? { mergedAt: task.mergedAt } : {}),
      runCount: task.runs.length,
      toolCallCount,
      toolErrorCount,
      usage,
      changedFiles: files.length,
      addedLines,
      deletedLines,
      forbiddenViolations: diff?.forbiddenViolations ?? [],
      files,
      ...(includePatches && diff?.patch !== undefined ? { patch: diff.patch } : {}),
      ...(includePatches && diff?.patchTruncated !== undefined
        ? { patchTruncated: diff.patchTruncated }
        : {}),
      ...(lastRun?.finalResponse
        ? {
            finalResponsePreview: sanitizeWorkerText(lastRun.finalResponse, true).slice(0, 800),
          }
        : {}),
      ...(task.verificationCommand ? { verificationCommand: task.verificationCommand } : {}),
      ...(task.lastError ? { lastError: task.lastError } : {}),
      ...(task.blocked ? { blocked: task.blocked } : {}),
      updatedAt: task.updatedAt,
      ...(compare.loserSummaries?.[task.taskId]
        ? { loserSummary: compare.loserSummaries[task.taskId] }
        : {}),
    };
  }

  private resolveCompareCandidateTargets(
    params: CreateCompareParams,
    effective: EffectiveConfigResult,
    sourcePlanSpec?: PlanSpec,
  ): Array<{
    engine: ExecutionEngine;
    tier: "small" | "large";
    model?: string;
    agyModel?: AgyModelTier;
    thinking?: ThinkingLevel;
    modelSource: string;
  }> {
    const planPolicy = planPolicyFor(effective.config);
    if (params.tier !== undefined && params.tier !== "small" && params.tier !== "large") {
      throw new Error(
        `Invalid tier "${String(params.tier)}": comparison tasks only support "small" or "large" with toolProfile="code".`,
      );
    }
    if (
      sourcePlanSpec &&
      sourcePlanSpec.recommendedTier === "large" &&
      params.tier !== undefined &&
      params.tier !== "large"
    ) {
      throw new Error(
        `Cannot downgrade approved Plan v${sourcePlanSpec.version} recommendedTier from "large" to "${params.tier}".`,
      );
    }
    return params.candidates.map((cand, idx) => {
      if (
        cand.engine !== "pi" &&
        cand.engine !== "claude" &&
        cand.engine !== "codex" &&
        cand.engine !== "agy"
      ) {
        throw new Error(`Unsupported engine for candidate #${idx + 1}: ${String(cand.engine)}`);
      }
      if (cand.model !== undefined) {
        const trimmed = cand.model.trim();
        if (!trimmed || !AcceptableModelIdSchema.safeParse(trimmed).success) {
          throw new Error(`Invalid model ID for candidate #${idx + 1}: ${String(cand.model)}`);
        }
      }
      if (cand.agyModel !== undefined && !AgyModelTierSchema.safeParse(cand.agyModel).success) {
        throw new Error(`Invalid agyModel for candidate #${idx + 1}: ${String(cand.agyModel)}`);
      }
      if (cand.tier !== undefined && cand.tier !== "small" && cand.tier !== "large") {
        throw new Error(
          `Candidate #${idx + 1} tier "${String(cand.tier)}" is invalid: comparison tasks only support "small" or "large" with toolProfile="code".`,
        );
      }

      let resolvedTier: "small" | "large";
      if (sourcePlanSpec) {
        if (
          sourcePlanSpec.recommendedTier === "large" &&
          cand.tier !== undefined &&
          cand.tier !== "large"
        ) {
          throw new Error(
            `Cannot downgrade approved Plan v${sourcePlanSpec.version} recommendedTier from "large" to "${cand.tier}" for candidate #${idx + 1}.`,
          );
        }
        resolvedTier =
          cand.tier ??
          params.tier ??
          (sourcePlanSpec.recommendedTier === "small" ? "small" : "large");
      } else {
        resolvedTier = cand.tier ?? params.tier ?? "large";
        if (planPolicy === "required") {
          throw new Error(
            'Plan policy is "required": start with pilot_plan, complete Plan Review + User Approval, and pass planTaskId to pilot_compare.',
          );
        }
        if (planPolicy === "auto" && resolvedTier === "large") {
          throw new Error(
            `Plan policy is "auto" and candidate #${idx + 1} uses tier "large": complex/large write compares require planning first via pilot_plan -> Plan Review -> User Approval and passing planTaskId (or set tier: "small").`,
          );
        }
      }

      const target = resolveExecutionTarget({
        explicitEngine: cand.engine,
        explicitModel: cand.model?.trim(),
        explicitThinking: cand.thinking,
        tier: resolvedTier,
        effective,
        fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
      });

      if (target.engine === "agy") {
        const agyModel: AgyModelTier = cand.agyModel ?? target.agyModel ?? "inherit";
        const explicitModel = cand.model?.trim();
        const model = explicitModel || agyModel;
        const modelSource = explicitModel
          ? "explicit"
          : cand.agyModel
            ? "explicit"
            : target.modelSource;
        return {
          engine: "agy",
          tier: resolvedTier,
          model,
          agyModel,
          modelSource,
        };
      }

      return {
        engine: target.engine,
        tier: resolvedTier,
        model: target.model ?? this.fallbackAutoModel(target.engine),
        thinking: target.thinking,
        modelSource: target.modelSource,
      };
    });
  }

  /**
   * Fans out 2-4 isolated candidate worktree tasks across configured engines /
   * models with a shared contract and 3-6 rubric criteria. Rolls back all
   * created tasks, worktrees, and records if any candidate fails to launch.
   */
  async createCompare(params: CreateCompareParams): Promise<CreateCompareResult> {
    if (
      typeof params.cwd !== "string" ||
      params.cwd.trim().length === 0 ||
      !path.isAbsolute(params.cwd.trim())
    ) {
      throw new Error("cwd must be an absolute path inside the project.");
    }
    const cwd = canonicalizeExistingPath(path.resolve(params.cwd.trim()));
    const project = resolveProject(cwd);
    const repo = inspectRepo(cwd);
    if (!repo.isGitRepo || !repo.repoRoot || !repo.headCommit) {
      throw new Error(
        "Comparison tasks require a Git repository with at least one commit for mandatory worktree isolation.",
      );
    }

    assertValidCandidateSpecs(params.candidates);
    const rubric = normalizeRubric(params.rubric);
    const effective = loadEffectiveConfig(this.store.dataDir, repo.repoRoot);
    const planPolicy = planPolicyFor(effective.config);
    const requireApproval = requirePlanApprovalFor(effective.config);
    const requirePlanReview = requirePlanReviewFor(effective.config);
    const maxPlanReviewRounds =
      effective.config.plan.maxPlanReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;

    let sourcePlanTask: TaskRecord | undefined;
    let sourcePlanSpec: PlanSpec | undefined;
    let title: string;
    let finalBrief: BriefInput;

    if (params.planTaskId !== undefined) {
      const existing = this.assertTaskInProject(params.planTaskId, { cwd });
      if (
        this.active.has(this.activeKey(existing.projectId, existing.taskId)) ||
        existing.status === "running"
      ) {
        throw new Error(
          `Planning task "${params.planTaskId}" is currently running (${existing.activeStage ?? "plan"}). Settle or stop it before launching a comparison.`,
        );
      }
      if (existing.status !== "planning" || !existing.plan) {
        throw new Error(
          `Task "${params.planTaskId}" cannot be promoted to a comparison (status: ${existing.status}).`,
        );
      }
      if (existing.plan.frozenAt) {
        throw new Error(
          `Plan for task "${params.planTaskId}" is already frozen at ${existing.plan.frozenAt}.`,
        );
      }
      const planGate = evaluatePlanGate(existing, effective.config);
      if (!planGate.readyForExecution) {
        throw new Error(planGate.nextAction);
      }
      const spec =
        existing.plan.revisions.find((r) => r.version === existing.plan!.currentVersion) ??
        existing.plan.revisions[existing.plan.revisions.length - 1];
      if (!spec) {
        throw new Error(`Task "${params.planTaskId}" has no recorded plan revision.`);
      }

      const conflicts = findPlanContractConflicts(params.brief, spec, existing.taskKind);
      if (conflicts.length > 0) {
        throw new Error(
          `Cannot override approved Plan v${spec.version} contract field(s) (${conflicts.join(", ")}) in pilot_compare(planTaskId). Revise the plan via pilot_record_plan and re-approve instead.`,
        );
      }

      const approvedTaskKind = spec.taskKind ?? existing.taskKind;
      const resolvedTaskKind = params.brief?.taskKind ?? approvedTaskKind;
      if (resolvedTaskKind === "research") {
        throw new Error(
          'Cannot launch write-capable worktree comparison with taskKind "research".',
        );
      }

      sourcePlanTask = existing;
      sourcePlanSpec = spec;
      title = params.title?.trim() || existing.title;
      finalBrief = {
        goal: spec.goal,
        taskKind: resolvedTaskKind,
        allowedFiles: spec.allowedFiles ?? [],
        forbiddenFiles: spec.forbiddenFiles ?? [],
        contract: spec.contract,
        acceptanceCriteria: spec.acceptanceCriteria,
        verificationCommand: spec.verificationCommand,
        evidenceRequirement: sanitizeEvidenceRequirement(spec.evidenceRequirement),
        extraContext: params.brief?.extraContext?.trim() || spec.extraContext,
      };
    } else {
      const rawTitle = params.title?.trim();
      const rawGoal = params.brief?.goal?.trim();
      if (!rawTitle) throw new Error("title is required when planTaskId is omitted.");
      if (!rawGoal) throw new Error("goal is required when planTaskId is omitted.");
      const resolvedTaskKind = params.brief?.taskKind ?? "feature";
      if (resolvedTaskKind === "research") {
        throw new Error(
          'Cannot launch write-capable worktree comparison with taskKind "research".',
        );
      }
      title = rawTitle;
      finalBrief = {
        ...params.brief,
        goal: rawGoal,
        taskKind: resolvedTaskKind,
        evidenceRequirement: sanitizeEvidenceRequirement(params.brief?.evidenceRequirement),
      };
    }

    const preparedCandidates = this.resolveCompareCandidateTargets(
      params,
      effective,
      sourcePlanSpec,
    );
    const tierReason =
      sanitizeTierReason(params.tierReason) ?? sanitizeTierReason(sourcePlanSpec?.tierReason);

    const compareId = makeCompareId(title);
    const now = new Date().toISOString();
    const isolateContext = params.isolateContext ?? effective.config.defaults.isolateContext;
    const keepProjectContext = Boolean(params.keepProjectContext);
    const baseBranch = repo.branch && repo.branch !== "HEAD" ? repo.branch : undefined;
    const baseCommit = repo.headCommit;
    const allowedFiles = finalBrief.allowedFiles ?? [];
    const forbiddenFiles = finalBrief.forbiddenFiles ?? [];
    const maxPmqaRounds =
      params.maxPmqaRounds ?? effective.config.review.pmqa.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    const maxSecurityRounds =
      params.maxSecurityRounds ??
      effective.config.review.security.maxRounds ??
      DEFAULT_MAX_REVIEW_ROUNDS;

    const overlapWarnings = findOverlappingActiveTasks(
      this.store.listTasks(project.projectId).filter((t) => t.compareGroupId !== compareId),
      repo.repoRoot,
      cwd,
      allowedFiles,
      true,
    );

    const sourcePlanSnapshot = sourcePlanTask ? structuredClone(sourcePlanTask) : undefined;
    const createdTaskIds: string[] = [];
    const createdWorktrees: Array<{ repoRoot: string; worktreePath: string; branch: string }> = [];
    const spawnedCliTasks: string[] = [];
    const agyCandidates: AgyCompareCandidateInfo[] = [];
    let sourcePlanFrozen = false;
    let compareSaved = false;
    let settledSourcePlan: TaskRecord | undefined;

    try {
      for (let idx = 0; idx < preparedCandidates.length; idx += 1) {
        const cand = preparedCandidates[idx]!;
        let candidateTaskId = makeTaskId(`${title}-${cand.engine}-${idx + 1}`);
        while (createdTaskIds.includes(candidateTaskId) || this.store.getTask(candidateTaskId, project.projectId)) {
          candidateTaskId = makeTaskId(`${title}-${cand.engine}-${idx + 1}`);
        }

        const modelTag = cand.engine === "agy" ? (cand.agyModel ?? cand.model) : cand.model;
        const candidateTitle = `${title} [${cand.engine}${modelTag ? ` · ${modelTag}` : ""} #${idx + 1}]`;
        const wt = createWorktree(
          repo.repoRoot,
          baseCommit,
          candidateTaskId,
          this.store.projectWorktreesRoot(project.projectId),
        );
        createdWorktrees.push({
          repoRoot: repo.repoRoot,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
        });

        const candidatePlan: PlanRecord = sourcePlanTask
          ? {
              ...structuredClone(sourcePlanTask.plan!),
              frozenAt: now,
            }
          : {
              status: "skipped",
              policy: planPolicy,
              requireApproval,
              requirePlanReview,
              maxPlanReviewRounds,
              skipReason:
                params.planSkipReason?.trim() ||
                (planPolicy === "skip"
                  ? "Plan policy is skip"
                  : `Small localized compare candidate (${cand.tier}) under auto plan policy`),
              skippedAt: now,
              currentVersion: 0,
              revisions: [],
              reviews: [],
            };

        const briefMarkdown = renderBriefMarkdown(candidateTitle, finalBrief, {
          worktree: true,
          branch: wt.branch,
          baseBranch,
          tier: cand.tier,
          tierReason,
          planVersion: sourcePlanSpec?.version,
        });

        if (cand.engine === "agy") {
          const agyModel = cand.agyModel ?? "inherit";
          const model = cand.model || agyModel;
          const initialRun: RunRecord = {
            runNumber: 1,
            kind: "dispatch",
            stage: "implement",
            engine: "agy",
            startedAt: now,
            status: "running",
            model,
            modelTier: cand.tier,
            modelSource: cand.modelSource,
            agyModel,
            usage: zeroUsage(),
            toolCallCount: 0,
            toolErrorCount: 0,
          };
          const task: TaskRecord = {
            taskId: candidateTaskId,
            title: candidateTitle,
            status: "running",
            createdAt: now,
            updatedAt: now,
            cwd,
            projectId: project.projectId,
            projectName: project.projectName,
            projectRoot: project.projectRoot,
            worktree: true,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
            baseBranch,
            repoRoot: repo.repoRoot,
            isGitRepo: repo.isGitRepo,
            baseCommit,
            engine: "agy",
            model,
            modelTier: cand.tier,
            ...(tierReason ? { tierReason } : {}),
            modelSource: cand.modelSource,
            agyModel,
            activeStage: "implement",
            toolProfile: "code",
            tools: PROFILE_TOOLS.code,
            isolateContext,
            keepProjectContext,
            sessionDir: this.store.sessionsDir(candidateTaskId, project.projectId),
            taskKind: finalBrief.taskKind ?? "feature",
            allowedFiles,
            forbiddenFiles,
            verificationCommand: finalBrief.verificationCommand,
            ...(finalBrief.evidenceRequirement
              ? { evidenceRequirement: finalBrief.evidenceRequirement }
              : {}),
            overlapWarnings,
            maxPmqaRounds,
            maxSecurityRounds,
            runs: [initialRun],
            reviews: [],
            plan: candidatePlan,
            compareGroupId: compareId,
            compareRole: "candidate",
          };
          this.store.createTask(task, briefMarkdown);
          createdTaskIds.push(candidateTaskId);
          if (sourcePlanTask) {
            this.store.writePlanMarkdown(
              candidateTaskId,
              renderPlanMarkdown(candidateTitle, candidatePlan),
              project.projectId,
            );
          }
          this.store.appendEvent(
            candidateTaskId,
            {
              seq: Date.now(),
              timestamp: now,
              kind: "system",
              runNumber: 1,
              stage: "implement",
              engine: "agy",
              message: `Opened compare candidate (compareId: ${compareId}, model: ${model}) in ${wt.worktreePath}`,
            },
            project.projectId,
          );
          const created = this.store.getTaskInProject(project.projectId, candidateTaskId)!;
          agyCandidates.push({
            taskId: created.taskId,
            agyExecution: buildAgyExecutionContext(created, created.runs[0]!),
            brief: briefMarkdown,
          });
        } else {
          const cliEngine: CliEngine = cand.engine;
          const model = cand.model ?? this.fallbackAutoModel(cliEngine);
          const task: TaskRecord = {
            taskId: candidateTaskId,
            title: candidateTitle,
            status: "running",
            createdAt: now,
            updatedAt: now,
            cwd,
            projectId: project.projectId,
            projectName: project.projectName,
            projectRoot: project.projectRoot,
            worktree: true,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
            baseBranch,
            repoRoot: repo.repoRoot,
            isGitRepo: repo.isGitRepo,
            baseCommit,
            engine: cliEngine,
            model,
            modelTier: cand.tier,
            ...(tierReason ? { tierReason } : {}),
            modelSource: cand.modelSource,
            activeStage: "implement",
            toolProfile: "code",
            tools: PROFILE_TOOLS.code,
            thinking: cand.thinking,
            isolateContext,
            keepProjectContext,
            sessionDir: this.store.sessionsDir(candidateTaskId, project.projectId),
            taskKind: finalBrief.taskKind ?? "feature",
            allowedFiles,
            forbiddenFiles,
            verificationCommand: finalBrief.verificationCommand,
            ...(finalBrief.evidenceRequirement
              ? { evidenceRequirement: finalBrief.evidenceRequirement }
              : {}),
            overlapWarnings,
            maxPmqaRounds,
            maxSecurityRounds,
            runs: [],
            reviews: [],
            plan: candidatePlan,
            compareGroupId: compareId,
            compareRole: "candidate",
          };
          this.store.createTask(task, briefMarkdown);
          createdTaskIds.push(candidateTaskId);
          if (sourcePlanTask) {
            this.store.writePlanMarkdown(
              candidateTaskId,
              renderPlanMarkdown(candidateTitle, candidatePlan),
              project.projectId,
            );
          }
          const prompt = [
            briefMarkdown,
            "",
            "Execute the task described above in the current working directory and report the requested summary.",
          ].join("\n");
          this.guardSpawn(task, () =>
            this.spawnRun(task, {
              kind: "dispatch",
              stage: "implement",
              engine: cliEngine,
              prompt,
              model,
              modelTier: cand.tier,
              modelSource: cand.modelSource,
              thinking: cand.thinking,
              maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
            }),
          );
          spawnedCliTasks.push(candidateTaskId);
        }
      }

      // Freeze/settle sourcePlanTask ONLY after all candidate spawns succeed.
      if (sourcePlanTask) {
        settledSourcePlan = this.store.updateTask(
          sourcePlanTask.taskId,
          (t) => {
            t.status = "completed";
            t.activeStage = undefined;
            t.stageBaseStatus = undefined;
            t.cleanedUpAt = now;
            t.compareGroupId = compareId;
            if (t.plan) {
              t.plan.frozenAt = now;
            }
          },
          sourcePlanTask.projectId,
        );
        sourcePlanFrozen = true;
        this.store.writePlanMarkdown(
          settledSourcePlan.taskId,
          renderPlanMarkdown(settledSourcePlan.title, settledSourcePlan.plan!),
          settledSourcePlan.projectId,
        );
        this.store.appendEvent(
          settledSourcePlan.taskId,
          {
            seq: Date.now(),
            timestamp: now,
            kind: "system",
            stage: "plan",
            message: `Frozen Plan v${sourcePlanSpec!.version} and launched comparison "${compareId}" (${createdTaskIds.length} candidates)`,
          },
          settledSourcePlan.projectId,
        );
      }

      const initialCandidateTasks = createdTaskIds
        .map((id) => this.store.getTaskInProject(project.projectId, id))
        .filter((t): t is TaskRecord => Boolean(t));

      const compareRecord: CompareRecord = {
        compareId,
        title,
        status: deriveCompareStatus(
          { winnerTaskId: undefined, cancelledAt: undefined },
          initialCandidateTasks,
        ),
        createdAt: now,
        updatedAt: now,
        cwd,
        projectId: project.projectId,
        projectName: project.projectName,
        projectRoot: project.projectRoot,
        baseCommit,
        baseBranch,
        ...(sourcePlanTask ? { sourcePlanTaskId: sourcePlanTask.taskId } : {}),
        brief: finalBrief,
        rubric,
        candidateTaskIds: [...createdTaskIds],
        candidateSpecs: preparedCandidates.map((c) => ({
          engine: c.engine,
          ...(c.model ? { model: c.model } : {}),
          ...(c.thinking ? { thinking: c.thinking } : {}),
          ...(c.agyModel ? { agyModel: c.agyModel } : {}),
          tier: c.tier,
        })),
        judgeNotes: [],
      };
      this.store.saveCompare(compareRecord);
      compareSaved = true;
    } catch (err) {
      for (const tid of spawnedCliTasks) {
        await this.stopTask(tid, { projectId: project.projectId }).catch(() => {});
      }
      for (const wt of createdWorktrees) {
        try {
          cleanupWorktree(wt.repoRoot, wt.worktreePath, wt.branch, {
            deleteBranch: true,
            force: true,
          });
        } catch {
          // Best-effort worktree rollback.
        }
      }
      for (const tid of createdTaskIds) {
        try {
          this.store.deleteTask(tid, project.projectId);
        } catch {
          // Best-effort task store rollback.
        }
      }
      if (compareSaved) {
        try {
          this.store.deleteCompare(compareId, project.projectId);
        } catch {
          // Best-effort compare record rollback.
        }
      }
      if (sourcePlanFrozen && sourcePlanSnapshot) {
        try {
          this.store.writeTaskAtomic(sourcePlanSnapshot);
          if (sourcePlanSnapshot.plan) {
            this.store.writePlanMarkdown(
              sourcePlanSnapshot.taskId,
              renderPlanMarkdown(sourcePlanSnapshot.title, sourcePlanSnapshot.plan),
              sourcePlanSnapshot.projectId,
            );
          }
        } catch {
          // Best-effort plan restoration.
        }
      }
      throw err;
    }

    let timedOut: boolean | undefined;
    if (params.wait === true && spawnedCliTasks.length > 0) {
      const waitRes = await this.waitForTasks(
        spawnedCliTasks,
        params.waitTimeoutSeconds ?? 300,
        { projectId: project.projectId },
      );
      timedOut = waitRes.timedOut;
    }

    const latestRecord = this.store.getCompare(compareId, project.projectId)!;
    const latestCandidateTasks = latestRecord.candidateTaskIds
      .map((id) => this.store.getTaskInProject(project.projectId, id))
      .filter((t): t is TaskRecord => Boolean(t));
    const derivedStatus = deriveCompareStatus(latestRecord, latestCandidateTasks);
    if (derivedStatus !== latestRecord.status) {
      latestRecord.status = derivedStatus;
      latestRecord.updatedAt = new Date().toISOString();
      this.store.saveCompare(latestRecord);
    }

    const candidates = latestRecord.candidateTaskIds.map((id) =>
      this.buildCandidateSummary(latestRecord, id, false),
    );
    return {
      compare: latestRecord,
      candidates,
      agyCandidates,
      ...(timedOut !== undefined ? { timedOut } : {}),
      ...(settledSourcePlan ? { sourcePlanTask: settledSourcePlan } : {}),
    };
  }

  /**
   * Inspects a single comparison with live diff stats, verification/final
   * response snippets, optional patches, optional `judgeNote` recording, and
   * optional `cancel` (stopping running candidates).
   */
  async getCompareStatus(params: GetCompareStatusParams): Promise<CompareStatusResult> {
    const compare = this.assertCompareInProject(params.compareId, params);
    let mutated = false;
    const now = new Date().toISOString();

    if (params.cancel === true && compare.winnerTaskId) {
      throw new Error(
        `Cannot cancel comparison "${compare.compareId}": winner "${compare.winnerTaskId}" has already been selected.`,
      );
    }

    let pendingJudgeNote: CompareRecord["judgeNotes"][number] | undefined;
    if (params.judgeNote) {
      const cleanNote = sanitizeWorkerText(params.judgeNote.note, true).trim().slice(0, 2000);
      if (!cleanNote) {
        throw new Error("judgeNote.note must be a non-empty string.");
      }
      let cleanCandidateId: string | undefined;
      if (params.judgeNote.candidateTaskId !== undefined) {
        const trimmedId = params.judgeNote.candidateTaskId.trim();
        if (!compare.candidateTaskIds.includes(trimmedId)) {
          throw new Error(
            `Candidate "${trimmedId}" does not belong to comparison "${compare.compareId}".`,
          );
        }
        cleanCandidateId = trimmedId;
      }
      const cleanCriterion = params.judgeNote.criterion
        ? sanitizeWorkerText(params.judgeNote.criterion.replace(/[\r\n]+/g, " "), false)
            .trim()
            .slice(0, 500)
        : undefined;
      pendingJudgeNote = {
        recordedAt: now,
        note: cleanNote,
        ...(cleanCriterion ? { criterion: cleanCriterion } : {}),
        ...(cleanCandidateId ? { candidateTaskId: cleanCandidateId } : {}),
      };
    }

    if (params.cancel === true) {
      for (const tid of compare.candidateTaskIds) {
        const candidate = this.store.getTaskInProject(compare.projectId, tid);
        if (
          candidate &&
          (candidate.status === "running" ||
            this.active.has(this.activeKey(compare.projectId, tid)))
        ) {
          await this.stopTask(tid, { projectId: compare.projectId });
        }
      }
      if (!compare.cancelledAt) {
        compare.cancelledAt = now;
      }
      if (params.cancelReason?.trim()) {
        compare.cancelReason = sanitizeWorkerText(params.cancelReason.trim(), false)
          .trim()
          .slice(0, 500);
      }
      mutated = true;
    }

    if (pendingJudgeNote) {
      compare.judgeNotes.push(pendingJudgeNote);
      mutated = true;
    }

    const candidateTasks = compare.candidateTaskIds
      .map((id) => this.store.getTaskInProject(compare.projectId, id))
      .filter((t): t is TaskRecord => Boolean(t));
    const derivedStatus = deriveCompareStatus(compare, candidateTasks);
    if (derivedStatus !== compare.status) {
      compare.status = derivedStatus;
      mutated = true;
    }
    if (mutated) {
      compare.updatedAt = now;
      this.store.saveCompare(compare);
    }

    const includePatches = Boolean(params.includePatches);
    const candidates = compare.candidateTaskIds.map((id) =>
      this.buildCandidateSummary(compare, id, includePatches),
    );
    return { compare, candidates };
  }

  /** Lists comparisons in scope (project or all projects) with live summaries. */
  listCompares(
    scope: TaskScope = {},
    options: { includePatches?: boolean } = {},
  ): CompareStatusResult[] {
    let projectId: string | undefined;
    if (typeof scope.cwd === "string" && scope.cwd.trim().length > 0) {
      projectId = resolveProject(scope.cwd).projectId;
    } else if (typeof scope.projectId === "string" && scope.projectId.length > 0 && scope.projectId !== "all") {
      assertSafeProjectId(scope.projectId);
      projectId = scope.projectId;
    }

    const includePatches = Boolean(options.includePatches);
    const records = this.store.listCompares(projectId);
    return records.map((record) => {
      const candidateTasks = record.candidateTaskIds
        .map((id) => this.store.getTaskInProject(record.projectId, id))
        .filter((t): t is TaskRecord => Boolean(t));
      const status = deriveCompareStatus(record, candidateTasks);
      const compare: CompareRecord = status === record.status ? record : { ...record, status };
      const candidates = compare.candidateTaskIds.map((id) =>
        this.buildCandidateSummary(compare, id, includePatches),
      );
      return { compare, candidates };
    });
  }

  /**
   * Promotes one winning candidate (with optional non-blocking `graftNotes`
   * rework) into the standard Commit -> PMQA -> Security -> Merge pipeline and
   * stops/cleans/archives losing candidates.
   */
  async selectCompareWinner(
    params: SelectCompareWinnerParams,
  ): Promise<SelectCompareWinnerResult> {
    const compare = this.assertCompareInProject(params.compareId, params);
    const projectScope: TaskScope = { projectId: compare.projectId };

    if (compare.winnerTaskId) {
      throw new Error(
        `Comparison "${compare.compareId}" already selected winner "${compare.winnerTaskId}".`,
      );
    }
    const candidateTasks = compare.candidateTaskIds
      .map((id) => this.store.getTaskInProject(compare.projectId, id))
      .filter((t): t is TaskRecord => Boolean(t));
    const currentStatus = deriveCompareStatus(compare, candidateTasks);
    if (compare.cancelledAt || currentStatus === "cancelled") {
      throw new Error(
        `Cannot select winner for cancelled comparison "${compare.compareId}".`,
      );
    }

    if (!compare.candidateTaskIds.includes(params.winnerTaskId)) {
      throw new Error(
        `Task "${params.winnerTaskId}" is not a candidate of comparison "${compare.compareId}".`,
      );
    }

    const winnerTask = this.assertTaskInProject(params.winnerTaskId, projectScope);
    if (
      winnerTask.status === "running" ||
      this.active.has(this.activeKey(winnerTask.projectId, winnerTask.taskId))
    ) {
      throw new Error(
        `Cannot select winner "${winnerTask.taskId}" while it is still running. Wait for it to finish or stop it first.`,
      );
    }

    const rawGraft = params.graftNotes?.trim();
    const cleanGraftNotes = rawGraft
      ? sanitizeWorkerText(rawGraft, true).trim()
      : undefined;
    if (rawGraft && !cleanGraftNotes) {
      throw new Error("graftNotes must contain visible text.");
    }

    if (cleanGraftNotes) {
      const workdir = winnerTask.worktreePath ?? winnerTask.cwd;
      if (!fs.existsSync(workdir)) {
        throw new Error(`Winner working directory no longer exists: ${workdir}`);
      }
      if (winnerTask.engine !== "agy") {
        const sessionFile =
          (winnerTask.sessionFile && fs.existsSync(winnerTask.sessionFile)
            ? winnerTask.sessionFile
            : undefined) ??
          this.store.findSessionFile(winnerTask.sessionDir, winnerTask.sessionId);
        if (!winnerTask.sessionId && !sessionFile) {
          throw new Error(
            `No saved ${winnerTask.engine} session found for winning candidate "${winnerTask.taskId}" to apply graftNotes.`,
          );
        }
      }
    }

    const cleanupLosers = params.cleanupLosers !== false;
    const archiveLosers = params.archiveLosers !== false;
    const loserIds = compare.candidateTaskIds.filter((id) => id !== winnerTask.taskId);
    const cleanedLoserIds: string[] = [];
    const archivedLoserIds: string[] = [];
    const loserSummariesList: Array<{
      taskId: string;
      engine: string;
      model?: string;
      summary: string;
    }> = [];
    const loserSummariesMap: Record<string, string> = { ...(compare.loserSummaries ?? {}) };

    for (const loserId of loserIds) {
      let loser = this.store.getTaskInProject(compare.projectId, loserId);
      if (!loser) continue;

      if (
        loser.status === "running" ||
        this.active.has(this.activeKey(compare.projectId, loserId))
      ) {
        loser = await this.stopTask(loserId, projectScope);
      }

      let loserDiff: DiffSummary | undefined;
      try {
        loserDiff = computeDiff(loser, { includePatch: false });
      } catch {
        loserDiff = undefined;
      }
      const summaryText = summarizeLoserCandidateForGraft(loser, loserDiff);
      loserSummariesMap[loserId] = summaryText;
      loserSummariesList.push({
        taskId: loser.taskId,
        engine: loser.engine,
        model: loser.model,
        summary: summaryText,
      });

      this.store.updateTask(
        loserId,
        (t) => {
          t.compareRole = "loser";
        },
        compare.projectId,
      );

      if (cleanupLosers) {
        const refreshedLoser = this.store.getTaskInProject(compare.projectId, loserId);
        if (refreshedLoser && !refreshedLoser.cleanedUpAt) {
          this.cleanupTask(
            loserId,
            { deleteBranch: true, force: true },
            projectScope,
          );
          cleanedLoserIds.push(loserId);
        }
      }

      if (archiveLosers) {
        const afterCleanup = this.store.getTaskInProject(compare.projectId, loserId);
        if (afterCleanup && !afterCleanup.archivedAt) {
          this.archiveTask(loserId, true, projectScope);
          archivedLoserIds.push(loserId);
        }
      }
    }

    const now = new Date().toISOString();
    let updatedWinner = this.store.updateTask(
      winnerTask.taskId,
      (t) => {
        t.compareRole = "winner";
      },
      compare.projectId,
    );

    let graftPrompt: string | undefined;
    let agyResume: AgyCompareResumePayload | undefined;

    if (cleanGraftNotes) {
      graftPrompt = buildGraftPrompt({
        compare,
        winner: updatedWinner,
        graftNotes: cleanGraftNotes,
        loserSummaries: loserSummariesList,
      });
      updatedWinner = await this.resume({
        taskId: updatedWinner.taskId,
        cwd: updatedWinner.cwd,
        projectId: compare.projectId,
        message: graftPrompt,
        wait: false,
      });
      if (updatedWinner.engine === "agy") {
        const latestRun = updatedWinner.runs[updatedWinner.runs.length - 1];
        if (latestRun) {
          agyResume = {
            taskId: updatedWinner.taskId,
            agyExecution: buildAgyExecutionContext(updatedWinner, latestRun),
            prompt: graftPrompt,
          };
        }
      }
    }

    this.store.appendEvent(
      updatedWinner.taskId,
      {
        seq: Date.now(),
        timestamp: now,
        kind: "system",
        engine: updatedWinner.engine,
        message: `Selected as winner of comparison "${compare.compareId}"${
          cleanGraftNotes ? " with graft rework notes" : ""
        }`,
      },
      compare.projectId,
    );

    const savedCompare: CompareRecord = {
      ...compare,
      status: "selected",
      winnerTaskId: updatedWinner.taskId,
      selectedAt: now,
      updatedAt: now,
      ...(cleanGraftNotes ? { graftNotes: cleanGraftNotes } : {}),
      loserSummaries: loserSummariesMap,
    };
    this.store.saveCompare(savedCompare);

    const candidates = savedCompare.candidateTaskIds.map((id) =>
      this.buildCandidateSummary(savedCompare, id, false),
    );
    return {
      compare: savedCompare,
      winner: updatedWinner,
      candidates,
      cleanedLoserIds,
      archivedLoserIds,
      ...(graftPrompt ? { graftPrompt } : {}),
      ...(agyResume ? { agyResume } : {}),
    };
  }
}

