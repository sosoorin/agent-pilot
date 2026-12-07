import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  loadEffectiveConfig,
  resolveExecutionModel,
  saveGlobalConfig,
  type EffectiveConfigResult,
  type PiPilotConfigPatch,
} from "./config.js";
import {
  cleanupWorktree,
  computeDiff,
  createWorktree,
  findOverlappingActiveTasks,
  inspectRepo,
} from "./git.js";
import { evaluateRunOutcome, PiJsonStreamParser } from "./pi-events.js";
import type { TaskStore } from "./store.js";
import type {
  BriefInput,
  DiffSummary,
  ModelTier,
  PiPilotConfig,
  ReviewRound,
  RunRecord,
  TaskRecord,
  ThinkingLevel,
  ToolProfile,
} from "./types.js";

export interface PiModelInfo {
  provider: string;
  model: string;
  fullId: string;
  context?: string;
  maxOut?: string;
  thinking?: string;
  images?: string;
}

export interface DispatchParams {
  title: string;
  cwd: string;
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
  maxReviewRounds?: number;
  brief: BriefInput;
}

export interface ResumeParams {
  taskId: string;
  message: string;
  tier?: ModelTier;
  model?: string;
  thinking?: ThinkingLevel;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  maxRuntimeSeconds?: number;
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

export function resolvePiBinary(): string {
  if (process.env.PI_BIN && fs.existsSync(process.env.PI_BIN)) {
    return process.env.PI_BIN;
  }
  const candidates = ["/opt/homebrew/bin/pi", "/usr/local/bin/pi"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    if (found) return found;
  } catch {
    // Fall through to bare command name.
  }
  return "pi";
}

export function renderBriefMarkdown(title: string, brief: BriefInput): string {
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
  ];

  if (brief.extraContext?.trim()) {
    sections.push("", "## 6. Additional Context", brief.extraContext.trim());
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

export class PiRunner {
  readonly store: TaskStore;
  private readonly active = new Map<string, ActiveProcess>();

  constructor(store: TaskStore) {
    this.store = store;
  }

  isRunning(taskId: string): boolean {
    return this.active.has(taskId);
  }

  listModels(): { piBinary: string; version: string; models: PiModelInfo[] } {
    const piBinary = resolvePiBinary();
    const version = execFileSync(piBinary, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const raw = execFileSync(piBinary, ["--list-models"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const lines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const models: PiModelInfo[] = [];

    for (const line of lines) {
      if (/^provider\s+model\s+/i.test(line) || /^-+$/.test(line)) continue;
      const cols = line.split(/\s{2,}/);
      if (cols.length >= 2) {
        const provider = cols[0].trim();
        const model = cols[1].trim();
        models.push({
          provider,
          model,
          fullId: `${provider}/${model}`,
          context: cols[2]?.trim(),
          maxOut: cols[3]?.trim(),
          thinking: cols[4]?.trim(),
          images: cols[5]?.trim(),
        });
      }
    }

    return { piBinary, version, models };
  }

  private resolveFallbackAutoModel(): string {
    const { models } = this.listModels();
    if (models[0]?.fullId) return models[0].fullId;
    throw new Error(
      "No default pi model found. Pass 'model' explicitly, configure a tier via pi_config_set, set PI_PILOT_DEFAULT_MODEL, or configure a model in pi.",
    );
  }

  listModelsSafe(): PiModelInfo[] {
    try {
      return this.listModels().models;
    } catch {
      return [];
    }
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

  updateGlobalConfig(patch: PiPilotConfigPatch): { config: PiPilotConfig; globalPath: string } {
    const config = saveGlobalConfig(this.store.dataDir, patch);
    const effective = loadEffectiveConfig(this.store.dataDir);
    return { config, globalPath: effective.globalPath };
  }

  async dispatch(params: DispatchParams): Promise<TaskRecord> {
    const cwd = path.resolve(params.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }

    const taskId = makeTaskId(params.title);
    const repo = inspectRepo(cwd);
    const effective = loadEffectiveConfig(this.store.dataDir, repo.repoRoot);
    const useWorktree = params.worktree ?? effective.config.defaults.worktree;
    if (useWorktree && (!repo.isGitRepo || !repo.repoRoot || !repo.headCommit)) {
      throw new Error(
        "worktree=true requires a Git repository with at least one commit.",
      );
    }

    const allowedFiles = params.brief.allowedFiles ?? [];
    const forbiddenFiles = params.brief.forbiddenFiles ?? [];
    const overlapWarnings = findOverlappingActiveTasks(
      this.store.listTasks(),
      repo.repoRoot,
      cwd,
      allowedFiles,
      useWorktree,
    );

    let worktreePath: string | undefined;
    let branch: string | undefined;
    if (useWorktree && repo.repoRoot && repo.headCommit) {
      const wt = createWorktree(repo.repoRoot, repo.headCommit, taskId, this.store.worktreesRoot);
      worktreePath = wt.worktreePath;
      branch = wt.branch;
    }

    const toolProfile: ToolProfile = params.toolProfile ?? "code";
    const tools = resolveToolsArg(toolProfile, params.customTools);
    const resolvedModel = resolveExecutionModel({
      explicitModel: params.model,
      explicitThinking: params.thinking,
      tier: params.tier,
      toolProfile,
      effective,
      fallbackAutoModel: () => this.resolveFallbackAutoModel(),
    });
    const isolateContext = params.isolateContext ?? effective.config.defaults.isolateContext;
    const keepProjectContext = Boolean(params.keepProjectContext);
    const now = new Date().toISOString();

    const task: TaskRecord = {
      taskId,
      title: params.title,
      status: "running",
      createdAt: now,
      updatedAt: now,
      cwd,
      worktree: useWorktree,
      worktreePath,
      branch,
      repoRoot: repo.repoRoot,
      isGitRepo: repo.isGitRepo,
      baseCommit: repo.headCommit,
      model: resolvedModel.model,
      modelTier: resolvedModel.tier,
      modelSource: resolvedModel.modelSource,
      toolProfile,
      tools,
      thinking: resolvedModel.thinking,
      isolateContext,
      keepProjectContext,
      sessionDir: this.store.sessionsDir(taskId),
      taskKind: params.brief.taskKind ?? "feature",
      allowedFiles,
      forbiddenFiles,
      verificationCommand: params.brief.verificationCommand,
      overlapWarnings,
      maxReviewRounds: params.maxReviewRounds ?? effective.config.defaults.maxReviewRounds,
      runs: [],
      reviews: [],
    };

    const briefMarkdown = renderBriefMarkdown(params.title, params.brief);
    this.store.createTask(task, briefMarkdown);

    const prompt = [
      briefMarkdown,
      "",
      "Execute the task described above in the current working directory and report the requested summary.",
    ].join("\n");

    const proc = this.spawnPiRun(task, {
      kind: "dispatch",
      prompt,
      model: resolvedModel.model,
      modelTier: resolvedModel.tier,
      modelSource: resolvedModel.modelSource,
      thinking: resolvedModel.thinking,
      maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
    });

    if (params.wait === false) {
      return this.store.getTask(taskId)!;
    }
    return this.awaitWithTimeout(taskId, proc.completionPromise, params.waitTimeoutSeconds ?? 300);
  }

  async resume(params: ResumeParams): Promise<TaskRecord> {
    if (this.active.has(params.taskId)) {
      throw new Error(
        `Task "${params.taskId}" is currently running. Stop it or wait for it to finish before resuming.`,
      );
    }

    const task = this.store.getTask(params.taskId);
    if (!task) {
      throw new Error(`Task not found: ${params.taskId}`);
    }
    const workdir = task.worktreePath ?? task.cwd;
    if (!fs.existsSync(workdir)) {
      throw new Error(`Task working directory no longer exists: ${workdir}`);
    }

    const sessionArg =
      (task.sessionFile && fs.existsSync(task.sessionFile) ? task.sessionFile : undefined) ??
      this.store.findSessionFile(task.sessionDir, task.sessionId) ??
      task.sessionId;

    if (!sessionArg) {
      throw new Error(
        `No saved pi session found for task "${params.taskId}" in ${task.sessionDir}`,
      );
    }

    let model = task.model;
    let modelTier = task.modelTier;
    let modelSource = task.modelSource;
    let thinking = params.thinking ?? task.thinking;

    if (params.model?.trim() || params.tier) {
      const effective = loadEffectiveConfig(this.store.dataDir, task.repoRoot);
      const resolved = resolveExecutionModel({
        explicitModel: params.model,
        explicitThinking: params.thinking,
        tier: params.tier ?? task.modelTier,
        toolProfile: task.toolProfile,
        effective,
        fallbackAutoModel: () => this.resolveFallbackAutoModel(),
      });
      model = resolved.model;
      modelTier = resolved.tier;
      modelSource = resolved.modelSource;
      thinking = resolved.thinking;

      this.store.updateTask(task.taskId, (t) => {
        t.model = model;
        t.modelTier = modelTier;
        t.modelSource = modelSource;
        t.thinking = thinking;
      });
    }

    const proc = this.spawnPiRun(task, {
      kind: "resume",
      prompt: params.message,
      sessionArg,
      model,
      modelTier,
      modelSource,
      thinking,
      maxRuntimeSeconds: params.maxRuntimeSeconds ?? 1800,
    });

    if (params.wait === false) {
      return this.store.getTask(params.taskId)!;
    }
    return this.awaitWithTimeout(
      params.taskId,
      proc.completionPromise,
      params.waitTimeoutSeconds ?? 300,
    );
  }

  async waitForTasks(
    taskIds: string[],
    timeoutSeconds = 300,
  ): Promise<{ tasks: TaskRecord[]; timedOut: boolean }> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    const pending = taskIds
      .map((id) => this.active.get(id)?.completionPromise)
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

    const tasks = taskIds
      .map((id) => this.store.getTask(id))
      .filter((t): t is TaskRecord => Boolean(t));
    return { tasks, timedOut };
  }

  async stopTask(taskId: string): Promise<TaskRecord> {
    const activeProc = this.active.get(taskId);
    if (!activeProc) {
      const existing = this.store.getTask(taskId);
      if (!existing) throw new Error(`Task not found: ${taskId}`);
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

  getDiff(taskId: string, includePatch = false): DiffSummary {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return computeDiff(task, { includePatch });
  }

  recordReview(
    taskId: string,
    review: Omit<ReviewRound, "round" | "recordedAt">,
  ): { task: TaskRecord; circuitBreakerHit: boolean } {
    let circuitBreakerHit = false;
    const updated = this.store.updateTask(taskId, (task) => {
      const nextRound = task.reviews.length + 1;
      const round: ReviewRound = {
        ...review,
        round: nextRound,
        recordedAt: new Date().toISOString(),
      };
      task.reviews.push(round);
      const failRounds = task.reviews.filter((r) => r.verdict === "FAIL").length;
      circuitBreakerHit = failRounds >= task.maxReviewRounds;
    });
    return { task: updated, circuitBreakerHit };
  }

  cleanupTask(
    taskId: string,
    options: { deleteBranch?: boolean; force?: boolean } = {},
  ): { task: TaskRecord; removedWorktree: boolean; deletedBranch: boolean } {
    if (this.active.has(taskId)) {
      throw new Error(`Cannot clean up running task "${taskId}". Stop it first.`);
    }
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    let removedWorktree = false;
    let deletedBranch = false;
    if (task.worktree && task.repoRoot && task.worktreePath) {
      const res = cleanupWorktree(task.repoRoot, task.worktreePath, task.branch, options);
      removedWorktree = res.removedWorktree;
      deletedBranch = res.deletedBranch;
    }

    const updated = this.store.updateTask(taskId, (t) => {
      t.cleanedUpAt = new Date().toISOString();
    });
    return { task: updated, removedWorktree, deletedBranch };
  }

  private async awaitWithTimeout(
    taskId: string,
    completionPromise: Promise<TaskRecord>,
    waitTimeoutSeconds: number,
  ): Promise<TaskRecord> {
    if (waitTimeoutSeconds <= 0) {
      return this.store.getTask(taskId)!;
    }
    const sentinel = Symbol("wait-timeout");
    const outcome = await Promise.race([
      completionPromise,
      new Promise<typeof sentinel>((resolve) =>
        setTimeout(() => resolve(sentinel), waitTimeoutSeconds * 1000),
      ),
    ]);
    if (outcome === sentinel) {
      return this.store.getTask(taskId)!;
    }
    return outcome;
  }

  private spawnPiRun(
    task: TaskRecord,
    opts: {
      kind: "dispatch" | "resume";
      prompt: string;
      sessionArg?: string;
      model: string;
      modelTier?: ModelTier;
      modelSource?: string;
      thinking?: ThinkingLevel;
      maxRuntimeSeconds: number;
    },
  ): ActiveProcess {
    const workdir = task.worktreePath ?? task.cwd;
    const piBinary = resolvePiBinary();
    const argv: string[] = [
      "-p",
      "--mode",
      "json",
      "--model",
      opts.model,
      "--tools",
      task.tools,
      "--session-dir",
      task.sessionDir,
    ];

    if (opts.thinking) {
      argv.push("--thinking", opts.thinking);
    }
    if (opts.sessionArg) {
      argv.push("--session", opts.sessionArg);
    }
    if (task.isolateContext) {
      argv.push("--no-extensions", "--no-mcp");
      if (!task.keepProjectContext) {
        argv.push("--no-context-files");
      }
    }
    argv.push("--", opts.prompt);

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (task.keepProjectContext || !task.isolateContext) {
      env.PI_KANDER_RULES = "0";
    }

    const runNumber = task.runs.length + 1;
    const startedAt = new Date().toISOString();

    this.store.updateTask(task.taskId, (t) => {
      t.status = "running";
      t.lastError = undefined;
      t.runs.push({
        runNumber,
        kind: opts.kind,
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
    });

    const child = spawn(piBinary, argv, {
      cwd: workdir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const activeState: ActiveProcess = {
      child,
      manuallyStopped: false,
      timedOut: false,
      completionPromise: Promise.resolve(task),
    };

    const parser = new PiJsonStreamParser();
    const stderrStream = fs.createWriteStream(this.store.stderrPath(task.taskId), { flags: "a" });
    child.stderr.pipe(stderrStream);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const entry = parser.feedLine(line);
      if (entry) {
        this.store.appendEvent(task.taskId, entry);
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
        this.active.delete(task.taskId);

        const summary = parser.getSummary();
        const outcome = spawnError
          ? { status: "failed" as const, reason: spawnError.message }
          : evaluateRunOutcome({
              exitCode,
              signal,
              manuallyStopped: activeState.manuallyStopped,
              timedOut: activeState.timedOut,
              summary,
            });

        const endedAt = new Date().toISOString();
        const sessionFile = this.store.findSessionFile(task.sessionDir, summary.sessionId);

        const updated = this.store.updateTask(task.taskId, (t) => {
          t.status = outcome.status;
          t.lastError = outcome.reason;
          if (summary.sessionId) t.sessionId = summary.sessionId;
          if (sessionFile) t.sessionFile = sessionFile;

          const run: RunRecord | undefined = t.runs[t.runs.length - 1];
          if (run) {
            run.endedAt = endedAt;
            run.status = outcome.status;
            run.exitCode = exitCode;
            run.signal = signal;
            run.stopReason = summary.lastStopReason;
            run.settledAborted = summary.settledAborted;
            run.failureReason = outcome.reason;
            run.sessionId = summary.sessionId ?? t.sessionId;
            run.sessionFile = sessionFile ?? t.sessionFile;
            run.finalResponse = summary.finalResponse;
            run.usage = summary.usage;
            run.toolCallCount = summary.toolCallCount;
            run.toolErrorCount = summary.toolErrorCount;
          }
        });

        this.store.appendEvent(task.taskId, {
          seq: Date.now(),
          timestamp: endedAt,
          kind: "system",
          isError: outcome.status !== "completed",
          message:
            outcome.status === "completed"
              ? `Run #${runNumber} completed (${summary.toolCallCount} tool calls)`
              : `Run #${runNumber} ${outcome.status}: ${outcome.reason ?? "unknown"}`,
        });

        resolve(updated);
      };

      child.on("error", (err) => finalize(null, null, err));
      child.on("close", (code, signal) => finalize(code, signal));
    });

    this.active.set(task.taskId, activeState);
    return activeState;
  }
}
