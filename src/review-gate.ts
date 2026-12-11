import { DEFAULT_MAX_REVIEW_ROUNDS } from "./config.js";
import type {
  AgentPilotConfig,
  ReviewFinding,
  ReviewGateSummary,
  ReviewGateUnresolvedItem,
  ReviewPolicy,
  ReviewRole,
  ReviewRoleGateState,
  ReviewRoleStatus,
  ReviewRound,
  ReviewVerdict,
  ReviewWhitelistResult,
  TaskRecord,
} from "./types.js";

const DEFAULT_REVIEW_POLICY: Record<ReviewRole, ReviewPolicy> = {
  PMQA: "required",
  Security: "auto",
};

/**
 * Dispositions that fully retire a finding from the unresolved set. `waived`
 * and `deferred` stay visible: an accepted risk must never disappear from the
 * gate just because a later round passed.
 */
const SETTLED_DISPOSITIONS = new Set(["fixed", "rejected"]);

/** Non-blocking notes may not carry must-fix severities. */
const MAX_NON_BLOCKING_SEVERITY = new Set(["low", "recommend", "suggest"]);

const CLOSED_STATUSES: ReviewRoleStatus[] = ["passed", "na"];

export function reviewPolicyFor(config: AgentPilotConfig, role: ReviewRole): ReviewPolicy {
  const stage = role === "PMQA" ? config.review.pmqa : config.review.security;
  return stage.policy ?? DEFAULT_REVIEW_POLICY[role];
}

function rawRequiredForCompletion(config: AgentPilotConfig, role: ReviewRole): boolean {
  const stage = role === "PMQA" ? config.review.pmqa : config.review.security;
  return stage.requiredForCompletion ?? true;
}

/**
 * Whether a review role must close before task completion / cleanup.
 *
 * Fail-closed: a hand-edited config that marks *both* roles as advisory would
 * let the whole two-key gate be skipped, so in that case both roles are
 * treated as required.
 */
export function requiredForCompletion(config: AgentPilotConfig, role: ReviewRole): boolean {
  const pmqaRequired = rawRequiredForCompletion(config, "PMQA");
  const securityRequired = rawRequiredForCompletion(config, "Security");
  if (!pmqaRequired && !securityRequired) return true;
  return role === "PMQA" ? pmqaRequired : securityRequired;
}

function requiredRolesFor(config: AgentPilotConfig): ReviewRole[] {
  return (["PMQA", "Security"] as ReviewRole[]).filter((role) =>
    requiredForCompletion(config, role),
  );
}

function roundsFor(task: TaskRecord, role: ReviewRole): ReviewRound[] {
  return (task.reviews ?? []).filter((round) => round.role === role);
}

/**
 * Resolves the failed-round circuit-breaker limit for `role`, preferring the
 * task's per-role limit, then a legacy shared task limit, then role config.
 */
export function maxRoundsFor(
  task: TaskRecord,
  config: AgentPilotConfig,
  role: ReviewRole,
): number {
  const taskLimit = role === "PMQA" ? task.maxPmqaRounds : task.maxSecurityRounds;
  if (typeof taskLimit === "number" && Number.isFinite(taskLimit) && taskLimit >= 1) {
    return taskLimit;
  }
  if (
    typeof task.maxReviewRounds === "number" &&
    Number.isFinite(task.maxReviewRounds) &&
    task.maxReviewRounds >= 1
  ) {
    return task.maxReviewRounds;
  }
  const stage = role === "PMQA" ? config.review.pmqa : config.review.security;
  if (typeof stage.maxRounds === "number" && Number.isFinite(stage.maxRounds) && stage.maxRounds >= 1) {
    return stage.maxRounds;
  }
  return DEFAULT_MAX_REVIEW_ROUNDS;
}

function latestRoundFor(task: TaskRecord, role: ReviewRole): ReviewRound | undefined {
  const rounds = roundsFor(task, role);
  return rounds.length > 0 ? rounds[rounds.length - 1] : undefined;
}

/**
 * Array index of the last round recorded for `role`, or `-1` when the role has
 * no rounds. Staleness compares these indexes instead of per-role round
 * numbers, which are only meaningful inside their own role.
 */
export function latestIndexFor(task: TaskRecord, role: ReviewRole): number {
  const reviews = task.reviews ?? [];
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    if (reviews[index]?.role === role) return index;
  }
  return -1;
}

function statusForVerdict(verdict: ReviewVerdict): ReviewRoleStatus {
  if (verdict === "PASS") return "passed";
  if (verdict === "FAIL") return "failed";
  return "na";
}

type RoleStateSeed = Omit<
  ReviewRoleGateState,
  "closed" | "requiredForCompletion" | "circuitBreakerHit" | "nextAction"
>;

function evaluateRoleState(
  task: TaskRecord,
  config: AgentPilotConfig,
  role: ReviewRole,
): RoleStateSeed {
  const rounds = roundsFor(task, role);
  const policy = reviewPolicyFor(config, role);
  const roundCount = rounds.length;
  const failCount = rounds.filter((round) => round.verdict === "FAIL").length;
  const maxRounds = maxRoundsFor(task, config, role);
  const latest = rounds[rounds.length - 1];

  if (!latest) {
    return { role, policy, status: "pending", roundCount, failCount, maxRounds };
  }

  return {
    role,
    policy,
    status: statusForVerdict(latest.verdict),
    latestRound: latest.round,
    lastVerdict: latest.verdict,
    roundCount,
    failCount,
    maxRounds,
    reviewedCommit: latest.reviewedCommit,
    summary: latest.summary,
  };
}

function evaluateSecurityTrigger(
  task: TaskRecord,
  config: AgentPilotConfig,
  whitelist?: ReviewWhitelistResult,
): { securityTriggered: boolean; securityTriggerReason?: string } {
  const securityPolicy = reviewPolicyFor(config, "Security");

  if (securityPolicy === "required") {
    return {
      securityTriggered: true,
      securityTriggerReason: "review.security.policy is required",
    };
  }

  const latestPmqa = latestRoundFor(task, "PMQA");
  if (latestPmqa?.securitySurface === true) {
    return {
      securityTriggered: true,
      securityTriggerReason:
        latestPmqa.securitySurfaceReason?.trim() || "PMQA flagged security surface",
    };
  }

  if (whitelist?.securitySuggested === true) {
    const reasons = (whitelist.securityReasons ?? []).filter((reason) => reason.trim().length > 0);
    return {
      securityTriggered: true,
      securityTriggerReason:
        reasons.join("; ") || "diff touches security-sensitive files",
    };
  }

  return { securityTriggered: false };
}

function unresolvedItemsForRole(
  role: ReviewRole,
  rounds: ReviewRound[],
): ReviewGateUnresolvedItem[] {
  if (rounds.length === 0) return [];
  const latest = rounds[rounds.length - 1];

  // Chronological scan: the last disposition written for a finding wins, and
  // the most recent finding definition is used for reporting.
  const dispositionStatus = new Map<string, string>();
  const findingsById = new Map<string, ReviewFinding>();
  const nonBlockingById = new Map<string, ReviewFinding>();

  for (const round of rounds) {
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

  const items: ReviewGateUnresolvedItem[] = [];
  const seen = new Set<string>();

  if (latest) {
    if (latest.verdict === "FAIL") {
      for (const finding of latest.findings ?? []) {
        if (isSettled(finding.id) || seen.has(finding.id)) continue;
        items.push({
          role,
          id: finding.id,
          severity: finding.severity,
          location: finding.location,
          description: finding.description,
          kind: "open_finding",
        });
        seen.add(finding.id);
      }
    }

    if (latest.verdict === "PASS" || latest.verdict === "FAIL") {
      for (const finding of latest.nonBlocking ?? []) {
        if (seen.has(finding.id)) continue;
        items.push({
          role,
          id: finding.id,
          severity: finding.severity,
          location: finding.location,
          description: finding.description,
          kind: "non_blocking",
        });
        seen.add(finding.id);
      }
    }
  }

  // Risk retention: waived/deferred findings from ANY earlier round stay
  // surfaced until a later disposition marks them fixed/rejected.
  for (const round of rounds) {
    for (const disposition of round.dispositions ?? []) {
      const finalStatus = dispositionStatus.get(disposition.findingId);
      if (finalStatus !== "waived" && finalStatus !== "deferred") continue;
      if (seen.has(disposition.findingId)) continue;
      const finding =
        findingsById.get(disposition.findingId) ?? nonBlockingById.get(disposition.findingId);
      if (!finding) continue;
      items.push({
        role,
        id: finding.id,
        severity: finding.severity,
        location: finding.location,
        description: finding.description,
        kind: "open_finding",
      });
      seen.add(finding.id);
    }
  }

  return items;
}

/**
 * A recorded `N/A` is only credible while the role's policy allows it, the
 * PMQA/whitelist signals do not demand the role, and it is not stale relative
 * to the latest PMQA round. Otherwise it is invalidated back to `pending`.
 */
function invalidateNa<T extends { status: ReviewRoleStatus }>(state: T, invalid: boolean): T {
  if (!invalid || state.status !== "na") return state;
  return { ...state, status: "pending" };
}

/** Per-role guidance for the single next action on that gate. */
function nextActionForRole(
  state: RoleStateSeed,
  securityTriggered: boolean,
  securityTriggerReason: string | undefined,
): string {
  if (state.status === "failed" && state.failCount >= state.maxRounds) {
    return `${state.role} circuit breaker hit (${state.failCount}/${state.maxRounds} failed round(s)): escalate model tier, accept the risk explicitly, or take over manually`;
  }

  if (state.role === "PMQA") {
    if (state.status === "failed") {
      return "Rework PMQA must-fix findings and run incremental PMQA re-review";
    }
    if (state.status === "pending") {
      return state.policy === "skip"
        ? "Run PMQA review or record explicit N/A with reason"
        : "Run Stage 1 PMQA review";
    }
    return state.status === "passed" ? "PMQA closed (passed)" : "PMQA closed (N/A)";
  }

  if (state.status === "failed") {
    return "Address Security findings and run incremental Security re-review (or record waived/rejected disposition)";
  }
  if (state.status === "pending") {
    return securityTriggered
      ? `Run Stage 2 Security review (${securityTriggerReason ?? "security surface detected"})`
      : "Run Stage 2 Security review or record explicit Security N/A with reason";
  }
  return state.status === "passed" ? "Security closed (passed)" : "Security closed (N/A)";
}

function finalizeRoleState(
  config: AgentPilotConfig,
  state: RoleStateSeed,
  securityTriggered: boolean,
  securityTriggerReason: string | undefined,
): ReviewRoleGateState {
  return {
    ...state,
    closed: CLOSED_STATUSES.includes(state.status),
    requiredForCompletion: requiredForCompletion(config, state.role),
    circuitBreakerHit: state.failCount >= state.maxRounds,
    nextAction: nextActionForRole(state, securityTriggered, securityTriggerReason),
  };
}

/**
 * Single next action for the whole gate. Only required roles can hold the gate
 * open; advisory roles still surface through the closed-gate message.
 */
function nextActionFor(
  pmqa: ReviewRoleGateState,
  security: ReviewRoleGateState,
  requiredRoles: ReviewRole[],
  closed: boolean,
): string {
  const hitRoles = [pmqa, security].filter(
    (state) =>
      state.requiredForCompletion &&
      state.status === "failed" &&
      state.failCount >= state.maxRounds,
  );

  if (hitRoles.length > 0) {
    const names = hitRoles.map((state) => state.role).join(" + ");
    const firstHit = hitRoles[0];
    const detail =
      hitRoles.length === 1 && firstHit
        ? `${firstHit.failCount}/${firstHit.maxRounds} failed round(s)`
        : hitRoles.map((state) => `${state.role} ${state.failCount}/${state.maxRounds}`).join(", ");
    return `Review circuit breaker hit for ${names} (${detail}): escalate model tier, accept the risk explicitly, or take over manually`;
  }

  if (pmqa.requiredForCompletion && pmqa.status === "failed") {
    return "Rework PMQA must-fix findings and run incremental PMQA re-review";
  }

  if (pmqa.requiredForCompletion && pmqa.status === "pending") {
    return pmqa.nextAction;
  }

  if (security.requiredForCompletion && security.status === "failed") {
    return "Address Security findings and run incremental Security re-review (or record waived/rejected disposition)";
  }

  if (security.requiredForCompletion && security.status === "pending") {
    return security.nextAction;
  }

  if (closed) {
    if (pmqa.closed && security.closed) {
      return "Review gate closed (PMQA + Security accounted for)";
    }
    const advisory = [pmqa, security].find(
      (state) => !state.requiredForCompletion && !state.closed,
    );
    if (advisory) {
      return `Review gate closed (required: ${requiredRoles.join(" + ")}); advisory ${advisory.role} is ${advisory.status}: ${advisory.nextAction}`;
    }
  }

  return "Review gate is inconsistent; re-record the latest PMQA and Security rounds";
}

/**
 * Pure two-key review gate evaluator: independently accounts for the PMQA
 * (Stage 1) and Security (Stage 2) roles and derives the single next action.
 */
export function evaluateReviewGate(
  task: TaskRecord,
  config: AgentPilotConfig,
  whitelist?: ReviewWhitelistResult,
): ReviewGateSummary {
  const pmqaBase = evaluateRoleState(task, config, "PMQA");
  const securityBase = evaluateRoleState(task, config, "Security");
  const latestPmqaIndex = latestIndexFor(task, "PMQA");
  const latestSecurityIndex = latestIndexFor(task, "Security");
  const { securityTriggered, securityTriggerReason } = evaluateSecurityTrigger(
    task,
    config,
    whitelist,
  );

  // Stale / out-of-policy `N/A` records must not close the gate.
  const pmqaSeed = invalidateNa(pmqaBase, pmqaBase.policy === "required");
  // Staleness is index-based: a Security N/A recorded before the latest PMQA
  // round is invalid, even though the per-role round numbers may look newer.
  const staleSecurityNa =
    latestSecurityIndex !== -1 &&
    latestPmqaIndex !== -1 &&
    latestSecurityIndex < latestPmqaIndex;
  const securitySeed = invalidateNa(
    securityBase,
    securityBase.policy === "required" || securityTriggered || staleSecurityNa,
  );

  const pmqa = finalizeRoleState(config, pmqaSeed, securityTriggered, securityTriggerReason);
  const security = finalizeRoleState(
    config,
    securitySeed,
    securityTriggered,
    securityTriggerReason,
  );

  const requiredRoles = requiredRolesFor(config);

  const closed = (!pmqa.requiredForCompletion || pmqa.closed) &&
    (!security.requiredForCompletion || security.closed);

  const circuitBreakerHit = pmqa.circuitBreakerHit || security.circuitBreakerHit;

  const unresolvedItems: ReviewGateUnresolvedItem[] = [
    ...unresolvedItemsForRole("PMQA", roundsFor(task, "PMQA")),
    ...unresolvedItemsForRole("Security", roundsFor(task, "Security")),
  ];

  const nextAction = nextActionFor(pmqa, security, requiredRoles, closed);

  return {
    closed,
    requiredRoles,
    pmqa,
    security,
    securityTriggered,
    securityTriggerReason,
    circuitBreakerHit,
    nextAction,
    unresolvedItems,
  };
}

/**
 * Rejects review records that would let the two-key gate be bypassed:
 * - `N/A` needs an explicit reason and cannot carry blocking findings.
 * - `N/A` is illegal for any role whose policy is `required`.
 * - Security can never be recorded as `N/A` before Stage 1 PMQA when the
 *   PMQA gate is required for completion (fail-closed when neither role is).
 * - Security can never be recorded as `N/A` when the latest PMQA round
 *   flagged a security surface, or when the diff touches a security-sensitive
 *   surface (whitelist override).
 */
export function validateReviewRecord(
  task: TaskRecord,
  config: AgentPilotConfig,
  input: Omit<ReviewRound, "round" | "recordedAt">,
  whitelist?: ReviewWhitelistResult,
): void {
  const findings = input.findings ?? [];
  const nonBlocking = input.nonBlocking ?? [];

  const unsafeNonBlocking = nonBlocking.filter(
    (finding) => !MAX_NON_BLOCKING_SEVERITY.has(finding.severity),
  );
  if (unsafeNonBlocking.length > 0) {
    throw new Error(
      `${input.role} review nonBlocking items must use severity "low" | "recommend" | "suggest"; offending id(s): ${unsafeNonBlocking
        .map((finding) => `${finding.id} (${finding.severity})`)
        .join(", ")}.`,
    );
  }

  if (input.verdict === "PASS" && findings.length > 0) {
    throw new Error(
      `${input.role} review cannot be recorded as PASS while ${findings.length} blocking/keyed finding(s) are present; record FAIL instead.`,
    );
  }

  if (input.verdict !== "N/A") return;

  const reason = input.summary?.trim() ?? "";
  if (!reason) {
    throw new Error(
      `${input.role} review recorded as N/A requires a non-empty summary explaining why the role does not apply.`,
    );
  }

  if (findings.length > 0) {
    throw new Error(
      `${input.role} review recorded as N/A cannot include blocking findings; record PASS or FAIL instead.`,
    );
  }

  if (nonBlocking.length > 0) {
    throw new Error(
      `${input.role} review recorded as N/A cannot include nonBlocking findings; record PASS instead.`,
    );
  }

  if (reviewPolicyFor(config, input.role) === "required") {
    throw new Error(
      `${input.role} review cannot be recorded as N/A while its review policy is "required".`,
    );
  }

  if (input.role !== "Security") return;

  const latestPmqa = latestRoundFor(task, "PMQA");
  // Only a *required* PMQA gate needs to be satisfied before Security can be
  // waived. The helper fails closed, so an advisory-by-config hand edit cannot
  // open a hole here either.
  if (!latestPmqa && requiredForCompletion(config, "PMQA")) {
    throw new Error(
      "Security review cannot be recorded as N/A before Stage 1 PMQA has been recorded; run PMQA first.",
    );
  }

  if (latestPmqa?.securitySurface === true) {
    const detail =
      latestPmqa.securitySurfaceReason?.trim() || "latest PMQA round flagged security surface";
    throw new Error(
      `Security review cannot be recorded as N/A because ${detail}.`,
    );
  }

  if (whitelist?.securitySuggested === true) {
    const reasons = (whitelist.securityReasons ?? []).filter(
      (entry) => entry.trim().length > 0,
    );
    const detail = reasons.join("; ") || "diff touches security-sensitive files";
    throw new Error(
      `Security review cannot be recorded as N/A because the diff touches a security-sensitive surface: ${detail}.`,
    );
  }
}
