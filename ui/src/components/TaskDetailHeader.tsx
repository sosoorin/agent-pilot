import { canDeleteTask, formatModelDisplay, formatStageLabel } from "../task-list";
import type { ExecutionEngine, TaskDetailPayload, UsageSummary } from "../types";
import {
  blockedReasonLabel,
  engineBadgeClass,
  isSafeHttpUrl,
  planStatusBadgeClass,
} from "../utils/badges";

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
}: TaskDetailHeaderProps) {
  const { task, gitState } = detail;
  const planRecord = task.plan;

  return (
    <section className="detail-header">
      <div className="detail-title-row">
        <h2 className="detail-title">{task.title}</h2>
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

      <div className="kv-grid">
        <span>
          ID: <code className="mono">{task.taskId}</code>
        </span>
        {task.archivedAt && (
          <span className="badge badge-neutral" title={task.archivedAt}>
            archived
          </span>
        )}
        <span title={task.projectRoot}>
          Project: <code className="mono">{task.projectName}</code>
        </span>
        <span>
          Engine: <span className={engineBadgeClass(task.engine)}>{task.engine}</span>
        </span>
        {detailEnginesUsed.length > 1 && (
          <span>
            Engines Used: <code className="mono">{detailEnginesUsed.join(", ")}</code>
          </span>
        )}
        {task.status === "running" && task.activeStage && (
          <span>
            Active Stage:{" "}
            <span className="badge badge-stage-live">
              {formatStageLabel(task.activeStage)}
              {detailActiveEngine ? ` · ${detailActiveEngine}` : ""}
            </span>
          </span>
        )}
        <span>
          Model:{" "}
          <code className="mono">
            {formatModelDisplay({
              engine: task.engine,
              model: task.model,
              agyModel: task.agyModel,
            })}
          </code>
          {task.modelTier ? (
            <span title={task.tierReason}>{` (${task.modelTier})`}</span>
          ) : (
            ""
          )}
          {task.modelSource ? ` · ${task.modelSource}` : ""}
        </span>
        {task.tierReason && (
          <span title={task.tierReason}>Tier Reason: {task.tierReason}</span>
        )}
        {planRecord && (
          <span>
            Plan:{" "}
            <span className={planStatusBadgeClass(planRecord.status)}>
              {planRecord.currentVersion > 0
                ? `v${planRecord.currentVersion} · ${planRecord.status}`
                : planRecord.status}
            </span>
            {planRecord.frozenAt && (
              <span className="badge badge-neutral badge-spaced-left">frozen</span>
            )}
          </span>
        )}
        {task.baseCommit && (
          <span>
            Base: <code className="mono">{task.baseCommit.slice(0, 8)}</code>
          </span>
        )}
        {task.branch && (
          <span>
            Branch: <code className="mono">{task.branch}</code>
          </span>
        )}
        {task.baseBranch && (
          <span>
            Base Branch: <code className="mono">{task.baseBranch}</code>
          </span>
        )}
        {typeof gitState?.aheadCount === "number" && gitState.aheadCount > 0 && (
          <span>
            Commits: <strong className="mono">+{gitState.aheadCount}</strong>
          </span>
        )}
        {task.worktree && gitState && (
          <span>
            {gitState.dirty ? (
              <span className="badge badge-failed">dirty</span>
            ) : (
              <span className="badge badge-completed">clean</span>
            )}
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
        <span>
          Dir: <code className="mono">{task.worktreePath ?? task.cwd}</code>
        </span>
        {detailTotalUsage && (
          <span>
            Total Tokens:{" "}
            <strong className="mono">{detailTotalUsage.totalTokens.toLocaleString()}</strong>
            {detailTotalUsage.costTotal > 0
              ? ` ($${detailTotalUsage.costTotal.toFixed(4)})`
              : ""}
          </span>
        )}
      </div>

      {task.lastError && (
        <div className="banner error banner-inline">
          <span>{task.lastError}</span>
        </div>
      )}
    </section>
  );
}
