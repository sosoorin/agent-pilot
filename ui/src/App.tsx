import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod/v4";
import {
  getPollIntervalMs,
  resolveSelectedTaskId,
  shouldRefreshTaskDetail,
} from "./polling";

type TaskStatus = "running" | "completed" | "failed" | "stopped";
type FilterKind = "all" | TaskStatus;
type TabKind = "timeline" | "diff" | "brief" | "review";
type ViewMode = "tasks" | "settings";
type ModelTier = "small" | "large" | "research";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface TierModelConfig {
  model?: string;
  thinking?: ThinkingLevel;
}

interface PiPilotConfig {
  defaultTier: ModelTier;
  tiers: {
    small: TierModelConfig;
    large: TierModelConfig;
    research: TierModelConfig;
  };
  review: {
    pmqa: TierModelConfig;
    security: TierModelConfig;
  };
  defaults: {
    worktree: boolean;
    isolateContext: boolean;
    maxReviewRounds: number;
  };
}

interface PiModelOption {
  provider: string;
  model: string;
  fullId: string;
  thinking?: string;
}

interface TaskSummary {
  taskId: string;
  title: string;
  status: TaskStatus;
  model: string;
  modelTier?: ModelTier;
  modelSource?: string;
  thinking?: ThinkingLevel;
  taskKind: string;
  cwd: string;
  workdir: string;
  worktree: boolean;
  worktreePath?: string;
  branch?: string;
  baseCommit?: string;
  createdAt: string;
  updatedAt: string;
  runCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  stopReason?: string;
  usage?: {
    input: number;
    output: number;
    totalTokens: number;
    costTotal: number;
  } | null;
  finalResponsePreview?: string;
  lastError?: string;
  overlapWarnings?: string[];
  cleanedUpAt?: string;
  reviewCount: number;
  maxReviewRounds: number;
  lastReview?: {
    round: number;
    role: string;
    verdict: string;
    findingsCount: number;
  } | null;
}

interface TimelineEntry {
  seq: number;
  timestamp: string;
  kind: string;
  toolCallId?: string;
  toolName?: string;
  argsSummary?: string;
  durationMs?: number;
  isError?: boolean;
  resultPreview?: string;
  message?: string;
  stopReason?: string;
}

interface ChangedFile {
  path: string;
  absolutePath?: string;
  added: number;
  deleted: number;
  binary: boolean;
  status: string;
  forbidden: boolean;
}

interface ReviewRound {
  round: number;
  role: string;
  verdict: string;
  reviewedCommit?: string;
  recordedAt: string;
  summary: string;
  findings: Array<{
    id: string;
    severity: string;
    location: string;
    description: string;
    mechanical?: string;
  }>;
  nonBlocking: Array<{
    id: string;
    severity: string;
    location: string;
    description: string;
  }>;
}

interface TaskDetailPayload {
  task: TaskSummary & {
    runs: Array<{
      runNumber: number;
      kind: string;
      status: TaskStatus;
      model: string;
      stopReason?: string;
      failureReason?: string;
      finalResponse?: string;
      toolCallCount: number;
      toolErrorCount: number;
      usage: {
        input: number;
        output: number;
        totalTokens: number;
        costTotal: number;
      };
    }>;
    reviews: ReviewRound[];
  };
  events: TimelineEntry[];
  brief: string;
  stderrTail: string;
  diff: {
    isGitRepo: boolean;
    baseCommit?: string;
    headCommit?: string;
    files: ChangedFile[];
    forbiddenViolations: string[];
    reviewWhitelist: {
      required: boolean;
      reasons: string[];
      codeFiles: number;
      codeLines: number;
    };
    patch?: string;
    patchTruncated?: boolean;
  };
}

const TogglePaneResponseSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

function statusBadgeClass(status: TaskStatus): string {
  switch (status) {
    case "running":
      return "badge badge-running";
    case "completed":
      return "badge badge-completed";
    case "failed":
      return "badge badge-failed";
    case "stopped":
      return "badge badge-stopped";
  }
}

function shortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function AppView() {
  const appRef = useRef<App | null>(null);
  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("tasks");
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [tab, setTab] = useState<TabKind>("timeline");
  const [resumeText, setResumeText] = useState("");
  const [resumeTier, setResumeTier] = useState<"" | ModelTier>("");
  const [busyAction, setBusyAction] = useState(false);
  const [banner, setBanner] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [configDraft, setConfigDraft] = useState<PiPilotConfig | null>(null);
  const [globalConfigPath, setGlobalConfigPath] = useState<string>("");
  const [availableModels, setAvailableModels] = useState<PiModelOption[]>([]);

  const selectedIdRef = useRef<string | undefined>(undefined);
  selectedIdRef.current = selectedId;
  const tasksRef = useRef<TaskSummary[]>([]);
  const detailRef = useRef<TaskDetailPayload | null>(null);
  detailRef.current = detail;
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;
  const refreshInFlightRef = useRef(false);
  const pollErrorActiveRef = useRef(false);

  const showBanner = useCallback(
    (next: { kind: "error" | "info"; text: string } | null, background = false) => {
      pollErrorActiveRef.current = next !== null && background;
      setBanner(next);
    },
    [],
  );

  const loadDetail = useCallback(
    async (taskId: string, options?: { background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const background = Boolean(options?.background);
      try {
        const res = await app.callServerTool({
          name: "app_get_task_detail",
          arguments: { taskId, includePatch: true },
        });
        if (selectedIdRef.current !== taskId) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ?? "Failed to load task detail";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        if (res.structuredContent) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          setDetail(res.structuredContent as unknown as TaskDetailPayload);
        }
      } catch (err) {
        if (selectedIdRef.current !== taskId) {
          return;
        }
        showBanner(
          {
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          },
          background,
        );
      }
    },
    [showBanner],
  );

  const refreshList = useCallback(
    async (options?: { forceDetail?: boolean; background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const forceDetail = options?.forceDetail ?? true;
      const background = Boolean(options?.background);
      if (background && refreshInFlightRef.current) return;

      refreshInFlightRef.current = true;
      try {
        const res = await app.callServerTool({
          name: "app_list_tasks",
          arguments: {},
        });
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ?? "Failed to load tasks";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        if (res.structuredContent && Array.isArray(res.structuredContent.tasks)) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          const prevTasks = tasksRef.current;
          const next = res.structuredContent.tasks as TaskSummary[];
          tasksRef.current = next;
          setTasks(next);

          const cur = selectedIdRef.current;
          const nextSelectedId = resolveSelectedTaskId(cur, next);
          if (nextSelectedId !== cur) {
            setSelectedId(nextSelectedId);
            if (!nextSelectedId) {
              setDetail(null);
            }
          } else if (nextSelectedId) {
            const prevTask = prevTasks.find((t) => t.taskId === nextSelectedId);
            const nextTask = next.find((t) => t.taskId === nextSelectedId);
            if (
              shouldRefreshTaskDetail({
                forceDetail,
                inTasksView: viewModeRef.current === "tasks",
                selectedId: nextSelectedId,
                prevTask,
                nextTask,
                loadedDetailTaskId: detailRef.current?.task.taskId,
              })
            ) {
              await loadDetail(nextSelectedId, { background });
            }
          }
        }
      } catch (err) {
        showBanner(
          {
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          },
          background,
        );
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [loadDetail, showBanner],
  );

  useEffect(() => {
    const app = new App({ name: "Pi Pilot", version: "0.1.0" }, {});
    appRef.current = app;

    app.ontoolinput = (params) => {
      const argId = (params.arguments as { selectedTaskId?: string } | undefined)?.selectedTaskId;
      if (argId) setSelectedId(argId);
    };

    app.ontoolresult = (result) => {
      const sc = result.structuredContent as
        | { tasks?: TaskSummary[]; selectedTaskId?: string }
        | undefined;
      if (sc?.tasks) {
        tasksRef.current = sc.tasks;
        setTasks(sc.tasks);
        const targetId =
          sc.selectedTaskId ?? resolveSelectedTaskId(selectedIdRef.current, sc.tasks);
        if (targetId !== selectedIdRef.current) {
          setSelectedId(targetId);
          if (!targetId) setDetail(null);
        }
      }
    };

    app.ontoolcancelled = () => {
      showBanner({ kind: "info", text: "Console refresh cancelled." });
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void (async () => {
      try {
        await app.connect();
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        setCanMessage(Boolean(app.getHostCapabilities()?.message));
        await refreshList();
      } catch (err) {
        showBanner({
          kind: "error",
          text: `Failed to connect to host: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();

    return () => {
      appRef.current = null;
    };
  }, [refreshList, showBanner]);

  useEffect(() => {
    if (!connected || !selectedId) return;
    void loadDetail(selectedId);
  }, [connected, selectedId, loadDetail]);

  const anyRunning = useMemo(() => tasks.some((t) => t.status === "running"), [tasks]);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void tick();
      }, getPollIntervalMs(anyRunning));
    };

    const tick = async () => {
      if (cancelled) return;
      if (!document.hidden) {
        await refreshList({ forceDetail: false, background: true });
      }
      scheduleNext();
    };

    const handleVisibilityOrFocus = () => {
      if (cancelled || document.hidden) return;
      void refreshList({ forceDetail: false, background: true });
    };

    scheduleNext();
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
    };
  }, [connected, anyRunning, refreshList]);

  const filteredTasks = useMemo(() => {
    if (filter === "all") return tasks;
    return tasks.filter((t) => t.status === filter);
  }, [tasks, filter]);

  const selectedSummary = useMemo(
    () => tasks.find((t) => t.taskId === selectedId),
    [tasks, selectedId],
  );

  const handleStop = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_stop_task",
        arguments: { taskId: selectedId },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Stop failed",
        });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const loadConfig = useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    try {
      const res = await app.callServerTool({
        name: "app_get_config",
        arguments: {},
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Failed to load config",
        });
        return;
      }
      const sc = res.structuredContent as
        | { config?: PiPilotConfig; globalPath?: string; availableModels?: PiModelOption[] }
        | undefined;
      if (sc?.config) setConfigDraft(sc.config);
      if (sc?.globalPath) setGlobalConfigPath(sc.globalPath);
      if (Array.isArray(sc?.availableModels)) setAvailableModels(sc.availableModels);
    } catch (err) {
      showBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }, [showBanner]);

  const handleReturnToTasks = () => {
    setViewMode("tasks");
    void refreshList({ forceDetail: true });
  };

  const handleOpenSettings = async () => {
    if (viewMode === "settings") {
      handleReturnToTasks();
      return;
    }
    setViewMode("settings");
    await loadConfig();
  };

  const handleSaveConfig = async () => {
    if (!appRef.current || !configDraft) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const toPatch = (entry: TierModelConfig) => ({
        model: entry.model ?? "",
        thinking: entry.thinking ?? "",
      });
      const res = await appRef.current.callServerTool({
        name: "app_save_config",
        arguments: {
          defaultTier: configDraft.defaultTier,
          tiers: {
            small: toPatch(configDraft.tiers.small),
            large: toPatch(configDraft.tiers.large),
            research: toPatch(configDraft.tiers.research),
          },
          review: {
            pmqa: toPatch(configDraft.review.pmqa),
            security: toPatch(configDraft.review.security),
          },
          defaults: configDraft.defaults,
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Failed to save configuration",
        });
      } else {
        const sc = res.structuredContent as { config?: PiPilotConfig } | undefined;
        if (sc?.config) setConfigDraft(sc.config);
        showBanner({ kind: "info", text: "Model configuration saved." });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleResume = async () => {
    if (!appRef.current || !selectedId || !resumeText.trim()) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_resume_task",
        arguments: {
          taskId: selectedId,
          message: resumeText.trim(),
          ...(resumeTier ? { tier: resumeTier } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Resume failed",
        });
      } else {
        setResumeText("");
        setResumeTier("");
        showBanner({ kind: "info", text: "Follow-up dispatched to worker." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleCleanup = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_cleanup_task",
        arguments: { taskId: selectedId, deleteBranch: false, force: false },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Cleanup failed",
        });
      } else {
        showBanner({ kind: "info", text: "Worktree cleaned up." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleOpenFile = async (absPath?: string) => {
    if (!appRef.current || !absPath) return;
    try {
      const res = await appRef.current.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: {
            tabType: "fileView",
            uri: `file://${absPath}`,
          },
        } as unknown as Parameters<App["request"]>[0],
        TogglePaneResponseSchema,
      );
      if (res?.isError) {
        showBanner({
          kind: "info",
          text: `Cannot open file view on this surface: ${absPath}`,
        });
      }
    } catch {
      showBanner({
        kind: "info",
        text: `File view unavailable here. Path: ${absPath}`,
      });
    }
  };

  const handleSendToChat = async () => {
    if (!appRef.current || !selectedSummary || !canMessage) return;
    const filesCount = detail?.diff.files.length ?? 0;
    const msg = [
      `Pi Pilot task \`${selectedSummary.taskId}\` (${selectedSummary.title}) is **${selectedSummary.status}**.`,
      `Model: \`${selectedSummary.model}\`, changed files: ${filesCount}.`,
      selectedSummary.status === "completed"
        ? "Please run self-check (`pi_diff` + verification command) and proceed with independent review if triggered."
        : `Last error: ${selectedSummary.lastError ?? "None"}. Please inspect via \`pi_status\`.`,
    ].join(" ");
    await appRef.current.sendMessage({
      role: "user",
      content: [{ type: "text", text: msg }],
    });
  };

  const lastRun = detail?.task.runs[detail.task.runs.length - 1];

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">π</span>
            <span>Pi Pilot</span>
            {anyRunning && (
              <span className="badge badge-running">
                <span className="dot pulse" />
                Live
              </span>
            )}
          </div>
          <nav className="primary-nav" aria-label="Primary view">
            <button
              type="button"
              className={`primary-tab ${viewMode === "tasks" ? "active" : ""}`}
              onClick={() => {
                if (viewMode !== "tasks") {
                  handleReturnToTasks();
                }
              }}
            >
              Tasks ({tasks.length})
            </button>
            <button
              type="button"
              className={`primary-tab ${viewMode === "settings" ? "active" : ""}`}
              onClick={() => {
                if (viewMode !== "settings") {
                  void handleOpenSettings();
                }
              }}
            >
              Config
            </button>
          </nav>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => void (viewMode === "settings" ? loadConfig() : refreshList())}
        >
          Refresh
        </button>
      </header>

      {banner && (
        <div className={`banner ${banner.kind}`}>
          <span>{banner.text}</span>
          <button type="button" className="btn" onClick={() => showBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {viewMode === "settings" ? (
        <div className="settings-pane">
          {!configDraft ? (
            <div className="empty-state">Loading configuration...</div>
          ) : (
            <>
              <section className="settings-section">
                <h3>Default Worker Tier</h3>
                <p className="settings-desc">
                  Selected automatically when `pi_dispatch` omits `tier` and `model` (`read_only` tasks default to `research`).
                  Per-project `.pi-pilot.json` files override these global values.
                </p>
                <div className="tier-row">
                  <label className="field-label" htmlFor="default-tier-select">
                    Default Tier
                  </label>
                  <select
                    id="default-tier-select"
                    className="select-input"
                    value={configDraft.defaultTier}
                    onChange={(e) =>
                      setConfigDraft({
                        ...configDraft,
                        defaultTier: e.target.value as ModelTier,
                      })
                    }
                  >
                    <option value="small">small — Fast / Routine</option>
                    <option value="large">large — Complex / Escalated</option>
                    <option value="research">research — Read-Only Exploration</option>
                  </select>
                  <span className="field-sub">Global default</span>
                </div>
              </section>

              <section className="settings-section">
                <h3>Worker Model Tiers</h3>
                <p className="settings-desc">
                  Map each orchestrator tier to a local `pi` model and optional thinking level.
                </p>
                {(
                  [
                    { key: "small", label: "Small / Fast", sub: "Routine edits & small tasks" },
                    { key: "large", label: "Large / Strong", sub: "Complex work & rework escalation" },
                    { key: "research", label: "Research", sub: "Read-only codebase exploration" },
                  ] as const
                ).map(({ key, label, sub }) => {
                  const cur = configDraft.tiers[key];
                  const customModel =
                    cur.model && !availableModels.some((m) => m.fullId === cur.model)
                      ? cur.model
                      : null;
                  return (
                    <div key={key} className="tier-row">
                      <span className="field-label">
                        {label}
                        <span className="field-sub">{sub}</span>
                      </span>
                      <select
                        className="select-input"
                        value={cur.model ?? ""}
                        onChange={(e) =>
                          setConfigDraft({
                            ...configDraft,
                            tiers: {
                              ...configDraft.tiers,
                              [key]: { ...cur, model: e.target.value || undefined },
                            },
                          })
                        }
                      >
                        <option value="">Auto (first available pi model)</option>
                        {customModel && (
                          <option value={customModel}>{customModel} (saved)</option>
                        )}
                        {availableModels.map((m) => (
                          <option key={m.fullId} value={m.fullId}>
                            {m.fullId}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select-input"
                        value={cur.thinking ?? ""}
                        onChange={(e) =>
                          setConfigDraft({
                            ...configDraft,
                            tiers: {
                              ...configDraft.tiers,
                              [key]: {
                                ...cur,
                                thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
                              },
                            },
                          })
                        }
                      >
                        <option value="">Thinking: Default</option>
                        {(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as ThinkingLevel[]).map(
                          (lvl) => (
                            <option key={lvl} value={lvl}>
                              thinking: {lvl}
                            </option>
                          ),
                        )}
                      </select>
                    </div>
                  );
                })}
              </section>

              <section className="settings-section">
                <h3>Review Stage Models (Advisory)</h3>
                <p className="settings-desc">
                  Preferred models recorded for PMQA and Security review stages.
                </p>
                {(
                  [
                    { key: "pmqa", label: "PMQA Review", sub: "Contract & QA verification" },
                    { key: "security", label: "Security Review", sub: "Trust-boundary audit" },
                  ] as const
                ).map(({ key, label, sub }) => {
                  const cur = configDraft.review[key];
                  const customModel =
                    cur.model && !availableModels.some((m) => m.fullId === cur.model)
                      ? cur.model
                      : null;
                  return (
                    <div key={key} className="tier-row">
                      <span className="field-label">
                        {label}
                        <span className="field-sub">{sub}</span>
                      </span>
                      <select
                        className="select-input"
                        value={cur.model ?? ""}
                        onChange={(e) =>
                          setConfigDraft({
                            ...configDraft,
                            review: {
                              ...configDraft.review,
                              [key]: { ...cur, model: e.target.value || undefined },
                            },
                          })
                        }
                      >
                        <option value="">Default (host reviewer)</option>
                        {customModel && (
                          <option value={customModel}>{customModel} (saved)</option>
                        )}
                        {availableModels.map((m) => (
                          <option key={m.fullId} value={m.fullId}>
                            {m.fullId}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select-input"
                        value={cur.thinking ?? ""}
                        onChange={(e) =>
                          setConfigDraft({
                            ...configDraft,
                            review: {
                              ...configDraft.review,
                              [key]: {
                                ...cur,
                                thinking: (e.target.value || undefined) as ThinkingLevel | undefined,
                              },
                            },
                          })
                        }
                      >
                        <option value="">Thinking: Default</option>
                        {(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as ThinkingLevel[]).map(
                          (lvl) => (
                            <option key={lvl} value={lvl}>
                              thinking: {lvl}
                            </option>
                          ),
                        )}
                      </select>
                    </div>
                  );
                })}
              </section>

              <section className="settings-section">
                <h3>Execution Defaults</h3>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={configDraft.defaults.worktree}
                    onChange={(e) =>
                      setConfigDraft({
                        ...configDraft,
                        defaults: { ...configDraft.defaults, worktree: e.target.checked },
                      })
                    }
                  />
                  <span>Default to Git worktree isolation for new dispatches</span>
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={configDraft.defaults.isolateContext}
                    onChange={(e) =>
                      setConfigDraft({
                        ...configDraft,
                        defaults: { ...configDraft.defaults, isolateContext: e.target.checked },
                      })
                    }
                  />
                  <span>Isolate worker context by default (--no-extensions --no-mcp --no-context-files)</span>
                </label>
                <div className="tier-row">
                  <label className="field-label" htmlFor="max-rounds-input">
                    Max Review Rounds
                    <span className="field-sub">Circuit breaker (1–5)</span>
                  </label>
                  <input
                    id="max-rounds-input"
                    type="number"
                    min={1}
                    max={5}
                    className="number-input"
                    value={configDraft.defaults.maxReviewRounds}
                    onChange={(e) => {
                      const val = Math.min(5, Math.max(1, Number(e.target.value) || 3));
                      setConfigDraft({
                        ...configDraft,
                        defaults: { ...configDraft.defaults, maxReviewRounds: val },
                      });
                    }}
                  />
                  <span className="field-sub">1–5 failed rounds</span>
                </div>
                <div className="config-path-row">
                  <span className="config-path-label">Global config file (saved on click):</span>
                  <code className="mono config-path-value">{globalConfigPath}</code>
                </div>
              </section>

              <div className="settings-actions">
                <button type="button" className="btn" onClick={handleReturnToTasks}>
                  Back to Tasks
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyAction}
                  onClick={() => void handleSaveConfig()}
                >
                  Save Configuration
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="filter-bar">
            <span className="filter-label">Status:</span>
            <div className="filters">
              {(
                [
                  { kind: "all", label: `All (${tasks.length})` },
                  { kind: "running", label: "Running" },
                  { kind: "completed", label: "Completed" },
                  { kind: "failed", label: "Failed" },
                  { kind: "stopped", label: "Stopped" },
                ] as const
              ).map(({ kind, label }) => (
                <button
                  key={kind}
                  type="button"
                  className={`pill-btn ${filter === kind ? "active" : ""}`}
                  onClick={() => setFilter(kind)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="workspace">
        <aside className="task-list">
          {filteredTasks.length === 0 ? (
            <div className="empty-state">
              No Pi Pilot tasks yet. Ask Antigravity to dispatch a task to `pi`.
            </div>
          ) : (
            filteredTasks.map((t) => (
              <button
                key={t.taskId}
                type="button"
                className={`task-card ${t.taskId === selectedId ? "selected" : ""}`}
                onClick={() => setSelectedId(t.taskId)}
              >
                <div className="task-card-head">
                  <span className="task-title">{t.title}</span>
                  <span className={statusBadgeClass(t.status)}>
                    <span className={`dot ${t.status === "running" ? "pulse" : ""}`} />
                    {t.status}
                  </span>
                </div>
                <div className="task-meta">
                  {t.modelTier && <span className="badge badge-neutral">{t.modelTier}</span>}
                  <span className="mono">{t.model.split("/").pop()}</span>
                  {t.worktree && <span className="badge badge-neutral">worktree</span>}
                  <span>R{t.runCount}</span>
                  <span>{t.toolCallCount} tools</span>
                  {t.lastReview && (
                    <span
                      className={
                        t.lastReview.verdict === "PASS" ? "badge badge-completed" : "badge badge-failed"
                      }
                    >
                      {t.lastReview.role} {t.lastReview.verdict}
                    </span>
                  )}
                </div>
              </button>
            ))
          )}
        </aside>

        <main className="detail-pane">
          {!detail ? (
            <div className="empty-state">
              {selectedId ? "Loading task details..." : "Select a task to inspect its timeline, diff, and reviews."}
            </div>
          ) : (
            <>
              <section className="detail-header">
                <div className="detail-title-row">
                  <h2 className="detail-title">{detail.task.title}</h2>
                  <div className="actions-row">
                    {detail.task.status === "running" && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={busyAction}
                        onClick={() => void handleStop()}
                      >
                        Stop Worker
                      </button>
                    )}
                    {detail.task.worktree &&
                      !detail.task.cleanedUpAt &&
                      detail.task.status !== "running" && (
                        <button
                          type="button"
                          className="btn"
                          disabled={busyAction}
                          onClick={() => void handleCleanup()}
                        >
                          Cleanup Worktree
                        </button>
                      )}
                    {canMessage && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleSendToChat()}
                      >
                        Send to Chat
                      </button>
                    )}
                  </div>
                </div>

                <div className="kv-grid">
                  <span>
                    ID: <code className="mono">{detail.task.taskId}</code>
                  </span>
                  <span>
                    Model: <code className="mono">{detail.task.model}</code>
                    {detail.task.modelTier ? ` (${detail.task.modelTier})` : ""}
                    {detail.task.modelSource ? ` · ${detail.task.modelSource}` : ""}
                  </span>
                  {detail.task.baseCommit && (
                    <span>
                      Base: <code className="mono">{detail.task.baseCommit.slice(0, 8)}</code>
                    </span>
                  )}
                  {detail.task.branch && (
                    <span>
                      Branch: <code className="mono">{detail.task.branch}</code>
                    </span>
                  )}
                  <span>
                    Dir: <code className="mono">{detail.task.worktreePath ?? detail.task.cwd}</code>
                  </span>
                  {lastRun && (
                    <span>
                      Tokens: <strong>{lastRun.usage.totalTokens.toLocaleString()}</strong>
                      {lastRun.usage.costTotal > 0 ? ` ($${lastRun.usage.costTotal.toFixed(4)})` : ""}
                    </span>
                  )}
                </div>

                {detail.task.lastError && (
                  <div className="banner error" style={{ borderRadius: 6, border: "1px solid" }}>
                    <span>{detail.task.lastError}</span>
                  </div>
                )}
              </section>

              <nav className="tabs">
                <button
                  type="button"
                  className={`tab-btn ${tab === "timeline" ? "active" : ""}`}
                  onClick={() => setTab("timeline")}
                >
                  Timeline ({detail.events.length})
                </button>
                <button
                  type="button"
                  className={`tab-btn ${tab === "diff" ? "active" : ""}`}
                  onClick={() => setTab("diff")}
                >
                  Diff ({detail.diff.files.length})
                </button>
                <button
                  type="button"
                  className={`tab-btn ${tab === "brief" ? "active" : ""}`}
                  onClick={() => setTab("brief")}
                >
                  Brief
                </button>
                <button
                  type="button"
                  className={`tab-btn ${tab === "review" ? "active" : ""}`}
                  onClick={() => setTab("review")}
                >
                  Review ({detail.task.reviews.length}/{detail.task.maxReviewRounds})
                </button>
              </nav>

              <div className="tab-body">
                {tab === "timeline" && (
                  <div>
                    {lastRun?.finalResponse && (
                      <div className="review-card">
                        <strong>Latest Worker Output</strong>
                        <pre className="code-block">{lastRun.finalResponse}</pre>
                      </div>
                    )}
                    {detail.events.length === 0 ? (
                      <div className="empty-state">No events recorded yet.</div>
                    ) : (
                      detail.events.map((ev) => (
                        <div
                          key={`${ev.seq}-${ev.timestamp}`}
                          className={`timeline-item ${ev.isError ? "error" : ""}`}
                        >
                          <div className="timeline-head">
                            <span className="mono">{shortTime(ev.timestamp)}</span>
                            <span className="badge badge-neutral">{ev.kind}</span>
                            {ev.toolName && <strong className="mono">{ev.toolName}</strong>}
                            {ev.durationMs !== undefined && <span>{ev.durationMs}ms</span>}
                          </div>
                          {(ev.argsSummary || ev.message || ev.resultPreview) && (
                            <div className="timeline-body mono">
                              {ev.argsSummary ?? ev.message ?? ev.resultPreview}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                    {detail.stderrTail && (
                      <details style={{ marginTop: 12 }}>
                        <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                          Stderr Tail
                        </summary>
                        <pre className="code-block">{detail.stderrTail}</pre>
                      </details>
                    )}
                  </div>
                )}

                {tab === "diff" && (
                  <div>
                    {detail.diff.forbiddenViolations.length > 0 && (
                      <div className="banner error" style={{ borderRadius: 6, marginBottom: 10 }}>
                        Forbidden files modified: {detail.diff.forbiddenViolations.join(", ")}
                      </div>
                    )}
                    <div className="review-card">
                      <strong>Review Whitelist:</strong>{" "}
                      {detail.diff.reviewWhitelist.required ? "Triggered" : "Not triggered"} (
                      {detail.diff.reviewWhitelist.codeFiles} code files,{" "}
                      {detail.diff.reviewWhitelist.codeLines} lines)
                      {detail.diff.reviewWhitelist.reasons.length > 0 && (
                        <div style={{ marginTop: 4, fontSize: 12 }}>
                          Reasons: {detail.diff.reviewWhitelist.reasons.join("; ")}
                        </div>
                      )}
                    </div>

                    {detail.diff.files.length === 0 ? (
                      <div className="empty-state">No changes relative to frozen baseCommit.</div>
                    ) : (
                      detail.diff.files.map((f) => (
                        <div key={f.path} className="file-row">
                          <button
                            type="button"
                            className="file-link"
                            onClick={() => void handleOpenFile(f.absolutePath)}
                            title="Open file in side pane"
                          >
                            {f.path}
                          </button>
                          <div className="actions-row">
                            {f.forbidden && <span className="badge badge-failed">forbidden</span>}
                            <span className="badge badge-neutral">{f.status}</span>
                            {!f.binary && (
                              <span className="mono" style={{ fontSize: 11.5 }}>
                                <span className="stat-add">+{f.added}</span>{" "}
                                <span className="stat-del">-{f.deleted}</span>
                              </span>
                            )}
                          </div>
                        </div>
                      ))
                    )}

                    {detail.diff.patch && (
                      <details style={{ marginTop: 10 }}>
                        <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                          Unified Patch {detail.diff.patchTruncated ? "(truncated)" : ""}
                        </summary>
                        <pre className="code-block">{detail.diff.patch}</pre>
                      </details>
                    )}
                  </div>
                )}

                {tab === "brief" && (
                  <pre className="code-block">{detail.brief || "No brief found."}</pre>
                )}

                {tab === "review" && (
                  <div>
                    {detail.task.reviews.length === 0 ? (
                      <div className="empty-state">
                        No independent review rounds recorded yet.
                      </div>
                    ) : (
                      detail.task.reviews.map((r) => (
                        <div key={`${r.round}-${r.role}`} className="review-card">
                          <div className="task-card-head">
                            <strong>
                              Round {r.round} · {r.role}
                            </strong>
                            <span
                              className={
                                r.verdict === "PASS" ? "badge badge-completed" : "badge badge-failed"
                              }
                            >
                              {r.verdict}
                            </span>
                          </div>
                          <div style={{ marginTop: 4 }}>{r.summary}</div>
                          {r.findings.length > 0 && (
                            <ul style={{ margin: "8px 0 0 18px", padding: 0 }}>
                              {r.findings.map((f) => (
                                <li key={f.id}>
                                  <code>[{f.id}]</code> <strong>{f.severity}</strong>{" "}
                                  <code>{f.location}</code> — {f.description}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="resume-bar">
                <select
                  className="select-input"
                  value={resumeTier}
                  disabled={detail.task.status === "running" || busyAction}
                  onChange={(e) => setResumeTier(e.target.value as "" | ModelTier)}
                  title="Optional tier override for this resume round"
                >
                  <option value="">Keep model</option>
                  <option value="small">Tier: small</option>
                  <option value="large">Tier: large</option>
                  <option value="research">Tier: research</option>
                </select>
                <input
                  type="text"
                  className="resume-input"
                  placeholder={
                    detail.task.status === "running"
                      ? "Worker is currently running..."
                      : "Send follow-up or rework instructions via pi --session..."
                  }
                  value={resumeText}
                  disabled={detail.task.status === "running" || busyAction}
                  onChange={(e) => setResumeText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleResume();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    detail.task.status === "running" || busyAction || !resumeText.trim()
                  }
                  onClick={() => void handleResume()}
                >
                  Resume
                </button>
              </div>
            </>
          )}
        </main>
      </div>
        </>
      )}
    </div>
  );
}
