import type {
  ReviewGateSummary,
  ReviewGateUnresolvedItem,
  ReviewRole,
  ReviewRoleGateState,
  ReviewRound,
} from "../types";
import {
  REVIEW_ROLES,
  reviewStatusBadgeClass,
  reviewVerdictBadgeClass,
} from "../utils/badges";

function ReviewGateBanner({
  gate,
  pmqaMaxRounds,
  securityMaxRounds,
}: {
  gate?: ReviewGateSummary;
  pmqaMaxRounds: number;
  securityMaxRounds: number;
}) {
  if (!gate) return null;
  const requiredRoles = gate.requiredRoles ?? REVIEW_ROLES;
  const hasOpenAdvisory = [gate.pmqa, gate.security].some(
    (state) => !state.requiredForCompletion && !state.closed,
  );
  const showNextAction = Boolean(gate.nextAction) && (!gate.closed || hasOpenAdvisory);
  const roleRows: Array<{ state: ReviewRoleGateState; fallbackMax: number }> = [
    { state: gate.pmqa, fallbackMax: pmqaMaxRounds },
    { state: gate.security, fallbackMax: securityMaxRounds },
  ];
  const hitRoles = roleRows
    .filter(({ state }) => state.circuitBreakerHit)
    .map(({ state, fallbackMax }) => {
      const limit = state.maxRounds ?? fallbackMax;
      return `${state.role} (${state.failCount}/${limit})`;
    });
  return (
    <div className={`review-gate-banner ${gate.closed ? "closed" : "open"}`}>
      <div className="review-gate-head">
        <strong>Review Gate</strong>
        <span className={`badge ${gate.closed ? "badge-completed" : "badge-stopped"}`}>
          {gate.closed ? "Gate closed" : "Gate open"}
        </span>
        <span className="review-gate-required">
          Required: {requiredRoles.length > 0 ? requiredRoles.join(" + ") : "none"}
        </span>
      </div>
      <div className="review-gate-roles">
        {roleRows.map(({ state, fallbackMax }) => {
          const limit = state.maxRounds ?? fallbackMax;
          const recordedRounds = state.roundCount ?? state.latestRound ?? 0;
          return (
            <span key={state.role} className="review-gate-role">
              <span className="gate-role-label">{state.role}:</span>
              <span className={reviewStatusBadgeClass(state.status)}>{state.status}</span>
              <span className="field-sub">
                rounds: {recordedRounds} · fails: {state.failCount}/{limit}
              </span>
            </span>
          );
        })}
      </div>
      {showNextAction && (
        <div className="review-gate-next">Next action: {gate.nextAction}</div>
      )}
      {gate.circuitBreakerHit && (
        <div className="review-gate-line danger">
          Circuit breaker hit{hitRoles.length > 0 ? ` (${hitRoles.join(", ")})` : ""} —
          escalate the model tier, accept the risk explicitly, or take over manually.
        </div>
      )}
    </div>
  );
}

function ReviewRolePanel({
  role,
  gate,
  state,
  maxRounds,
  rounds,
  unresolvedItems,
  onSelectRun,
}: {
  role: ReviewRole;
  gate?: ReviewGateSummary;
  state?: ReviewRoleGateState;
  maxRounds: number;
  rounds: ReviewRound[];
  unresolvedItems: ReviewGateUnresolvedItem[];
  onSelectRun: (runNumber: number) => void;
}) {
  const latestRound = rounds.length > 0 ? rounds[rounds.length - 1] : undefined;
  const roleRoundCount = state?.roundCount ?? rounds.length;
  return (
    <div
      className="review-role-panel"
      role="tabpanel"
      id={`review-tabpanel-${role}`}
      aria-labelledby={`review-tab-${role}`}
    >
      {state ? (
        <div className={`role-gate-card ${state.closed ? "closed" : "open"}`}>
          <div className="role-gate-head">
            <span className="role-gate-title">{role} gate</span>
            <span className={reviewStatusBadgeClass(state.status)}>{state.status}</span>
            <span
              className={`req-pill ${
                state.requiredForCompletion ? "required" : "advisory"
              }`}
            >
              {state.requiredForCompletion ? "required" : "advisory"}
            </span>
            <span className={`req-pill ${state.closed ? "closed" : "open"}`}>
              {state.closed ? "Closed" : "Open"}
            </span>
          </div>
          <div className="role-gate-meta">
            <span>policy: {state.policy}</span>
            <span>rounds: {roleRoundCount}</span>
            <span className={state.circuitBreakerHit ? "role-meta-danger" : undefined}>
              fails: {state.failCount}/{maxRounds}
            </span>
            {state.reviewedCommit && (
              <span className="mono">commit: {state.reviewedCommit.slice(0, 12)}</span>
            )}
          </div>
          {state.nextAction && (
            <div className="review-gate-next">Next action: {state.nextAction}</div>
          )}
          {state.status === "na" && state.summary && (
            <div className="review-gate-line">
              {role} N/A: {state.summary}
            </div>
          )}
          {role === "Security" && gate?.securityTriggered && (
            <div className="review-gate-line">
              Stage 2 triggered:{" "}
              {gate.securityTriggerReason ?? "security surface detected"}
            </div>
          )}
          {role === "PMQA" && latestRound?.securitySurface !== undefined && (
            <div className="review-security-surface">
              Security surface:{" "}
              <strong>{latestRound.securitySurface ? "Yes" : "No"}</strong>
              {latestRound.securitySurface && latestRound.securitySurfaceReason
                ? ` — ${latestRound.securitySurfaceReason}`
                : ""}
            </div>
          )}
        </div>
      ) : (
        <div className="role-gate-card open">
          <span className="field-sub">No {role} gate state reported by the server.</span>
        </div>
      )}

      {unresolvedItems.length > 0 && (
        <div className="review-card review-unresolved">
          <strong>Unresolved / Non-Blocking Items ({unresolvedItems.length})</strong>
          <ul className="finding-list">
            {unresolvedItems.map((item) => (
              <li key={`${item.role}-${item.kind}-${item.id}-${item.location}`}>
                <code>[{item.id}]</code> <strong>{item.severity}</strong>{" "}
                <code>{item.location}</code> — {item.description}
                {item.kind === "non_blocking" && (
                  <span className="finding-meta"> · non-blocking</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rounds.length === 0 ? (
        <div className="empty-state">No {role} rounds recorded yet.</div>
      ) : (
        rounds.map((r) => (
          <div key={`${r.round}-${r.role}`} className="review-card">
            <div className="task-card-head">
              <strong>
                Round {r.round}
                {r.reviewerEngine
                  ? ` · ${r.reviewerEngine}${
                      r.reviewerModel ? ` (${r.reviewerModel})` : ""
                    }`
                  : ""}
              </strong>
              <div className="review-round-badges">
                {r.runNumber !== undefined && (
                  <button
                    type="button"
                    className="run-jump-chip mono"
                    title={`Inspect Run #${r.runNumber} in Timeline`}
                    onClick={() => onSelectRun(r.runNumber!)}
                  >
                    Run #{r.runNumber}
                  </button>
                )}
                <span className={reviewVerdictBadgeClass(r.verdict)}>{r.verdict}</span>
              </div>
            </div>
            <div className="card-body-spaced">{r.summary}</div>
            {r.role === "PMQA" && r.securitySurface !== undefined && (
              <div className="review-security-surface">
                Security surface: <strong>{r.securitySurface ? "Yes" : "No"}</strong>
                {r.securitySurface && r.securitySurfaceReason
                  ? ` — ${r.securitySurfaceReason}`
                  : ""}
              </div>
            )}
            {r.findings.length > 0 && (
              <>
                <div className="review-subsection-title">Findings</div>
                <ul className="finding-list">
                  {r.findings.map((f) => (
                    <li key={f.id}>
                      <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                      <code>{f.location}</code> — {f.description}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {(r.nonBlocking ?? []).length > 0 && (
              <>
                <div className="review-subsection-title">Non-blocking</div>
                <ul className="finding-list">
                  {(r.nonBlocking ?? []).map((f) => (
                    <li key={f.id}>
                      <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                      <code>{f.location}</code> — {f.description}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {r.reviewedCommit && (
              <div className="finding-meta mono">
                Reviewed commit: {r.reviewedCommit.slice(0, 12)}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

export interface ReviewTabProps {
  reviewGate?: ReviewGateSummary;
  reviewRoleTab: ReviewRole;
  pmqaRoundCount: number;
  securityRoundCount: number;
  pmqaMaxRounds: number;
  securityMaxRounds: number;
  reviewRoleState?: ReviewRoleGateState;
  reviewRoleMaxRounds: number;
  reviewRoleRounds: ReviewRound[];
  reviewRoleUnresolved: ReviewGateUnresolvedItem[];
  onSelectRoleTab: (role: ReviewRole) => void;
  onSelectRun: (runNumber: number) => void;
}

export function ReviewTab({
  reviewGate,
  reviewRoleTab,
  pmqaRoundCount,
  securityRoundCount,
  pmqaMaxRounds,
  securityMaxRounds,
  reviewRoleState,
  reviewRoleMaxRounds,
  reviewRoleRounds,
  reviewRoleUnresolved,
  onSelectRoleTab,
  onSelectRun,
}: ReviewTabProps) {
  return (
    <div>
      <ReviewGateBanner
        gate={reviewGate}
        pmqaMaxRounds={pmqaMaxRounds}
        securityMaxRounds={securityMaxRounds}
      />
      <div className="review-role-tabs" role="tablist" aria-label="Review role">
        {REVIEW_ROLES.map((role) => {
          const roleState = role === "PMQA" ? reviewGate?.pmqa : reviewGate?.security;
          const roleRounds = role === "PMQA" ? pmqaRoundCount : securityRoundCount;
          const roleMax = role === "PMQA" ? pmqaMaxRounds : securityMaxRounds;
          const roleFails = roleState?.failCount ?? 0;
          return (
            <button
              key={role}
              type="button"
              role="tab"
              id={`review-tab-${role}`}
              aria-selected={reviewRoleTab === role}
              aria-controls={`review-tabpanel-${role}`}
              className={`review-role-tab ${reviewRoleTab === role ? "active" : ""}`}
              onClick={() => onSelectRoleTab(role)}
            >
              <span className="review-role-tab-label">{role}</span>
              <span
                className="review-role-tab-count"
                title="Recorded rounds · failed rounds / max failed rounds"
              >
                {roleRounds}r · {roleFails}/{roleMax}
              </span>
              {roleState ? (
                <span className={reviewStatusBadgeClass(roleState.status)}>
                  {roleState.status}
                </span>
              ) : (
                <span className="badge badge-neutral">n/a</span>
              )}
            </button>
          );
        })}
      </div>
      <ReviewRolePanel
        role={reviewRoleTab}
        gate={reviewGate}
        state={reviewRoleState}
        maxRounds={reviewRoleMaxRounds}
        rounds={reviewRoleRounds}
        unresolvedItems={reviewRoleUnresolved}
        onSelectRun={onSelectRun}
      />
    </div>
  );
}
