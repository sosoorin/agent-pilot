import type {
  PlanGateSummary,
  PlanRecord,
  PlanSpec,
  TaskStatus,
} from "../types";
import {
  planStatusBadgeClass,
  reviewVerdictBadgeClass,
  shortTime,
} from "../utils/badges";

export interface PlanTabProps {
  taskStatus: TaskStatus;
  planRecord?: PlanRecord;
  planGate?: PlanGateSummary;
  planMarkdown?: string;
  activePlanSpec?: PlanSpec;
  selectedPlanVersion: number | null;
  planApprovalNote: string;
  planOverrideBreaker: boolean;
  busyAction: boolean;
  onSelectPlanVersion: (version: number) => void;
  onApprovalNoteChange: (note: string) => void;
  onOverrideBreakerChange: (override: boolean) => void;
  onApprovePlan: (decision: "approve" | "reject", planVersion?: number) => void;
  onSelectRun: (runNumber: number) => void;
}

export function PlanTab({
  taskStatus,
  planRecord,
  planGate,
  planMarkdown,
  activePlanSpec,
  planApprovalNote,
  planOverrideBreaker,
  busyAction,
  onSelectPlanVersion,
  onApprovalNoteChange,
  onOverrideBreakerChange,
  onApprovePlan,
  onSelectRun,
}: PlanTabProps) {
  const planRevisions = planRecord?.revisions ?? [];
  const planReviews = planRecord?.reviews ?? [];
  const unresolvedPlanItems = planGate?.unresolvedItems ?? [];
  const planSteps = activePlanSpec?.steps ?? [];
  const allowedFiles = activePlanSpec?.allowedFiles ?? [];
  const forbiddenFiles = activePlanSpec?.forbiddenFiles ?? [];
  const acceptanceCriteria = activePlanSpec?.acceptanceCriteria ?? [];

  return (
    <div>
      {planGate && (
        <div
          className={`review-gate-banner ${
            planGate.readyForExecution ? "closed" : "open"
          }`}
        >
          <div className="review-gate-head">
            <strong>Plan Gate</strong>
            <span className={planStatusBadgeClass(planGate.status)}>
              {planGate.status}
            </span>
            <span className="review-gate-required">
              Policy: {planGate.policy} ·{" "}
              {planGate.readyForExecution
                ? "Ready for execution"
                : "Blocked before dispatch"}
            </span>
          </div>
          <div className="review-gate-roles">
            <span className="review-gate-role">
              <span className="gate-role-label">Plan Review:</span>
              <span
                className={`badge ${
                  !planGate.requirePlanReview
                    ? "badge-neutral"
                    : planGate.planReviewPassed
                      ? "badge-completed"
                      : planGate.status === "review_failed"
                        ? "badge-failed"
                        : "badge-stopped"
                }`}
              >
                {!planGate.requirePlanReview
                  ? "optional"
                  : planGate.planReviewPassed
                    ? "passed"
                    : planGate.status === "review_failed"
                      ? "failed"
                      : "pending"}
              </span>
              <span className="field-sub">
                rounds: {planGate.reviewRoundCount} · fails: {planGate.reviewFailCount}/
                {planGate.maxPlanReviewRounds}
              </span>
            </span>
            <span className="review-gate-role">
              <span className="gate-role-label">User Approval:</span>
              <span
                className={`badge ${
                  !planGate.requireApproval
                    ? "badge-neutral"
                    : planGate.approved
                      ? "badge-completed"
                      : "badge-blocked"
                }`}
              >
                {!planGate.requireApproval
                  ? "auto"
                  : planGate.approved
                    ? "approved"
                    : "pending"}
              </span>
            </span>
            {planRecord?.frozenAt && (
              <span className="field-sub mono">
                Frozen: {shortTime(planRecord.frozenAt)}
              </span>
            )}
          </div>
          {planGate.nextAction && (
            <div className="review-gate-next">Next action: {planGate.nextAction}</div>
          )}
          {planGate.circuitBreakerHit && !planGate.approved && (
            <div className="review-gate-line danger">
              Plan Review circuit breaker hit ({planGate.reviewFailCount}/
              {planGate.maxPlanReviewRounds}) — revise the plan significantly or approve
              with a documented override note.
            </div>
          )}
        </div>
      )}

      {!planRecord ? (
        <div className="empty-state">No execution plan recorded for this task.</div>
      ) : planRecord.status === "skipped" ? (
        <div className="review-card">
          <div className="task-card-head">
            <strong>Plan Skipped</strong>
            <span className="badge badge-neutral">skipped</span>
          </div>
          <div className="card-body-spaced">
            {planRecord.skipReason || "Direct dispatch without a planning card."}
          </div>
          {planRecord.skippedAt && (
            <div className="finding-meta mono">Skipped at: {planRecord.skippedAt}</div>
          )}
        </div>
      ) : (
        <>
          {planRecord.approval && (
            <div className="review-card">
              <div className="task-card-head">
                <strong>User Intake Gate Decision</strong>
                <span
                  className={`badge ${
                    planRecord.approval.status === "approved"
                      ? "badge-completed"
                      : "badge-failed"
                  }`}
                >
                  {planRecord.approval.status} (v{planRecord.approval.planVersion} ·{" "}
                  {planRecord.approval.approvedBy})
                </span>
              </div>
              {planRecord.approval.note && (
                <div className="card-body-spaced">{planRecord.approval.note}</div>
              )}
              <div className="finding-meta mono">
                Decided at: {planRecord.approval.decidedAt}
              </div>
            </div>
          )}

          {planRecord.currentVersion > 0 &&
            !planRecord.frozenAt &&
            taskStatus !== "running" && (
              <div className="review-card plan-approval-card">
                <strong>Confirm Plan v{planRecord.currentVersion} (Intake Gate)</strong>
                <textarea
                  className="plan-note-input"
                  aria-label="Plan approval or revision note"
                  rows={2}
                  placeholder={
                    planGate?.circuitBreakerHit && !planGate.approved
                      ? "Required when overriding circuit breaker, or specify requested revisions..."
                      : "Optional approval note or revision instructions..."
                  }
                  value={planApprovalNote}
                  disabled={busyAction}
                  onChange={(e) => onApprovalNoteChange(e.target.value)}
                />
                {planGate?.circuitBreakerHit &&
                  !planGate.approved &&
                  planGate.requirePlanReview && (
                    <label className="checkbox-row plan-override-row">
                      <input
                        type="checkbox"
                        checked={planOverrideBreaker}
                        disabled={busyAction}
                        onChange={(e) => onOverrideBreakerChange(e.target.checked)}
                      />
                      <span className="field-sub">
                        Override Plan Review circuit breaker (requires non-empty note)
                      </span>
                    </label>
                  )}
                <div className="actions-row plan-approval-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      busyAction ||
                      Boolean(
                        planGate?.requirePlanReview &&
                          !planGate.planReviewPassed &&
                          !(
                            planGate.circuitBreakerHit &&
                            planOverrideBreaker &&
                            planApprovalNote.trim()
                          ),
                      )
                    }
                    onClick={() =>
                      onApprovePlan(
                        "approve",
                        activePlanSpec?.version ?? planRecord.currentVersion,
                      )
                    }
                  >
                    Approve Plan v{planRecord.currentVersion}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busyAction}
                    onClick={() =>
                      onApprovePlan(
                        "reject",
                        activePlanSpec?.version ?? planRecord.currentVersion,
                      )
                    }
                  >
                    Request Revision
                  </button>
                </div>
              </div>
            )}

          {planRevisions.length === 0 ? (
            <div className="empty-state">Waiting for planner to record Plan v1...</div>
          ) : (
            <>
              {planRevisions.length > 1 && (
                <div className="plan-version-tabs">
                  {planRevisions.map((rev) => (
                    <button
                      key={rev.version}
                      type="button"
                      className={`pill-btn ${
                        activePlanSpec?.version === rev.version ? "active" : ""
                      }`}
                      onClick={() => onSelectPlanVersion(rev.version)}
                    >
                      v{rev.version}
                      {rev.version === planRecord.currentVersion ? " (current)" : ""}
                    </button>
                  ))}
                </div>
              )}

              {activePlanSpec && (
                <div className="review-card">
                  <div className="task-card-head">
                    <strong>
                      Plan v{activePlanSpec.version}
                      {activePlanSpec.plannerEngine
                        ? ` · ${activePlanSpec.plannerEngine}${
                            activePlanSpec.plannerModel
                              ? ` (${activePlanSpec.plannerModel})`
                              : ""
                          }`
                        : ""}
                    </strong>
                    <div className="review-round-badges">
                      {activePlanSpec.runNumber !== undefined && (
                        <button
                          type="button"
                          className="run-jump-chip mono"
                          title={`Inspect Run #${activePlanSpec.runNumber} in Timeline`}
                          onClick={() => onSelectRun(activePlanSpec.runNumber!)}
                        >
                          Run #{activePlanSpec.runNumber}
                        </button>
                      )}
                      <span className="badge badge-neutral">
                        {activePlanSpec.recommendedTier}
                      </span>
                    </div>
                  </div>
                  <div className="finding-meta">
                    Tier Reason: {activePlanSpec.tierReason}
                  </div>
                  <div className="card-body-spaced">{activePlanSpec.summary}</div>

                  <div className="review-subsection-title">Goal</div>
                  <div className="plan-prose">{activePlanSpec.goal}</div>

                  <div className="review-subsection-title">
                    Steps ({planSteps.length})
                  </div>
                  <ol className="plan-step-list">
                    {planSteps.map((step, idx) => (
                      <li key={`${idx}-${step.title}`}>
                        <strong>{step.title}</strong> — {step.description}
                        {step.files && step.files.length > 0 && (
                          <div className="plan-step-files">
                            {step.files.map((f) => (
                              <code key={f} className="mono">
                                {f}
                              </code>
                            ))}
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>

                  <div className="review-subsection-title">Allowed Files</div>
                  <ul className="finding-list">
                    {allowedFiles.length > 0 ? (
                      allowedFiles.map((f) => (
                        <li key={f}>
                          <code className="mono">{f}</code>
                        </li>
                      ))
                    ) : (
                      <li>Only files strictly required for the goal</li>
                    )}
                  </ul>

                  <div className="review-subsection-title">Forbidden Files</div>
                  <ul className="finding-list">
                    {forbiddenFiles.length > 0 ? (
                      forbiddenFiles.map((f) => (
                        <li key={f}>
                          <code className="mono">{f}</code>
                        </li>
                      ))
                    ) : (
                      <li>Unrelated modules and lockfiles</li>
                    )}
                  </ul>

                  <div className="review-subsection-title">Contract</div>
                  <pre className="code-block">{activePlanSpec.contract}</pre>

                  <div className="review-subsection-title">Acceptance Criteria</div>
                  <ul className="finding-list">
                    {acceptanceCriteria.map((c, idx) => (
                      <li key={`${idx}-${c}`}>{c}</li>
                    ))}
                  </ul>

                  {activePlanSpec.verificationCommand && (
                    <>
                      <div className="review-subsection-title">
                        Verification Command
                      </div>
                      <pre className="code-block">
                        {activePlanSpec.verificationCommand}
                      </pre>
                    </>
                  )}

                  {activePlanSpec.designDecisions &&
                    activePlanSpec.designDecisions.length > 0 && (
                      <>
                        <div className="review-subsection-title">
                          Design Decisions
                        </div>
                        <ul className="finding-list">
                          {activePlanSpec.designDecisions.map((d, idx) => (
                            <li key={`${idx}-${d}`}>{d}</li>
                          ))}
                        </ul>
                      </>
                    )}

                  {activePlanSpec.risks && activePlanSpec.risks.length > 0 && (
                    <>
                      <div className="review-subsection-title">Risks</div>
                      <ul className="finding-list">
                        {activePlanSpec.risks.map((r, idx) => (
                          <li key={`${idx}-${r}`}>{r}</li>
                        ))}
                      </ul>
                    </>
                  )}

                  {activePlanSpec.openQuestions &&
                    activePlanSpec.openQuestions.length > 0 && (
                      <>
                        <div className="review-subsection-title">Open Questions</div>
                        <ul className="finding-list">
                          {activePlanSpec.openQuestions.map((q, idx) => (
                            <li key={`${idx}-${q}`}>{q}</li>
                          ))}
                        </ul>
                      </>
                    )}

                  {activePlanSpec.selfCheckSummary && (
                    <>
                      <div className="review-subsection-title">Planner Self-Check</div>
                      <div className="plan-prose">
                        {activePlanSpec.selfCheckSummary}
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          )}

          {planGate && unresolvedPlanItems.length > 0 && (
            <div className="review-card review-unresolved">
              <strong>
                Unresolved Plan Review Items ({unresolvedPlanItems.length})
              </strong>
              <ul className="finding-list">
                {unresolvedPlanItems.map((item) => (
                  <li key={`${item.kind}-${item.id}-${item.location}`}>
                    <code>[{item.id}]</code> <strong>{item.severity}</strong>{" "}
                    <code>{item.location}</code> — {item.description}
                    {item.kind !== "open_finding" && (
                      <span className="finding-meta"> · {item.kind}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {planReviews.length > 0 && (
            <>
              <div className="review-subsection-title review-subsection-title-spaced">
                CARD_REVIEW Rounds ({planReviews.length})
              </div>
              {planReviews.map((r) => {
                const findings = r.findings ?? [];
                const nonBlocking = r.nonBlocking ?? [];
                return (
                <div key={`plan-review-${r.round}`} className="review-card">
                  <div className="task-card-head">
                    <strong>
                      Round {r.round} (Plan v{r.planVersion})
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
                      <span className={reviewVerdictBadgeClass(r.verdict)}>
                        {r.verdict}
                      </span>
                    </div>
                  </div>
                  <div className="card-body-spaced">{r.summary}</div>
                  {findings.length > 0 && (
                    <>
                      <div className="review-subsection-title">Findings</div>
                      <ul className="finding-list">
                        {findings.map((f) => (
                          <li key={f.id}>
                            <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                            <code>{f.location}</code> — {f.description}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {nonBlocking.length > 0 && (
                    <>
                      <div className="review-subsection-title">Non-blocking</div>
                      <ul className="finding-list">
                        {nonBlocking.map((f) => (
                          <li key={f.id}>
                            <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                            <code>{f.location}</code> — {f.description}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {r.dispositions && r.dispositions.length > 0 && (
                    <>
                      <div className="review-subsection-title">Dispositions</div>
                      <ul className="finding-list">
                        {r.dispositions.map((d) => (
                          <li key={d.findingId}>
                            <code>[{d.findingId}]</code> <strong>{d.status}</strong> —{" "}
                            {d.basis}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
                );
              })}
            </>
          )}

          {planMarkdown && (
            <details className="disclosure-block">
              <summary className="disclosure-summary">Rendered plan.md</summary>
              <pre className="code-block">{planMarkdown}</pre>
            </details>
          )}
        </>
      )}
    </div>
  );
}
