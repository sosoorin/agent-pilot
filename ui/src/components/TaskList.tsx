import {
  doneTaskTrailingLabel,
  formatLiveStageBadge,
  formatModelDisplay,
  formatRelativeTime,
  formatStageLabel,
  getAdditionalEngines,
  isTaskSettled,
} from "../task-list";
import type { ExecutionEngine, FilterKind, TaskSummary } from "../types";
import {
  engineBadgeClass,
  reviewStatusBadgeClass,
  reviewVerdictBadgeClass,
  statusBadgeClass,
  taskGateBadge,
  taskPlanBadge,
} from "../utils/badges";

export interface TaskListProps {
  filter: FilterKind;
  selectedId?: string;
  selectedProjectId: string;
  active: TaskSummary[];
  done: TaskSummary[];
  archived: TaskSummary[];
  filteredTasks: TaskSummary[];
  doneExpanded: boolean;
  busyAction: boolean;
  onSelectTask: (taskId: string) => void;
  onToggleDoneExpanded: () => void;
  onArchiveCompleted: () => void;
  onFilterChange: (filter: FilterKind) => void;
}

function TaskCard({
  task: t,
  selected,
  showProjectBadge,
  onSelect,
}: {
  task: TaskSummary;
  selected: boolean;
  showProjectBadge: boolean;
  onSelect: (taskId: string) => void;
}) {
  const gateBadge = taskGateBadge(t);
  const planBadge = taskPlanBadge(t);
  const extraEngines = getAdditionalEngines(t.engine, t.enginesUsed);
  const liveStageLabel =
    t.status === "running" && t.activeStage
      ? formatLiveStageBadge(t.activeStage, t.activeEngine, t.engine)
      : "";
  const modelLabel = formatModelDisplay(
    { engine: t.engine, model: t.model, agyModel: t.agyModel },
    { compact: true },
  );
  const displayedTools = t.totalToolCallCount ?? t.toolCallCount;

  return (
    <button
      type="button"
      className={`task-card ${selected ? "selected" : ""}`}
      onClick={() => onSelect(t.taskId)}
    >
      <div className="task-card-head">
        <span className="task-title">{t.title}</span>
        <span className={statusBadgeClass(t.status)}>
          <span className={`dot ${t.status === "running" ? "pulse" : ""}`} />
          {t.status}
        </span>
      </div>
      <div className="task-meta">
        <span className={engineBadgeClass(t.engine)}>{t.engine}</span>
        {extraEngines.map((eng) => (
          <span
            key={eng}
            className={engineBadgeClass(eng as ExecutionEngine, true)}
            title={`Also participated: ${eng}`}
          >
            +{eng}
          </span>
        ))}
        {liveStageLabel && (
          <span
            className="badge badge-stage-live"
            title={`Running stage: ${formatStageLabel(t.activeStage)}${
              t.activeEngine ? ` (${t.activeEngine})` : ""
            }`}
          >
            {liveStageLabel}
          </span>
        )}
        {showProjectBadge && t.projectName && (
          <span className="badge badge-project" title={t.projectRoot}>
            {t.projectName}
          </span>
        )}
        {t.modelTier && (
          <span
            className="badge badge-neutral"
            title={
              t.tierReason ? `Tier ${t.modelTier}: ${t.tierReason}` : `Tier: ${t.modelTier}`
            }
          >
            {t.modelTier}
          </span>
        )}
        {modelLabel && <span className="mono">{modelLabel}</span>}
        {t.worktree && <span className="badge badge-neutral">worktree</span>}
        {t.mergedAt && <span className="badge badge-completed">merged</span>}
        {t.prUrl && <span className="badge badge-neutral">PR</span>}
        <span>R{t.runCount}</span>
        <span>{displayedTools} tools</span>
        {t.reviewGate && (t.reviewCount > 0 || t.reviewGate.securityTriggered) ? (
          <>
            <span
              className={reviewStatusBadgeClass(t.reviewGate.pmqaStatus)}
              title={`PMQA: ${t.reviewGate.pmqaRounds ?? t.pmqaReviewCount ?? 0} round(s), ${t.reviewGate.pmqaFailCount ?? 0}/${t.reviewGate.pmqaMaxRounds ?? t.maxPmqaRounds ?? t.maxReviewRounds ?? 3} failed`}
            >
              PMQA {t.reviewGate.pmqaStatus}{" "}
              {t.reviewGate.pmqaFailCount ?? 0}/
              {t.reviewGate.pmqaMaxRounds ?? t.maxPmqaRounds ?? t.maxReviewRounds ?? 3}
            </span>
            <span
              className={reviewStatusBadgeClass(t.reviewGate.securityStatus)}
              title={`Security: ${t.reviewGate.securityRounds ?? t.securityReviewCount ?? 0} round(s), ${t.reviewGate.securityFailCount ?? 0}/${t.reviewGate.securityMaxRounds ?? t.maxSecurityRounds ?? t.maxReviewRounds ?? 3} failed`}
            >
              Sec {t.reviewGate.securityStatus}{" "}
              {t.reviewGate.securityFailCount ?? 0}/
              {t.reviewGate.securityMaxRounds ??
                t.maxSecurityRounds ??
                t.maxReviewRounds ??
                3}
            </span>
          </>
        ) : (
          t.lastReview && (
            <span className={reviewVerdictBadgeClass(t.lastReview.verdict)}>
              {t.lastReview.role} {t.lastReview.verdict}
            </span>
          )
        )}
        {gateBadge && <span className={gateBadge.className}>{gateBadge.label}</span>}
        {planBadge && (
          <span className={planBadge.className} title={t.planGate?.nextAction}>
            {planBadge.label}
          </span>
        )}
        {(t.planVersion ?? 0) > 0 && (
          <span className="badge badge-neutral">Plan v{t.planVersion}</span>
        )}
      </div>
    </button>
  );
}

function CompactDoneCard({
  task: t,
  selected,
  showProjectBadge,
  onSelect,
}: {
  task: TaskSummary;
  selected: boolean;
  showProjectBadge: boolean;
  onSelect: (taskId: string) => void;
}) {
  const relTime = formatRelativeTime(t.updatedAt ?? t.createdAt);
  return (
    <button
      type="button"
      className={`task-card task-card-compact ${selected ? "selected" : ""}`}
      onClick={() => onSelect(t.taskId)}
      title={t.title}
    >
      <div className="task-card-compact-row">
        <span className="task-done-icon" aria-hidden="true">
          ✓
        </span>
        <span className="task-title task-title-compact">{t.title}</span>
        <span className="task-done-meta">
          {showProjectBadge && t.projectName && (
            <span className="task-done-project" title={t.projectRoot}>
              {t.projectName}
            </span>
          )}
          <span className="task-done-tag">{doneTaskTrailingLabel(t)}</span>
          {t.archivedAt && (
            <span className="task-done-tag task-done-archived" title={t.archivedAt}>
              archived
            </span>
          )}
          {relTime && (
            <span className="task-done-time" title={t.updatedAt ?? t.createdAt}>
              {relTime}
            </span>
          )}
        </span>
      </div>
    </button>
  );
}

export function TaskList({
  filter,
  selectedId,
  selectedProjectId,
  active,
  done,
  archived,
  filteredTasks,
  doneExpanded,
  busyAction,
  onSelectTask,
  onToggleDoneExpanded,
  onArchiveCompleted,
  onFilterChange,
}: TaskListProps) {
  const showProjectBadge = selectedProjectId === "all";

  if (filter === "active") {
    if (active.length === 0 && done.length === 0) {
      return (
        <aside className="task-list">
          <div className="empty-state">
            {archived.length > 0 ? (
              <>
                <p className="empty-state-note">
                  No active or done tasks. {archived.length} archived task(s) are kept with
                  their audit history.
                </p>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => onFilterChange("archived")}
                >
                  Archived ({archived.length})
                </button>
              </>
            ) : (
              "No Agent Pilot tasks yet. Ask Antigravity to dispatch a CLI worker or native agy task via pilot_dispatch."
            )}
          </div>
        </aside>
      );
    }

    return (
      <aside className="task-list">
        {active.length > 0 && (
          <div className="task-group-items">
            {active.map((t) => (
              <TaskCard
                key={t.taskId}
                task={t}
                selected={t.taskId === selectedId}
                showProjectBadge={showProjectBadge}
                onSelect={onSelectTask}
              />
            ))}
          </div>
        )}
        {done.length > 0 && (
          <section className="task-group task-group-done">
            <div className="task-group-header">
              <button
                type="button"
                className="task-group-toggle"
                aria-expanded={doneExpanded}
                onClick={onToggleDoneExpanded}
              >
                <span className="task-group-chevron" aria-hidden="true">
                  {doneExpanded ? "▾" : "▸"}
                </span>
                <span>Done</span>
                <span className="task-group-count">({done.length})</span>
              </button>
              <button
                type="button"
                className="btn btn-inline"
                disabled={busyAction}
                title="Archive all settled done tasks (keeps audit history)"
                onClick={onArchiveCompleted}
              >
                Archive all
              </button>
            </div>
            {doneExpanded && (
              <div className="task-group-items">
                {done.map((t) => (
                  <CompactDoneCard
                    key={t.taskId}
                    task={t}
                    selected={t.taskId === selectedId}
                    showProjectBadge={showProjectBadge}
                    onSelect={onSelectTask}
                  />
                ))}
              </div>
            )}
          </section>
        )}
      </aside>
    );
  }

  if (filter === "done") {
    return (
      <aside className="task-list">
        {done.length === 0 ? (
          <div className="empty-state">No done tasks.</div>
        ) : (
          <>
            <div className="done-view-bar">
              <button
                type="button"
                className="btn btn-inline"
                disabled={busyAction}
                title="Archive all settled done tasks (keeps audit history)"
                onClick={onArchiveCompleted}
              >
                Archive all done ({done.length})
              </button>
            </div>
            {done.map((t) => (
              <CompactDoneCard
                key={t.taskId}
                task={t}
                selected={t.taskId === selectedId}
                showProjectBadge={showProjectBadge}
                onSelect={onSelectTask}
              />
            ))}
          </>
        )}
      </aside>
    );
  }

  if (filter === "archived") {
    return (
      <aside className="task-list">
        {archived.length === 0 ? (
          <div className="empty-state">No archived tasks.</div>
        ) : (
          archived.map((t) => (
            <CompactDoneCard
              key={t.taskId}
              task={t}
              selected={t.taskId === selectedId}
              showProjectBadge={showProjectBadge}
              onSelect={onSelectTask}
            />
          ))
        )}
      </aside>
    );
  }

  return (
    <aside className="task-list">
      {filteredTasks.length === 0 ? (
        <div className="empty-state">No {filter} tasks.</div>
      ) : (
        filteredTasks.map((t) =>
          isTaskSettled(t) ? (
            <CompactDoneCard
              key={t.taskId}
              task={t}
              selected={t.taskId === selectedId}
              showProjectBadge={showProjectBadge}
              onSelect={onSelectTask}
            />
          ) : (
            <TaskCard
              key={t.taskId}
              task={t}
              selected={t.taskId === selectedId}
              showProjectBadge={showProjectBadge}
              onSelect={onSelectTask}
            />
          ),
        )
      )}
    </aside>
  );
}
