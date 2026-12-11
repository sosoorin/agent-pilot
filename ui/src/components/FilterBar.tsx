import { projectOptionLabel } from "../polling";
import type { FilterKind, ProjectSummary } from "../types";

export interface FilterBarProps {
  projects: ProjectSummary[];
  selectedProjectId: string;
  selectedProjectExists: boolean;
  activeProject?: ProjectSummary;
  totalProjectTasks: number;
  filter: FilterKind;
  activeCount: number;
  doneCount: number;
  archivedCount: number;
  statusCounts: {
    planning: number;
    running: number;
    blocked: number;
    failed: number;
    stopped: number;
  };
  onProjectChange: (projectId: string) => void;
  onFilterChange: (filter: FilterKind) => void;
}

export function FilterBar({
  projects,
  selectedProjectId,
  selectedProjectExists,
  activeProject,
  totalProjectTasks,
  filter,
  activeCount,
  doneCount,
  archivedCount,
  statusCounts,
  onProjectChange,
  onFilterChange,
}: FilterBarProps) {
  const filterOptions: ReadonlyArray<{ kind: FilterKind; label: string }> = [
    { kind: "active", label: activeCount > 0 ? `Active (${activeCount})` : "Active" },
    { kind: "done", label: doneCount > 0 ? `Done (${doneCount})` : "Done" },
    {
      kind: "planning",
      label: statusCounts.planning > 0 ? `Planning (${statusCounts.planning})` : "Planning",
    },
    {
      kind: "running",
      label: statusCounts.running > 0 ? `Running (${statusCounts.running})` : "Running",
    },
    {
      kind: "blocked",
      label: statusCounts.blocked > 0 ? `Blocked (${statusCounts.blocked})` : "Blocked",
    },
    {
      kind: "failed",
      label: statusCounts.failed > 0 ? `Failed (${statusCounts.failed})` : "Failed",
    },
    {
      kind: "stopped",
      label: statusCounts.stopped > 0 ? `Stopped (${statusCounts.stopped})` : "Stopped",
    },
    {
      kind: "archived",
      label: archivedCount > 0 ? `Archived (${archivedCount})` : "Archived",
    },
  ];

  return (
    <div className="filter-bar">
      <label className="project-switcher" htmlFor="project-switcher">
        <span className="filter-label">Project:</span>
        <select
          id="project-switcher"
          className="select-input project-select"
          value={selectedProjectId}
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
      {selectedProjectId !== "all" && activeProject && (
        <code className="mono project-root" title={activeProject.projectRoot}>
          {activeProject.projectRoot}
        </code>
      )}
      <span className="filter-label">Status:</span>
      <div className="filters">
        {filterOptions.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            className={`pill-btn ${filter === kind ? "active" : ""}`}
            onClick={() => onFilterChange(kind)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
