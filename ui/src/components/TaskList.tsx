import { compareRoleBadge } from "../compare-helpers";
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
import { matchesTaskSearch } from "../utils/ui-overhaul";

export interface TaskListProps {
  filter: FilterKind;
  searchQuery: string;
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
  onClearSearch?: () => void;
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
  const compareBadge = compareRoleBadge(t.compareRole, t.compareGroupId);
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
  const relTime = formatRelativeTime(t.updatedAt ?? t.createdAt);

  return (
    <button
      type="button"
      className={`task-card ${selected ? "selected" : ""}`}
      data-status={t.status}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(t.taskId)}
    >
      <div className="task-card-head">
        <span className="task-title" title={t.title}>
          {t.title}
        </span>
        <span className={statusBadgeClass(t.status)}>
          <span
            className={`dot ${t.status === "running" ? "pulse" : ""}`}
            aria-hidden="true"
          />
          {t.status}
        </span>
      </div>

      <div className="task-card-exec">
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
        {modelLabel && (
          <span className="task-model mono" title={t.model || modelLabel}>
            {modelLabel}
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
      </div>

      <div className="task-card-foot">
        <span className="task-card-foot-left">
          {planBadge ? (
            <span className={planBadge.className} title={t.planGate?.nextAction}>
              {planBadge.label}
            </span>
          ) : gateBadge ? (
            <span className={gateBadge.className} title={t.reviewGate?.nextAction}>
              {gateBadge.label}
            </span>
          ) : t.reviewGate && (t.reviewCount > 0 || t.reviewGate.securityTriggered) ? (
            <span
              className={reviewStatusBadgeClass(t.reviewGate.pmqaStatus)}
              title={`PMQA: ${t.reviewGate.pmqaStatus} · Security: ${t.reviewGate.securityStatus}`}
            >
              PMQA {t.reviewGate.pmqaStatus} · Sec {t.reviewGate.securityStatus}
            </span>
          ) : t.lastReview ? (
            <span className={reviewVerdictBadgeClass(t.lastReview.verdict)}>
              {t.lastReview.role} {t.lastReview.verdict}
            </span>
          ) : t.mergedAt ? (
            <span className="badge badge-completed">merged</span>
          ) : t.worktree ? (
            <span className="badge badge-neutral">worktree</span>
          ) : null}
          {compareBadge && (
            <span
              className={compareBadge.className}
              title={t.compareGroupId ? `Comparison: ${t.compareGroupId}` : undefined}
            >
              {compareBadge.label}
            </span>
          )}
          {t.prUrl && <span className="badge badge-neutral">PR</span>}
        </span>

        <span className="task-card-foot-right mono" title={t.updatedAt ?? t.createdAt}>
          R{t.runCount} · {displayedTools}t{relTime ? ` · ${relTime}` : ""}
        </span>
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
  const compareBadge = compareRoleBadge(t.compareRole, t.compareGroupId);
  return (
    <button
      type="button"
      className={`task-card task-card-compact ${selected ? "selected" : ""}`}
      data-status={t.status}
      aria-current={selected ? "true" : undefined}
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
          {compareBadge && (
            <span
              className="task-done-tag"
              title={t.compareGroupId ? `Comparison: ${t.compareGroupId}` : undefined}
            >
              {compareBadge.label}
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
  searchQuery,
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
  onClearSearch,
}: TaskListProps) {
  const showProjectBadge = selectedProjectId === "all";
  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;

  const filteredActive = hasSearch
    ? active.filter((t) => matchesTaskSearch(t, searchQuery))
    : active;
  const filteredDone = hasSearch
    ? done.filter((t) => matchesTaskSearch(t, searchQuery))
    : done;
  const filteredArchived = hasSearch
    ? archived.filter((t) => matchesTaskSearch(t, searchQuery))
    : archived;
  const searchedFilteredTasks = hasSearch
    ? filteredTasks.filter((t) => matchesTaskSearch(t, searchQuery))
    : filteredTasks;

  const effectiveDoneExpanded =
    doneExpanded || (hasSearch && filteredActive.length === 0 && filteredDone.length > 0);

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

    if (hasSearch && filteredActive.length === 0 && filteredDone.length === 0) {
      return (
        <aside className="task-list">
          <div className="empty-state">
            <p className="empty-state-note">No tasks match "{trimmedQuery}".</p>
            {onClearSearch && (
              <button type="button" className="pill-btn" onClick={onClearSearch}>
                Clear search
              </button>
            )}
          </div>
        </aside>
      );
    }

    return (
      <aside className="task-list">
        {filteredActive.length > 0 && (
          <div className="task-group-items">
            {filteredActive.map((t) => (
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
        {filteredDone.length > 0 && (
          <section className="task-group task-group-done">
            <div className="task-group-header">
              <button
                type="button"
                className="task-group-toggle"
                aria-expanded={effectiveDoneExpanded}
                onClick={onToggleDoneExpanded}
              >
                <span className="task-group-chevron" aria-hidden="true">
                  {effectiveDoneExpanded ? "▾" : "▸"}
                </span>
                <span>Done</span>
                <span className="task-group-count">({filteredDone.length})</span>
              </button>
              <button
                type="button"
                className="btn btn-inline"
                disabled={busyAction || done.length === 0}
                title={`Archive all ${done.length} settled done task(s) (keeps audit history)`}
                onClick={onArchiveCompleted}
              >
                Archive all
              </button>
            </div>
            {effectiveDoneExpanded && (
              <div className="task-group-items">
                {filteredDone.map((t) => (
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
        {filteredDone.length === 0 ? (
          <div className="empty-state">
            {hasSearch ? `No done tasks match "${trimmedQuery}".` : "No done tasks."}
          </div>
        ) : (
          <>
            <div className="done-view-bar">
              <button
                type="button"
                className="btn btn-inline"
                disabled={busyAction || done.length === 0}
                title="Archive all settled done tasks (keeps audit history)"
                onClick={onArchiveCompleted}
              >
                Archive all done ({done.length})
              </button>
            </div>
            {filteredDone.map((t) => (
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
        {filteredArchived.length === 0 ? (
          <div className="empty-state">
            {hasSearch
              ? `No archived tasks match "${trimmedQuery}".`
              : "No archived tasks."}
          </div>
        ) : (
          filteredArchived.map((t) => (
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
      {searchedFilteredTasks.length === 0 ? (
        <div className="empty-state">
          {hasSearch
            ? `No ${filter} tasks match "${trimmedQuery}".`
            : `No ${filter} tasks.`}
        </div>
      ) : (
        searchedFilteredTasks.map((t) =>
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
