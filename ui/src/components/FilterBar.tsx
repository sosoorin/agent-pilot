import type { FilterKind, ProjectSummary } from "../types";

export interface FilterBarProps {
  selectedProjectId: string;
  activeProject?: ProjectSummary;
  searchQuery: string;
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
  onSearchQueryChange: (query: string) => void;
  onFilterChange: (filter: FilterKind) => void;
}

export function FilterBar({
  selectedProjectId,
  activeProject,
  searchQuery,
  filter,
  activeCount,
  doneCount,
  archivedCount,
  statusCounts,
  onSearchQueryChange,
  onFilterChange,
}: FilterBarProps) {
  const lifecycleOptions: ReadonlyArray<{ kind: FilterKind; label: string }> = [
    { kind: "active", label: activeCount > 0 ? `Active (${activeCount})` : "Active" },
    { kind: "done", label: doneCount > 0 ? `Done (${doneCount})` : "Done" },
    {
      kind: "archived",
      label: archivedCount > 0 ? `Archived (${archivedCount})` : "Archived",
    },
  ];

  const statusOptions: ReadonlyArray<{ kind: FilterKind; label: string }> = [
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
  ];

  return (
    <div className="filter-bar">
      <div className="search-field">
        <svg
          className="search-icon"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L14 14" strokeLinecap="round" />
        </svg>
        <input
          type="text"
          className="search-input"
          aria-label="Search tasks"
          placeholder="Search tasks, IDs, models, branches..."
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
        />
        {searchQuery.length > 0 && (
          <button
            type="button"
            className="search-clear-btn"
            aria-label="Clear search"
            onClick={() => onSearchQueryChange("")}
          >
            ×
          </button>
        )}
      </div>

      <div className="lifecycle-switcher" role="group" aria-label="Task lifecycle views">
        {lifecycleOptions.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            aria-pressed={filter === kind}
            className={`lifecycle-tab ${filter === kind ? "active" : ""}`}
            onClick={() => onFilterChange(kind)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="status-pills" role="group" aria-label="Status filters">
        {statusOptions.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            aria-pressed={filter === kind}
            className={`pill-btn ${filter === kind ? "active" : ""}`}
            onClick={() => onFilterChange(kind)}
          >
            {label}
          </button>
        ))}
      </div>

      {selectedProjectId !== "all" && activeProject && (
        <code className="mono project-root-chip" title={activeProject.projectRoot}>
          {activeProject.projectRoot}
        </code>
      )}
    </div>
  );
}
