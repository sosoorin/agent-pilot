import type {
  AgentPilotConfig,
  AgyModelTier,
  EngineInfo,
  ExecutionEngine,
  PlanPolicy,
  ReviewPolicy,
  StageSlot,
  StageValue,
  ThinkingLevel,
} from "../types";
import {
  AGY_MODEL_OPTIONS,
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  ENGINE_OPTIONS,
  PI_THINKING_LEVELS,
  effectiveMaxRounds,
  effectiveReviewPolicy,
  getStage,
  modelsFor,
} from "../utils/config";

interface StageRowProps {
  slot: StageSlot;
  label: string;
  sub: string;
  value: StageValue;
  engines: EngineInfo[];
  onChange: (slot: StageSlot, next: StageValue) => void;
  allowInheritEngine?: boolean;
  inheritEngineLabel?: string;
  policy?: ReviewPolicy;
  onPolicyChange?: (slot: StageSlot, policy: ReviewPolicy) => void;
  maxRounds?: number;
  onMaxRoundsChange?: (slot: StageSlot, maxRounds: number) => void;
  requiredForCompletion?: boolean;
  onRequiredChange?: (slot: StageSlot, required: boolean) => void;
}

function StageRow({
  slot,
  label,
  sub,
  value,
  engines,
  onChange,
  allowInheritEngine,
  inheritEngineLabel,
  policy,
  onPolicyChange,
  maxRounds,
  onMaxRoundsChange,
  requiredForCompletion,
  onRequiredChange,
}: StageRowProps) {
  const engine = value.engine;
  const piModels = modelsFor(engines, "pi");
  const claudeModels = modelsFor(engines, "claude");
  const codexModels = modelsFor(engines, "codex");

  const modelListId = `${slot}-model-presets`;

  const renderPiControls = () => {
    const hasModels = piModels.length > 0;
    const isCustomModel =
      Boolean(value.model) && !piModels.some((m) => m.id === value.model);
    const useTextInput = !hasModels || isCustomModel;
    return (
      <>
        {useTextInput ? (
          <input
            type="text"
            className="text-input"
            value={value.model ?? ""}
            placeholder={
              hasModels ? "Saved model ID" : "No pi models discovered — type a model ID"
            }
            list={hasModels ? modelListId : undefined}
            onChange={(e) =>
              onChange(slot, { ...value, model: e.target.value || undefined })
            }
          />
        ) : (
          <select
            className="select-input"
            value={value.model ?? ""}
            onChange={(e) =>
              onChange(slot, { ...value, model: e.target.value || undefined })
            }
          >
            <option value="">Auto (first available pi model)</option>
            {piModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label && m.label !== m.id ? `${m.label} — ${m.id}` : m.id}
              </option>
            ))}
          </select>
        )}
        {hasModels && (
          <datalist id={modelListId}>
            {piModels.map((m) => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>
        )}
        <select
          className="select-input"
          value={value.thinking ?? ""}
          onChange={(e) =>
            onChange(slot, {
              ...value,
              thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
            })
          }
        >
          <option value="">Thinking: Default</option>
          {PI_THINKING_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl}>
              thinking: {lvl}
            </option>
          ))}
        </select>
      </>
    );
  };

  const renderClaudeControls = () => (
    <>
      <input
        type="text"
        className="text-input"
        value={value.model ?? ""}
        list={modelListId}
        placeholder="Default (CLI configured)"
        onChange={(e) =>
          onChange(slot, { ...value, model: e.target.value || undefined })
        }
      />
      <datalist id={modelListId}>
        {(claudeModels.length > 0
          ? claudeModels
          : ["sonnet", "opus", "haiku", "fable", "best"].map((id) => ({
              id,
              label: id,
            }))
        ).map((m) => (
          <option
            key={m.id}
            value={m.id}
            label={m.label && m.label !== m.id ? m.label : undefined}
          />
        ))}
      </datalist>
      <select
        className="select-input"
        value={value.thinking ?? ""}
        onChange={(e) =>
          onChange(slot, {
            ...value,
            thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
          })
        }
      >
        <option value="">Effort: Default</option>
        {CLAUDE_EFFORT_LEVELS.map((lvl) => (
          <option key={lvl} value={lvl}>
            effort: {lvl}
          </option>
        ))}
      </select>
    </>
  );

  const renderCodexControls = () => (
    <>
      <input
        type="text"
        className="text-input"
        value={value.model ?? ""}
        list={modelListId}
        placeholder="Default (CLI configured)"
        onChange={(e) =>
          onChange(slot, { ...value, model: e.target.value || undefined })
        }
      />
      <datalist id={modelListId}>
        {(codexModels.length > 0
          ? codexModels
          : ["gpt-5-codex", "o3", "o4-mini", "gpt-4.1"].map((id) => ({
              id,
              label: id,
            }))
        ).map((m) => (
          <option
            key={m.id}
            value={m.id}
            label={m.label && m.label !== m.id ? m.label : undefined}
          />
        ))}
      </datalist>
      <select
        className="select-input"
        value={value.thinking ?? ""}
        onChange={(e) =>
          onChange(slot, {
            ...value,
            thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
          })
        }
      >
        <option value="">Reasoning effort: Default</option>
        {CODEX_EFFORT_LEVELS.map((lvl) => (
          <option key={lvl} value={lvl}>
            effort: {lvl}
          </option>
        ))}
      </select>
    </>
  );

  const renderAgyControls = () => (
    <>
      <select
        className="select-input"
        value={value.agyModel ?? "inherit"}
        onChange={(e) =>
          onChange(slot, { ...value, agyModel: e.target.value as AgyModelTier })
        }
      >
        {AGY_MODEL_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <span className="field-sub stage-host-note">
        {value.agyModel === "auto"
          ? "Host subagent · complexity routing"
          : "Host subagent"}
      </span>
    </>
  );

  return (
    <div className="stage-row">
      <span className="field-label">
        {label}
        <span className="field-sub">{sub}</span>
      </span>
      <select
        className="select-input"
        value={engine}
        onChange={(e) => {
          const nextEngine = e.target.value as ExecutionEngine | "";
          const carryPolicy = {
            ...(value.policy !== undefined ? { policy: value.policy } : {}),
            ...(requiredForCompletion !== undefined ? { requiredForCompletion } : {}),
            ...(maxRounds !== undefined ? { maxRounds } : {}),
          };
          onChange(
            slot,
            nextEngine === ""
              ? { engine: "", ...carryPolicy }
              : nextEngine === "agy"
                ? {
                    engine: nextEngine,
                    agyModel: value.agyModel ?? (slot === "plan" ? "pro" : "inherit"),
                    ...carryPolicy,
                  }
                : { engine: nextEngine, ...carryPolicy },
          );
        }}
      >
        {allowInheritEngine && (
          <option value="">{inheritEngineLabel ?? "Inherit from PMQA"}</option>
        )}
        {ENGINE_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <div className="stage-controls">
        {engine === "" && (
          <span className="field-sub stage-host-note">
            Inherits PMQA reviewer routing unless overridden.
          </span>
        )}
        {engine === "agy" && renderAgyControls()}
        {engine === "pi" && renderPiControls()}
        {engine === "claude" && renderClaudeControls()}
        {engine === "codex" && renderCodexControls()}
      </div>
      {(onPolicyChange || onMaxRoundsChange) && (
        <div className="stage-review-controls">
          {onPolicyChange && (
            <label className="stage-policy">
              <span className="field-sub">Review policy</span>
              <select
                className="select-input"
                value={policy ?? "auto"}
                onChange={(e) =>
                  onPolicyChange(slot, e.target.value as ReviewPolicy)
                }
                title="Two-key accounting: required never allows N/A, auto runs when triggered, skip allows explicit N/A"
              >
                <option value="auto">auto — run when triggered</option>
                <option value="required">required — never N/A</option>
                <option value="skip">skip — explicit N/A allowed</option>
              </select>
            </label>
          )}
          {onMaxRoundsChange && (
            <label className="stage-max-rounds" htmlFor={`${slot}-max-rounds-input`}>
              <span className="field-sub">Max rounds</span>
              <input
                id={`${slot}-max-rounds-input`}
                type="number"
                min={1}
                max={5}
                className="number-input stage-rounds-input"
                value={maxRounds ?? 3}
                onChange={(e) => {
                  const val = Math.min(5, Math.max(1, Number(e.target.value) || 3));
                  onMaxRoundsChange(slot, val);
                }}
              />
              <span className="field-sub">failed rounds (1–5)</span>
            </label>
          )}
        </div>
      )}
      {onRequiredChange && (
        <label className="stage-required">
          <input
            type="checkbox"
            checked={requiredForCompletion ?? true}
            onChange={(e) => onRequiredChange(slot, e.target.checked)}
          />
          <span className="field-sub">Required for task completion</span>
        </label>
      )}
    </div>
  );
}

export interface SettingsViewProps {
  configDraft: AgentPilotConfig | null;
  engines: EngineInfo[];
  globalConfigPath: string;
  busyAction: boolean;
  onChangeConfig: (
    updater: (cur: AgentPilotConfig) => AgentPilotConfig,
  ) => void;
  onUpdateStage: (slot: StageSlot, next: StageValue) => void;
  onUpdateReviewPolicy: (slot: StageSlot, policy: ReviewPolicy) => void;
  onUpdateReviewRequired: (slot: StageSlot, required: boolean) => void;
  onUpdateReviewMaxRounds: (slot: StageSlot, maxRounds: number) => void;
  onBackToTasks: () => void;
  onSaveConfig: () => void;
}

export function SettingsView({
  configDraft,
  engines,
  globalConfigPath,
  busyAction,
  onChangeConfig,
  onUpdateStage,
  onUpdateReviewPolicy,
  onUpdateReviewRequired,
  onUpdateReviewMaxRounds,
  onBackToTasks,
  onSaveConfig,
}: SettingsViewProps) {
  if (!configDraft) {
    return (
      <div className="settings-pane">
        <div className="empty-state">Loading configuration...</div>
      </div>
    );
  }

  return (
    <div className="settings-pane">
      <section className="settings-section">
        <h3>Detected Engines</h3>
        <p className="settings-desc">
          Local CLI engines discovered on this host. `agy` runs natively inside Antigravity
          via `invoke_subagent`.
        </p>
        <div className="engine-strip">
          {engines.length === 0 && (
            <span className="field-sub">No engine information reported.</span>
          )}
          {engines.map((info) => (
            <div key={info.engine} className="engine-card">
              <div className="engine-card-head">
                <span className="mono">{info.engine}</span>
                {info.kind === "host" ? (
                  <span className="badge badge-neutral">Host</span>
                ) : (
                  <span
                    className={info.installed ? "badge badge-completed" : "badge badge-failed"}
                  >
                    {info.installed ? "installed" : "not installed"}
                  </span>
                )}
              </div>
              <span className="engine-version">
                {info.kind === "host"
                  ? "Native Antigravity subagent"
                  : info.version
                    ? info.version
                    : (info.error ?? "Not detected")}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-section">
        <h3>Workflow Stage Routing</h3>
        <p className="settings-desc">
          Map every workflow stage to an engine (`pi`, `claude`, `codex`, or native `agy`)
          plus its engine-specific model and effort controls. For each task, the controller
          autonomously chooses `small`, `large`, or `research` (`large` when uncertain);
          per-project `.agent-pilot.json` files can override these global stage mappings.
        </p>
        <div className="stage-group-block">
          <div className="stage-group-title">Planning</div>
          <p className="settings-desc">
            Pre-execution Plan Gate (`Plan → Plan Review → User Approval → Implement`). Under
            `auto`, large/complex write tasks must pass planning first while small or
            read-only tasks may dispatch directly; `required` enforces planning on all write
            tasks. Project `.agent-pilot.json` overlays may tighten policies but never weaken
            them.
          </p>
          <StageRow
            slot="plan"
            label="Planner"
            sub="Task decomposition & contract"
            value={getStage(configDraft, "plan")}
            engines={engines}
            onChange={onUpdateStage}
          />
          <div className="plan-settings-controls">
            <label className="stage-policy">
              <span className="field-sub">Plan policy</span>
              <select
                className="select-input"
                value={configDraft.plan.policy ?? "auto"}
                onChange={(e) =>
                  onChangeConfig((cur) => ({
                    ...cur,
                    plan: {
                      ...cur.plan,
                      policy: e.target.value as PlanPolicy,
                    },
                  }))
                }
              >
                <option value="auto">auto — large write tasks</option>
                <option value="required">required — all write tasks</option>
                <option value="skip">skip — direct dispatch allowed</option>
              </select>
            </label>
            <label className="stage-max-rounds" htmlFor="plan-max-rounds-input">
              <span className="field-sub">Max review rounds</span>
              <input
                id="plan-max-rounds-input"
                type="number"
                min={1}
                max={5}
                className="number-input stage-rounds-input"
                value={configDraft.plan.maxPlanReviewRounds ?? 3}
                onChange={(e) => {
                  const val = Math.min(5, Math.max(1, Number(e.target.value) || 3));
                  onChangeConfig((cur) => ({
                    ...cur,
                    plan: { ...cur.plan, maxPlanReviewRounds: val },
                  }));
                }}
              />
              <span className="field-sub">(1–5)</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={configDraft.plan.requirePlanReview ?? true}
                onChange={(e) =>
                  onChangeConfig((cur) => ({
                    ...cur,
                    plan: {
                      ...cur.plan,
                      requirePlanReview: e.target.checked,
                    },
                  }))
                }
              />
              <span className="field-sub">Require independent Plan Review</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={configDraft.plan.requireApproval ?? true}
                onChange={(e) =>
                  onChangeConfig((cur) => ({
                    ...cur,
                    plan: {
                      ...cur.plan,
                      requireApproval: e.target.checked,
                    },
                  }))
                }
              />
              <span className="field-sub">Require explicit user approval</span>
            </label>
          </div>
          <StageRow
            slot="plan_review"
            label="Plan Reviewer"
            sub="Independent CARD_REVIEW gate"
            value={getStage(configDraft, "plan_review")}
            engines={engines}
            onChange={onUpdateStage}
            allowInheritEngine={true}
            inheritEngineLabel={`Inherit from PMQA (${configDraft.review.pmqa.engine})`}
          />
        </div>

        <div className="stage-group-block">
          <div className="stage-group-title">Worker Tiers</div>
          <StageRow
            slot="small"
            label="Small / Fast"
            sub="Routine edits & small tasks"
            value={getStage(configDraft, "small")}
            engines={engines}
            onChange={onUpdateStage}
          />
          <StageRow
            slot="large"
            label="Large / Strong"
            sub="Complex work & rework escalation"
            value={getStage(configDraft, "large")}
            engines={engines}
            onChange={onUpdateStage}
          />
          <StageRow
            slot="research"
            label="Research"
            sub="Read-only codebase exploration"
            value={getStage(configDraft, "research")}
            engines={engines}
            onChange={onUpdateStage}
          />
        </div>

        <div className="stage-group-block">
          <div className="stage-group-title">Independent Review</div>
          <p className="settings-desc">
            PMQA (Stage 1) and Security (Stage 2) close and limit rounds independently — each
            role has its own `maxRounds` circuit breaker (1–5 failed rounds), records its own
            rounds, and must reach `passed` or an explicit `N/A` before it counts as closed.
            Unchecking "Required for task completion" makes a role advisory: it is still
            evaluated and reported, but it does not block task completion. At least one role
            must remain required. Security is mandatory when triggered (`required` policy,
            PMQA `securitySurface`, or a security-sensitive diff).
          </p>
          <StageRow
            slot="pmqa"
            label="PMQA Review"
            sub="Stage 1 — contract & QA verification"
            value={getStage(configDraft, "pmqa")}
            engines={engines}
            onChange={onUpdateStage}
            policy={effectiveReviewPolicy("pmqa", configDraft.review.pmqa)}
            onPolicyChange={onUpdateReviewPolicy}
            maxRounds={effectiveMaxRounds(
              configDraft.review.pmqa,
              configDraft.defaults.maxReviewRounds ?? 3,
            )}
            onMaxRoundsChange={onUpdateReviewMaxRounds}
            requiredForCompletion={configDraft.review.pmqa.requiredForCompletion ?? true}
            onRequiredChange={onUpdateReviewRequired}
          />
          <StageRow
            slot="security"
            label="Security Review"
            sub="Stage 2 — trust-boundary audit"
            value={getStage(configDraft, "security")}
            engines={engines}
            onChange={onUpdateStage}
            policy={effectiveReviewPolicy("security", configDraft.review.security)}
            onPolicyChange={onUpdateReviewPolicy}
            maxRounds={effectiveMaxRounds(
              configDraft.review.security,
              configDraft.defaults.maxReviewRounds ?? 3,
            )}
            onMaxRoundsChange={onUpdateReviewMaxRounds}
            requiredForCompletion={configDraft.review.security.requiredForCompletion ?? true}
            onRequiredChange={onUpdateReviewRequired}
          />
        </div>
      </section>

      <section className="settings-section">
        <h3>Execution Defaults</h3>
        <label className="checkbox-row">
          <input type="checkbox" checked={true} disabled={true} />
          <span>
            Git worktree isolation is mandatory for all write tasks (read-only tasks run
            in-place)
          </span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={configDraft.defaults.isolateContext}
            onChange={(e) =>
              onChangeConfig((cur) => ({
                ...cur,
                defaults: { ...cur.defaults, isolateContext: e.target.checked },
              }))
            }
          />
          <span>
            Isolate worker context by default (extensions, MCP servers, context files)
          </span>
        </label>
        <div className="config-path-row">
          <span className="config-path-label">Global config file:</span>
          <code className="mono config-path-value">{globalConfigPath}</code>
        </div>
      </section>

      <div className="settings-actions-dock">
        <button type="button" className="btn" onClick={onBackToTasks}>
          Back to Tasks
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busyAction}
          onClick={onSaveConfig}
        >
          Save Configuration
        </button>
      </div>
    </div>
  );
}
