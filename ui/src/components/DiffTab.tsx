import type {
  MergeStrategy,
  ReviewGateSummary,
  TaskDetailPayload,
} from "../types";

export interface DiffTabProps {
  detail: TaskDetailPayload;
  reviewGate?: ReviewGateSummary;
  commitMessage: string;
  mergeStrategy: MergeStrategy;
  mergeCommitMessage: string;
  mergeCleanup: boolean;
  busyAction: boolean;
  onCommitMessageChange: (value: string) => void;
  onMergeStrategyChange: (value: MergeStrategy) => void;
  onMergeCommitMessageChange: (value: string) => void;
  onMergeCleanupChange: (checked: boolean) => void;
  onCommit: () => void;
  onMerge: () => void;
  onOpenFile: (absPath?: string) => void;
}

export function DiffTab({
  detail,
  reviewGate,
  commitMessage,
  mergeStrategy,
  mergeCommitMessage,
  mergeCleanup,
  busyAction,
  onCommitMessageChange,
  onMergeStrategyChange,
  onMergeCommitMessageChange,
  onMergeCleanupChange,
  onCommit,
  onMerge,
  onOpenFile,
}: DiffTabProps) {
  const { task, diff, gitState } = detail;

  return (
    <div>
      {diff.forbiddenViolations.length > 0 && (
        <div className="banner error banner-inline-spaced">
          Forbidden files modified: {diff.forbiddenViolations.join(", ")}
        </div>
      )}

      {task.worktree && task.status !== "running" && (
        <div className="review-card">
          <strong>Git Workflow</strong>
          {gitState?.dirty ? (
            <div className="git-workflow-body">
              <div className="actions-row">
                <input
                  type="text"
                  className="text-input"
                  placeholder="Commit message (e.g. feat: add ...)"
                  value={commitMessage}
                  onChange={(e) => onCommitMessageChange(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    busyAction ||
                    diff.forbiddenViolations.length > 0 ||
                    !commitMessage.trim()
                  }
                  onClick={onCommit}
                >
                  Commit Worktree
                </button>
              </div>
              {diff.forbiddenViolations.length > 0 && (
                <div className="review-gate-line danger">
                  Fix forbidden files before committing.
                </div>
              )}
            </div>
          ) : typeof gitState?.aheadCount === "number" &&
            gitState.aheadCount > 0 &&
            !gitState.merged ? (
            <div className="git-workflow-body">
              <div className="actions-row">
                <select
                  className="select-input"
                  value={mergeStrategy}
                  onChange={(e) => onMergeStrategyChange(e.target.value as MergeStrategy)}
                >
                  <option value="merge">merge</option>
                  <option value="squash">squash</option>
                  <option value="ff-only">ff-only</option>
                </select>
                <input
                  type="text"
                  className="text-input"
                  placeholder="Merge commit message (optional)"
                  value={mergeCommitMessage}
                  onChange={(e) => onMergeCommitMessageChange(e.target.value)}
                />
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={mergeCleanup}
                    onChange={(e) => onMergeCleanupChange(e.target.checked)}
                  />
                  <span>Cleanup worktree &amp; branch after merge</span>
                </label>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyAction || !reviewGate?.closed}
                  title={reviewGate?.closed ? undefined : reviewGate?.nextAction}
                  onClick={onMerge}
                >
                  Merge to {task.baseBranch ?? gitState?.baseBranch ?? "target branch"}
                </button>
              </div>
              {!reviewGate?.closed && (
                <div className="review-gate-line danger">
                  Gate open: {reviewGate?.nextAction}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      <div className="review-card">
        <strong>Review Whitelist:</strong>{" "}
        {diff.reviewWhitelist.required ? "Triggered" : "Not triggered"} (
        {diff.reviewWhitelist.codeFiles} code files, {diff.reviewWhitelist.codeLines} lines)
        {diff.reviewWhitelist.reasons.length > 0 && (
          <div className="whitelist-reasons">
            Reasons: {diff.reviewWhitelist.reasons.join("; ")}
          </div>
        )}
        {diff.reviewWhitelist.securitySuggested && (
          <div className="review-security-surface">
            Security stage suggested:{" "}
            {(diff.reviewWhitelist.securityReasons ?? []).join("; ") ||
              "security-sensitive files changed"}
          </div>
        )}
      </div>

      {diff.files.length === 0 ? (
        <div className="empty-state">No changes relative to frozen baseCommit.</div>
      ) : (
        diff.files.map((f) => (
          <div key={f.path} className="file-row">
            <button
              type="button"
              className="file-link"
              onClick={() => onOpenFile(f.absolutePath)}
              title="Open file in side pane"
            >
              {f.path}
            </button>
            <div className="actions-row">
              {f.forbidden && <span className="badge badge-failed">forbidden</span>}
              <span className="badge badge-neutral">{f.status}</span>
              {!f.binary && (
                <span className="mono diff-stats">
                  <span className="stat-add">+{f.added}</span>{" "}
                  <span className="stat-del">-{f.deleted}</span>
                </span>
              )}
            </div>
          </div>
        ))
      )}

      {diff.patch && (
        <details className="disclosure-block">
          <summary className="disclosure-summary">
            Unified Patch {diff.patchTruncated ? "(truncated)" : ""}
          </summary>
          <pre className="code-block">{diff.patch}</pre>
        </details>
      )}
    </div>
  );
}
