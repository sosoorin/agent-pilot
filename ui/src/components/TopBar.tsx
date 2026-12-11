import { projectOptionLabel } from "../polling";
import { formatTasksTabLabel } from "../task-list";
import type { BannerState, ProjectSummary, ViewMode } from "../types";

export interface TopBarProps {
  viewMode: ViewMode;
  anyRunning: boolean;
  blockedCount: number;
  activeCount: number;
  doneCount: number;
  archivedCount: number;
  compareActiveCount: number;
  projects: ProjectSummary[];
  selectedProjectId: string;
  selectedProjectExists: boolean;
  activeProject?: ProjectSummary;
  totalProjectTasks: number;
  banner: BannerState | null;
  onSelectTasks: () => void;
  onOpenCompare: () => void;
  onOpenSettings: () => void;
  onProjectChange: (projectId: string) => void;
  onRefresh: () => void;
  onDismissBanner: () => void;
}

export function TopBar({
  viewMode,
  anyRunning,
  blockedCount,
  activeCount,
  doneCount,
  archivedCount,
  compareActiveCount,
  projects,
  selectedProjectId,
  selectedProjectExists,
  activeProject,
  totalProjectTasks,
  banner,
  onSelectTasks,
  onOpenCompare,
  onOpenSettings,
  onProjectChange,
  onRefresh,
  onDismissBanner,
}: TopBarProps) {
  return (
    <>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              AP
            </span>
            <span>Agent Pilot</span>
            {anyRunning && (
              <span className="badge badge-running">
                <span className="dot pulse" aria-hidden="true" />
                Live
              </span>
            )}
            {blockedCount > 0 && (
              <span className="badge badge-blocked">{blockedCount} Needs Input</span>
            )}
          </div>
          <nav className="primary-nav" aria-label="Primary view">
            <button
              type="button"
              className={`primary-tab ${viewMode === "tasks" ? "active" : ""}`}
              aria-current={viewMode === "tasks" ? "page" : undefined}
              title={`${activeCount} active · ${doneCount} done · ${archivedCount} archived`}
              onClick={onSelectTasks}
            >
              {formatTasksTabLabel(activeCount, activeCount + doneCount)}
            </button>
            <button
              type="button"
              className={`primary-tab ${viewMode === "compare" ? "active" : ""}`}
              aria-current={viewMode === "compare" ? "page" : undefined}
              onClick={onOpenCompare}
            >
              <span>Compare</span>
              {compareActiveCount > 0 && (
                <span className="primary-tab-badge">{compareActiveCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`primary-tab ${viewMode === "settings" ? "active" : ""}`}
              aria-current={viewMode === "settings" ? "page" : undefined}
              onClick={onOpenSettings}
            >
              Config
            </button>
          </nav>
        </div>

        <div className="topbar-right">
          {viewMode !== "settings" && (
            <label className="project-switcher" htmlFor="project-switcher">
              <span className="filter-label topbar-project-label">Project</span>
              <select
                id="project-switcher"
                aria-label="Project filter"
                className="select-input project-select"
                value={selectedProjectId}
                title={activeProject?.projectRoot ?? "All projects"}
                onChange={(e) => onProjectChange(e.target.value)}
              >
                {!selectedProjectExists && (
                  <option value={selectedProjectId}>{selectedProjectId}</option>
                )}
                {projects.map((p) => (
                  <option key={p.projectId} value={p.projectId} title={p.projectRoot}>
                    {projectOptionLabel(p)}
                  </option>
                ))}
                <option value="all">All Projects ({totalProjectTasks})</option>
              </select>
            </label>
          )}
          <button type="button" className="btn" onClick={onRefresh}>
            Refresh
          </button>
        </div>
      </header>

      {banner && (
        <div
          className={`banner ${banner.kind}`}
          role={banner.kind === "error" ? "alert" : "status"}
        >
          <span>{banner.text}</span>
          <button type="button" className="btn btn-inline" onClick={onDismissBanner}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
