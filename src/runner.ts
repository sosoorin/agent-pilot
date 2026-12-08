import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  loadEffectiveConfig,
  resolveExecutionTarget,
  saveGlobalConfig,
  type AgentPilotConfigPatch,
  type EffectiveConfigResult,
} from "./config.js";
import {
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
import { BLOCKED_SENTINEL, parseBlockedResponse } from "./blocked.js";
import type { EngineInfo } from "./adapters/types.js";
import { evaluateReviewGate, latestIndexFor, validateReviewRecord } from "./review-gate.js";
import type { TaskStore } from "./store.js";
import type {
  AgentPilotConfig,
  BriefInput,
  CliEngine,
  DiffSummary,
  ExecutionEngine,
  MergeStrategy,
  ModelTier,
  ProjectIdentity,
  ReviewGateSummary,
  ReviewRound,
  ReviewWhitelistResult,
  RunRecord,
  TaskGitState,
  TaskRecord,
  ThinkingLevel,
  ToolProfile,
} from "./types.js";

export interface DispatchParams {
  title: string;
  cwd: string;
  engine?: ExecutionEngine;
  tier?: ModelTier;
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
  brief: BriefInput;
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

export function renderBriefMarkdown(
  title: string,
  brief: BriefInput,
  gitContext?: { worktree?: boolean; branch?: string; baseBranch?: string },
): string {
  const listOrNone = (items?: string[], fallback = "None specified") =>
    items && items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : `- ${fallback}`;

  const sections = [
    `# Task Brief: ${title}`,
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
      ? `Run before finishing:\n\`\`\`sh\n${brief.verificationCommand.trim()}\n\`\`\``
      : "Run the relevant project build/test checks before finishing.",
    "",
    "When done, report:",
    "1. Files created or modified;",
    "2. Exact verification commands run, exit codes, and test counts;",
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

export function agyInstruction(tier: ModelTier, agyModel?: string): string {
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

  async dispatch(params: DispatchParams): Promise<TaskRecord> {
    const cwd = canonicalizeExistingPath(path.resolve(params.cwd));
    const project = resolveProject(cwd);
    const taskId = makeTaskId(params.title);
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

    const target = resolveExecutionTarget({
      explicitEngine: params.engine,
      explicitModel: params.model,
      explicitThinking: params.thinking,
      tier: params.tier,
      toolProfile,
      effective,
      fallbackAutoModel: (engine) => this.fallbackAutoModel(engine),
    });

    if (target.engine === "agy") {
      throw new Error(agyInstruction(target.tier, target.agyModel));
    }
    const engine: CliEngine = target.engine;

    const allowedFiles = params.brief.allowedFiles ?? [];
    const forbiddenFiles = params.brief.forbiddenFiles ?? [];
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
    const model = target.model ?? this.fallbackAutoModel(engine);
    const isolateContext = params.isolateContext ?? effective.config.defaults.isolateContext;
    const keepProjectContext = Boolean(params.keepProjectContext);
    const now = new Date().toISOString();
    const baseBranch = repo.branch && repo.branch !== "HEAD" ? repo.branch : undefined;

    const task: TaskRecord = {
      taskId,
      title: params.title,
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
      modelSource: target.modelSource,
      toolProfile,
      tools,
      thinking: target.thinking,
      isolateContext,
      keepProjectContext,
      sessionDir: this.store.sessionsDir(taskId, project.projectId),
      taskKind: params.brief.taskKind ?? "feature",
      allowedFiles,
      forbiddenFiles,
      verificationCommand: params.brief.verificationCommand,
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
    };

    const briefMarkdown = renderBriefMarkdown(params.title, params.brief, {
      worktree: useWorktree,
      branch,
      baseBranch,
    });
    this.store.createTask(task, briefMarkdown);

    const prompt = [
      briefMarkdown,
      "",
      "Execute the task described above in the current working directory and report the requested summary.",
    ].join("\n");

    const proc = this.guardSpawn(task, () =>
      this.spawnRun(task, {
        kind: "dispatch",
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
    if (this.active.has(this.activeKey(task.projectId, params.taskId))) {
      throw new Error(
        `Task "${params.taskId}" is currently running. Stop it or wait for it to finish before resuming.`,
      );
    }

    const workdir = task.worktreePath ?? task.cwd;
    if (!fs.existsSync(workdir)) {
      throw new Error(`Task working directory no longer exists: ${workdir}`);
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
        tier: params.tier ?? task.modelTier,
        toolProfile: task.toolProfile,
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
      .map((record, index) =>
        record
          ? this.active.get(this.activeKey(record.projectId, taskIds[index]))?.completionPromise
          : undefined,
      )
      .filter((p): p is Promise<TaskRecord> => Boolean(p));

    let timedOut = false;
    if (pending.length > 0) {
      const remaining = Math.max(100, deadline - Date.now());
      const sentinel = Symbol("timeout");
      const res = await Promise.race([
        Promise.allSettled(pending).then(() => "settled" as const),
        new Promise<typeof sentinel>((resolve) => setTimeout(() => resolve(sentinel), remaining)),
      ]);
      timedOut = res === sentinel;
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

    const updated = this.store.updateTask(
      taskId,
      (task) => {
        // Round numbers are per role (1..n within PMQA or Security), not global.
        const nextRound = task.reviews.filter((r) => r.role === effectiveReview.role).length + 1;
        task.reviews.push({
          ...effectiveReview,
          round: nextRound,
          recordedAt: new Date().toISOString(),
        });
      },
      existing.projectId,
    );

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
    if (this.active.has(this.activeKey(task.projectId, taskId))) {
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
    if (this.active.has(this.activeKey(task.projectId, taskId))) {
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

    const diff = computeDiff(task);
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
      const repoBranch = inspectRepo(task.repoRoot).branch;
      const prBase =
        params.prBase ??
        params.targetBranch ??
        task.baseBranch ??
        (repoBranch && repoBranch !== "HEAD" ? repoBranch : undefined);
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
    const repoBranch = inspectRepo(task.repoRoot).branch;
    const targetBranch =
      params.targetBranch ??
      task.baseBranch ??
      (repoBranch && repoBranch !== "HEAD" ? repoBranch : undefined);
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
    if (this.active.has(this.activeKey(task.projectId, taskId))) {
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
    const outcome = await Promise.race([
      completionPromise,
      new Promise<typeof sentinel>((resolve) =>
        setTimeout(() => resolve(sentinel), waitTimeoutSeconds * 1000),
      ),
    ]);
    if (outcome === sentinel) {
      return this.store.getTask(taskId, projectId)!;
    }
    return outcome;
  }

  private guardSpawn(task: TaskRecord, spawnFn: () => ActiveProcess): ActiveProcess {
    try {
      return spawnFn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.updateTask(
        task.taskId,
        (t) => {
          t.status = "failed";
          t.lastError = message;
          t.blocked = undefined;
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
      kind: "dispatch" | "resume";
      prompt: string;
      model: string;
      modelTier?: ModelTier;
      modelSource?: string;
      thinking?: ThinkingLevel;
      maxRuntimeSeconds: number;
    },
  ): ActiveProcess {
    const workdir = task.worktreePath ?? task.cwd;
    const engine: CliEngine = task.engine ?? "pi";
    const adapter = getCliAdapter(engine);

    const spec =
      opts.kind === "resume"
        ? adapter.buildResumeCommand({
            prompt: opts.prompt,
            workdir,
            tools: task.tools,
            toolProfile: task.toolProfile,
            sessionId: task.sessionId,
            sessionFile: task.sessionFile,
            sessionDir: task.sessionDir,
            model: opts.model,
            thinking: opts.thinking,
            isolateContext: task.isolateContext,
            keepProjectContext: task.keepProjectContext,
          })
        : adapter.buildDispatchCommand({
            prompt: opts.prompt,
            workdir,
            tools: task.tools,
            toolProfile: task.toolProfile,
            model: opts.model,
            thinking: opts.thinking,
            sessionDir: task.sessionDir,
            isolateContext: task.isolateContext,
            keepProjectContext: task.keepProjectContext,
          });

    const runNumber = task.runs.length + 1;
    const startedAt = new Date().toISOString();

    this.store.updateTask(
      task.taskId,
      (t) => {
        t.status = "running";
        t.lastError = undefined;
        t.blocked = undefined;
        t.runs.push({
          runNumber,
          kind: opts.kind,
          engine,
          startedAt,
          status: "running",
          model: opts.model,
          modelTier: opts.modelTier,
          modelSource: opts.modelSource,
          thinking: opts.thinking,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            costTotal: 0,
          },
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
        this.store.appendEvent(task.taskId, entry, task.projectId);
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
          engine === "pi" ? this.store.findSessionFile(task.sessionDir, summary.sessionId) : undefined;
        // Only a genuinely completed run may escalate: a failed/stopped run has
        // no trustworthy final answer to parse.
        const blockedInfo =
          !spawnError && outcome.status === "completed"
            ? parseBlockedResponse(summary.finalResponse, endedAt)
            : null;
        const finalStatus = blockedInfo ? "blocked" : outcome.status;

        const updated = this.store.updateTask(
          task.taskId,
          (t) => {
            t.status = finalStatus;
            t.lastError = blockedInfo ? undefined : outcome.reason;
            t.blocked = blockedInfo ?? undefined;
            if (summary.sessionId) t.sessionId = summary.sessionId;
            if (sessionFile) t.sessionFile = sessionFile;

            const run: RunRecord | undefined = t.runs[t.runs.length - 1];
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

        this.store.appendEvent(task.taskId, {
          seq: Date.now(),
          timestamp: endedAt,
          kind: "system",
          isError: blockedInfo ? false : outcome.status !== "completed",
          message: blockedInfo
            ? `Run #${runNumber} (${engine}) blocked (needs input): ${blockedInfo.question.slice(0, 240)}`
            : outcome.status === "completed"
              ? `Run #${runNumber} (${engine}) completed (${summary.toolCallCount} tool calls)`
              : `Run #${runNumber} (${engine}) ${outcome.status}: ${outcome.reason ?? "unknown"}`,
        }, task.projectId);

        resolve(updated);
      };

      child.on("error", (err) => finalize(null, null, err));
      child.on("close", (code, signal) => finalize(code, signal));
    });

    this.active.set(this.activeKey(task.projectId, task.taskId), activeState);
    return activeState;
  }
}

