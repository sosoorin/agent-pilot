import type { ExecutionEngine, ModelTier, TaskStatus } from "../types";

export interface ResumeBarProps {
  engine: ExecutionEngine;
  status: TaskStatus;
  resumeTier: "" | ModelTier;
  resumeText: string;
  busyAction: boolean;
  onTierChange: (tier: "" | ModelTier) => void;
  onTextChange: (text: string) => void;
  onResume: () => void;
}

export function ResumeBar({
  engine,
  status,
  resumeTier,
  resumeText,
  busyAction,
  onTierChange,
  onTextChange,
  onResume,
}: ResumeBarProps) {
  const isDisabled =
    engine === "agy" || status === "running" || status === "planning" || busyAction;

  const placeholder =
    status === "planning"
      ? "Task is in planning — review/approve in Plan tab or Send to Chat..."
      : engine === "agy"
        ? "AGY tasks run natively in Antigravity — use 'Send to Chat' to continue or rework."
        : status === "running"
          ? "Worker is currently running..."
          : status === "blocked"
            ? "Answer the worker's question to resume..."
            : "Send follow-up or rework instructions to worker...";

  return (
    <div className="resume-bar">
      <select
        className="select-input"
        aria-label="Model tier override"
        value={engine === "agy" ? "" : resumeTier}
        disabled={isDisabled}
        onChange={(e) => onTierChange(e.target.value as "" | ModelTier)}
        title={
          status === "planning"
            ? "Task is in planning — use the Plan tab or 'Send to Chat' to review, approve, and dispatch."
            : engine === "agy"
              ? "AGY tasks run natively in Antigravity — use 'Send to Chat' to continue or rework."
              : "Optional tier override for this resume round"
        }
      >
        <option value="">Keep model</option>
        <option value="small">Tier: small</option>
        <option value="large">Tier: large</option>
        <option value="research">Tier: research</option>
      </select>
      <input
        type="text"
        className="resume-input"
        aria-label="Follow-up instructions"
        placeholder={placeholder}
        value={engine === "agy" || status === "planning" ? "" : resumeText}
        disabled={isDisabled}
        onChange={(e) => onTextChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onResume();
          }
        }}
      />
      <button
        type="button"
        className="btn btn-primary"
        disabled={isDisabled || !resumeText.trim()}
        onClick={onResume}
      >
        {status === "blocked" ? "Answer & Resume" : "Resume"}
      </button>
    </div>
  );
}
