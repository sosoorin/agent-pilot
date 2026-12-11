import { formatTasksTabLabel } from "../task-list";
import type { BannerState, ViewMode } from "../types";

export interface TopBarProps {
  viewMode: ViewMode;
  anyRunning: boolean;
  blockedCount: number;
  activeCount: number;
  doneCount: number;
  archivedCount: number;
  banner: BannerState | null;
  onSelectTasks: () => void;
  onOpenSettings: () => void;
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
  banner,
  onSelectTasks,
  onOpenSettings,
  onRefresh,
  onDismissBanner,
}: TopBarProps) {
  return (
    <>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">AP</span>
            <span>Agent Pilot</span>
            {anyRunning && (
              <span className="badge badge-running">
                <span className="dot pulse" />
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
              title={`${activeCount} active · ${doneCount} done · ${archivedCount} archived`}
              onClick={onSelectTasks}
            >
              {formatTasksTabLabel(activeCount, activeCount + doneCount)}
            </button>
            <button
              type="button"
              className={`primary-tab ${viewMode === "settings" ? "active" : ""}`}
              onClick={onOpenSettings}
            >
              Config
            </button>
          </nav>
        </div>
        <button type="button" className="btn" onClick={onRefresh}>
          Refresh
        </button>
      </header>

      {banner && (
        <div className={`banner ${banner.kind}`}>
          <span>{banner.text}</span>
          <button type="button" className="btn" onClick={onDismissBanner}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
