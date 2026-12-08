export const ACTIVE_POLL_INTERVAL_MS = 2000;
export const IDLE_POLL_INTERVAL_MS = 3000;

export interface PollTaskSummary {
  taskId: string;
  status: string;
  updatedAt: string;
  runCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  stopReason?: string;
  lastError?: string;
  cleanedUpAt?: string;
  archivedAt?: string;
  projectId?: string;
  projectName?: string;
  reviewCount: number;
  pmqaReviewCount?: number;
  securityReviewCount?: number;
  maxPmqaRounds?: number;
  maxSecurityRounds?: number;
  lastReview?: {
    round: number;
    role: string;
    verdict: string;
    findingsCount: number;
    reviewerEngine?: string;
  } | null;
  reviewGate?: {
    closed: boolean;
    pmqaStatus: string;
    securityStatus: string;
    pmqaRounds?: number;
    pmqaFailCount?: number;
    pmqaMaxRounds?: number;
    securityRounds?: number;
    securityFailCount?: number;
    securityMaxRounds?: number;
    securityTriggered: boolean;
    nextAction: string;
    unresolvedCount: number;
  };
}

/** Compact view of one project for the console switcher. */
export interface PollProjectSummary {
  projectId: string;
  projectName: string;
  projectRoot: string;
  taskCount: number;
  runningCount: number;
  blockedCount: number;
  /** Tasks in this project with `archivedAt` set. */
  archivedCount?: number;
}

/**
 * Returns the polling interval in milliseconds based on whether any task is
 * currently running.
 */
export function getPollIntervalMs(anyRunning: boolean): number {
  return anyRunning ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
}

/**
 * Computes a deterministic signature of persisted task fields so idle background
 * polls can skip reloading task detail (including git diff) when nothing changed.
 */
export function taskSummarySignature(task: PollTaskSummary): string {
  return JSON.stringify({
    taskId: task.taskId,
    status: task.status,
    updatedAt: task.updatedAt,
    runCount: task.runCount,
    toolCallCount: task.toolCallCount,
    toolErrorCount: task.toolErrorCount,
    stopReason: task.stopReason ?? null,
    lastError: task.lastError ?? null,
    cleanedUpAt: task.cleanedUpAt ?? null,
    archivedAt: task.archivedAt ?? null,
    projectId: task.projectId ?? null,
    reviewCount: task.reviewCount,
    pmqaReviewCount: task.pmqaReviewCount ?? null,
    securityReviewCount: task.securityReviewCount ?? null,
    maxPmqaRounds: task.maxPmqaRounds ?? null,
    maxSecurityRounds: task.maxSecurityRounds ?? null,
    lastReview: task.lastReview
      ? {
          round: task.lastReview.round,
          role: task.lastReview.role,
          verdict: task.lastReview.verdict,
          findingsCount: task.lastReview.findingsCount,
          reviewerEngine: task.lastReview.reviewerEngine ?? null,
        }
      : null,
    reviewGate: task.reviewGate
      ? {
          closed: task.reviewGate.closed,
          pmqaStatus: task.reviewGate.pmqaStatus,
          securityStatus: task.reviewGate.securityStatus,
          pmqaRounds: task.reviewGate.pmqaRounds ?? null,
          pmqaFailCount: task.reviewGate.pmqaFailCount ?? null,
          pmqaMaxRounds: task.reviewGate.pmqaMaxRounds ?? null,
          securityRounds: task.reviewGate.securityRounds ?? null,
          securityFailCount: task.reviewGate.securityFailCount ?? null,
          securityMaxRounds: task.reviewGate.securityMaxRounds ?? null,
          securityTriggered: task.reviewGate.securityTriggered,
          nextAction: task.reviewGate.nextAction,
          unresolvedCount: task.reviewGate.unresolvedCount,
        }
      : null,
  });
}

/**
 * Resolves which task ID should remain selected after receiving a task list:
 * preserves `currentId` if still present, otherwise falls back to the first
 * (newest) task, or `undefined` when the list is empty.
 */
export function resolveSelectedTaskId(
  currentId: string | undefined,
  nextTasks: ReadonlyArray<{ taskId: string }>,
): string | undefined {
  if (nextTasks.length === 0) return undefined;
  if (currentId && nextTasks.some((t) => t.taskId === currentId)) {
    return currentId;
  }
  return nextTasks[0].taskId;
}

/**
 * Resolves which project should stay selected after receiving a project list:
 * `"all"` sticks forever, an existing projectId sticks, anything else falls
 * back to `fallback` (the server-reported active project or `"all"`).
 */
export function resolveSelectedProjectId(
  currentId: string | undefined,
  projects: ReadonlyArray<{ projectId: string }>,
  fallback: string,
): string {
  if (currentId === "all") return "all";
  if (currentId && projects.some((p) => p.projectId === currentId)) return currentId;
  return fallback;
}

/** Switcher option label: `name (count · N running, M blocked)`. */
export function projectOptionLabel(
  project: Pick<PollProjectSummary, "projectName" | "taskCount" | "runningCount" | "blockedCount">,
): string {
  const flags: string[] = [];
  if (project.runningCount > 0) flags.push(`${project.runningCount} running`);
  if (project.blockedCount > 0) flags.push(`${project.blockedCount} blocked`);
  const suffix = flags.length > 0 ? ` · ${flags.join(", ")}` : "";
  return `${project.projectName} (${project.taskCount})${suffix}`;
}

/**
 * Renders an untrusted path safe for embedding in a generated `pilot_*`
 * tool-call hint: strips ASCII control characters and Unicode bidi overrides,
 * then JSON-serializes it (escaping backticks as the JSON unicode escape for
 * U+0060) so the result is one inert double-quoted literal that can neither
 * break out of the prompt syntax nor terminate a markdown inline-code span.
 */
export function sanitizePromptPath(value: string): string {
  const stripped = value.replace(
    /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g,
    "",
  );
  return JSON.stringify(stripped).replace(/`/g, "\\u0060");
}

export interface ShouldRefreshTaskDetailInput {
  forceDetail: boolean;
  inTasksView: boolean;
  selectedId?: string;
  prevTask?: PollTaskSummary;
  nextTask?: PollTaskSummary;
  loadedDetailTaskId?: string;
}

/**
 * Determines whether task detail (`app_get_task_detail`, which runs `git diff`)
 * should be fetched after updating the task list.
 */
export function shouldRefreshTaskDetail(input: ShouldRefreshTaskDetailInput): boolean {
  const { forceDetail, inTasksView, selectedId, prevTask, nextTask, loadedDetailTaskId } = input;
  if (!selectedId || !nextTask) return false;
  if (forceDetail) return true;
  if (!inTasksView) return false;
  if (nextTask.status === "running") return true;
  if (loadedDetailTaskId !== selectedId || !prevTask) return true;
  return taskSummarySignature(prevTask) !== taskSummarySignature(nextTask);
}
