import { compareRoleBadge } from "../compare-helpers";
import { canDeleteTask, formatModelDisplay, formatStageLabel } from "../task-list";
import type {
  ExecutionEngine,
  ReviewRole,
  TabKind,
  TaskDetailPayload,
  UsageSummary,
} from "../types";
import {
  blockedReasonLabel,
  engineBadgeClass,
  isSafeHttpUrl,
  planStatusBadgeClass,
  statusBadgeClass,
} from "../utils/badges";
import { deriveLifecycleSteps, type LifecycleStepState } from "../utils/ui-overhaul";

export interface TaskDetailHeaderProps {
  detail: TaskDetailPayload;
  detailEnginesUsed: string[];
  detailActiveEngine?: ExecutionEngine;
  detailTotalUsage: UsageSummary | null;
  busyAction: boolean;
  canMessage: boolean;
  deleteConfirmOpen: boolean;
  onStop: () => void;
  onCleanup: () => void;
  onArchive: (taskId: string, archived: boolean, projectId?: string) => void;
  onToggleDeleteConfirm: () => void;
  onConfirmDelete: (taskId: string, projectId?: string) => void;
  onSendToChat: () => void;
  onSelectBlockedOption: (option: string) => void;
  onJumpToStage?: (nextTab: TabKind, reviewRole?: ReviewRole) => void;
  onOpenCompareGroup?: (compareId: string) => void;
  onBackToList?: () => void;
}

function renderStageGlyph(state: LifecycleStepState) {
  if (state === "active") {
    return <span className="dot pulse" aria-hidden="true" />;
  }
  const symbol =
    state === "done"
      ? "✓"
      : state === "failed"
        ? "!"
        : state === "blocked"
          ? "?"
          : state === "skipped"
            ? "—"
            : "○";
  return (
    <span className="lifecycle-step-glyph" aria-hidden="true">
      {symbol}
    </span>
  );
}

export function TaskDetailHeader({
  detail,
  detailEnginesUsed,
  detailActiveEngine,
  detailTotalUsage,
  busyAction,
  canMessage,
  deleteConfirmOpen,
  onStop,
  onCleanup,
  onArchive,
  onToggleDeleteConfirm,
  onConfirmDelete,
  onSendToChat,
  onSelectBlockedOption,
  onJumpToStage,
  onOpenCompareGroup,
  onBackToList,
}: TaskDetailHeaderProps) {
  const { task, gitState } = detail;
  const planRecord = task.plan;
  const compareBadge = compareRoleBadge(task.compareRole, task.compareGroupId);
  const lifecycleSteps = deriveLifecycleSteps(detail);
  const modelDisplay = formatModelDisplay({
    engine: task.engine,
    model: task.model,
    agyModel: task.agyModel,
  });

  return (
    <section className="detail-header">
      <div className="detail-title-row">
        <div className="detail-title-left">
          {onBackToList && (
            <button
              type="button"
              className="btn mobile-back-btn"
              onClick={onBackToList}
              aria-label="Back to task list"
            >
              ← Tasks
            </button>
          )}
          <h2 className="detail-title">{task.title}</h2>
          <span className={statusBadgeClass(task.status)}>
            <span
              className={`dot ${task.status === "running" ? "pulse" : ""}`}
              aria-hidden="true"
            />
            {task.status}
          </span>
        </div>

        <div className="actions-row">
          {task.status === "running" && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busyAction}
              onClick={onStop}
            >
              Stop Worker
            </button>
          )}
          {task.worktree && !task.cleanedUpAt && task.status !== "running" && (
            <button
              type="button"
              className="btn"
              disabled={busyAction}
              onClick={onCleanup}
            >
              Cleanup Worktree
            </button>
          )}
          {task.status !== "running" && (
            <button
              type="button"
              className="btn"
              disabled={busyAction}
              title={
                task.archivedAt
                  ? "Unarchive this task"
                  : "Archive this task (keeps audit history)"
              }
              onClick={() => onArchive(task.taskId, !task.archivedAt, task.projectId)}
            >
              {task.archivedAt ? "Unarchive" : "Archive"}
            </button>
          )}
          {task.status !== "running" && (
            <button
              type="button"
              className="btn btn-danger-subtle"
              disabled={busyAction || !canDeleteTask(task)}
              title={
                canDeleteTask(task)
                  ? undefined
                  : "Cleanup or merge worktree before permanently deleting this task"
              }
              onClick={onToggleDeleteConfirm}
            >
              Delete…
            </button>
          )}
          {canMessage && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={onSendToChat}
            >
              Send to Chat
            </button>
          )}
        </div>
      </div>

      <div className="lifecycle-rail" role="group" aria-label="Task lifecycle stages">
        {lifecycleSteps.map((step, idx) => (
          <span key={step.id} className="telemetry-chip">
            {idx > 0 && (
              <span className="lifecycle-connector" aria-hidden="true">
                ›
              </span>
            )}
            <button
              type="button"
              className={`lifecycle-step state-${step.state}`}
              title={step.tooltip}
              aria-label={`${step.label}: ${step.state}. ${step.tooltip}`}
              onClick={() => onJumpToStage?.(step.targetTab, step.targetReviewRole)}
            >
              {renderStageGlyph(step.state)}
              <span className="lifecycle-step-label">{step.label}</span>
            </button>
          </span>
        ))}
      </div>

      {deleteConfirmOpen && (
        <div
          className="delete-confirm-card"
          role="alertdialog"
          aria-labelledby="delete-confirm-title"
        >
          <div className="delete-confirm-title" id="delete-confirm-title">
            Permanently delete this task?
          </div>
          <div className="delete-confirm-body">
            This action <strong>cannot be undone</strong>. It permanently removes the task
            metadata, brief, timeline, and PMQA/Security review audit history from disk.
            Prefer Archive instead: it hides the task safely while keeping its full history.
          </div>
          <div className="delete-confirm-actions">
            <button
              type="button"
              className="btn"
              disabled={busyAction}
              onClick={onToggleDeleteConfirm}
            >
              Cancel
            </button>
            {!task.archivedAt && (
              <button
                type="button"
                className="btn"
                disabled={busyAction}
                onClick={() => onArchive(task.taskId, true, task.projectId)}
              >
                Archive Instead
              </button>
            )}
            <button
              type="button"
              className="btn btn-danger-solid"
              disabled={busyAction}
              onClick={() => onConfirmDelete(task.taskId, task.projectId)}
            >
              Permanently Delete Task
            </button>
          </div>
        </div>
      )}

      {task.status === "blocked" && task.blocked && (
        <div className="blocked-card">
          <div className="blocked-card-head">
            <strong>Worker Needs Input</strong>
            <span className="badge badge-blocked">
              {blockedReasonLabel(task.blocked.reason)}
            </span>
          </div>
          <p className="blocked-question">{task.blocked.question}</p>
          {task.blocked.affectedFiles && task.blocked.affectedFiles.length > 0 && (
            <div className="blocked-files">
              {task.blocked.affectedFiles.map((file, idx) => (
                <code key={`${file}-${idx}`} className="mono">
                  {file}
                </code>
              ))}
            </div>
          )}
          {task.blocked.options.length > 0 && (
            <div className="blocked-options">
              {task.blocked.options.map((opt, idx) => (
                <button
                  key={`${opt}-${idx}`}
                  type="button"
                  className="blocked-option-btn"
                  disabled={task.engine === "agy"}
                  title={
                    task.engine === "agy"
                      ? "Use 'Send to Chat' to answer and resume native AGY tasks"
                      : undefined
                  }
                  onClick={() => onSelectBlockedOption(opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="telemetry-strip">
        <span className="telemetry-chip">
          <span className={engineBadgeClass(task.engine)}>{task.engine}</span>
          {modelDisplay && <code className="mono">{modelDisplay}</code>}
          {task.modelTier && (
            <span className="badge badge-neutral" title={task.tierReason}>
              {task.modelTier}
            </span>
          )}
        </span>

        {task.status === "running" && task.activeStage && (
          <span className="telemetry-chip">
            <span className="badge badge-stage-live">
              {formatStageLabel(task.activeStage)}
              {detailActiveEngine ? ` · ${detailActiveEngine}` : ""}
            </span>
          </span>
        )}

        {(task.branch || (task.worktree && gitState)) && (
          <span className="telemetry-chip">
            {task.branch && <code className="mono">{task.branch}</code>}
            {typeof gitState?.aheadCount === "number" && gitState.aheadCount > 0 && (
              <strong className="mono">+{gitState.aheadCount}</strong>
            )}
            {task.worktree &&
              gitState &&
              (gitState.dirty ? (
                <span className="badge badge-failed">dirty</span>
              ) : (
                <span className="badge badge-completed">clean</span>
              ))}
          </span>
        )}

        {detailTotalUsage && (
          <span className="telemetry-chip mono">
            {detailTotalUsage.totalTokens.toLocaleString()} tok
            {detailTotalUsage.costTotal > 0
              ? ` · $${detailTotalUsage.costTotal.toFixed(4)}`
              : ""}
          </span>
        )}

        <span className="telemetry-chip" title={task.projectRoot}>
          Project: <code className="mono">{task.projectName}</code>
        </span>

        {planRecord && (
          <span className="telemetry-chip">
            <span className={planStatusBadgeClass(planRecord.status)}>
              {planRecord.currentVersion > 0
                ? `Plan v${planRecord.currentVersion} · ${planRecord.status}`
                : `Plan · ${planRecord.status}`}
            </span>
            {planRecord.frozenAt && <span className="badge badge-neutral">frozen</span>}
          </span>
        )}

        {compareBadge && task.compareGroupId && (
          <span className="telemetry-chip">
            <span className={compareBadge.className}>{compareBadge.label}</span>
            {onOpenCompareGroup ? (
              <button
                type="button"
                className="run-jump-chip mono"
                title="Open in Compare view"
                onClick={() => onOpenCompareGroup(task.compareGroupId!)}
              >
                {task.compareGroupId}
              </button>
            ) : (
              <code className="mono">{task.compareGroupId}</code>
            )}
          </span>
        )}
      </div>

      <details className="tech-details">
        <summary className="tech-details-summary">Technical Details</summary>
        <div className="kv-grid">
          <span>
            Task ID: <code className="mono">{task.taskId}</code>
          </span>
          {task.archivedAt && (
            <span className="badge badge-neutral" title={task.archivedAt}>
              archived
            </span>
          )}
          <span>
            Project Root: <code className="mono">{task.projectRoot}</code>
          </span>
          <span>
            Workdir: <code className="mono">{task.worktreePath ?? task.cwd}</code>
          </span>
          {task.baseCommit && (
            <span>
              Base Commit: <code className="mono">{task.baseCommit.slice(0, 8)}</code>
            </span>
          )}
          {task.baseBranch && (
            <span>
              Base Branch: <code className="mono">{task.baseBranch}</code>
            </span>
          )}
          {task.tierReason && (
            <span>
              Tier Reason: <code className="mono">{task.tierReason}</code>
            </span>
          )}
          {task.modelSource && (
            <span>
              Model Source: <code className="mono">{task.modelSource}</code>
            </span>
          )}
          {detailEnginesUsed.length > 1 && (
            <span>
              Engines Used: <code className="mono">{detailEnginesUsed.join(", ")}</code>
            </span>
          )}
          {task.mergedAt && task.mergeCommit && (
            <span>
              Merged: <code className="mono">{task.mergeCommit.slice(0, 8)}</code> →{" "}
              <code className="mono">{task.mergedIntoBranch ?? ""}</code>
              {task.mergeStrategy ? ` (${task.mergeStrategy})` : ""}
            </span>
          )}
          {task.prUrl && (
            <span>
              PR:{" "}
              {isSafeHttpUrl(task.prUrl) ? (
                <a href={task.prUrl} target="_blank" rel="noreferrer">
                  {task.prUrl}
                </a>
              ) : (
                <code className="mono">{task.prUrl}</code>
              )}
            </span>
          )}
        </div>
      </details>

      {task.lastError && (
        <div className="banner error banner-inline" role="alert">
          <span>{task.lastError}</span>
        </div>
      )}
    </section>
  );
}
