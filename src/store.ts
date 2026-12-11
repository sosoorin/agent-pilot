import * as fs from "node:fs";
import * as path from "node:path";
import { assertSafeCompareId } from "./compare.js";
import { DEFAULT_MAX_REVIEW_ROUNDS } from "./config.js";
import { assertSafeProjectId, canonicalizeExistingPath, deriveProjectForTask } from "./project.js";
import type {
  CompareRecord,
  ProjectIdentity,
  ProjectSummary,
  ReviewGateSummary,
  TaskRecord,
  TimelineEntry,
} from "./types.js";

const TASK_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

/**
 * A completed task counts as settled (safe to batch-archive) once its output
 * is durable: merged, its worktree cleaned up, research-only (no worktree
 * expectation), or — for in-place tasks — its review gate is closed.
 */
export function isTaskSettled(
  task: Pick<TaskRecord, "status" | "mergedAt" | "cleanedUpAt" | "worktree" | "taskKind">,
  reviewGate?: Pick<ReviewGateSummary, "closed">,
): boolean {
  if (task.status !== "completed") return false;
  return (
    Boolean(task.mergedAt) ||
    Boolean(task.cleanedUpAt) ||
    task.taskKind === "research" ||
    (!task.worktree && (reviewGate ? reviewGate.closed : true))
  );
}

/** True when `p` exists as any dirent (incl. a dangling symlink): never follows. */
function pathExistsNoFollow(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function assertSafeTaskId(taskId: string): void {
  if (
    typeof taskId !== "string" ||
    taskId === "." ||
    taskId === ".." ||
    !TASK_ID_PATTERN.test(taskId)
  ) {
    throw new Error(`Invalid taskId: ${taskId}`);
  }
}

/** Fails closed unless `target` is strictly inside `root` (no traversal). */
function assertInsideRoot(root: string, target: string, label: string): void {
  const rel = path.relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes the store root: ${target}`);
  }
}

/** Non-symlink directory names directly under `root` (empty when absent). */
function listDirNames(root: string): string[] {
  try {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
  } catch {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    names.push(entry.name);
  }
  return names;
}

/**
 * Persistent file-backed store for Agent Pilot tasks under `--data_dir`.
 * Tasks are isolated per Kander-style project under
 * `projects/<projectId>/tasks/<taskId>/`; the legacy flat `tasks/` layout is
 * only kept for boot migration and read-only fallback. All writes are atomic
 * (tmp + rename) so crashes never leave partial metadata.
 */
export class TaskStore {
  readonly dataDir: string;
  readonly projectsRoot: string;
  /** @deprecated Legacy flat layout root; kept for migration/read fallback. */
  readonly tasksRoot: string;
  readonly legacyTasksRoot: string;
  /** @deprecated Legacy flat worktree root; no longer used for new tasks. */
  readonly worktreesRoot: string;
  readonly legacyWorktreesRoot: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.projectsRoot = path.join(this.dataDir, "projects");
    this.tasksRoot = path.join(this.dataDir, "tasks");
    this.legacyTasksRoot = this.tasksRoot;
    this.worktreesRoot = path.join(this.dataDir, "worktrees");
    this.legacyWorktreesRoot = this.worktreesRoot;
    fs.mkdirSync(this.projectsRoot, { recursive: true });
  }

  projectDir(projectId: string): string {
    assertSafeProjectId(projectId);
    const dir = path.join(this.projectsRoot, projectId);
    assertInsideRoot(this.projectsRoot, dir, `Project directory "${projectId}"`);
    return dir;
  }

  projectTasksRoot(projectId: string): string {
    return path.join(this.projectDir(projectId), "tasks");
  }

  projectWorktreesRoot(projectId: string): string {
    return path.join(this.projectDir(projectId), "worktrees");
  }

  projectComparesRoot(projectId: string): string {
    return path.join(this.projectDir(projectId), "compares");
  }

  compareJsonPath(compareId: string, projectId: string): string {
    assertSafeCompareId(compareId);
    const root = this.projectComparesRoot(projectId);
    const target = path.join(root, `${compareId}.json`);
    assertInsideRoot(root, target, `Compare record "${projectId}/${compareId}"`);
    return target;
  }

  projectMetaPath(projectId: string): string {
    return path.join(this.projectDir(projectId), "project.json");
  }

  taskDir(taskId: string, projectId?: string): string {
    assertSafeTaskId(taskId);
    if (projectId !== undefined) {
      const tasksRoot = this.projectTasksRoot(projectId);
      const dir = path.join(tasksRoot, taskId);
      assertInsideRoot(tasksRoot, dir, `Task directory "${projectId}/${taskId}"`);
      return dir;
    }
    const dir = path.join(this.legacyTasksRoot, taskId);
    assertInsideRoot(this.legacyTasksRoot, dir, `Legacy task directory "${taskId}"`);
    return dir;
  }

  sessionsDir(taskId: string, projectId?: string): string {
    return path.join(this.taskDir(taskId, projectId), "sessions");
  }

  /**
   * Locates the physical directory of a task without mutating anything:
   * scans every project's tasks directory for `taskId` first, then falls back
   * to the unmigrated legacy flat layout. Returns the legacy path as
   * construction fallback.
   */
  private resolveTaskDir(taskId: string, projectId?: string): string {
    if (projectId !== undefined) {
      return this.taskDir(taskId, projectId);
    }
    assertSafeTaskId(taskId);
    for (const pid of this.listProjectIds()) {
      const candidate = this.taskDir(taskId, pid);
      try {
        if (fs.lstatSync(candidate).isDirectory()) return candidate;
      } catch {
        // Not stored in this project.
      }
    }
    return this.taskDir(taskId);
  }

  private taskJsonPath(taskId: string, projectId?: string): string {
    return path.join(this.resolveTaskDir(taskId, projectId), "task.json");
  }

  private eventsPath(taskId: string, projectId?: string): string {
    return path.join(this.resolveTaskDir(taskId, projectId), "events.jsonl");
  }

  briefPath(taskId: string, projectId?: string): string {
    return path.join(this.resolveTaskDir(taskId, projectId), "brief.md");
  }

  planPath(taskId: string, projectId?: string): string {
    return path.join(this.resolveTaskDir(taskId, projectId), "plan.md");
  }

  stderrPath(taskId: string, projectId?: string): string {
    return path.join(this.resolveTaskDir(taskId, projectId), "stderr.log");
  }

  private writeJsonAtomic(target: string, value: unknown): void {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  /**
   * Ensures `target` is a real non-symlink directory and that every segment
   * strictly inside `anchorRoot` (defaulting to `this.dataDir`) is a real
   * non-symlink directory, never checking parents above the anchor so system
   * symlinks like `/var -> /private/var` on macOS remain valid.
   */
  private ensureSafeDir(
    target: string,
    label: string,
    anchorRoot?: string,
    checkAnchor = true,
  ): void {
    const anchor = path.resolve(anchorRoot ?? this.dataDir);
    const resolvedTarget = path.resolve(target);

    if (checkAnchor) {
      let anchorStat: fs.Stats;
      try {
        anchorStat = fs.lstatSync(anchor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT" && anchor === this.dataDir) {
          fs.mkdirSync(anchor, { recursive: true });
          anchorStat = fs.lstatSync(anchor);
        } else {
          throw err;
        }
      }
      if (anchorStat.isSymbolicLink() || !anchorStat.isDirectory()) {
        throw new Error(`Refusing symlinked or non-directory ${label} root: ${anchor}`);
      }
    }

    assertInsideRoot(anchor, resolvedTarget, label);
    const rel = path.relative(anchor, resolvedTarget);
    const segments = rel.split(path.sep).filter((s) => s.length > 0);
    let current = anchor;
    for (const segment of segments) {
      current = path.join(current, segment);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
        fs.mkdirSync(current);
        stat = fs.lstatSync(current);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing symlinked or non-directory ${label}: ${current}`);
      }
    }
  }

  /** Reads `project.json` for a project, or null when absent/corrupt/symlinked. */
  getProject(projectId: string): ProjectIdentity | null {
    try {
      assertSafeProjectId(projectId);
      const rootStat = fs.lstatSync(this.projectsRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
      const dir = this.projectDir(projectId);
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
      const metaPath = this.projectMetaPath(projectId);
      const metaStat = fs.lstatSync(metaPath);
      if (metaStat.isSymbolicLink() || !metaStat.isFile()) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as ProjectIdentity;
      return meta &&
        typeof meta.projectId === "string" &&
        typeof meta.projectName === "string" &&
        typeof meta.projectRoot === "string"
        ? meta
        : null;
    } catch {
      return null;
    }
  }

  /** Atomically creates/updates `project.json` and the project directory layout. */
  ensureProject(project: ProjectIdentity): void {
    assertSafeProjectId(project.projectId);
    this.ensureSafeDir(this.projectsRoot, "projects root");
    const dir = this.projectDir(project.projectId);
    assertInsideRoot(this.projectsRoot, dir, `Project directory "${project.projectId}"`);
    this.ensureSafeDir(dir, "project directory", this.projectsRoot);
    this.ensureSafeDir(path.join(dir, "tasks"), "project tasks directory", dir);
    this.ensureSafeDir(path.join(dir, "worktrees"), "project worktrees directory", dir);
    const metaPath = this.projectMetaPath(project.projectId);
    try {
      const stat = fs.lstatSync(metaPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing symlinked or non-file project metadata: ${metaPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    this.writeJsonAtomic(metaPath, {
      projectId: project.projectId,
      projectName: project.projectName,
      projectRoot: project.projectRoot,
      isGitRepo: project.isGitRepo,
    });
  }

  createTask(task: TaskRecord, briefMarkdown: string): void {
    if (!task.projectId || !task.projectName || !task.projectRoot) {
      const identity = deriveProjectForTask(task);
      task.projectId = task.projectId || identity.projectId;
      task.projectName = task.projectName || identity.projectName;
      task.projectRoot = task.projectRoot || identity.projectRoot;
    }
    this.ensureProject({
      projectId: task.projectId,
      projectName: task.projectName,
      projectRoot: task.projectRoot,
      isGitRepo: task.isGitRepo,
    });
    const dir = this.taskDir(task.taskId, task.projectId);
    this.ensureSafeDir(dir, "task directory", this.projectTasksRoot(task.projectId));

    const resolvedSessionDir = path.resolve(task.sessionDir);
    const relToData = path.relative(this.dataDir, resolvedSessionDir);
    const sessionInsideDataDir =
      relToData !== "" &&
      relToData !== ".." &&
      !relToData.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relToData);
    if (sessionInsideDataDir) {
      this.ensureSafeDir(resolvedSessionDir, "session directory", this.dataDir);
    } else {
      this.ensureSafeDir(
        resolvedSessionDir,
        "session directory",
        path.dirname(resolvedSessionDir),
        false,
      );
    }

    const briefFile = path.join(dir, "brief.md");
    try {
      const briefStat = fs.lstatSync(briefFile);
      if (briefStat.isSymbolicLink() || !briefStat.isFile()) {
        throw new Error(`Refusing symlinked or non-file brief path: ${briefFile}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    fs.writeFileSync(briefFile, briefMarkdown, "utf8");
    this.writeTaskAtomic(task);
  }

  writeTaskAtomic(task: TaskRecord): void {
    // Route through the record's projectId when its project directory exists
    // (the normal path) to avoid a cross-project directory scan; the scan
    // fallback covers records whose normalized projectId has no directory yet
    // (e.g. an unmigrated legacy task read via the read-only fallback).
    let target = this.taskJsonPath(task.taskId);
    if (task.projectId) {
      const taskDirectory = this.taskDir(task.taskId, task.projectId);
      try {
        const stat = fs.lstatSync(taskDirectory);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing symlinked task directory: ${taskDirectory}`);
        }
        if (stat.isDirectory()) {
          target = path.join(taskDirectory, "task.json");
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }
    this.writeJsonAtomic(target, task);
  }

  /** Strict project-scoped lookup: only `projects/<projectId>/tasks/<taskId>`. */
  getTaskInProject(projectId: string, taskId: string): TaskRecord | null {
    try {
      assertSafeProjectId(projectId);
      assertSafeTaskId(taskId);
      const projectsStat = fs.lstatSync(this.projectsRoot);
      if (projectsStat.isSymbolicLink() || !projectsStat.isDirectory()) return null;
      const projDir = this.projectDir(projectId);
      const projStat = fs.lstatSync(projDir);
      if (projStat.isSymbolicLink() || !projStat.isDirectory()) return null;
      const tasksRoot = this.projectTasksRoot(projectId);
      const tasksStat = fs.lstatSync(tasksRoot);
      if (tasksStat.isSymbolicLink() || !tasksStat.isDirectory()) return null;
      const tDir = this.taskDir(taskId, projectId);
      const tDirStat = fs.lstatSync(tDir);
      if (tDirStat.isSymbolicLink() || !tDirStat.isDirectory()) return null;
      const target = path.join(tDir, "task.json");
      const targetStat = fs.lstatSync(target);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) return null;
      return this.readTaskJson(target, projectId);
    } catch {
      return null;
    }
  }

  getTask(taskId: string, projectId?: string): TaskRecord | null {
    if (projectId !== undefined) {
      return this.getTaskInProject(projectId, taskId);
    }
    assertSafeTaskId(taskId);
    for (const pid of this.listProjectIds()) {
      const task = this.getTaskInProject(pid, taskId);
      if (task) return task;
    }
    // Read-only fallback to an unmigrated legacy flat-layout task.
    const legacyTarget = path.join(this.taskDir(taskId), "task.json");
    if (fs.existsSync(legacyTarget)) {
      return this.readTaskJson(legacyTarget);
    }
    return null;
  }

  /**
   * Parses and normalizes one `task.json`. Legacy records are normalized
   * in-memory (engine, per-role review rounds/limits, project identity)
   * without mutating the file on disk. When `expectedProjectId` is given, a
   * persisted `projectId` that disagrees with the containing project directory
   * fails closed (null) instead of trusting tampered metadata.
   */
  private readTaskJson(target: string, expectedProjectId?: string): TaskRecord | null {
    try {
      const task = JSON.parse(fs.readFileSync(target, "utf8")) as TaskRecord;
      if (
        expectedProjectId !== undefined &&
        typeof task.projectId === "string" &&
        task.projectId.length > 0 &&
        task.projectId !== expectedProjectId
      ) {
        return null;
      }
      // Persisted legacy (pi-pilot era) records have no engine field.
      if (!task.engine) task.engine = "pi";
      if (Array.isArray(task.runs)) {
        for (const run of task.runs) {
          if (run && !run.engine) {
            run.engine = task.engine;
          }
        }
      }
      // Legacy records stored a single shared maxReviewRounds limit; normalize
      // in-memory to per-role limits without mutating the file on disk.
      const legacyMax =
        typeof task.maxReviewRounds === "number" &&
        Number.isFinite(task.maxReviewRounds) &&
        task.maxReviewRounds >= 1
          ? task.maxReviewRounds
          : DEFAULT_MAX_REVIEW_ROUNDS;
      if (
        typeof task.maxPmqaRounds !== "number" ||
        !Number.isFinite(task.maxPmqaRounds) ||
        task.maxPmqaRounds < 1
      ) {
        task.maxPmqaRounds = legacyMax;
      }
      if (
        typeof task.maxSecurityRounds !== "number" ||
        !Number.isFinite(task.maxSecurityRounds) ||
        task.maxSecurityRounds < 1
      ) {
        task.maxSecurityRounds = legacyMax;
      }
      // Legacy records numbered review rounds globally; rewrite them in-memory
      // to per-role 1..n ordinals (never persisted by this read).
      if (Array.isArray(task.reviews)) {
        const counters = new Map<string, number>();
        for (const review of task.reviews) {
          const next = (counters.get(review.role) ?? 0) + 1;
          counters.set(review.role, next);
          review.round = next;
        }
      }
      // Legacy records predate project isolation; normalize the project
      // identity in-memory (derived records skip this via the fast path).
      if (!task.projectId || !task.projectName || !task.projectRoot) {
        const identity = deriveProjectForTask(task);
        task.projectId = task.projectId || identity.projectId;
        task.projectName = task.projectName || identity.projectName;
        task.projectRoot = task.projectRoot || identity.projectRoot;
      }
      return task;
    } catch {
      return null;
    }
  }

  updateTask(taskId: string, mutator: (task: TaskRecord) => void, projectId?: string): TaskRecord {
    const current = this.getTask(taskId, projectId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }
    mutator(current);
    current.updatedAt = new Date().toISOString();
    if (!current.projectId || !current.projectName || !current.projectRoot) {
      const identity = deriveProjectForTask(current);
      current.projectId = current.projectId || identity.projectId;
      current.projectName = current.projectName || identity.projectName;
      current.projectRoot = current.projectRoot || identity.projectRoot;
    }
    this.writeTaskAtomic(current);
    return current;
  }

  /** Soft-archives (or unarchives) a task by setting/clearing `archivedAt`. */
  archiveTask(taskId: string, archived: boolean, projectId?: string): TaskRecord {
    return this.updateTask(
      taskId,
      (t) => {
        t.archivedAt = archived ? new Date().toISOString() : undefined;
      },
      projectId,
    );
  }

  unarchiveTask(taskId: string, projectId?: string): TaskRecord {
    return this.archiveTask(taskId, false, projectId);
  }

  /**
   * Validates `projects/<projectId>/compares` with `lstatSync` (never following
   * symlinks). When `create` is true, initializes the directory on demand.
   */
  private resolveSafeComparesRoot(
    projectId: string,
    options: { create: boolean; throwOnInvalid: boolean },
  ): string | null {
    assertSafeProjectId(projectId);
    try {
      const prStat = fs.lstatSync(this.projectsRoot);
      if (prStat.isSymbolicLink() || !prStat.isDirectory()) {
        if (options.throwOnInvalid) {
          throw new Error(`Refusing symlinked or non-directory projects root: ${this.projectsRoot}`);
        }
        return null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        if (options.throwOnInvalid) throw err;
        return null;
      }
      if (!options.create) return null;
    }
    const projectDir = this.projectDir(projectId);
    try {
      const pStat = fs.lstatSync(projectDir);
      if (pStat.isSymbolicLink() || !pStat.isDirectory()) {
        if (options.throwOnInvalid) {
          throw new Error(`Refusing symlinked or non-directory project directory: ${projectDir}`);
        }
        return null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        if (options.throwOnInvalid) throw err;
        return null;
      }
      if (!options.create) return null;
    }

    const root = this.projectComparesRoot(projectId);
    try {
      const stat = fs.lstatSync(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        if (options.throwOnInvalid) {
          throw new Error(`Refusing symlinked or non-directory compares directory: ${root}`);
        }
        return null;
      }
      return root;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        if (options.throwOnInvalid) throw err;
        return null;
      }
      if (!options.create) return null;
    }
    fs.mkdirSync(root, { recursive: true });
    const createdStat = fs.lstatSync(root);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error(`Refusing symlinked or non-directory compares directory: ${root}`);
    }
    return root;
  }

  /**
   * Reads and validates one `<compareId>.json` without following symlinks.
   * Fails closed (null) on symlinks, non-regular files, invalid IDs, or
   * tampered `projectId` metadata.
   */
  private readCompareJson(target: string, expectedProjectId: string): CompareRecord | null {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    try {
      const record = JSON.parse(fs.readFileSync(target, "utf8")) as CompareRecord;
      if (!record || typeof record !== "object") return null;
      assertSafeCompareId(record.compareId);
      if (path.basename(target) !== `${record.compareId}.json`) return null;
      if (typeof record.projectId !== "string" || record.projectId !== expectedProjectId) {
        return null;
      }
      return {
        ...record,
        rubric: Array.isArray(record.rubric) ? record.rubric : [],
        candidateTaskIds: Array.isArray(record.candidateTaskIds) ? record.candidateTaskIds : [],
        candidateSpecs: Array.isArray(record.candidateSpecs) ? record.candidateSpecs : [],
        judgeNotes: Array.isArray(record.judgeNotes) ? record.judgeNotes : [],
      };
    } catch {
      return null;
    }
  }

  /** Atomically persists a compare record under `projects/<projectId>/compares/<compareId>.json`. */
  saveCompare(record: CompareRecord): void {
    assertSafeCompareId(record.compareId);
    assertSafeProjectId(record.projectId);
    if (!this.getProject(record.projectId)) {
      this.ensureProject({
        projectId: record.projectId,
        projectName: record.projectName,
        projectRoot: record.projectRoot,
        isGitRepo: fs.existsSync(path.join(record.projectRoot, ".git")),
      });
    }
    const root = this.resolveSafeComparesRoot(record.projectId, {
      create: true,
      throwOnInvalid: true,
    });
    if (!root) {
      throw new Error(`Unable to resolve compares directory for project "${record.projectId}".`);
    }
    const target = this.compareJsonPath(record.compareId, record.projectId);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing to write through symlinked or non-file compare path: ${target}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    this.writeJsonAtomic(target, record);
  }

  /** Loads one compare record by ID (scoped to `projectId` when provided). */
  getCompare(compareId: string, projectId?: string): CompareRecord | null {
    assertSafeCompareId(compareId);
    if (projectId !== undefined) {
      assertSafeProjectId(projectId);
      const root = this.resolveSafeComparesRoot(projectId, {
        create: false,
        throwOnInvalid: false,
      });
      if (!root) return null;
      const target = this.compareJsonPath(compareId, projectId);
      return this.readCompareJson(target, projectId);
    }
    for (const pid of this.listProjectIds()) {
      const found = this.getCompare(compareId, pid);
      if (found) return found;
    }
    return null;
  }

  /** Lists compare records, newest first (scoped to `projectId` when provided). */
  listCompares(projectId?: string): CompareRecord[] {
    const out: CompareRecord[] = [];
    const seen = new Set<string>();

    const collectProject = (pid: string): void => {
      const root = this.resolveSafeComparesRoot(pid, {
        create: false,
        throwOnInvalid: false,
      });
      if (!root) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
        const compareId = entry.name.slice(0, -".json".length);
        try {
          assertSafeCompareId(compareId);
        } catch {
          continue;
        }
        const target = this.compareJsonPath(compareId, pid);
        const rec = this.readCompareJson(target, pid);
        if (!rec || seen.has(rec.compareId)) continue;
        seen.add(rec.compareId);
        out.push(rec);
      }
    };

    if (projectId !== undefined) {
      assertSafeProjectId(projectId);
      collectProject(projectId);
    } else {
      for (const pid of this.listProjectIds()) {
        collectProject(pid);
      }
    }

    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Permanently removes `<compareId>.json` without following symlinks.
   * Refuses symlinked `compares/` directories and symlinked JSON targets.
   */
  deleteCompare(compareId: string, projectId?: string): boolean {
    assertSafeCompareId(compareId);
    const deleteInProject = (pid: string): boolean => {
      const root = this.resolveSafeComparesRoot(pid, {
        create: false,
        throwOnInvalid: true,
      });
      if (!root) return false;
      const target = this.compareJsonPath(compareId, pid);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to delete a symlinked compare record: ${target}`);
      }
      if (!stat.isFile()) {
        throw new Error(`Refusing to delete non-regular compare record: ${target}`);
      }
      fs.unlinkSync(target);
      return true;
    };

    if (projectId !== undefined) {
      assertSafeProjectId(projectId);
      return deleteInProject(projectId);
    }
    for (const pid of this.listProjectIds()) {
      if (deleteInProject(pid)) return true;
    }
    return false;
  }

  /**
   * Permanently removes a task directory. The physical directory is resolved
   * with `lstatSync` (never following symlinks), must be strictly inside the
   * owning project's tasks root (or the legacy flat root), and a symlinked
   * target is refused outright. Returns false when no task directory exists.
   */
  deleteTask(taskId: string, projectId?: string): boolean {
    assertSafeTaskId(taskId);
    let dir: string | undefined;
    if (projectId !== undefined) {
      assertSafeProjectId(projectId);
      dir = this.existingTaskDirNoFollow(taskId, this.projectTasksRoot(projectId));
    } else {
      for (const pid of this.listProjectIds()) {
        dir = this.existingTaskDirNoFollow(taskId, this.projectTasksRoot(pid));
        if (dir) break;
      }
      dir ??= this.existingTaskDirNoFollow(taskId, this.legacyTasksRoot);
    }
    if (!dir) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** The task dir under `root` only when it is a real directory (no symlink follow). */
  private existingTaskDirNoFollow(taskId: string, root: string): string | undefined {
    const dir = path.join(root, taskId);
    assertInsideRoot(root, dir, `Task directory "${taskId}"`);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      return undefined;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to delete a symlinked task directory: ${dir}`);
    }
    return stat.isDirectory() ? dir : undefined;
  }

  /** Valid, non-symlink project directory ids under `projectsRoot`. */
  private listProjectIds(): string[] {
    const ids: string[] = [];
    for (const name of listDirNames(this.projectsRoot)) {
      try {
        assertSafeProjectId(name);
      } catch {
        continue;
      }
      ids.push(name);
    }
    return ids;
  }

  /**
   * Lists tasks, newest first. Archived tasks are included by default so
   * existing callers stay backwards compatible; pass `includeArchived: false`
   * to omit them.
   */
  listTasks(projectId?: string, options?: { includeArchived?: boolean }): TaskRecord[] {
    const includeArchived = options?.includeArchived ?? true;
    const tasks: TaskRecord[] = [];
    const seen = new Set<string>();
    const push = (task: TaskRecord | null): void => {
      if (!task || seen.has(task.taskId)) return;
      if (!includeArchived && Boolean(task.archivedAt)) return;
      seen.add(task.taskId);
      tasks.push(task);
    };

    if (projectId !== undefined) {
      assertSafeProjectId(projectId);
      const root = this.projectTasksRoot(projectId);
      for (const name of listDirNames(root)) {
        try {
          assertSafeTaskId(name);
        } catch {
          continue;
        }
        push(this.readTaskJson(path.join(root, name, "task.json"), projectId));
      }
      return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    for (const pid of this.listProjectIds()) {
      const root = this.projectTasksRoot(pid);
      for (const name of listDirNames(root)) {
        try {
          assertSafeTaskId(name);
        } catch {
          continue;
        }
        push(this.readTaskJson(path.join(root, name, "task.json")));
      }
    }
    // Unmigrated legacy flat-layout tasks, deduplicated by taskId.
    for (const name of listDirNames(this.legacyTasksRoot)) {
      try {
        assertSafeTaskId(name);
      } catch {
        continue;
      }
      if (seen.has(name)) continue;
      push(this.readTaskJson(path.join(this.legacyTasksRoot, name, "task.json")));
    }
    return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Per-project summaries for the console project switcher. */
  listProjects(): ProjectSummary[] {
    const summaries = new Map<string, ProjectSummary>();
    for (const pid of this.listProjectIds()) {
      const meta = this.getProject(pid);
      summaries.set(pid, {
        projectId: pid,
        projectName: meta?.projectName ?? pid,
        projectRoot: meta?.projectRoot ?? "",
        isGitRepo: meta?.isGitRepo ?? false,
        taskCount: 0,
        runningCount: 0,
        blockedCount: 0,
        archivedCount: 0,
      });
    }
    for (const task of this.listTasks()) {
      let summary = summaries.get(task.projectId);
      if (!summary) {
        summary = {
          projectId: task.projectId,
          projectName: task.projectName,
          projectRoot: task.projectRoot,
          isGitRepo: task.isGitRepo,
          taskCount: 0,
          runningCount: 0,
          blockedCount: 0,
          archivedCount: 0,
        };
        summaries.set(task.projectId, summary);
      }
      summary.taskCount += 1;
      if (task.archivedAt) summary.archivedCount += 1;
      if (task.status === "running") summary.runningCount += 1;
      if (task.status === "blocked") summary.blockedCount += 1;
      if (!summary.lastUpdatedAt || task.updatedAt > summary.lastUpdatedAt) {
        summary.lastUpdatedAt = task.updatedAt;
      }
    }
    return [...summaries.values()].sort((a, b) => {
      // Active projects (with a lastUpdatedAt) always sort before empty ones,
      // newest first; empty projects tie-break deterministically by name then id.
      if (a.lastUpdatedAt && b.lastUpdatedAt && a.lastUpdatedAt !== b.lastUpdatedAt) {
        return b.lastUpdatedAt.localeCompare(a.lastUpdatedAt);
      }
      if (a.lastUpdatedAt && !b.lastUpdatedAt) return -1;
      if (!a.lastUpdatedAt && b.lastUpdatedAt) return 1;
      return a.projectName.localeCompare(b.projectName) || a.projectId.localeCompare(b.projectId);
    });
  }

  appendEvent(taskId: string, entry: TimelineEntry, projectId?: string): void {
    fs.appendFileSync(this.eventsPath(taskId, projectId), `${JSON.stringify(entry)}\n`, "utf8");
  }

  readEvents(taskId: string, limit = 100, projectId?: string): TimelineEntry[] {
    const file = this.eventsPath(taskId, projectId);
    if (!fs.existsSync(file)) return [];
    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    const out: TimelineEntry[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as TimelineEntry);
      } catch {
        // Ignore malformed trailing lines if a write raced.
      }
    }
    return out;
  }

  readBrief(taskId: string, projectId?: string): string {
    const file = this.briefPath(taskId, projectId);
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8");
  }

  writePlanMarkdown(taskId: string, markdown: string, projectId?: string): void {
    const target = this.planPath(taskId, projectId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, markdown, "utf8");
    fs.renameSync(tmp, target);
  }

  readPlanMarkdown(taskId: string, projectId?: string): string {
    const file = this.planPath(taskId, projectId);
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8");
  }

  readStderrTail(taskId: string, maxBytes = 8192, projectId?: string): string {
    const file = this.stderrPath(taskId, projectId);
    if (!fs.existsSync(file)) return "";
    const stat = fs.statSync(file);
    if (stat.size === 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  findSessionFile(sessionDir: string, sessionId?: string): string | undefined {
    if (!fs.existsSync(sessionDir)) return undefined;
    const files = fs
      .readdirSync(sessionDir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => path.join(sessionDir, name));
    if (files.length === 0) return undefined;
    if (sessionId) {
      const matched = files.find((f) => path.basename(f).includes(sessionId));
      if (matched) return matched;
    }
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return files[0];
  }

  /**
   * Reconciles any tasks left in `running` state from a prior server process
   * across every project.
   */
  reconcileOnBoot(): number {
    let fixed = 0;
    const now = new Date().toISOString();
    for (const task of this.listTasks()) {
      if (task.status === "running") {
        const lastRun = task.runs[task.runs.length - 1];
        const isAttachedStage = lastRun?.kind === "stage";

        if (isAttachedStage) {
          if (lastRun.status === "running") {
            lastRun.status = "stopped";
            lastRun.endedAt = now;
            lastRun.failureReason = "Interrupted by MCP server restart";
          }
          const hasPriorCompletedPrimary = task.runs.some(
            (r) => r.kind !== "stage" && r.status === "completed",
          );
          const restoredStatus =
            task.stageBaseStatus && task.stageBaseStatus !== "running"
              ? task.stageBaseStatus
              : hasPriorCompletedPrimary
                ? "completed"
                : "stopped";
          task.status = restoredStatus;
          task.activeStage = undefined;
          task.stageBaseStatus = undefined;
          task.updatedAt = now;
          task.lastError = "Interrupted by MCP server restart";
          this.writeTaskAtomic(task);
          this.appendEvent(
            task.taskId,
            {
              seq: Date.now(),
              timestamp: now,
              kind: "system",
              isError: true,
              runNumber: lastRun.runNumber,
              stage: lastRun.stage,
              engine: lastRun.engine,
              message: "Interrupted by MCP server restart",
            },
            task.projectId,
          );
          fixed += 1;
        } else {
          task.status = "stopped";
          task.activeStage = undefined;
          task.stageBaseStatus = undefined;
          task.updatedAt = now;
          task.lastError = "Interrupted by MCP server restart";
          if (lastRun && lastRun.status === "running") {
            lastRun.status = "stopped";
            lastRun.endedAt = now;
            lastRun.failureReason = "Interrupted by MCP server restart";
          }
          this.writeTaskAtomic(task);
          this.appendEvent(
            task.taskId,
            {
              seq: Date.now(),
              timestamp: now,
              kind: "system",
              isError: true,
              runNumber: lastRun?.runNumber,
              stage: lastRun?.stage,
              engine: lastRun?.engine ?? task.engine,
              message: "Interrupted by MCP server restart",
            },
            task.projectId,
          );
          fixed += 1;
        }
      }
    }
    return fixed;
  }

  /**
   * Moves legacy flat-layout tasks (`<dataDir>/tasks/<taskId>`) into their
   * Kander-style project directories. Idempotent: already-migrated or
   * malformed entries are skipped without failing the boot. Session paths
   * that lived under the legacy task directory are rewritten; existing Git
   * worktrees are never moved (their backlinks into the repo stay intact).
   */
  migrateLegacyTasks(): { migrated: number; skipped: number; errors: string[] } {
    const result = { migrated: 0, skipped: 0, errors: [] as string[] };
    const legacyRoot = this.legacyTasksRoot;
    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(legacyRoot);
    } catch {
      return result;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return result;
    }

    for (const entry of fs.readdirSync(legacyRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const taskId = entry.name;
      try {
        assertSafeTaskId(taskId);
      } catch {
        continue;
      }
      const sourceDir = path.join(legacyRoot, taskId);
      const sourceJson = path.join(sourceDir, "task.json");
      try {
        const jsonStat = fs.lstatSync(sourceJson);
        if (jsonStat.isSymbolicLink() || !jsonStat.isFile()) continue;
      } catch {
        continue;
      }

      let raw: TaskRecord;
      try {
        raw = JSON.parse(fs.readFileSync(sourceJson, "utf8")) as TaskRecord;
      } catch (err) {
        result.errors.push(
          `Skipping legacy task "${taskId}": unparseable task.json (${
            err instanceof Error ? err.message : String(err)
          })`,
        );
        continue;
      }

      let identity: ProjectIdentity;
      try {
        identity = deriveProjectForTask(raw);
      } catch (err) {
        result.errors.push(
          `Skipping legacy task "${taskId}": project derivation failed (${
            err instanceof Error ? err.message : String(err)
          })`,
        );
        continue;
      }

      const targetDir = this.taskDir(taskId, identity.projectId);
      if (pathExistsNoFollow(targetDir)) {
        // lstat, not existsSync: a dangling symlink at the target must also
        // count as occupied so migration never overwrites through it.
        result.skipped += 1;
        continue;
      }

      // Canonicalize the source prefix BEFORE the move so session paths that
      // still exist elsewhere compare real paths consistently.
      const canonicalSourceDir = canonicalizeExistingPath(sourceDir);
      try {
        this.ensureProject(identity);
        fs.mkdirSync(path.dirname(targetDir), { recursive: true });
        this.moveDirLegacy(sourceDir, targetDir);
        this.writeMigratedTaskJson(path.resolve(sourceDir), canonicalSourceDir, targetDir, identity);
        result.migrated += 1;
      } catch (err) {
        result.errors.push(
          `Migrating legacy task "${taskId}" failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Remove the legacy directory once nothing is left in it.
    try {
      if (fs.readdirSync(legacyRoot).length === 0) fs.rmdirSync(legacyRoot);
    } catch {
      // Non-fatal.
    }
    return result;
  }

  private moveDirLegacy(source: string, target: string): void {
    try {
      fs.renameSync(source, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      fs.cpSync(source, target, { recursive: true });
      fs.rmSync(source, { recursive: true, force: true });
    }
  }

  /** Rewrites project identity + legacy-relative session paths after a move. */
  private writeMigratedTaskJson(
    rawSourceDir: string,
    canonicalSourceDir: string,
    targetDir: string,
    identity: ProjectIdentity,
  ): void {
    const taskPath = path.join(targetDir, "task.json");
    const task = JSON.parse(fs.readFileSync(taskPath, "utf8")) as TaskRecord;
    task.projectId = identity.projectId;
    task.projectName = identity.projectName;
    task.projectRoot = identity.projectRoot;
    const rewrite = (value: string | undefined): string | undefined => {
      if (typeof value !== "string" || value.length === 0) return value;
      // Compare canonical (real) paths when the target still exists so symlinked
      // prefixes like /tmp -> /private/tmp still rewrite; paths moved along with
      // the task no longer exist, so they compare against the raw source prefix.
      const rel = pathExistsNoFollow(value)
        ? path.relative(canonicalSourceDir, canonicalizeExistingPath(value))
        : path.relative(rawSourceDir, path.resolve(value));
      if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return value;
      }
      return path.join(targetDir, rel);
    };
    task.sessionDir = rewrite(task.sessionDir) ?? task.sessionDir;
    task.sessionFile = rewrite(task.sessionFile);
    if (Array.isArray(task.runs)) {
      for (const run of task.runs) {
        if (run && typeof run.sessionFile === "string") {
          run.sessionFile = rewrite(run.sessionFile);
        }
      }
    }
    this.writeJsonAtomic(taskPath, task);
  }
}
