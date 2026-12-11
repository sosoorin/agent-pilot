import { sanitizeWorkerText } from "./blocked.js";
import { DEFAULT_MAX_REVIEW_ROUNDS } from "./config.js";
import type {
  AgentPilotConfig,
  PlanGateSummary,
  PlanPolicy,
  PlanRecord,
  PlanReviewRound,
  PlanReviewVerdict,
  PlanSpec,
  PlanStatus,
  PlanUnresolvedItem,
  ReviewFinding,
  TaskRecord,
} from "./types.js";

const SETTLED_DISPOSITIONS = new Set(["fixed", "rejected"]);
const MAX_NON_BLOCKING_SEVERITY = new Set(["low", "recommend", "suggest"]);

export function planPolicyFor(config: AgentPilotConfig): PlanPolicy {
  return config.plan.policy ?? "auto";
}

export function requirePlanApprovalFor(config: AgentPilotConfig): boolean {
  return config.plan.requireApproval ?? true;
}

export function requirePlanReviewFor(config: AgentPilotConfig): boolean {
  return config.plan.requirePlanReview ?? true;
}

export function maxPlanReviewRoundsFor(task: TaskRecord, config: AgentPilotConfig): number {
  const taskLimit = task.plan?.maxPlanReviewRounds;
  if (typeof taskLimit === "number" && Number.isFinite(taskLimit) && taskLimit >= 1) {
    return taskLimit;
  }
  const configLimit = config.plan.maxPlanReviewRounds;
  if (typeof configLimit === "number" && Number.isFinite(configLimit) && configLimit >= 1) {
    return configLimit;
  }
  return DEFAULT_MAX_REVIEW_ROUNDS;
}

function collectPlanUnresolvedItems(
  reviews: PlanReviewRound[],
  currentVersion: number,
): PlanUnresolvedItem[] {
  if (reviews.length === 0) return [];

  const dispositionStatus = new Map<string, string>();
  const findingsById = new Map<string, ReviewFinding>();
  const nonBlockingById = new Map<string, ReviewFinding>();

  for (const round of reviews) {
    for (const finding of round.findings ?? []) findingsById.set(finding.id, finding);
    for (const finding of round.nonBlocking ?? []) nonBlockingById.set(finding.id, finding);
    for (const disposition of round.dispositions ?? []) {
      dispositionStatus.set(disposition.findingId, disposition.status);
    }
  }

  const isSettled = (findingId: string): boolean => {
    const status = dispositionStatus.get(findingId);
    return status !== undefined && SETTLED_DISPOSITIONS.has(status);
  };

  const items: PlanUnresolvedItem[] = [];
  const seen = new Set<string>();

  const currentReviews = reviews.filter((r) => r.planVersion === currentVersion);
  const latestCurrent = currentReviews[currentReviews.length - 1];
  const latestOverall = reviews[reviews.length - 1];
  const targetRound = latestCurrent ?? latestOverall;

  if (targetRound?.verdict === "FAIL") {
    for (const finding of targetRound.findings ?? []) {
      if (isSettled(finding.id) || seen.has(finding.id)) continue;
      items.push({
        role: "PlanReview",
        id: finding.id,
        severity: finding.severity,
        location: finding.location,
        description: finding.description,
        kind: "open_finding",
      });
      seen.add(finding.id);
    }
  }

  for (const finding of targetRound?.nonBlocking ?? []) {
    if (seen.has(finding.id)) continue;
    items.push({
      role: "PlanReview",
      id: finding.id,
      severity: finding.severity,
      location: finding.location,
      description: finding.description,
      kind: "non_blocking",
    });
    seen.add(finding.id);
  }

  for (const round of reviews) {
    for (const disposition of round.dispositions ?? []) {
      const finalStatus = dispositionStatus.get(disposition.findingId);
      if (finalStatus !== "waived" && finalStatus !== "deferred") continue;
      if (seen.has(disposition.findingId)) continue;
      const finding =
        findingsById.get(disposition.findingId) ?? nonBlockingById.get(disposition.findingId);
      if (!finding) continue;
      items.push({
        role: "PlanReview",
        id: finding.id,
        severity: finding.severity,
        location: finding.location,
        description: finding.description,
        kind: "retained_risk",
      });
      seen.add(disposition.findingId);
    }
  }

  return items;
}

export function evaluatePlanGate(task: TaskRecord, config: AgentPilotConfig): PlanGateSummary {
  const policy = planPolicyFor(config);
  const requireApproval = requirePlanApprovalFor(config);
  const requirePlanReview = requirePlanReviewFor(config);
  const maxPlanReviewRounds = maxPlanReviewRoundsFor(task, config);

  if (task.toolProfile === "read_only" && !task.plan) {
    return {
      required: false,
      policy,
      requireApproval,
      requirePlanReview,
      status: "skipped",
      readyForExecution: true,
      planReviewPassed: false,
      approved: false,
      currentVersion: 0,
      reviewRoundCount: 0,
      reviewFailCount: 0,
      maxPlanReviewRounds,
      circuitBreakerHit: false,
      nextAction: "Plan skipped (read-only task)",
      unresolvedItems: [],
    };
  }

  if (!task.plan) {
    const required = policy === "required" || (policy === "auto" && task.modelTier === "large");
    const readyForExecution = task.status !== "planning";
    return {
      required,
      policy,
      requireApproval,
      requirePlanReview,
      status: "none",
      readyForExecution,
      planReviewPassed: false,
      approved: false,
      currentVersion: 0,
      reviewRoundCount: 0,
      reviewFailCount: 0,
      maxPlanReviewRounds,
      circuitBreakerHit: false,
      nextAction: readyForExecution
        ? "Plan not recorded (legacy task)"
        : "Draft initial plan with pilot_record_plan",
      unresolvedItems: [],
    };
  }

  const plan = task.plan;
  const revisions = plan.revisions ?? [];
  const reviews = plan.reviews ?? [];
  const currentVersion = plan.currentVersion ?? 0;
  const latestRevision =
    revisions.find((r) => r.version === currentVersion) ?? revisions[revisions.length - 1];
  const effectiveTier = latestRevision?.recommendedTier ?? task.modelTier;
  const isReadOnlyExempt =
    task.toolProfile === "read_only" &&
    (plan.status === "skipped" || (Boolean(plan.frozenAt) && task.status !== "planning"));
  const required =
    !isReadOnlyExempt &&
    (policy === "required" || (policy === "auto" && effectiveTier === "large"));

  if (plan.status === "skipped") {
    const allowedByPolicy =
      task.toolProfile === "read_only" ||
      policy === "skip" ||
      (policy === "auto" && task.modelTier !== "large");
    const skipReason = plan.skipReason?.trim();
    return {
      required,
      policy,
      requireApproval,
      requirePlanReview,
      status: "skipped",
      readyForExecution: allowedByPolicy,
      planReviewPassed: false,
      approved: false,
      currentVersion: 0,
      reviewRoundCount: 0,
      reviewFailCount: 0,
      maxPlanReviewRounds,
      circuitBreakerHit: false,
      nextAction: allowedByPolicy
        ? skipReason
          ? `Plan skipped: ${skipReason}`
          : "Plan skipped"
        : "Plan skipped, but current plan policy requires a reviewed plan before execution",
      unresolvedItems: [],
    };
  }

  const matchingReviews = reviews.filter((r) => r.planVersion === currentVersion);
  const latestCurrentReview =
    matchingReviews.length > 0 ? matchingReviews[matchingReviews.length - 1] : undefined;
  const planReviewPassed = currentVersion > 0 && latestCurrentReview?.verdict === "PASS";
  const reviewRoundCount = reviews.length;
  const reviewFailCount = reviews.filter((r) => r.verdict === "FAIL").length;
  const circuitBreakerHit =
    requirePlanReview && reviewFailCount >= maxPlanReviewRounds && !planReviewPassed;
  const approved = Boolean(
    currentVersion > 0 &&
      plan.approval &&
      plan.approval.status === "approved" &&
      plan.approval.planVersion === currentVersion,
  );

  const rejectedCurrent = Boolean(
    currentVersion > 0 &&
      plan.approval &&
      plan.approval.status === "rejected" &&
      plan.approval.planVersion === currentVersion,
  );

  const readyForExecution =
    currentVersion > 0 &&
    !rejectedCurrent &&
    (!requirePlanReview || planReviewPassed || (approved && circuitBreakerHit)) &&
    (!requireApproval || approved);

  let nextAction: string;
  if (currentVersion === 0) {
    nextAction = "Draft initial plan with pilot_record_plan";
  } else if (plan.frozenAt) {
    nextAction = `Plan v${currentVersion} frozen and executing`;
  } else if (rejectedCurrent) {
    const note = plan.approval?.note?.trim();
    nextAction = `Plan v${currentVersion} was rejected by user${note ? ` (${note})` : ""}: revise the plan and re-run Plan Review before requesting approval`;
  } else if (readyForExecution) {
    nextAction = `Plan v${currentVersion} ready for execution: promote via pilot_dispatch(taskId: "${task.taskId}", cwd: ...)`;
  } else if (circuitBreakerHit && !approved) {
    nextAction = `Plan Review circuit breaker hit (${reviewFailCount}/${maxPlanReviewRounds} failed rounds): revise plan significantly or approve with documented override`;
  } else if (requirePlanReview && latestCurrentReview?.verdict === "FAIL") {
    nextAction = `Revise Plan v${currentVersion} to resolve Plan Review findings and submit a new revision via pilot_record_plan`;
  } else if (requirePlanReview && !planReviewPassed && !(approved && circuitBreakerHit)) {
    nextAction = `Run independent read-only Plan Review on Plan v${currentVersion} and record via pilot_record_plan_review`;
  } else {
    nextAction = `Request user approval for Plan v${currentVersion} and record via pilot_approve_plan`;
  }

  let status: PlanStatus = plan.status;
  if (currentVersion === 0 && status !== "planning") {
    status = "planning";
  } else if (approved && status !== "approved") {
    status = "approved";
  } else if (
    currentVersion > 0 &&
    !approved &&
    status === "approved"
  ) {
    status = planReviewPassed ? "reviewed" : "drafted";
  }

  return {
    required,
    policy,
    requireApproval,
    requirePlanReview,
    status,
    readyForExecution,
    planReviewPassed,
    approved,
    currentVersion,
    reviewRoundCount,
    reviewFailCount,
    maxPlanReviewRounds,
    circuitBreakerHit,
    nextAction,
    unresolvedItems: collectPlanUnresolvedItems(reviews, currentVersion),
  };
}

export function validatePlanReviewInput(input: {
  verdict: PlanReviewVerdict;
  findings?: ReviewFinding[];
  nonBlocking?: ReviewFinding[];
}): void {
  const findings = input.findings ?? [];
  const nonBlocking = input.nonBlocking ?? [];

  const unsafeNonBlocking = nonBlocking.filter(
    (finding) => !MAX_NON_BLOCKING_SEVERITY.has(finding.severity),
  );
  if (unsafeNonBlocking.length > 0) {
    throw new Error(
      `PlanReview nonBlocking items must use severity "low" | "recommend" | "suggest"; offending id(s): ${unsafeNonBlocking
        .map((finding) => `${finding.id} (${finding.severity})`)
        .join(", ")}.`,
    );
  }

  if (input.verdict === "PASS" && findings.length > 0) {
    throw new Error(
      `PlanReview cannot be recorded as PASS while ${findings.length} blocking/keyed finding(s) are present; record FAIL instead.`,
    );
  }

  if (input.verdict === "FAIL" && findings.length === 0) {
    throw new Error(
      "PlanReview recorded as FAIL must include at least one finding in findings[].",
    );
  }
}

function cleanPlanInline(value: string): string {
  return sanitizeWorkerText(value.replace(/[\r\n]+/g, " "), false).trim();
}

function cleanPlanProse(value: string): string {
  return sanitizeWorkerText(value, true).trim();
}

/**
 * Renders a fenced Markdown code block using a fence strictly longer than any
 * run of consecutive backticks in the sanitized content, preventing fence
 * breakout injection from untrusted verification commands.
 */
export function renderMarkdownCodeFence(body: string, lang = ""): string {
  const clean = cleanPlanProse(body);
  let maxBackticks = 0;
  let run = 0;
  for (let i = 0; i < clean.length; i += 1) {
    if (clean.charCodeAt(i) === 0x60) {
      run += 1;
      if (run > maxBackticks) maxBackticks = run;
    } else {
      run = 0;
    }
  }
  const fence = "`".repeat(Math.max(3, maxBackticks + 1));
  return `${fence}${lang}\n${clean}\n${fence}`;
}

function renderPlanSpecSection(spec: PlanSpec, isCurrent: boolean): string {
  const listOrNone = (items?: string[], fallback = "None", inline = false) =>
    items && items.length > 0
      ? items.map((item) => `- ${inline ? cleanPlanInline(item) : cleanPlanProse(item)}`).join("\n")
      : `- ${fallback}`;

  const lines: string[] = [
    `## Plan v${spec.version}${isCurrent ? " (Current)" : ""}`,
    `- **Created:** ${cleanPlanInline(spec.createdAt)}`,
    `- **Recommended Tier:** \`${spec.recommendedTier}\` — ${cleanPlanInline(spec.tierReason)}`,
  ];
  if (spec.taskKind) lines.push(`- **Task Kind:** \`${cleanPlanInline(spec.taskKind)}\``);
  if (spec.plannerEngine) {
    const cleanModel = spec.plannerModel ? cleanPlanInline(spec.plannerModel) : undefined;
    lines.push(
      `- **Planner:** \`${spec.plannerEngine}\`${cleanModel ? ` (\`${cleanModel}\`)` : ""}${spec.runNumber !== undefined ? ` · Run #${spec.runNumber}` : ""}`,
    );
  }
  lines.push(
    "",
    "### Summary",
    cleanPlanProse(spec.summary),
    "",
    "### Goal",
    cleanPlanProse(spec.goal),
    "",
    "### Implementation Steps",
  );
  if (spec.steps.length === 0) {
    lines.push("- None specified");
  } else {
    spec.steps.forEach((step, idx) => {
      const cleanFiles = (step.files ?? []).map(cleanPlanInline).filter(Boolean);
      const filesSuffix =
        cleanFiles.length > 0 ? ` (${cleanFiles.map((f) => `\`${f}\``).join(", ")})` : "";
      lines.push(
        `${idx + 1}. **${cleanPlanInline(step.title)}**${filesSuffix} — ${cleanPlanProse(step.description)}`,
      );
    });
  }
  lines.push(
    "",
    "### Scope",
    "#### Allowed Files",
    listOrNone(spec.allowedFiles, "Only files strictly required for the goal", true),
    "",
    "#### Forbidden Files",
    listOrNone(
      spec.forbiddenFiles,
      "Do not modify unrelated modules, lockfiles, or add unrequested dependencies",
      true,
    ),
    "",
    "### Interface & Behavior Contract",
    cleanPlanProse(spec.contract),
    "",
    "### Acceptance Criteria",
    listOrNone(spec.acceptanceCriteria),
  );
  if (spec.verificationCommand?.trim()) {
    lines.push("", "### Verification Command", renderMarkdownCodeFence(spec.verificationCommand, "sh"));
  }
  const cleanEvidenceRequirement = spec.evidenceRequirement
    ? cleanPlanProse(spec.evidenceRequirement).trim()
    : "";
  if (cleanEvidenceRequirement) {
    lines.push("", "### Evidence Requirement", cleanEvidenceRequirement);
  }
  if (spec.designDecisions && spec.designDecisions.length > 0) {
    lines.push("", "### Design Decisions", listOrNone(spec.designDecisions));
  }
  if (spec.risks && spec.risks.length > 0) {
    lines.push("", "### Risks", listOrNone(spec.risks));
  }
  if (spec.openQuestions && spec.openQuestions.length > 0) {
    lines.push("", "### Open Questions", listOrNone(spec.openQuestions));
  }
  if (spec.selfCheckSummary?.trim()) {
    lines.push("", "### Planner Self-Check", cleanPlanProse(spec.selfCheckSummary));
  }
  if (spec.extraContext?.trim()) {
    lines.push("", "### Additional Context", cleanPlanProse(spec.extraContext));
  }
  return lines.join("\n");
}

export function renderPlanMarkdown(title: string, plan: PlanRecord): string {
  const lines: string[] = [
    `# Execution Plan: ${cleanPlanInline(title)}`,
    "",
    `- **Status:** \`${plan.status}\``,
    `- **Policy:** \`${plan.policy}\``,
    `- **Current Version:** ${plan.currentVersion > 0 ? `v${plan.currentVersion}` : "none"}`,
    `- **Require Plan Review:** ${plan.requirePlanReview ? "yes" : "no"} (max ${plan.maxPlanReviewRounds} failed rounds)`,
    `- **Require User Approval:** ${plan.requireApproval ? "yes" : "no"}`,
  ];
  if (plan.skipReason) {
    lines.push(`- **Skip Reason:** ${cleanPlanInline(plan.skipReason)}`);
  }
  if (plan.skippedAt) {
    lines.push(`- **Skipped At:** ${cleanPlanInline(plan.skippedAt)}`);
  }
  if (plan.frozenAt) {
    lines.push(`- **Frozen At:** ${cleanPlanInline(plan.frozenAt)}`);
  }
  if (plan.approval) {
    const cleanNote = plan.approval.note ? cleanPlanProse(plan.approval.note) : "";
    lines.push(
      "",
      "## User Approval Gate",
      `- **Decision:** \`${plan.approval.status}\` (Plan v${plan.approval.planVersion}, by \`${plan.approval.approvedBy}\` at ${cleanPlanInline(plan.approval.decidedAt)})`,
      ...(cleanNote ? [`- **Note:** ${cleanNote}`] : []),
    );
  }

  if (plan.revisions.length === 0) {
    lines.push("", "_No plan revisions recorded yet._");
  } else {
    const ordered = [...plan.revisions].sort((a, b) => b.version - a.version);
    for (const spec of ordered) {
      lines.push("", renderPlanSpecSection(spec, spec.version === plan.currentVersion));
    }
  }

  if (plan.reviews.length > 0) {
    lines.push("", "## Plan Review Rounds");
    for (const round of plan.reviews) {
      lines.push(
        "",
        `### Round ${round.round} (Plan v${round.planVersion}) — ${round.verdict}`,
        `- **Recorded:** ${cleanPlanInline(round.recordedAt)}`,
      );
      if (round.reviewerEngine) {
        const cleanModel = round.reviewerModel ? cleanPlanInline(round.reviewerModel) : undefined;
        lines.push(
          `- **Reviewer:** \`${round.reviewerEngine}\`${cleanModel ? ` (\`${cleanModel}\`)` : ""}${round.runNumber !== undefined ? ` · Run #${round.runNumber}` : ""}`,
        );
      }
      lines.push("", cleanPlanProse(round.summary));
      if (round.findings.length > 0) {
        lines.push("", "**Findings:**");
        for (const f of round.findings) {
          lines.push(
            `- \`[${cleanPlanInline(f.id)}]\` **${f.severity}** \`${cleanPlanInline(f.location)}\` — ${cleanPlanProse(f.description)}`,
          );
        }
      }
      if (round.nonBlocking.length > 0) {
        lines.push("", "**Non-blocking:**");
        for (const f of round.nonBlocking) {
          lines.push(
            `- \`[${cleanPlanInline(f.id)}]\` **${f.severity}** \`${cleanPlanInline(f.location)}\` — ${cleanPlanProse(f.description)}`,
          );
        }
      }
      if (round.dispositions && round.dispositions.length > 0) {
        lines.push("", "**Dispositions:**");
        for (const d of round.dispositions) {
          lines.push(
            `- \`[${cleanPlanInline(d.findingId)}]\` **${cleanPlanInline(d.status)}** — ${cleanPlanProse(d.basis)}`,
          );
        }
      }
    }
  }

  return lines.join("\n");
}
