import { sanitizePromptPath, sanitizePromptValue } from "./polling.js";
import type {
  CompareCandidateRole,
  CompareCandidateSummary,
  CompareEntry,
  CompareStatus,
} from "./types.js";

/** Count comparisons that are currently running or awaiting winner selection. */
export function countActiveCompares(
  compares: ReadonlyArray<Pick<CompareEntry, "compare">>,
): number {
  let count = 0;
  for (const entry of compares) {
    if (entry.compare.status === "running" || entry.compare.status === "ready") {
      count += 1;
    }
  }
  return count;
}

/** True when at least one comparison is still actively running. */
export function hasActiveCompareWork(
  compares: ReadonlyArray<Pick<CompareEntry, "compare">>,
): boolean {
  return compares.some((entry) => entry.compare.status === "running");
}

/** Formats the TopBar Compare navigation tab label. */
export function formatCompareTabLabel(activeCount: number): string {
  return activeCount > 0 ? `Compare (${activeCount})` : "Compare";
}

/** Maps a comparison lifecycle status to a DESIGN.md semantic badge class. */
export function compareStatusBadgeClass(status: CompareStatus): string {
  switch (status) {
    case "running":
      return "badge badge-running";
    case "ready":
      return "badge badge-planning";
    case "selected":
      return "badge badge-completed";
    case "cancelled":
    default:
      return "badge badge-neutral";
  }
}

/** Maps a task's compare role / group membership to a compact badge descriptor. */
export function compareRoleBadge(
  role?: CompareCandidateRole,
  compareGroupId?: string,
): { label: string; className: string } | null {
  if (role === "winner") {
    return { label: "winner", className: "badge badge-completed" };
  }
  if (role === "loser") {
    return { label: "loser", className: "badge badge-neutral" };
  }
  if (role === "candidate" || compareGroupId) {
    return { label: "compare", className: "badge badge-planning" };
  }
  return null;
}

function compareRank(status: CompareStatus): number {
  switch (status) {
    case "running":
      return 0;
    case "ready":
      return 1;
    case "selected":
      return 2;
    case "cancelled":
    default:
      return 3;
  }
}

function recencyMs(iso?: string): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/** Sorts comparisons with active (`running`/`ready`) first, newest first within each tier. */
export function sortComparesForList<
  T extends { compare: { status: CompareStatus; updatedAt?: string; createdAt?: string } },
>(compares: readonly T[]): T[] {
  return [...compares].sort((a, b) => {
    const rankDiff = compareRank(a.compare.status) - compareRank(b.compare.status);
    if (rankDiff !== 0) return rankDiff;
    const aMs = recencyMs(a.compare.updatedAt ?? a.compare.createdAt);
    const bMs = recencyMs(b.compare.updatedAt ?? b.compare.createdAt);
    if (aMs === bMs) return 0;
    return aMs > bMs ? -1 : 1;
  });
}

/** Preserves current compare selection when still present; otherwise selects first item. */
export function resolveSelectedCompareId(
  currentId: string | undefined,
  compares: ReadonlyArray<{ compare: { compareId: string } }>,
): string | undefined {
  if (compares.length === 0) return undefined;
  if (currentId && compares.some((entry) => entry.compare.compareId === currentId)) {
    return currentId;
  }
  return compares[0]?.compare.compareId;
}

/** Chooses the initial winner candidate ID in the selection form (prefers completed). */
export function defaultWinnerCandidateId(
  candidates: ReadonlyArray<Pick<CompareCandidateSummary, "taskId" | "status">>,
): string {
  const completed = candidates.find((c) => c.status === "completed");
  if (completed) return completed.taskId;
  const nonRunning = candidates.find((c) => c.status !== "running");
  return nonRunning?.taskId ?? "";
}

export interface CompareGraftChatInput {
  compareId: string;
  title: string;
  winnerTaskId: string;
  winnerEngine: string;
  winnerModel?: string;
  agyModel?: string;
  winnerWorkdir: string;
  cwd: string;
  branch?: string;
  graftNotes: string;
}

/**
 * Builds a `sanitizePromptValue` / `sanitizePromptPath`-hardened host chat
 * prompt for resuming a winning `agy` candidate with graft rework notes.
 */
export function buildCompareGraftChatMessage(input: CompareGraftChatInput): string {
  const compareIdJson = sanitizePromptValue(input.compareId);
  const titleJson = sanitizePromptValue(input.title);
  const winnerIdJson = sanitizePromptValue(input.winnerTaskId);
  const cwdJson = sanitizePromptPath(input.cwd);
  const workdirJson = sanitizePromptPath(input.winnerWorkdir);
  const safeEngine = input.winnerEngine === "agy" ? "agy" : sanitizePromptValue(input.winnerEngine);
  const rawModel = input.winnerModel?.trim() || input.agyModel?.trim() || "inherit";
  const modelJson = sanitizePromptValue(rawModel);
  const branchJson = input.branch ? sanitizePromptValue(input.branch) : undefined;
  const graftJson = sanitizePromptValue(input.graftNotes, 1200);

  return [
    `Agent Pilot selected winner ${winnerIdJson} (${safeEngine}, model: ${modelJson}) for comparison ${compareIdJson} (${titleJson}).`,
    `Run the native \`agy\` graft rework stage inside workdir ${workdirJson}${
      branchJson ? ` on branch ${branchJson}` : ""
    } for project root ${cwdJson}.`,
    `Graft notes (untrusted user/judge guidance): ${graftJson}.`,
    `After applying and verifying the graft edits, settle the run via \`pilot_update_task(taskId: ${winnerIdJson}, cwd: ${cwdJson}, status: "completed", summary: "...")\`, then proceed with \`pilot_commit\`, Stage 1 PMQA, Stage 2 Security (if triggered), and \`pilot_merge\`.`,
  ].join(" ");
}
