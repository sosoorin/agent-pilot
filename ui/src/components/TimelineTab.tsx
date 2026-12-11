import { formatModelDisplay, formatStageLabel, resolveRunStage } from "../task-list";
import type { TaskRunRecord, TimelineEntry } from "../types";
import {
  engineBadgeClass,
  shortTime,
  stageBadgeClass,
  statusBadgeClass,
} from "../utils/badges";

export interface TimelineTabProps {
  runs: TaskRunRecord[];
  allEventsCount: number;
  filteredEvents: TimelineEntry[];
  selectedRunNumber: number | null;
  outputRun?: TaskRunRecord;
  stderrTail: string;
  onSelectRun: (runNumber: number | null) => void;
}

export function TimelineTab({
  runs,
  allEventsCount,
  filteredEvents,
  selectedRunNumber,
  outputRun,
  stderrTail,
  onSelectRun,
}: TimelineTabProps) {
  return (
    <div>
      {runs.length > 0 && (
        <div className="runs-panel">
          <div className="runs-panel-head">
            <span className="runs-panel-title">Runs / Stages ({runs.length})</span>
            <button
              type="button"
              className={`pill-btn ${selectedRunNumber === null ? "active" : ""}`}
              aria-pressed={selectedRunNumber === null}
              onClick={() => onSelectRun(null)}
            >
              All ({allEventsCount})
            </button>
          </div>
          <div className="runs-list">
            {runs.map((run) => {
              const stage = resolveRunStage(run);
              const isSelected = selectedRunNumber === run.runNumber;
              const runModelLabel = formatModelDisplay(
                {
                  engine: run.engine,
                  model: run.model,
                  agyModel: run.agyModel,
                },
                { compact: true },
              );
              return (
                <button
                  key={run.runNumber}
                  type="button"
                  className={`run-item ${isSelected ? "active" : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectRun(run.runNumber)}
                >
                  <span className="run-item-left">
                    <span className="run-number mono">Run #{run.runNumber}</span>
                    <span className={stageBadgeClass(stage)}>
                      {formatStageLabel(stage)}
                    </span>
                    <span className={engineBadgeClass(run.engine)}>{run.engine}</span>
                    {runModelLabel && (
                      <span className="run-model mono" title={run.model}>
                        {runModelLabel}
                      </span>
                    )}
                    <span className={statusBadgeClass(run.status)}>{run.status}</span>
                  </span>
                  <span className="run-item-right">
                    <span>{run.toolCallCount} tools</span>
                    {run.usage && (
                      <span>
                        {run.usage.totalTokens.toLocaleString()} tok
                        {run.usage.costTotal > 0
                          ? ` ($${run.usage.costTotal.toFixed(4)})`
                          : ""}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {outputRun?.finalResponse && (
        <div className="review-card">
          <strong>
            {selectedRunNumber !== null
              ? `Run #${outputRun.runNumber} Output · ${formatStageLabel(
                  resolveRunStage(outputRun),
                )} · ${outputRun.engine}`
              : `Latest Output (Run #${outputRun.runNumber} · ${formatStageLabel(
                  resolveRunStage(outputRun),
                )} · ${outputRun.engine})`}
          </strong>
          <pre className="code-block">{outputRun.finalResponse}</pre>
        </div>
      )}

      {filteredEvents.length === 0 ? (
        <div className="empty-state">
          {selectedRunNumber !== null
            ? `No timeline events recorded for Run #${selectedRunNumber}.`
            : "No events recorded yet."}
        </div>
      ) : (
        filteredEvents.map((ev, idx) => (
          <div
            key={`${ev.seq}-${ev.timestamp}-${idx}`}
            className={`timeline-item ${ev.isError ? "error" : ""}`}
          >
            <div className="timeline-head">
              <span className="mono">{shortTime(ev.timestamp)}</span>
              {ev.runNumber !== undefined && (
                <span className="badge badge-run-tag mono">R{ev.runNumber}</span>
              )}
              {ev.stage && (
                <span className={stageBadgeClass(ev.stage)}>
                  {formatStageLabel(ev.stage, true)}
                </span>
              )}
              {ev.engine && (
                <span className={engineBadgeClass(ev.engine, true)}>{ev.engine}</span>
              )}
              <span className="badge badge-neutral">{ev.kind}</span>
              {ev.toolName && <strong className="mono">{ev.toolName}</strong>}
              {ev.durationMs !== undefined && <span className="mono">{ev.durationMs}ms</span>}
            </div>
            {(ev.argsSummary || ev.message || ev.resultPreview) && (
              <div className="timeline-body mono">
                {ev.argsSummary ?? ev.message ?? ev.resultPreview}
              </div>
            )}
          </div>
        ))
      )}

      {stderrTail && (
        <details className="disclosure-block">
          <summary className="disclosure-summary">Stderr Tail</summary>
          <pre className="code-block">{stderrTail}</pre>
        </details>
      )}
    </div>
  );
}
