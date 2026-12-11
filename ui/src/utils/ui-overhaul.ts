import type {
  BlockedInfo,
  PlanGateSummary,
  PlanRecord,
  ReviewGateSummary,
  ReviewRole,
  RunStage,
  TabKind,
  TaskGitState,
  TaskStatus,
} from "../types.js";

export interface SearchableTask {
  taskId: string;
  title: string;
  engine: string;
  model?: string;
  branch?: string;
  projectName?: string;
}

/**
 * Case-insensitive substring match for quick console task filtering across
 * title, ID, engine, model, branch, and project name. Empty/whitespace returns true.
 */
export function matchesTaskSearch(task: SearchableTask, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const fields: Array<string | undefined> = [
    task.title,
    task.taskId,
    task.engine,
    task.model,
    task.branch,
    task.projectName,
  ];
  return fields.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

export type LifecycleStageId = "plan" | "implement" | "pmqa" | "security" | "merge";

export type LifecycleStepState =
  | "done"
  | "active"
  | "failed"
  | "blocked"
  | "pending"
  | "skipped";

export interface LifecycleStep {
  id: LifecycleStageId;
  label: string;
  state: LifecycleStepState;
  targetTab: TabKind;
  targetReviewRole?: ReviewRole;
  tooltip: string;
}

export interface LifecycleDetailInput {
  task: {
    status: TaskStatus;
    activeStage?: RunStage;
    runCount: number;
    worktree: boolean;
    taskKind: string;
    mergedAt?: string;
    mergedIntoBranch?: string;
    cleanedUpAt?: string;
    blocked?: BlockedInfo;
    plan?: Pick<PlanRecord, "status" | "skipReason" | "frozenAt">;
  };
  planGate?: Pick<
    PlanGateSummary,
    | "status"
    | "readyForExecution"
    | "planReviewPassed"
    | "approved"
    | "requireApproval"
    | "circuitBreakerHit"
    | "nextAction"
  >;
  reviewGate?: {
    closed: boolean;
    securityTriggered: boolean;
    securityTriggerReason?: string;
    pmqa: {
      status: string;
      policy?: string;
      nextAction?: string;
      summary?: string;
    };
    security: {
      status: string;
      policy?: string;
      nextAction?: string;
      summary?: string;
    };
  };
  gitState?: Pick<TaskGitState, "dirty" | "aheadCount" | "merged">;
}

function derivePlanStep(input: LifecycleDetailInput): LifecycleStep {
  const { task, planGate } = input;
  const plan = task.plan;
  const planStatus = plan?.status ?? planGate?.status;

  let state: LifecycleStepState;
  let tooltip: string;

  if (planStatus === "skipped") {
    state = "skipped";
    tooltip = plan?.skipReason ? `Plan skipped: ${plan.skipReason}` : "Plan skipped";
  } else if (
    plan?.frozenAt ||
    planGate?.readyForExecution ||
    plan?.status === "approved" ||
    planGate?.status === "approved"
  ) {
    state = "done";
    tooltip = "Plan approved and ready for execution";
  } else if (
    planGate?.status === "review_failed" ||
    (planGate?.circuitBreakerHit && !planGate.approved) ||
    plan?.status === "review_failed"
  ) {
    state = "failed";
    tooltip = planGate?.nextAction || "Plan review failed";
  } else if (
    (planGate?.requireApproval && !planGate.approved && planGate.planReviewPassed) ||
    (plan?.status === "reviewed" && planGate?.requireApproval !== false)
  ) {
    state = "blocked";
    tooltip = planGate?.nextAction || "Awaiting user plan approval";
  } else if (
    task.status === "planning" ||
    task.activeStage === "plan" ||
    task.activeStage === "plan_review"
  ) {
    state = "active";
    tooltip = planGate?.nextAction || "Planning or plan review in progress";
  } else if (!plan && (!planGate || planGate.status === "none")) {
    state = "skipped";
    tooltip = "Direct dispatch without a planning card";
  } else {
    state = "pending";
    tooltip = planGate?.nextAction || "Plan pending";
  }

  return {
    id: "plan",
    label: "Plan",
    state,
    targetTab: "plan",
    tooltip,
  };
}

function deriveImplementStep(input: LifecycleDetailInput): LifecycleStep {
  const { task, reviewGate } = input;
  const inPlanning =
    task.status === "planning" ||
    (task.status === "running" &&
      (task.activeStage === "plan" || task.activeStage === "plan_review"));
  const runningImpl =
    task.status === "running" &&
    (task.activeStage === "implement" ||
      task.activeStage === "rework" ||
      task.activeStage === "research" ||
      !task.activeStage);
  const pastIntoReview =
    task.runCount > 0 &&
    (task.activeStage === "pmqa" ||
      task.activeStage === "security" ||
      Boolean(
        reviewGate &&
          (reviewGate.pmqa.status !== "pending" || reviewGate.security.status !== "pending"),
      ));

  let state: LifecycleStepState;
  let tooltip: string;

  if (inPlanning) {
    state = "pending";
    tooltip = "Waiting for Plan Gate before implementation";
  } else if (runningImpl) {
    state = "active";
    tooltip =
      task.activeStage === "rework"
        ? "Rework run in progress"
        : task.activeStage === "research"
          ? "Research run in progress"
          : "Implementation running";
  } else if (task.status === "blocked") {
    state = "blocked";
    tooltip = "Blocked: worker needs user input";
  } else if (task.status === "failed" || task.status === "stopped") {
    state = "failed";
    tooltip = task.status === "stopped" ? "Execution stopped" : "Execution failed";
  } else if (task.status === "completed" || pastIntoReview) {
    state = "done";
    tooltip = "Implementation settled";
  } else {
    state = "pending";
    tooltip = "Implementation pending";
  }

  return {
    id: "implement",
    label: "Implement",
    state,
    targetTab: "timeline",
    tooltip,
  };
}

function derivePmqaStep(input: LifecycleDetailInput): LifecycleStep {
  const { task, reviewGate } = input;
  const pmqa = reviewGate?.pmqa;

  let state: LifecycleStepState;
  let tooltip: string;

  if (task.status === "running" && task.activeStage === "pmqa") {
    state = "active";
    tooltip = pmqa?.nextAction || "Stage 1 PMQA review running";
  } else if (pmqa?.status === "passed") {
    state = "done";
    tooltip = pmqa.nextAction || "Stage 1 PMQA passed";
  } else if (pmqa?.status === "na") {
    state = "skipped";
    tooltip = pmqa.summary ? `PMQA N/A: ${pmqa.summary}` : "Stage 1 PMQA N/A";
  } else if (pmqa?.status === "failed") {
    state = "failed";
    tooltip = pmqa.nextAction || "Stage 1 PMQA failed";
  } else {
    state = "pending";
    tooltip = pmqa?.nextAction || "Stage 1 PMQA review pending";
  }

  return {
    id: "pmqa",
    label: "PMQA",
    state,
    targetTab: "review",
    targetReviewRole: "PMQA",
    tooltip,
  };
}

function deriveSecurityStep(input: LifecycleDetailInput): LifecycleStep {
  const { task, reviewGate } = input;
  const security = reviewGate?.security;

  let state: LifecycleStepState;
  let tooltip: string;

  if (task.status === "running" && task.activeStage === "security") {
    state = "active";
    tooltip = security?.nextAction || "Stage 2 Security review running";
  } else if (security?.status === "passed") {
    state = "done";
    tooltip = security.nextAction || "Stage 2 Security passed";
  } else if (security?.status === "na") {
    state = "skipped";
    tooltip = security.summary ? `Security N/A: ${security.summary}` : "Stage 2 Security N/A";
  } else if (security?.status === "failed") {
    state = "failed";
    tooltip = security.nextAction || "Stage 2 Security failed";
  } else {
    state = "pending";
    if (reviewGate?.securityTriggered) {
      tooltip = `Stage 2 Security triggered: ${
        reviewGate.securityTriggerReason ?? "security surface detected"
      }`;
    } else if (security?.policy === "required") {
      tooltip = "Stage 2 Security required before closing gate";
    } else if (security?.policy === "skip") {
      tooltip = "Security policy is skip (record explicit N/A if no security surface)";
    } else {
      tooltip = "Stage 2 Security pending (auto policy: runs if triggered, or record N/A)";
    }
  }

  return {
    id: "security",
    label: "Security",
    state,
    targetTab: "review",
    targetReviewRole: "Security",
    tooltip,
  };
}

function deriveMergeStep(input: LifecycleDetailInput): LifecycleStep {
  const { task, reviewGate, gitState } = input;

  let state: LifecycleStepState;
  let tooltip: string;

  if (!task.worktree || task.taskKind === "research") {
    state = "skipped";
    tooltip = "No worktree merge required";
  } else if (task.mergedAt || gitState?.merged) {
    state = "done";
    tooltip = task.mergedIntoBranch
      ? `Merged into ${task.mergedIntoBranch}`
      : "Branch merged";
  } else if (task.cleanedUpAt) {
    state = "skipped";
    tooltip = "Worktree cleaned up without merge";
  } else if (reviewGate?.closed && (gitState?.aheadCount ?? 0) > 0 && !gitState?.dirty) {
    state = "active";
    tooltip = "Review gate closed — ready to merge";
  } else if (gitState?.dirty) {
    state = "pending";
    tooltip = "Uncommitted changes in worktree";
  } else if (reviewGate && !reviewGate.closed) {
    state = "pending";
    tooltip = "Waiting for review gate to close";
  } else {
    state = "pending";
    tooltip = "Pending worktree merge";
  }

  return {
    id: "merge",
    label: "Merge",
    state,
    targetTab: "diff",
    tooltip,
  };
}

/**
 * Derives the 5 ordered interactive lifecycle stages (Plan -> Implement -> PMQA ->
 * Security -> Merge) for a task detail payload so the header rail reflects live
 * status and jumps directly to the relevant tab/role.
 */
export function deriveLifecycleSteps(detail: LifecycleDetailInput): LifecycleStep[] {
  return [
    derivePlanStep(detail),
    deriveImplementStep(detail),
    derivePmqaStep(detail),
    deriveSecurityStep(detail),
    deriveMergeStep(detail),
  ];
}

export type PatchLineKind = "add" | "del" | "hunk" | "meta" | "context";

export interface ClassifiedPatchLine {
  index: number;
  kind: PatchLineKind;
  text: string;
}

const PATCH_META_PREFIXES = [
  "diff --git ",
  "index ",
  "--- ",
  "+++ ",
  "new file ",
  "deleted file ",
  "rename ",
];

/**
 * Classifies unified git patch text into typed lines for safe, structured React
 * rendering without raw HTML injection.
 */
export function classifyPatchLines(patch: string): ClassifiedPatchLine[] {
  if (!patch) return [];
  const lines = patch.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  let inHunk = false;
  return lines.map((text, index) => {
    let kind: PatchLineKind;
    if (text.startsWith("diff --git ")) {
      inHunk = false;
      kind = "meta";
    } else if (text.startsWith("@@ ")) {
      inHunk = true;
      kind = "hunk";
    } else if (!inHunk && PATCH_META_PREFIXES.some((prefix) => text.startsWith(prefix))) {
      kind = "meta";
    } else if (text.startsWith("+")) {
      kind = "add";
    } else if (text.startsWith("-")) {
      kind = "del";
    } else {
      kind = "context";
    }
    return { index, kind, text };
  });
}

/**
 * Computes fixed-width micro-bar segment widths (out of `totalWidth`) for added
 * and deleted line counts in DiffTab file rows.
 */
export function computeDiffBarSegments(
  added: number,
  deleted: number,
  totalWidth = 48,
): { addWidth: number; delWidth: number } {
  const safeAdd = Number.isFinite(added) && added > 0 ? added : 0;
  const safeDel = Number.isFinite(deleted) && deleted > 0 ? deleted : 0;
  const total = safeAdd + safeDel;
  if (total === 0 || totalWidth <= 0) {
    return { addWidth: 0, delWidth: 0 };
  }
  let addWidth = safeAdd > 0 ? Math.max(2, Math.round((safeAdd / total) * totalWidth)) : 0;
  let delWidth = safeDel > 0 ? Math.max(2, Math.round((safeDel / total) * totalWidth)) : 0;
  if (addWidth + delWidth > totalWidth) {
    if (addWidth >= delWidth) {
      addWidth = totalWidth - delWidth;
    } else {
      delWidth = totalWidth - addWidth;
    }
  }
  return { addWidth, delWidth };
}
