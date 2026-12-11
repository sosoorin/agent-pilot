import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  compareRoleBadge,
  compareStatusBadgeClass,
  defaultWinnerCandidateId,
  sortComparesForList,
} from "../compare-helpers";
import { formatModelDisplay, formatRelativeTime } from "../task-list";
import type {
  AgyCompareResumePayload,
  CompareCandidateSummary,
  CompareEntry,
} from "../types";
import { engineBadgeClass, shortTime, statusBadgeClass } from "../utils/badges";
import { classifyPatchLines, computeDiffBarSegments } from "../utils/ui-overhaul";

export interface CompareViewProps {
  compares: CompareEntry[];
  selectedCompareId?: string;
  compareDetail: CompareEntry | null;
  agyResume?: AgyCompareResumePayload | null;
  busyAction: boolean;
  canMessage: boolean;
  mobilePane: "list" | "detail";
  onMobilePaneChange: (pane: "list" | "detail") => void;
  onSelectCompare: (compareId: string) => void;
  onSelectWinner: (params: {
    compareId: string;
    winnerTaskId: string;
    graftNotes?: string;
  }) => void;
  onSendGraftToChat: (entry: CompareEntry, graftNotes: string) => void;
  onOpenTaskInTasks: (taskId: string, projectId?: string) => void;
}

function CandidateDiffPreview({ candidate }: { candidate: CompareCandidateSummary }) {
  const patchLines = useMemo(
    () => (candidate.patch ? classifyPatchLines(candidate.patch) : []),
    [candidate.patch],
  );
  if (candidate.files.length === 0 && !candidate.patch) {
    return null;
  }

  return (
    <details className="disclosure-block">
      <summary className="disclosure-summary">
        Diff Preview ({candidate.changedFiles} file{candidate.changedFiles === 1 ? "" : "s"}
        {candidate.patch ? `, ${patchLines.length} patch lines` : ""})
      </summary>
      {candidate.files.length > 0 && (
        <div className="compare-files-list">
          {candidate.files.map((file) => {
            const { addWidth, delWidth } = computeDiffBarSegments(file.added, file.deleted, 48);
            return (
              <div key={file.path} className="file-row">
                <span className="mono">{file.path}</span>
                <div className="actions-row">
                  {file.forbidden && <span className="badge badge-failed">forbidden</span>}
                  <span className="badge badge-neutral">{file.status}</span>
                  {!file.binary && (
                    <>
                      <span className="mono diff-stats">
                        <span className="stat-add">+{file.added}</span>{" "}
                        <span className="stat-del">-{file.deleted}</span>
                      </span>
                      {(addWidth > 0 || delWidth > 0) && (
                        <svg
                          className="diff-micro-bar"
                          width="48"
                          height="6"
                          viewBox="0 0 48 6"
                          aria-hidden="true"
                        >
                          <rect
                            className="diff-bar-bg"
                            x="0"
                            y="0"
                            width="48"
                            height="6"
                            rx="2"
                          />
                          {addWidth > 0 && (
                            <rect
                              className="diff-bar-add"
                              x="0"
                              y="0"
                              width={addWidth}
                              height="6"
                            />
                          )}
                          {delWidth > 0 && (
                            <rect
                              className="diff-bar-del"
                              x={addWidth}
                              y="0"
                              width={delWidth}
                              height="6"
                            />
                          )}
                        </svg>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {candidate.patch && (
        <div className="diff-patch-view" role="region" aria-label={`Patch for ${candidate.taskId}`}>
          {patchLines.map((line) => (
            <div key={line.index} className={`diff-line diff-line-${line.kind}`}>
              <span className="diff-line-no mono" aria-hidden="true">
                {line.index + 1}
              </span>
              <code className="diff-line-text mono">{line.text || " "}</code>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

export function CompareView({
  compares,
  selectedCompareId,
  compareDetail,
  agyResume,
  busyAction,
  canMessage,
  mobilePane,
  onMobilePaneChange,
  onSelectCompare,
  onSelectWinner,
  onSendGraftToChat,
  onOpenTaskInTasks,
}: CompareViewProps) {
  const orderedCompares = useMemo(() => sortComparesForList(compares), [compares]);
  const activeEntry = useMemo(() => {
    if (compareDetail && compareDetail.compare.compareId === selectedCompareId) {
      return compareDetail;
    }
    return (
      orderedCompares.find((item) => item.compare.compareId === selectedCompareId) ??
      orderedCompares[0] ??
      null
    );
  }, [compareDetail, orderedCompares, selectedCompareId]);

  const activeCompareId = activeEntry?.compare.compareId;
  const activeCandidates = useMemo(() => activeEntry?.candidates ?? [], [activeEntry]);
  const [winnerTaskId, setWinnerTaskId] = useState("");
  const [graftNotes, setGraftNotes] = useState("");

  useEffect(() => {
    setGraftNotes("");
  }, [activeCompareId]);

  useEffect(() => {
    if (!activeEntry) {
      setWinnerTaskId("");
      return;
    }
    setWinnerTaskId((cur) => {
      const stillValid = activeCandidates.some(
        (c) => c.taskId === cur && c.status !== "running",
      );
      if (stillValid) return cur;
      return defaultWinnerCandidateId(activeCandidates);
    });
  }, [activeEntry, activeCandidates]);

  const handleSubmitWinner = (event: FormEvent) => {
    event.preventDefault();
    if (!activeEntry || !winnerTaskId) return;
    const trimmedNotes = graftNotes.trim();
    onSelectWinner({
      compareId: activeEntry.compare.compareId,
      winnerTaskId,
      ...(trimmedNotes ? { graftNotes: trimmedNotes } : {}),
    });
  };

  const activeCompare = activeEntry?.compare;
  const winnerCandidate = useMemo(
    () =>
      activeCompare?.winnerTaskId
        ? activeCandidates.find((c) => c.taskId === activeCompare.winnerTaskId)
        : undefined,
    [activeCompare, activeCandidates],
  );
  const canSendAgyGraft = Boolean(
    canMessage &&
      activeCompare?.status === "selected" &&
      activeCompare.winnerTaskId &&
      winnerCandidate?.engine === "agy" &&
      (Boolean(activeCompare.graftNotes?.trim()) ||
        agyResume?.taskId === activeCompare.winnerTaskId),
  );
  const selectedCandidateIsRunning = activeCandidates.some(
    (c) => c.taskId === winnerTaskId && c.status === "running",
  );

  return (
    <div
      className={`compare-pane ${
        mobilePane === "detail" && activeCompareId ? "mobile-show-detail" : "mobile-show-list"
      }`}
    >
      <section className="compare-queue-pane" aria-label="Comparisons list">
        <div className="compare-queue-header">
          <h2 className="compare-queue-title">Comparisons ({orderedCompares.length})</h2>
        </div>
        <div className="compare-list">
          {orderedCompares.length === 0 ? (
            <div className="empty-state">
              No cross-engine comparisons yet. Launch a bake-off with <code>pilot_compare</code> to
              evaluate 2-4 isolated candidates side by side.
            </div>
          ) : (
            orderedCompares.map((entry) => {
              const cmp = entry.compare;
              const isSelected = cmp.compareId === activeCompareId;
              const relTime = formatRelativeTime(cmp.updatedAt ?? cmp.createdAt);
              return (
                <button
                  key={cmp.compareId}
                  type="button"
                  className={`compare-card ${isSelected ? "selected" : ""}`}
                  data-status={cmp.status}
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => {
                    onSelectCompare(cmp.compareId);
                    onMobilePaneChange("detail");
                  }}
                >
                  <div className="task-card-head">
                    <span className="task-title" title={cmp.title}>
                      {cmp.title}
                    </span>
                    <span className={compareStatusBadgeClass(cmp.status)}>{cmp.status}</span>
                  </div>
                  <div className="task-card-exec">
                    {entry.candidates.map((cand) => (
                      <span key={cand.taskId} className={engineBadgeClass(cand.engine)}>
                        {cand.engine}
                      </span>
                    ))}
                  </div>
                  <div className="task-card-foot">
                    <span className="task-card-foot-left">
                      <span className="badge badge-neutral">
                        {entry.candidates.length} candidates
                      </span>
                      {cmp.projectName && (
                        <span className="badge badge-project">{cmp.projectName}</span>
                      )}
                    </span>
                    {relTime && (
                      <span className="task-card-foot-right mono" title={cmp.updatedAt}>
                        {relTime}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      <main className="compare-detail-pane" aria-label="Comparison detail">
        {!activeEntry || !activeCompare ? (
          <div className="empty-state">
            Select a comparison to review candidate diffs, rubric criteria, and select a winner.
          </div>
        ) : (
          <>
            <header className="compare-detail-header">
              <div className="detail-title-row">
                <div className="detail-title-left">
                  <button
                    type="button"
                    className="btn compare-mobile-back"
                    aria-label="Back to comparisons list"
                    onClick={() => onMobilePaneChange("list")}
                  >
                    ← Compares
                  </button>
                  <h2 className="detail-title">{activeCompare.title}</h2>
                  <span className={compareStatusBadgeClass(activeCompare.status)}>
                    {activeCompare.status}
                  </span>
                </div>
                <div className="actions-row">
                  {activeCompare.winnerTaskId && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() =>
                        onOpenTaskInTasks(activeCompare.winnerTaskId!, activeCompare.projectId)
                      }
                    >
                      Open Winner in Tasks
                    </button>
                  )}
                  {canSendAgyGraft && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        onSendGraftToChat(
                          activeEntry,
                          activeCompare.graftNotes ?? agyResume?.prompt ?? "",
                        )
                      }
                    >
                      Send to Chat
                    </button>
                  )}
                </div>
              </div>

              <div className="telemetry-strip">
                <span className="telemetry-chip">
                  ID: <code className="mono">{activeCompare.compareId}</code>
                </span>
                <span className="telemetry-chip" title={activeCompare.projectRoot}>
                  Project: <code className="mono">{activeCompare.projectName}</code>
                </span>
                {activeCompare.baseBranch && (
                  <span className="telemetry-chip">
                    Base: <code className="mono">{activeCompare.baseBranch}</code>
                    {activeCompare.baseCommit && (
                      <code className="mono">{activeCompare.baseCommit.slice(0, 8)}</code>
                    )}
                  </span>
                )}
                {activeCompare.sourcePlanTaskId && (
                  <span className="telemetry-chip">
                    Plan:
                    <button
                      type="button"
                      className="run-jump-chip mono"
                      onClick={() =>
                        onOpenTaskInTasks(
                          activeCompare.sourcePlanTaskId!,
                          activeCompare.projectId,
                        )
                      }
                    >
                      {activeCompare.sourcePlanTaskId}
                    </button>
                  </span>
                )}
              </div>
            </header>

            <div className="compare-detail-body">
              {activeCompare.status === "selected" && activeCompare.winnerTaskId && (
                <div className="compare-winner-banner">
                  <div className="compare-winner-head">
                    <strong>
                      Winner Selected: <code className="mono">{activeCompare.winnerTaskId}</code>
                    </strong>
                    {activeCompare.selectedAt && (
                      <span className="field-sub mono">
                        {shortTime(activeCompare.selectedAt)}
                      </span>
                    )}
                  </div>
                  {activeCompare.graftNotes && (
                    <div className="plan-prose">
                      <strong>Graft Notes:</strong> {activeCompare.graftNotes}
                    </div>
                  )}
                </div>
              )}

              {activeCompare.status === "cancelled" && (
                <div className="banner error banner-inline" role="status">
                  <span>
                    Comparison cancelled
                    {activeCompare.cancelReason ? `: ${activeCompare.cancelReason}` : "."}
                  </span>
                </div>
              )}

              <div className="review-card">
                <strong>Evaluation Rubric ({activeCompare.rubric.length})</strong>
                <ol className="compare-rubric-list">
                  {activeCompare.rubric.map((criterion, idx) => (
                    <li key={`${idx}-${criterion}`}>{criterion}</li>
                  ))}
                </ol>
              </div>

              {activeCompare.judgeNotes.length > 0 && (
                <div className="review-card">
                  <strong>Judge Notes ({activeCompare.judgeNotes.length})</strong>
                  <ul className="finding-list">
                    {activeCompare.judgeNotes.map((entry, idx) => (
                      <li key={`${entry.recordedAt}-${idx}`}>
                        <span className="mono">[{shortTime(entry.recordedAt)}]</span>{" "}
                        {entry.criterion && (
                          <span className="badge badge-neutral">{entry.criterion}</span>
                        )}{" "}
                        {entry.candidateTaskId && (
                          <code className="mono">{entry.candidateTaskId}</code>
                        )}{" "}
                        {entry.note}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="compare-candidates-grid">
                {activeCandidates.map((cand) => {
                  const roleBadge = compareRoleBadge(cand.role, activeCompare.compareId);
                  const modelDisplay = formatModelDisplay(
                    { engine: cand.engine, model: cand.model, agyModel: cand.agyModel },
                    { compact: true },
                  );
                  const { addWidth, delWidth } = computeDiffBarSegments(
                    cand.addedLines,
                    cand.deletedLines,
                    48,
                  );
                  return (
                    <article
                      key={cand.taskId}
                      className="compare-candidate-card"
                      data-role={cand.role}
                    >
                      <div className="compare-candidate-head">
                        <div className="compare-candidate-title">
                          <span className={engineBadgeClass(cand.engine)}>{cand.engine}</span>
                          {modelDisplay && <code className="mono">{modelDisplay}</code>}
                          {cand.modelTier && (
                            <span className="badge badge-neutral">{cand.modelTier}</span>
                          )}
                        </div>
                        <div className="actions-row">
                          {roleBadge && (
                            <span className={roleBadge.className}>{roleBadge.label}</span>
                          )}
                          <span className={statusBadgeClass(cand.status)}>{cand.status}</span>
                        </div>
                      </div>

                      <div className="compare-candidate-metrics">
                        <span className="mono">{cand.taskId}</span>
                        {cand.branch && <code className="mono">{cand.branch}</code>}
                        <span className="mono">
                          {cand.changedFiles} file{cand.changedFiles === 1 ? "" : "s"}
                        </span>
                        <span className="mono diff-stats">
                          <span className="stat-add">+{cand.addedLines}</span>{" "}
                          <span className="stat-del">-{cand.deletedLines}</span>
                        </span>
                        {(addWidth > 0 || delWidth > 0) && (
                          <svg
                            className="diff-micro-bar"
                            width="48"
                            height="6"
                            viewBox="0 0 48 6"
                            aria-hidden="true"
                          >
                            <rect
                              className="diff-bar-bg"
                              x="0"
                              y="0"
                              width="48"
                              height="6"
                              rx="2"
                            />
                            {addWidth > 0 && (
                              <rect
                                className="diff-bar-add"
                                x="0"
                                y="0"
                                width={addWidth}
                                height="6"
                              />
                            )}
                            {delWidth > 0 && (
                              <rect
                                className="diff-bar-del"
                                x={addWidth}
                                y="0"
                                width={delWidth}
                                height="6"
                              />
                            )}
                          </svg>
                        )}
                        <span className="mono">
                          R{cand.runCount} · {cand.toolCallCount}t
                          {cand.toolErrorCount > 0 ? ` (${cand.toolErrorCount} err)` : ""}
                        </span>
                        {cand.usage && cand.usage.totalTokens > 0 && (
                          <span className="mono">
                            {cand.usage.totalTokens.toLocaleString()} tok
                            {cand.usage.costTotal > 0
                              ? ` · $${cand.usage.costTotal.toFixed(4)}`
                              : ""}
                          </span>
                        )}
                      </div>

                      {cand.forbiddenViolations.length > 0 && (
                        <div className="banner error banner-inline" role="alert">
                          Forbidden modified: {cand.forbiddenViolations.join(", ")}
                        </div>
                      )}

                      {cand.blocked && (
                        <div className="blocked-card">
                          <div className="blocked-card-head">
                            <strong>Blocked</strong>
                            <span className="badge badge-blocked">{cand.blocked.reason}</span>
                          </div>
                          <p className="blocked-question">{cand.blocked.question}</p>
                        </div>
                      )}

                      {cand.lastError && (
                        <div className="banner error banner-inline" role="alert">
                          {cand.lastError}
                        </div>
                      )}

                      {(cand.role === "loser"
                        ? (cand.loserSummary ?? cand.finalResponsePreview)
                        : (cand.finalResponsePreview ?? cand.loserSummary)) && (
                        <div className="compare-snippet">
                          {cand.role === "loser"
                            ? (cand.loserSummary ?? cand.finalResponsePreview)
                            : (cand.finalResponsePreview ?? cand.loserSummary)}
                        </div>
                      )}

                      <CandidateDiffPreview candidate={cand} />

                      <div className="actions-row">
                        <button
                          type="button"
                          className="btn btn-inline"
                          onClick={() => onOpenTaskInTasks(cand.taskId, activeCompare.projectId)}
                        >
                          Inspect in Tasks
                        </button>
                        {activeCompare.status !== "selected" &&
                          activeCompare.status !== "cancelled" && (
                            <button
                              type="button"
                              className="btn btn-inline"
                              disabled={busyAction || cand.status === "running"}
                              onClick={() => setWinnerTaskId(cand.taskId)}
                            >
                              {winnerTaskId === cand.taskId ? "Selected for Promotion" : "Choose"}
                            </button>
                          )}
                      </div>
                    </article>
                  );
                })}
              </div>

              {activeCompare.status !== "selected" && activeCompare.status !== "cancelled" && (
                <form className="review-card compare-select-form" onSubmit={handleSubmitWinner}>
                  <strong>Select Winner &amp; Promote</strong>
                  <div className="compare-form-row">
                    <label className="field-label" htmlFor="compare-winner-select">
                      Winning Candidate
                    </label>
                    <select
                      id="compare-winner-select"
                      className="select-input"
                      value={winnerTaskId}
                      disabled={busyAction}
                      onChange={(e) => setWinnerTaskId(e.target.value)}
                    >
                      <option value="">Choose a settled candidate...</option>
                      {activeCandidates.map((cand) => (
                        <option
                          key={cand.taskId}
                          value={cand.taskId}
                          disabled={cand.status === "running"}
                        >
                          {cand.taskId} ({cand.engine}
                          {cand.model ? ` / ${cand.model}` : ""} · {cand.status})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="compare-graft-notes">
                      Graft Notes (optional)
                    </label>
                    <textarea
                      id="compare-graft-notes"
                      className="plan-note-input"
                      rows={3}
                      disabled={busyAction}
                      placeholder="Optional: specify improvements from losing candidates to graft onto the winner before Commit -> PMQA -> Security -> Merge..."
                      value={graftNotes}
                      onChange={(e) => setGraftNotes(e.target.value)}
                    />
                  </div>
                  <div className="compare-form-actions">
                    <span className="field-sub">
                      Cleans up &amp; archives losing worktrees and advances winner into Commit →
                      PMQA → Security → Merge.
                    </span>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={busyAction || !winnerTaskId || selectedCandidateIsRunning}
                    >
                      Select Winner
                    </button>
                  </div>
                </form>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
