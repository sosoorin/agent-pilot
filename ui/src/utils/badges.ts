import type {
  BlockedReasonKind,
  ExecutionEngine,
  PlanStatus,
  ReviewRole,
  ReviewRoleStatus,
  TaskStatus,
  TaskSummary,
} from "../types.js";

export const REVIEW_ROLES: ReviewRole[] = ["PMQA", "Security"];

export function statusBadgeClass(status: TaskStatus): string {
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

export function blockedReasonLabel(reason: BlockedReasonKind): string {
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

export function engineBadgeClass(engine: ExecutionEngine, extra = false): string {
  const base =
    engine === "agy" ? "badge badge-engine badge-engine-agy" : "badge badge-engine";
  return extra ? `${base} badge-engine-extra` : base;
}

export function stageBadgeClass(stage: string): string {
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
export function isSafeHttpUrl(url?: string): boolean {
  if (!url) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function reviewVerdictBadgeClass(verdict: string): string {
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

export function reviewStatusBadgeClass(status: ReviewRoleStatus): string {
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

export function planStatusBadgeClass(status: PlanStatus): string {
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
export function taskPlanBadge(
  t: Pick<TaskSummary, "status" | "planGate">,
): { label: string; className: string } | null {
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
  if (
    gate.requirePlanReview &&
    !gate.planReviewPassed &&
    !(gate.approved && gate.circuitBreakerHit)
  ) {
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
export function taskGateBadge(
  t: Pick<TaskSummary, "reviewCount" | "reviewGate">,
): { label: string; className: string } | null {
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

export function shortTime(iso: string): string {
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
