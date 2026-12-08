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
 * blocked first, then running, failed, completed-pending-closeout, and finally
 * stopped or any other status.
 */
export function activePriorityRank(task: TaskListEntry): number {
  switch (task.status) {
    case "blocked":
      return 0;
    case "running":
      return 1;
    case "failed":
      return 2;
    case "completed":
      return 3;
    default:
      return 4;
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
