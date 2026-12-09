/**
 * Minimal task fields needed to classify and order tasks for the grouped task
 * list. Intentionally free of React/DOM imports so Node tests can import it
 * directly (same pattern as `ui/src/polling.ts`).
 */
export interface TaskListEntry {
  taskId: string;
  status: string;
  taskKind?: string;
  worktree?: boolean;
  mergedAt?: string;
  cleanedUpAt?: string;
  archivedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  reviewGate?: { closed: boolean };
}

/**
 * A completed task is "settled" (belongs in the Done drawer) when nothing is
 * pending closeout: its worktree was merged or cleaned up, research tasks have
 * no closeout at all, and a non-worktree task only waits on an open review
 * gate. An archived task is not settled until one of those holds.
 */
export function isTaskSettled(task: TaskListEntry): boolean {
  if (task.status !== "completed") return false;
  if (task.mergedAt || task.cleanedUpAt) return true;
  if (task.taskKind === "research") return true;
  if (!task.worktree) {
    return task.reviewGate ? task.reviewGate.closed : true;
  }
  return false;
}

/** Console filter-bar views: lifecycle views first, then per-status slices. */
export type TaskFilterKind =
  | "active"
  | "done"
  | "archived"
  | "planning"
  | "running"
  | "blocked"
  | "failed"
  | "stopped";

/** A task is archived (soft-deleted, audit history kept) once `archivedAt` is set. */
export function isTaskArchived(task: Pick<TaskListEntry, "archivedAt">): boolean {
  return Boolean(task.archivedAt);
}

/**
 * Sort priority for active/needs-attention tasks (lower = higher in the list):
 * blocked first, then running, planning, failed, completed-pending-closeout,
 * and finally stopped or any other status.
 */
export function activePriorityRank(task: TaskListEntry): number {
  switch (task.status) {
    case "blocked":
      return 0;
    case "running":
      return 1;
    case "planning":
      return 2;
    case "failed":
      return 3;
    case "completed":
      return 4;
    default:
      return 5;
  }
}

function recencyMs(task: TaskListEntry): number {
  const raw = task.updatedAt ?? task.createdAt;
  if (raw === undefined) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** Descending recency comparator; an explicit 0 on ties keeps sorts stable
 * even when both sides tie at -Infinity (where subtraction would yield NaN). */
function compareRecencyDesc(a: TaskListEntry, b: TaskListEntry): number {
  const aMs = recencyMs(a);
  const bMs = recencyMs(b);
  if (aMs === bMs) return 0;
  return aMs > bMs ? -1 : 1;
}

/**
 * Splits tasks into active/needs-attention vs settled done. Active sorts by
 * priority rank, ties broken by recency (newest first); done sorts by recency
 * alone. Both sorts are stable, so equal keys keep the original relative
 * order. The input array is never mutated.
 */
export function partitionTasks<T extends TaskListEntry>(
  tasks: readonly T[],
): { active: T[]; done: T[] } {
  const active: T[] = [];
  const done: T[] = [];
  for (const task of tasks) {
    (isTaskSettled(task) ? done : active).push(task);
  }
  done.sort(compareRecencyDesc);
  active.sort((a, b) => {
    const byRank = activePriorityRank(a) - activePriorityRank(b);
    return byRank !== 0 ? byRank : compareRecencyDesc(a, b);
  });
  return { active, done };
}

/**
 * Splits tasks by lifecycle: archived tasks (soft-deleted, newest first) are
 * separated out, and the remaining ones are partitioned into active vs done.
 * The input array is never mutated.
 */
export function splitTasksByLifecycle<T extends TaskListEntry>(
  tasks: readonly T[],
): { active: T[]; done: T[]; archived: T[] } {
  const archived = tasks.filter(isTaskArchived);
  archived.sort(compareRecencyDesc);
  const { active, done } = partitionTasks(tasks.filter((t) => !isTaskArchived(t)));
  return { active, done, archived };
}

/**
 * Returns the task slice for a console filter view. Archived tasks never leak
 * into any non-archived view; status slices sort newest first. The input array
 * is never mutated.
 */
export function filterTasksByView<T extends TaskListEntry>(
  tasks: readonly T[],
  filter: TaskFilterKind,
): T[] {
  const { active, done, archived } = splitTasksByLifecycle(tasks);
  switch (filter) {
    case "active":
      return [...active, ...done];
    case "done":
      return done;
    case "archived":
      return archived;
    default:
      return tasks
        .filter((t) => !isTaskArchived(t) && t.status === filter)
        .sort(compareRecencyDesc);
  }
}

/**
 * Whether the UI may offer permanent deletion for a task; mirrors the backend
 * `AgentRunner.deleteTask` guards (running tasks and uncleaned worktrees are
 * refused there, so the button must be disabled up front).
 */
export function canDeleteTask(
  task: Pick<TaskListEntry, "status" | "worktree" | "cleanedUpAt">,
): boolean {
  return task.status !== "running" && (!task.worktree || Boolean(task.cleanedUpAt));
}

/**
 * Topbar Tasks tab label: active count when any, "0 active" fallback while
 * non-archived tasks remain, and a bare "Tasks" when the board is empty.
 */
export function formatTasksTabLabel(
  activeCount: number,
  nonArchivedCount: number,
): string {
  if (activeCount > 0) return `Tasks (${activeCount} active)`;
  if (nonArchivedCount > 0) return "Tasks (0 active)";
  return "Tasks";
}

/**
 * Whether the Done drawer should be expanded: never when it is empty, the
 * user's manual toggle wins when set, otherwise auto-expand only when no
 * active tasks remain.
 */
export function shouldExpandDoneSection(
  activeCount: number,
  doneCount: number,
  userOverride: boolean | null,
): boolean {
  if (doneCount === 0) return false;
  if (userOverride !== null) return userOverride;
  return activeCount === 0;
}

/**
 * Compact relative timestamp for list display: "just now", "Nm ago",
 * "Nh ago", "Nd ago", or a deterministic UTC YYYY-MM-DD past 30 days so
 * tests and display stay locale-independent. Returns "" for missing or
 * unparseable input; slight future clock skew still counts as "just now".
 */
export function formatRelativeTime(
  iso: string | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const parsedMs = Date.parse(iso);
  if (Number.isNaN(parsedMs)) return "";
  const diffSec = Math.floor((nowMs - parsedMs) / 1000);
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(parsedMs).toISOString().slice(0, 10);
}

/** Short outcome label for a settled done card: how it left the board. */
export function doneTaskTrailingLabel(
  task: Pick<TaskListEntry, "mergedAt" | "cleanedUpAt" | "taskKind">,
): string {
  if (task.mergedAt) return "merged";
  if (task.cleanedUpAt) return "cleaned";
  if (task.taskKind === "research") return "research";
  return "done";
}

const ATTACHED_STAGES = new Set(["pmqa", "security", "plan", "plan_review", "research"]);

/**
 * Human-readable label for a run/stage identifier.
 * When `compact` is true, shortens "Security" to "Sec" and "Plan Review" to "PlanRev" for tight card/timeline badges.
 */
export function formatStageLabel(stage: string | undefined, compact = false): string {
  if (!stage) return "";
  switch (stage) {
    case "implement":
      return "Implement";
    case "rework":
      return "Rework";
    case "pmqa":
      return "PMQA";
    case "security":
      return compact ? "Sec" : "Security";
    case "plan":
      return "Plan";
    case "plan_review":
      return compact ? "PlanRev" : "Plan Review";
    case "research":
      return "Research";
    default:
      return stage;
  }
}

/**
 * Formats the live stage badge shown on a running task card (e.g.
 * `PMQA · codex`, `Sec · claude`, `Rework`, `Implement`).
 */
export function formatLiveStageBadge(
  activeStage: string | undefined,
  activeEngine: string | undefined,
  primaryEngine?: string,
): string {
  if (!activeStage) return "";
  const label = formatStageLabel(activeStage, true);
  const showEngine =
    Boolean(activeEngine) &&
    (ATTACHED_STAGES.has(activeStage) || (Boolean(primaryEngine) && activeEngine !== primaryEngine));
  return showEngine ? `${label} · ${activeEngine}` : label;
}

/** Infers the logical stage for a run record (including legacy runs without `stage`). */
export function resolveRunStage(run: { kind: string; stage?: string }): string {
  if (run.stage) return run.stage;
  if (run.kind === "resume") return "rework";
  if (run.kind === "dispatch") return "implement";
  return run.kind;
}

/** Returns additional participating engines excluding the primary engine, preserving order. */
export function getAdditionalEngines(
  primaryEngine: string,
  enginesUsed?: readonly string[],
): string[] {
  if (!enginesUsed || enginesUsed.length === 0) return [];
  const extra: string[] = [];
  for (const eng of enginesUsed) {
    if (eng && eng !== primaryEngine && !extra.includes(eng)) {
      extra.push(eng);
    }
  }
  return extra;
}

/**
 * Collects all distinct engines that participated in a task (primary engine,
 * precomputed `enginesUsed`, runs, and recorded reviews) in discovery order.
 */
export function collectEnginesUsed(task: {
  engine: string;
  enginesUsed?: readonly string[];
  runs?: ReadonlyArray<{ engine?: string }>;
  reviews?: ReadonlyArray<{ reviewerEngine?: string }>;
  plan?: {
    revisions?: ReadonlyArray<{ plannerEngine?: string }>;
    reviews?: ReadonlyArray<{ reviewerEngine?: string }>;
  };
}): string[] {
  const out: string[] = [];
  const push = (eng?: string) => {
    if (eng && !out.includes(eng)) out.push(eng);
  };
  push(task.engine);
  if (task.enginesUsed) {
    for (const eng of task.enginesUsed) push(eng);
  }
  if (task.runs) {
    for (const run of task.runs) push(run.engine);
  }
  if (task.reviews) {
    for (const review of task.reviews) push(review.reviewerEngine);
  }
  if (task.plan?.revisions) {
    for (const rev of task.plan.revisions) push(rev.plannerEngine);
  }
  if (task.plan?.reviews) {
    for (const rev of task.plan.reviews) push(rev.reviewerEngine);
  }
  return out;
}

/**
 * Formats a task or run model cleanly for both CLI models and native `agy`
 * model tiers (`auto`, `auto->pro`, `inherit`, etc.).
 */
export function formatModelDisplay(
  input: { engine: string; model?: string; agyModel?: string },
  options?: { compact?: boolean },
): string {
  const cleanModel = input.model?.trim() ?? "";
  if (input.engine === "agy") {
    const cleanAgy = input.agyModel?.trim() ?? "";
    if (
      cleanAgy === "auto" &&
      cleanModel &&
      cleanModel !== "auto" &&
      !cleanModel.startsWith("auto->")
    ) {
      return `auto->${cleanModel}`;
    }
    return cleanModel || cleanAgy || "inherit";
  }
  if (!cleanModel) return "";
  if (options?.compact) {
    return cleanModel.split("/").pop() || cleanModel;
  }
  return cleanModel;
}

export interface TaskUsageLike {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens: number;
  costTotal: number;
}

/**
 * Resolves aggregated usage across a task's runs: prefers precomputed
 * `totalUsage` when available, otherwise sums across `runs`.
 */
export function aggregateTaskUsage(task: {
  totalUsage?: TaskUsageLike | null;
  runs?: ReadonlyArray<{ usage?: TaskUsageLike | null }>;
}): TaskUsageLike | null {
  if (task.totalUsage) return task.totalUsage;
  if (!task.runs || task.runs.length === 0) return null;
  return task.runs.reduce<TaskUsageLike>(
    (acc, run) => ({
      input: acc.input + (run.usage?.input ?? 0),
      output: acc.output + (run.usage?.output ?? 0),
      cacheRead: (acc.cacheRead ?? 0) + (run.usage?.cacheRead ?? 0),
      cacheWrite: (acc.cacheWrite ?? 0) + (run.usage?.cacheWrite ?? 0),
      totalTokens: acc.totalTokens + (run.usage?.totalTokens ?? 0),
      costTotal: acc.costTotal + (run.usage?.costTotal ?? 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
  );
}

/** Filters timeline events by `runNumber`, or returns all events when `null`. */
export function filterEventsByRun<T extends { runNumber?: number }>(
  events: readonly T[],
  selectedRunNumber: number | null,
): T[] {
  if (selectedRunNumber === null) return [...events];
  return events.filter((ev) => ev.runNumber === selectedRunNumber);
}
