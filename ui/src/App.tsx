import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod/v4";
import { BriefTab } from "./components/BriefTab";
import { CompareView } from "./components/CompareView";
import { DiffTab } from "./components/DiffTab";
import { FilterBar } from "./components/FilterBar";
import { PlanTab } from "./components/PlanTab";
import { ResumeBar } from "./components/ResumeBar";
import { ReviewTab } from "./components/ReviewTab";
import { SettingsView } from "./components/SettingsView";
import { TaskDetailHeader } from "./components/TaskDetailHeader";
import { TaskList } from "./components/TaskList";
import { TimelineTab } from "./components/TimelineTab";
import { TopBar } from "./components/TopBar";
import {
  buildCompareGraftChatMessage,
  countActiveCompares,
  hasActiveCompareWork,
  resolveSelectedCompareId,
  sortComparesForList,
} from "./compare-helpers";
import {
  buildSendToChatMessage,
  getPollIntervalMs,
  resolveSelectedProjectId,
  resolveSelectedTaskId,
  shouldRefreshTaskDetail,
} from "./polling";
import {
  aggregateTaskUsage,
  collectEnginesUsed,
  filterEventsByRun,
  filterTasksByView,
  isTaskArchived,
  shouldExpandDoneSection,
  splitTasksByLifecycle,
} from "./task-list";
import type {
  AgentPilotConfig,
  AgyCompareResumePayload,
  BannerState,
  CompareEntry,
  EngineInfo,
  FilterKind,
  MergeStrategy,
  ModelTier,
  PlanStageConfig,
  ProjectSummary,
  ReviewPolicy,
  ReviewRole,
  ReviewStageConfig,
  StageSlot,
  StageValue,
  TabKind,
  TaskDetailPayload,
  TaskSummary,
  ViewMode,
} from "./types";
import {
  effectiveMaxRounds,
  effectiveReviewPolicy,
  resolveRoleMaxRounds,
  withStage,
} from "./utils/config";

const TogglePaneResponseSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

export function AppView() {
  const appRef = useRef<App | null>(null);
  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("tasks");
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [filter, setFilter] = useState<FilterKind>("active");
  const [searchQuery, setSearchQuery] = useState("");
  const [mobilePane, setMobilePane] = useState<"list" | "detail">("list");
  const [deleteConfirmTaskId, setDeleteConfirmTaskId] = useState<string | null>(null);
  const [doneExpandedOverride, setDoneExpandedOverride] = useState<boolean | null>(null);
  const [tab, setTab] = useState<TabKind>("timeline");
  const [reviewRoleTab, setReviewRoleTab] = useState<ReviewRole>("PMQA");
  const [selectedRunNumber, setSelectedRunNumber] = useState<number | null>(null);
  const [selectedPlanVersion, setSelectedPlanVersion] = useState<number | null>(null);
  const [planApprovalNote, setPlanApprovalNote] = useState("");
  const [planOverrideBreaker, setPlanOverrideBreaker] = useState(false);
  const [resumeText, setResumeText] = useState("");
  const [resumeTier, setResumeTier] = useState<"" | ModelTier>("");
  const [commitMessage, setCommitMessage] = useState("");
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>("merge");
  const [mergeCommitMessage, setMergeCommitMessage] = useState("");
  const [mergeCleanup, setMergeCleanup] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [configDraft, setConfigDraft] = useState<AgentPilotConfig | null>(null);
  const [globalConfigPath, setGlobalConfigPath] = useState<string>("");
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [compares, setCompares] = useState<CompareEntry[]>([]);
  const [selectedCompareId, setSelectedCompareId] = useState<string | undefined>(undefined);
  const [compareDetail, setCompareDetail] = useState<CompareEntry | null>(null);
  const [compareMobilePane, setCompareMobilePane] = useState<"list" | "detail">("list");
  const [agyResumeByCompare, setAgyResumeByCompare] = useState<
    Record<string, AgyCompareResumePayload>
  >({});

  const selectedIdRef = useRef<string | undefined>(undefined);
  selectedIdRef.current = selectedId;
  const selectedCompareIdRef = useRef<string | undefined>(undefined);
  selectedCompareIdRef.current = selectedCompareId;
  const selectedProjectIdRef = useRef<string>("all");
  selectedProjectIdRef.current = selectedProjectId;
  const tasksRef = useRef<TaskSummary[]>([]);
  const comparesRef = useRef<CompareEntry[]>([]);
  const detailRef = useRef<TaskDetailPayload | null>(null);
  detailRef.current = detail;
  const compareDetailRef = useRef<CompareEntry | null>(null);
  compareDetailRef.current = compareDetail;
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;
  const refreshInFlightRef = useRef(false);
  const compareRefreshInFlightRef = useRef(false);
  const listRequestSeqRef = useRef(0);
  const compareRequestSeqRef = useRef(0);
  const pollErrorActiveRef = useRef(false);
  const manualTabByTaskRef = useRef<Set<string>>(new Set());
  const lastAutoSwitchedTaskIdRef = useRef<string | undefined>(undefined);

  const selectTabManual = useCallback((nextTab: TabKind) => {
    if (selectedIdRef.current) {
      manualTabByTaskRef.current.add(selectedIdRef.current);
    }
    setTab(nextTab);
  }, []);

  const showBanner = useCallback((next: BannerState | null, background = false) => {
    pollErrorActiveRef.current = next !== null && background;
    setBanner(next);
  }, []);

  const loadDetail = useCallback(
    async (taskId: string, options?: { background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const background = Boolean(options?.background);
      const projectId = tasksRef.current.find((t) => t.taskId === taskId)?.projectId;
      try {
        const res = await app.callServerTool({
          name: "app_get_task_detail",
          arguments: {
            taskId,
            includePatch: true,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (selectedIdRef.current !== taskId) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ??
            "Failed to load task detail";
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

  const loadCompareDetail = useCallback(
    async (compareId: string, options?: { background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const background = Boolean(options?.background);
      const projectId = comparesRef.current.find(
        (c) => c.compare.compareId === compareId,
      )?.compare.projectId;
      try {
        const res = await app.callServerTool({
          name: "app_get_compare_detail",
          arguments: {
            compareId,
            includePatches: true,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (selectedCompareIdRef.current !== compareId) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ??
            "Failed to load compare detail";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        if (res.structuredContent) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          setCompareDetail(res.structuredContent as unknown as CompareEntry);
        }
      } catch (err) {
        if (selectedCompareIdRef.current !== compareId) {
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

  const refreshCompares = useCallback(
    async (options?: { forceDetail?: boolean; background?: boolean; projectId?: string }) => {
      const app = appRef.current;
      if (!app) return;
      const background = Boolean(options?.background);
      if (background && compareRefreshInFlightRef.current) return;

      compareRefreshInFlightRef.current = true;
      const requestedProjectId = options?.projectId ?? selectedProjectIdRef.current;
      const requestSeq = ++compareRequestSeqRef.current;
      const superseded = () =>
        selectedProjectIdRef.current !== requestedProjectId ||
        requestSeq !== compareRequestSeqRef.current;
      try {
        const res = await app.callServerTool({
          name: "app_list_compares",
          arguments: { projectId: requestedProjectId },
        });
        if (superseded()) {
          return;
        }
        if (res.isError) {
          const msg =
            res.content.find((c) => c.type === "text")?.text ??
            "Failed to load comparisons";
          showBanner({ kind: "error", text: msg }, background);
          return;
        }
        const sc = res.structuredContent as { compares?: CompareEntry[] } | undefined;
        if (sc && Array.isArray(sc.compares)) {
          if (pollErrorActiveRef.current) {
            showBanner(null);
          }
          const ordered = sortComparesForList(sc.compares);
          comparesRef.current = ordered;
          setCompares(ordered);
          const curCompareId = selectedCompareIdRef.current;
          const nextCompareId = resolveSelectedCompareId(curCompareId, ordered);
          if (nextCompareId !== curCompareId) {
            selectedCompareIdRef.current = nextCompareId;
            setSelectedCompareId(nextCompareId);
            if (!nextCompareId || nextCompareId !== compareDetailRef.current?.compare.compareId) {
              setCompareDetail(null);
            }
          }
          const shouldLoadDetail =
            Boolean(nextCompareId) &&
            (options?.forceDetail ||
              viewModeRef.current === "compare" ||
              compareDetailRef.current?.compare.compareId !== nextCompareId);
          if (nextCompareId && shouldLoadDetail && viewModeRef.current === "compare") {
            await loadCompareDetail(nextCompareId, { background });
          }
        }
      } catch (err) {
        if (!superseded()) {
          showBanner(
            {
              kind: "error",
              text: err instanceof Error ? err.message : String(err),
            },
            background,
          );
        }
      } finally {
        compareRefreshInFlightRef.current = false;
      }
    },
    [loadCompareDetail, showBanner],
  );

  const refreshList = useCallback(
    async (options?: { forceDetail?: boolean; background?: boolean }) => {
      const app = appRef.current;
      if (!app) return;
      const forceDetail = options?.forceDetail ?? true;
      const background = Boolean(options?.background);
      if (background && refreshInFlightRef.current) return;

      refreshInFlightRef.current = true;
      const requestedProjectId = selectedProjectIdRef.current;
      const requestSeq = ++listRequestSeqRef.current;
      const superseded = () =>
        selectedProjectIdRef.current !== requestedProjectId ||
        requestSeq !== listRequestSeqRef.current;
      try {
        const res = await app.callServerTool({
          name: "app_list_tasks",
          arguments: { projectId: requestedProjectId },
        });
        if (superseded()) {
          return;
        }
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
          const payload = res.structuredContent as {
            tasks: TaskSummary[];
            projects?: ProjectSummary[];
            activeProjectId?: string;
          };
          if (Array.isArray(payload.projects)) {
            setProjects(payload.projects);
            const reconciled = resolveSelectedProjectId(
              selectedProjectIdRef.current,
              payload.projects,
              payload.activeProjectId ?? "all",
            );
            if (reconciled !== selectedProjectIdRef.current) {
              setDoneExpandedOverride(null);
              selectedProjectIdRef.current = reconciled;
              setSelectedProjectId(reconciled);
            }
          }
          const prevTasks = tasksRef.current;
          const next = payload.tasks;
          tasksRef.current = next;
          setTasks(next);

          const cur = selectedIdRef.current;
          const { active, done, archived } = splitTasksByLifecycle(next);
          const nextSelectedId = resolveSelectedTaskId(cur, [
            ...active,
            ...done,
            ...archived,
          ]);
          if (nextSelectedId !== cur) {
            setSelectedId(nextSelectedId);
            if (!nextSelectedId || nextSelectedId !== detailRef.current?.task.taskId) {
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
        if (!superseded()) {
          showBanner(
            {
              kind: "error",
              text: err instanceof Error ? err.message : String(err),
            },
            background,
          );
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [loadDetail, showBanner],
  );

  useEffect(() => {
    const app = new App({ name: "Agent Pilot", version: "0.2.0" }, {});
    appRef.current = app;

    app.ontoolinput = (params) => {
      const argId = (params.arguments as { selectedTaskId?: string } | undefined)
        ?.selectedTaskId;
      if (argId) {
        setSelectedId(argId);
        setMobilePane("detail");
      }
    };

    app.ontoolresult = (result) => {
      const sc = result.structuredContent as
        | {
            tasks?: TaskSummary[];
            projects?: ProjectSummary[];
            selectedProjectId?: string;
            selectedTaskId?: string;
          }
        | undefined;
      listRequestSeqRef.current += 1;
      if (Array.isArray(sc?.projects)) {
        setProjects(sc.projects);
      }
      if (sc?.tasks) {
        tasksRef.current = sc.tasks;
        setTasks(sc.tasks);
        if (sc.selectedProjectId) {
          const projectChanged = sc.selectedProjectId !== selectedProjectIdRef.current;
          if (projectChanged) {
            setDoneExpandedOverride(null);
          }
          selectedProjectIdRef.current = sc.selectedProjectId;
          setSelectedProjectId(sc.selectedProjectId);
          if (projectChanged || viewModeRef.current === "compare") {
            void refreshCompares({
              forceDetail: viewModeRef.current === "compare",
              projectId: sc.selectedProjectId,
            });
          }
        }
        const { active, done, archived } = splitTasksByLifecycle(sc.tasks);
        const targetId =
          sc.selectedTaskId ??
          resolveSelectedTaskId(selectedIdRef.current, [
            ...active,
            ...done,
            ...archived,
          ]);
        if (targetId !== selectedIdRef.current) {
          setSelectedId(targetId);
          if (!targetId || targetId !== detailRef.current?.task.taskId) setDetail(null);
        }
        if (sc.selectedTaskId) {
          setMobilePane("detail");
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
        await Promise.all([refreshList(), refreshCompares({ forceDetail: false })]);
      } catch (err) {
        showBanner({
          kind: "error",
          text: `Failed to connect to host: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    })();

    return () => {
      appRef.current = null;
    };
  }, [refreshCompares, refreshList, showBanner]);

  useEffect(() => {
    if (!connected || !selectedId) return;
    void loadDetail(selectedId);
  }, [connected, selectedId, loadDetail]);

  useEffect(() => {
    if (!connected || viewMode !== "compare" || !selectedCompareId) return;
    void loadCompareDetail(selectedCompareId);
  }, [connected, viewMode, selectedCompareId, loadCompareDetail]);

  useEffect(() => {
    setDeleteConfirmTaskId(null);
    setSelectedRunNumber(null);
    setSelectedPlanVersion(null);
    setPlanApprovalNote("");
    setPlanOverrideBreaker(false);
    if (!selectedId) {
      setMobilePane("list");
    }
  }, [selectedId]);

  useEffect(() => {
    if (!detail) return;
    const taskId = detail.task.taskId;
    if (
      detail.task.status === "planning" &&
      !manualTabByTaskRef.current.has(taskId) &&
      lastAutoSwitchedTaskIdRef.current !== taskId
    ) {
      lastAutoSwitchedTaskIdRef.current = taskId;
      setTab("plan");
    } else if (detail.task.status !== "planning") {
      lastAutoSwitchedTaskIdRef.current = taskId;
      if (!detail.task.plan && !manualTabByTaskRef.current.has(taskId) && tab === "plan") {
        setTab("timeline");
      }
    }
  }, [detail, tab]);

  const anyRunning = useMemo(
    () => tasks.some((t) => t.status === "running") || hasActiveCompareWork(compares),
    [tasks, compares],
  );
  const compareActiveCount = useMemo(() => countActiveCompares(compares), [compares]);
  const statusCounts = useMemo(() => {
    const counts = { planning: 0, running: 0, blocked: 0, failed: 0, stopped: 0 };
    for (const t of tasks) {
      if (isTaskArchived(t) || !(t.status in counts)) continue;
      counts[t.status as keyof typeof counts] += 1;
    }
    return counts;
  }, [tasks]);
  const blockedCount = statusCounts.blocked;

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
        if (viewModeRef.current === "compare") {
          await Promise.all([
            refreshCompares({ forceDetail: true, background: true }),
            refreshList({ forceDetail: false, background: true }),
          ]);
        } else {
          await Promise.all([
            refreshList({ forceDetail: false, background: true }),
            refreshCompares({ forceDetail: false, background: true }),
          ]);
        }
      }
      scheduleNext();
    };

    const handleVisibilityOrFocus = () => {
      if (cancelled || document.hidden) return;
      if (viewModeRef.current === "compare") {
        void refreshCompares({ forceDetail: true, background: true });
        void refreshList({ forceDetail: false, background: true });
      } else {
        void refreshList({ forceDetail: false, background: true });
        void refreshCompares({ forceDetail: false, background: true });
      }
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
  }, [connected, anyRunning, refreshCompares, refreshList]);

  const filteredTasks = useMemo(() => filterTasksByView(tasks, filter), [tasks, filter]);
  const lifecycle = useMemo(() => splitTasksByLifecycle(tasks), [tasks]);
  const selectedInDone = useMemo(
    () =>
      selectedId !== undefined && lifecycle.done.some((t) => t.taskId === selectedId),
    [lifecycle, selectedId],
  );
  const doneExpanded = shouldExpandDoneSection(
    lifecycle.active.length,
    lifecycle.done.length,
    doneExpandedOverride ?? (selectedInDone ? true : null),
  );

  const selectedSummary = useMemo(
    () => tasks.find((t) => t.taskId === selectedId),
    [tasks, selectedId],
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.projectId === selectedProjectId),
    [projects, selectedProjectId],
  );
  const selectedProjectExists = useMemo(
    () =>
      selectedProjectId === "all" ||
      projects.some((p) => p.projectId === selectedProjectId),
    [projects, selectedProjectId],
  );
  const totalProjectTasks = useMemo(
    () => projects.reduce((acc, p) => acc + p.taskCount, 0),
    [projects],
  );

  const handleProjectChange = useCallback(
    async (nextProjectId: string) => {
      selectedProjectIdRef.current = nextProjectId;
      setSelectedProjectId(nextProjectId);
      setDoneExpandedOverride(null);
      setDeleteConfirmTaskId(null);
      setMobilePane("list");
      setCompareMobilePane("list");
      const app = appRef.current;
      if (!app) return;
      void refreshCompares({
        forceDetail: viewModeRef.current === "compare",
        projectId: nextProjectId,
      });
      const requestSeq = ++listRequestSeqRef.current;
      const superseded = () => requestSeq !== listRequestSeqRef.current;
      try {
        const res = await app.callServerTool({
          name: "app_list_tasks",
          arguments: { projectId: nextProjectId },
        });
        if (superseded()) {
          return;
        }
        if (res.isError) {
          showBanner({
            kind: "error",
            text:
              res.content.find((c) => c.type === "text")?.text ??
              "Failed to load project",
          });
          return;
        }
        const sc = res.structuredContent as
          | { tasks?: TaskSummary[]; projects?: ProjectSummary[] }
          | undefined;
        if (Array.isArray(sc?.projects)) {
          setProjects(sc.projects);
        }
        const next = Array.isArray(sc?.tasks) ? sc.tasks : [];
        tasksRef.current = next;
        setTasks(next);
        const { active, done, archived } = splitTasksByLifecycle(next);
        const nextSelectedId = resolveSelectedTaskId(selectedIdRef.current, [
          ...active,
          ...done,
          ...archived,
        ]);
        setSelectedId(nextSelectedId);
        if (!nextSelectedId || nextSelectedId !== detailRef.current?.task.taskId) {
          setDetail(null);
        }
      } catch (err) {
        if (!superseded()) {
          showBanner({
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    [refreshCompares, showBanner],
  );

  const handleStop = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_stop_task",
        arguments: {
          taskId: selectedId,
          ...(selectedSummary?.projectId
            ? { projectId: selectedSummary.projectId }
            : {}),
        },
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

  const handleArchiveTask = useCallback(
    async (taskId: string, archived: boolean, projectId?: string) => {
      const app = appRef.current;
      if (!app) return;
      setBusyAction(true);
      showBanner(null);
      try {
        const res = await app.callServerTool({
          name: "app_archive_task",
          arguments: {
            taskId,
            archived,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (res.isError) {
          showBanner({
            kind: "error",
            text:
              res.content.find((c) => c.type === "text")?.text ??
              (archived ? "Archive failed" : "Unarchive failed"),
          });
        } else {
          showBanner({
            kind: "info",
            text: archived
              ? "Task archived. It stays hidden but keeps its audit history."
              : "Task unarchived.",
          });
        }
        setDeleteConfirmTaskId(null);
        await refreshList();
      } finally {
        setBusyAction(false);
      }
    },
    [refreshList, showBanner],
  );

  const handleArchiveCompleted = useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await app.callServerTool({
        name: "app_archive_completed",
        arguments: { projectId: selectedProjectId },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            "Archive all done failed",
        });
      } else {
        const sc = res.structuredContent as
          | { archivedCount?: number; archivedTaskIds?: string[] }
          | undefined;
        showBanner({
          kind: "info",
          text: `Archived ${sc?.archivedCount ?? 0} settled done task(s).`,
        });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  }, [refreshList, selectedProjectId, showBanner]);

  const handleConfirmDeleteTask = useCallback(
    async (taskId: string, projectId?: string) => {
      const app = appRef.current;
      if (!app) return;
      setBusyAction(true);
      showBanner(null);
      try {
        const res = await app.callServerTool({
          name: "app_delete_task",
          arguments: {
            taskId,
            confirmDelete: true,
            ...(projectId ? { projectId } : {}),
          },
        });
        if (res.isError) {
          showBanner({
            kind: "error",
            text:
              res.content.find((c) => c.type === "text")?.text ??
              "Permanent delete failed",
          });
        } else {
          const sc = res.structuredContent as { deleted?: boolean } | undefined;
          setDeleteConfirmTaskId(null);
          if (sc?.deleted) {
            setDetail(null);
          }
          showBanner({ kind: "info", text: "Task permanently deleted." });
        }
        await refreshList();
      } finally {
        setBusyAction(false);
      }
    },
    [refreshList, showBanner],
  );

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
          text:
            res.content.find((c) => c.type === "text")?.text ?? "Failed to load config",
        });
        return;
      }
      const sc = res.structuredContent as
        | { config?: AgentPilotConfig; globalPath?: string; engines?: EngineInfo[] }
        | undefined;
      if (sc?.config) setConfigDraft(sc.config);
      if (sc?.globalPath) setGlobalConfigPath(sc.globalPath);
      setEngines(Array.isArray(sc?.engines) ? sc.engines : []);
    } catch (err) {
      showBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }, [showBanner]);

  const handleReturnToTasks = () => {
    viewModeRef.current = "tasks";
    setViewMode("tasks");
    void refreshList({ forceDetail: true });
  };

  const handleOpenCompare = (targetCompareId?: string) => {
    viewModeRef.current = "compare";
    setViewMode("compare");
    if (targetCompareId) {
      selectedCompareIdRef.current = targetCompareId;
      setSelectedCompareId(targetCompareId);
      setCompareMobilePane("detail");
    } else {
      setCompareMobilePane("list");
    }
    void refreshCompares({ forceDetail: true });
  };

  const handleOpenTaskFromCompare = (taskId: string, projectId?: string) => {
    viewModeRef.current = "tasks";
    selectedIdRef.current = taskId;
    setViewMode("tasks");
    setSelectedId(taskId);
    setMobilePane("detail");
    if (projectId && selectedProjectId !== "all" && selectedProjectId !== projectId) {
      void handleProjectChange(projectId).then(() => loadDetail(taskId));
      return;
    }
    void refreshList({ forceDetail: true });
    void loadDetail(taskId);
  };

  const handleSelectCompareWinner = async (params: {
    compareId: string;
    winnerTaskId: string;
    graftNotes?: string;
  }) => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const targetProjectId = comparesRef.current.find(
        (c) => c.compare.compareId === params.compareId,
      )?.compare.projectId;
      const res = await app.callServerTool({
        name: "app_select_compare_winner",
        arguments: {
          compareId: params.compareId,
          winnerTaskId: params.winnerTaskId,
          ...(params.graftNotes ? { graftNotes: params.graftNotes } : {}),
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            "Failed to select comparison winner",
        });
      } else {
        const sc = res.structuredContent as
          | { agyResume?: AgyCompareResumePayload }
          | undefined;
        if (sc?.agyResume) {
          const agyResumePayload = sc.agyResume;
          setAgyResumeByCompare((prev) => ({
            ...prev,
            [params.compareId]: agyResumePayload,
          }));
        }
        showBanner({
          kind: "info",
          text: sc?.agyResume
            ? `Winner selected (${params.winnerTaskId}). Use "Send to Chat" to run the native AGY graft rework.`
            : `Winner selected (${params.winnerTaskId}) and losing candidates cleaned up.`,
        });
      }
      await Promise.all([
        refreshCompares({ forceDetail: true }),
        refreshList({ forceDetail: true }),
      ]);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendCompareGraftToChat = async (entry: CompareEntry, graftNotes: string) => {
    if (!appRef.current || !canMessage) return;
    const winner = entry.candidates.find(
      (c) => c.taskId === entry.compare.winnerTaskId,
    );
    if (!winner) return;
    const msg = buildCompareGraftChatMessage({
      compareId: entry.compare.compareId,
      title: entry.compare.title,
      winnerTaskId: winner.taskId,
      winnerEngine: winner.engine,
      winnerModel: winner.model,
      agyModel: winner.agyModel,
      winnerWorkdir: winner.workdir,
      cwd: entry.compare.projectRoot || entry.compare.cwd,
      branch: winner.branch,
      graftNotes: graftNotes || entry.compare.graftNotes || "",
    });
    await appRef.current.sendMessage({
      role: "user",
      content: [{ type: "text", text: msg }],
    });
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
      const toPatch = (entry: StageValue) => ({
        engine: entry.engine,
        model: entry.model ?? "",
        thinking: entry.thinking ?? "",
        ...(entry.engine === "agy" ? { agyModel: entry.agyModel ?? "inherit" } : {}),
      });
      const legacyMax = configDraft.defaults.maxReviewRounds ?? 3;
      const toPlanPatch = (entry: PlanStageConfig) => {
        const rawMax = entry.maxPlanReviewRounds;
        const maxPlanReviewRounds =
          typeof rawMax === "number" && Number.isFinite(rawMax)
            ? Math.min(5, Math.max(1, Math.trunc(rawMax)))
            : 3;
        return {
          ...toPatch(entry),
          policy: entry.policy ?? "auto",
          requireApproval: entry.requireApproval ?? true,
          requirePlanReview: entry.requirePlanReview ?? true,
          maxPlanReviewRounds,
          reviewEngine: entry.reviewEngine ?? "",
          reviewModel: entry.reviewModel ?? "",
          reviewThinking: entry.reviewThinking ?? "",
          reviewAgyModel:
            entry.reviewEngine === "agy"
              ? (entry.reviewAgyModel ?? "inherit")
              : (entry.reviewAgyModel ?? ""),
        };
      };
      const toReviewPatch = (role: "pmqa" | "security", entry: ReviewStageConfig) => ({
        ...toPatch(entry),
        policy: effectiveReviewPolicy(role, entry),
        requiredForCompletion: entry.requiredForCompletion ?? true,
        maxRounds: effectiveMaxRounds(entry, legacyMax),
      });
      const res = await appRef.current.callServerTool({
        name: "app_save_config",
        arguments: {
          plan: toPlanPatch(configDraft.plan),
          tiers: {
            small: toPatch(configDraft.tiers.small),
            large: toPatch(configDraft.tiers.large),
            research: toPatch(configDraft.tiers.research),
          },
          review: {
            pmqa: toReviewPatch("pmqa", configDraft.review.pmqa),
            security: toReviewPatch("security", configDraft.review.security),
          },
          // Worktree isolation is mandatory and cannot be disabled: never send worktree: false.
          defaults: {
            isolateContext: configDraft.defaults.isolateContext,
          },
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            "Failed to save configuration",
        });
      } else {
        const sc = res.structuredContent as
          | { config?: AgentPilotConfig; globalPath?: string }
          | undefined;
        if (sc?.config) setConfigDraft(sc.config);
        if (sc?.globalPath) setGlobalConfigPath(sc.globalPath);
        showBanner({ kind: "info", text: "Agent Pilot configuration saved." });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const updateStage = (slot: StageSlot, next: StageValue) => {
    setConfigDraft((cur) => (cur ? withStage(cur, slot, next) : cur));
  };

  const updateReviewPolicy = (slot: StageSlot, policy: ReviewPolicy) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: { ...cur.review, pmqa: { ...cur.review.pmqa, policy } },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: { ...cur.review, security: { ...cur.review.security, policy } },
        };
      }
      return cur;
    });
  };

  const updateReviewRequired = (slot: StageSlot, required: boolean) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: {
            ...cur.review,
            pmqa: { ...cur.review.pmqa, requiredForCompletion: required },
          },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: {
            ...cur.review,
            security: { ...cur.review.security, requiredForCompletion: required },
          },
        };
      }
      return cur;
    });
  };

  const updateReviewMaxRounds = (slot: StageSlot, maxRounds: number) => {
    setConfigDraft((cur) => {
      if (!cur) return cur;
      if (slot === "pmqa") {
        return {
          ...cur,
          review: {
            ...cur.review,
            pmqa: { ...cur.review.pmqa, maxRounds },
          },
        };
      }
      if (slot === "security") {
        return {
          ...cur,
          review: {
            ...cur.review,
            security: { ...cur.review.security, maxRounds },
          },
        };
      }
      return cur;
    });
  };

  const handleResume = async () => {
    if (!appRef.current || !selectedId || !resumeText.trim()) return;
    if (detailRef.current?.task.engine === "agy" || selectedSummary?.engine === "agy") {
      return;
    }
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_resume_task",
        arguments: {
          taskId: selectedId,
          message: resumeText.trim(),
          ...(resumeTier ? { tier: resumeTier } : {}),
          ...(selectedSummary?.projectId
            ? { projectId: selectedSummary.projectId }
            : {}),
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
        arguments: {
          taskId: selectedId,
          deleteBranch: false,
          force: false,
          ...(selectedSummary?.projectId
            ? { projectId: selectedSummary.projectId }
            : {}),
        },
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

  const handleCommit = async () => {
    if (!appRef.current || !selectedId || !commitMessage.trim()) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_commit_task",
        arguments: {
          taskId: selectedId,
          message: commitMessage.trim(),
          ...(selectedSummary?.projectId
            ? { projectId: selectedSummary.projectId }
            : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Commit failed",
        });
      } else {
        setCommitMessage("");
        showBanner({ kind: "info", text: "Worktree changes committed." });
      }
      await refreshList();
    } finally {
      setBusyAction(false);
    }
  };

  const handleMerge = async () => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const res = await appRef.current.callServerTool({
        name: "app_merge_task",
        arguments: {
          taskId: selectedId,
          strategy: mergeStrategy,
          ...(mergeCommitMessage.trim()
            ? { commitMessage: mergeCommitMessage.trim() }
            : {}),
          cleanup: mergeCleanup,
          ...(selectedSummary?.projectId
            ? { projectId: selectedSummary.projectId }
            : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text: res.content.find((c) => c.type === "text")?.text ?? "Merge failed",
        });
      } else {
        showBanner({ kind: "info", text: "Task branch merged." });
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
    const blocked = detail?.task.blocked ?? selectedSummary.blocked;
    const rawCwd =
      detail?.task.projectRoot ?? selectedSummary.projectRoot ?? selectedSummary.cwd;
    const msg = buildSendToChatMessage({
      taskId: selectedSummary.taskId,
      title: selectedSummary.title,
      status: selectedSummary.status,
      engine: selectedSummary.engine,
      model: detail?.task.model ?? selectedSummary.model,
      agyModel: detail?.task.agyModel ?? selectedSummary.agyModel,
      activeStage: detail?.task.activeStage ?? selectedSummary.activeStage,
      cwd: rawCwd,
      filesCount,
      blockedReason: blocked?.reason,
      lastError: detail?.task.lastError ?? selectedSummary.lastError,
      planGate: detail?.planGate ?? selectedSummary.planGate,
    });
    await appRef.current.sendMessage({
      role: "user",
      content: [{ type: "text", text: msg }],
    });
  };

  const handleApprovePlan = async (
    decision: "approve" | "reject",
    planVersion?: number,
  ) => {
    if (!appRef.current || !selectedId) return;
    setBusyAction(true);
    showBanner(null);
    try {
      const note = planApprovalNote.trim();
      const targetProjectId = detail?.task.projectId ?? selectedSummary?.projectId;
      const targetPlanVersion =
        planVersion ?? selectedPlanVersion ?? detail?.task.plan?.currentVersion;
      const res = await appRef.current.callServerTool({
        name: "app_approve_plan",
        arguments: {
          taskId: selectedId,
          decision,
          ...(note ? { note } : {}),
          ...(decision === "approve" && planOverrideBreaker
            ? { overrideCircuitBreaker: true }
            : {}),
          ...(targetPlanVersion !== undefined ? { planVersion: targetPlanVersion } : {}),
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
        },
      });
      if (res.isError) {
        showBanner({
          kind: "error",
          text:
            res.content.find((c) => c.type === "text")?.text ??
            (decision === "approve"
              ? "Plan approval failed"
              : "Revision request failed"),
        });
      } else {
        setPlanApprovalNote("");
        setPlanOverrideBreaker(false);
        showBanner({
          kind: "info",
          text:
            decision === "approve"
              ? "Plan approved. Ready to promote to isolated execution."
              : "Revision requested for the current plan.",
        });
      }
      await refreshList({ forceDetail: true });
    } finally {
      setBusyAction(false);
    }
  };

  const lastRun = detail?.task.runs[detail.task.runs.length - 1];
  const detailEnginesUsed = useMemo(
    () =>
      detail
        ? collectEnginesUsed({
            engine: detail.task.engine,
            enginesUsed: detail.task.enginesUsed ?? selectedSummary?.enginesUsed,
            runs: detail.task.runs,
            reviews: detail.task.reviews,
            plan: detail.task.plan,
          })
        : [],
    [detail, selectedSummary],
  );
  const detailActiveEngine = useMemo(() => {
    if (!detail || detail.task.status !== "running") return undefined;
    const runningRun = [...detail.task.runs].reverse().find((r) => r.status === "running");
    return (
      detail.task.activeEngine ??
      runningRun?.engine ??
      selectedSummary?.activeEngine ??
      lastRun?.engine ??
      detail.task.engine
    );
  }, [detail, selectedSummary, lastRun]);
  const detailTotalUsage = useMemo(() => {
    if (!detail) return null;
    return (
      aggregateTaskUsage({
        totalUsage: detail.task.totalUsage,
        runs: detail.task.runs,
      }) ??
      selectedSummary?.totalUsage ??
      lastRun?.usage ??
      null
    );
  }, [detail, selectedSummary, lastRun]);
  const selectedRunRecord = useMemo(() => {
    if (!detail || selectedRunNumber === null) return undefined;
    return detail.task.runs.find((r) => r.runNumber === selectedRunNumber);
  }, [detail, selectedRunNumber]);
  const outputRun = selectedRunNumber !== null ? selectedRunRecord : lastRun;
  const filteredTimelineEvents = useMemo(
    () => (detail ? filterEventsByRun(detail.events, selectedRunNumber) : []),
    [detail, selectedRunNumber],
  );
  const reviewGate = detail?.reviewGate;
  const planRecord = detail?.task.plan;
  const planGate = detail?.planGate;
  const planRevisions = useMemo(() => planRecord?.revisions ?? [], [planRecord?.revisions]);
  const activePlanSpec = useMemo(() => {
    if (planRevisions.length === 0) return undefined;
    const latestRevision = planRevisions.at(-1);
    if (!latestRevision) return undefined;
    const targetVer =
      selectedPlanVersion ??
      planRecord?.currentVersion ??
      latestRevision.version;
    return (
      planRevisions.find((rev) => rev.version === targetVer) ??
      latestRevision
    );
  }, [planRevisions, planRecord?.currentVersion, selectedPlanVersion]);
  const pmqaRoundCount = useMemo(
    () =>
      reviewGate?.pmqa.roundCount ??
      detail?.task.reviews.filter((round) => round.role === "PMQA").length ??
      0,
    [detail, reviewGate],
  );
  const securityRoundCount = useMemo(
    () =>
      reviewGate?.security.roundCount ??
      detail?.task.reviews.filter((round) => round.role === "Security").length ??
      0,
    [detail, reviewGate],
  );
  const pmqaMaxRounds = detail
    ? resolveRoleMaxRounds("PMQA", reviewGate?.pmqa, detail.task)
    : 3;
  const securityMaxRounds = detail
    ? resolveRoleMaxRounds("Security", reviewGate?.security, detail.task)
    : 3;
  const reviewRoleState =
    reviewRoleTab === "PMQA" ? reviewGate?.pmqa : reviewGate?.security;
  const reviewRoleMaxRounds =
    reviewRoleTab === "PMQA" ? pmqaMaxRounds : securityMaxRounds;
  const reviewRoleRounds = useMemo(
    () => detail?.task.reviews.filter((round) => round.role === reviewRoleTab) ?? [],
    [detail, reviewRoleTab],
  );
  const reviewRoleUnresolved = useMemo(
    () => reviewGate?.unresolvedItems.filter((item) => item.role === reviewRoleTab) ?? [],
    [reviewGate, reviewRoleTab],
  );

  const detailTabsOrder: TabKind[] = ["timeline", "diff", "brief", "plan", "review"];
  const handleDetailTabKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const curIndex = detailTabsOrder.indexOf(tab);
    if (curIndex === -1) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (curIndex + 1) % detailTabsOrder.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (curIndex - 1 + detailTabsOrder.length) % detailTabsOrder.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = detailTabsOrder.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const nextTab = detailTabsOrder[nextIndex];
      if (!nextTab) return;
      selectTabManual(nextTab);
      const nextButton = event.currentTarget.querySelector<HTMLButtonElement>(
        `#detail-tab-${nextTab}`,
      );
      nextButton?.focus();
    }
  };

  return (
    <div className="shell">
      <TopBar
        viewMode={viewMode}
        anyRunning={anyRunning}
        blockedCount={blockedCount}
        activeCount={lifecycle.active.length}
        doneCount={lifecycle.done.length}
        archivedCount={lifecycle.archived.length}
        compareActiveCount={compareActiveCount}
        projects={projects}
        selectedProjectId={selectedProjectId}
        selectedProjectExists={selectedProjectExists}
        activeProject={activeProject}
        totalProjectTasks={totalProjectTasks}
        banner={banner}
        onSelectTasks={() => {
          if (viewMode !== "tasks") {
            handleReturnToTasks();
          }
        }}
        onOpenCompare={() => {
          handleOpenCompare();
        }}
        onOpenSettings={() => {
          if (viewMode !== "settings") {
            void handleOpenSettings();
          }
        }}
        onProjectChange={(id) => void handleProjectChange(id)}
        onRefresh={() => {
          if (viewMode === "settings") {
            void loadConfig();
          }
          void refreshCompares({ forceDetail: viewMode === "compare" });
          void refreshList({ forceDetail: viewMode === "tasks" });
        }}
        onDismissBanner={() => showBanner(null)}
      />

      {viewMode === "settings" ? (
        <SettingsView
          configDraft={configDraft}
          engines={engines}
          globalConfigPath={globalConfigPath}
          busyAction={busyAction}
          onChangeConfig={(updater) =>
            setConfigDraft((cur) => (cur ? updater(cur) : cur))
          }
          onUpdateStage={updateStage}
          onUpdateReviewPolicy={updateReviewPolicy}
          onUpdateReviewRequired={updateReviewRequired}
          onUpdateReviewMaxRounds={updateReviewMaxRounds}
          onBackToTasks={handleReturnToTasks}
          onSaveConfig={() => void handleSaveConfig()}
        />
      ) : viewMode === "compare" ? (
        <CompareView
          compares={compares}
          selectedCompareId={selectedCompareId}
          compareDetail={compareDetail}
          agyResume={selectedCompareId ? (agyResumeByCompare[selectedCompareId] ?? null) : null}
          busyAction={busyAction}
          canMessage={canMessage}
          mobilePane={compareMobilePane}
          onMobilePaneChange={setCompareMobilePane}
          onSelectCompare={(compareId) => {
            selectedCompareIdRef.current = compareId;
            setSelectedCompareId(compareId);
            setCompareMobilePane("detail");
          }}
          onSelectWinner={(params) => void handleSelectCompareWinner(params)}
          onSendGraftToChat={(entry, notes) => void handleSendCompareGraftToChat(entry, notes)}
          onOpenTaskInTasks={handleOpenTaskFromCompare}
        />
      ) : (
        <div
          className={`workspace ${
            mobilePane === "detail" && selectedId ? "mobile-show-detail" : "mobile-show-list"
          }`}
        >
          <section className="task-queue-pane" aria-label="Task queue">
            <FilterBar
              selectedProjectId={selectedProjectId}
              activeProject={activeProject}
              searchQuery={searchQuery}
              filter={filter}
              activeCount={lifecycle.active.length}
              doneCount={lifecycle.done.length}
              archivedCount={lifecycle.archived.length}
              statusCounts={statusCounts}
              onSearchQueryChange={setSearchQuery}
              onFilterChange={setFilter}
            />
            <TaskList
              filter={filter}
              searchQuery={searchQuery}
              selectedId={selectedId}
              selectedProjectId={selectedProjectId}
              active={lifecycle.active}
              done={lifecycle.done}
              archived={lifecycle.archived}
              filteredTasks={filteredTasks}
              doneExpanded={doneExpanded}
              busyAction={busyAction}
              onSelectTask={(taskId) => {
                setSelectedId(taskId);
                setMobilePane("detail");
              }}
              onToggleDoneExpanded={() => setDoneExpandedOverride(!doneExpanded)}
              onArchiveCompleted={() => void handleArchiveCompleted()}
              onFilterChange={setFilter}
              onClearSearch={() => setSearchQuery("")}
            />
          </section>

          <main className="detail-pane">
            {!detail ? (
              <div className="empty-state">
                {selectedId
                  ? "Loading task details..."
                  : "Select a task to inspect its timeline, diff, and reviews."}
              </div>
            ) : (
              <>
                <TaskDetailHeader
                  detail={detail}
                  detailEnginesUsed={detailEnginesUsed}
                  detailActiveEngine={detailActiveEngine}
                  detailTotalUsage={detailTotalUsage}
                  busyAction={busyAction}
                  canMessage={canMessage}
                  deleteConfirmOpen={deleteConfirmTaskId === detail.task.taskId}
                  onStop={() => void handleStop()}
                  onCleanup={() => void handleCleanup()}
                  onArchive={(taskId, archived, projectId) =>
                    void handleArchiveTask(taskId, archived, projectId)
                  }
                  onToggleDeleteConfirm={() =>
                    setDeleteConfirmTaskId((cur) =>
                      cur === detail.task.taskId ? null : detail.task.taskId,
                    )
                  }
                  onConfirmDelete={(taskId, projectId) =>
                    void handleConfirmDeleteTask(taskId, projectId)
                  }
                  onSendToChat={() => void handleSendToChat()}
                  onSelectBlockedOption={(opt) => setResumeText(`Decision: ${opt}`)}
                  onJumpToStage={(nextTab, reviewRole) => {
                    selectTabManual(nextTab);
                    if (reviewRole) setReviewRoleTab(reviewRole);
                  }}
                  onOpenCompareGroup={(compareId) => handleOpenCompare(compareId)}
                  onBackToList={() => setMobilePane("list")}
                />

                <nav
                  className="tabs"
                  role="tablist"
                  aria-label="Task inspection views"
                  onKeyDown={handleDetailTabKeyDown}
                >
                  <button
                    type="button"
                    role="tab"
                    id="detail-tab-timeline"
                    aria-selected={tab === "timeline"}
                    aria-controls="detail-tabpanel"
                    className={`tab-btn ${tab === "timeline" ? "active" : ""}`}
                    onClick={() => selectTabManual("timeline")}
                  >
                    Timeline ({detail.events.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="detail-tab-diff"
                    aria-selected={tab === "diff"}
                    aria-controls="detail-tabpanel"
                    className={`tab-btn ${tab === "diff" ? "active" : ""}`}
                    onClick={() => selectTabManual("diff")}
                  >
                    Diff ({detail.diff.files.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="detail-tab-brief"
                    aria-selected={tab === "brief"}
                    aria-controls="detail-tabpanel"
                    className={`tab-btn ${tab === "brief" ? "active" : ""}`}
                    onClick={() => selectTabManual("brief")}
                  >
                    Brief
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="detail-tab-plan"
                    aria-selected={tab === "plan"}
                    aria-controls="detail-tabpanel"
                    className={`tab-btn ${tab === "plan" ? "active" : ""}`}
                    onClick={() => selectTabManual("plan")}
                  >
                    {planRecord && planRecord.currentVersion > 0
                      ? `Plan (v${planRecord.currentVersion})`
                      : "Plan"}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="detail-tab-review"
                    aria-selected={tab === "review"}
                    aria-controls="detail-tabpanel"
                    className={`tab-btn ${tab === "review" ? "active" : ""}`}
                    onClick={() => selectTabManual("review")}
                  >
                    Review (PMQA {pmqaRoundCount} · Sec {securityRoundCount})
                  </button>
                </nav>

                <div
                  className="tab-body"
                  role="tabpanel"
                  id="detail-tabpanel"
                  aria-labelledby={`detail-tab-${tab}`}
                >
                  {tab === "timeline" && (
                    <TimelineTab
                      runs={detail.task.runs}
                      allEventsCount={detail.events.length}
                      filteredEvents={filteredTimelineEvents}
                      selectedRunNumber={selectedRunNumber}
                      outputRun={outputRun}
                      stderrTail={detail.stderrTail}
                      onSelectRun={setSelectedRunNumber}
                    />
                  )}

                  {tab === "diff" && (
                    <DiffTab
                      detail={detail}
                      reviewGate={reviewGate}
                      commitMessage={commitMessage}
                      mergeStrategy={mergeStrategy}
                      mergeCommitMessage={mergeCommitMessage}
                      mergeCleanup={mergeCleanup}
                      busyAction={busyAction}
                      onCommitMessageChange={setCommitMessage}
                      onMergeStrategyChange={setMergeStrategy}
                      onMergeCommitMessageChange={setMergeCommitMessage}
                      onMergeCleanupChange={setMergeCleanup}
                      onCommit={() => void handleCommit()}
                      onMerge={() => void handleMerge()}
                      onOpenFile={(absPath) => void handleOpenFile(absPath)}
                    />
                  )}

                  {tab === "brief" && <BriefTab brief={detail.brief} />}

                  {tab === "plan" && (
                    <PlanTab
                      taskStatus={detail.task.status}
                      planRecord={planRecord}
                      planGate={planGate}
                      planMarkdown={detail.planMarkdown}
                      activePlanSpec={activePlanSpec}
                      selectedPlanVersion={selectedPlanVersion}
                      planApprovalNote={planApprovalNote}
                      planOverrideBreaker={planOverrideBreaker}
                      busyAction={busyAction}
                      onSelectPlanVersion={setSelectedPlanVersion}
                      onApprovalNoteChange={setPlanApprovalNote}
                      onOverrideBreakerChange={setPlanOverrideBreaker}
                      onApprovePlan={(decision, version) =>
                        void handleApprovePlan(decision, version)
                      }
                      onSelectRun={(runNum) => {
                        setSelectedRunNumber(runNum);
                        selectTabManual("timeline");
                      }}
                    />
                  )}

                  {tab === "review" && (
                    <ReviewTab
                      reviewGate={reviewGate}
                      reviewRoleTab={reviewRoleTab}
                      pmqaRoundCount={pmqaRoundCount}
                      securityRoundCount={securityRoundCount}
                      pmqaMaxRounds={pmqaMaxRounds}
                      securityMaxRounds={securityMaxRounds}
                      reviewRoleState={reviewRoleState}
                      reviewRoleMaxRounds={reviewRoleMaxRounds}
                      reviewRoleRounds={reviewRoleRounds}
                      reviewRoleUnresolved={reviewRoleUnresolved}
                      onSelectRoleTab={setReviewRoleTab}
                      onSelectRun={(runNum) => {
                        setSelectedRunNumber(runNum);
                        selectTabManual("timeline");
                      }}
                    />
                  )}
                </div>

                <ResumeBar
                  engine={detail.task.engine}
                  status={detail.task.status}
                  resumeTier={resumeTier}
                  resumeText={resumeText}
                  busyAction={busyAction}
                  onTierChange={setResumeTier}
                  onTextChange={setResumeText}
                  onResume={() => void handleResume()}
                />
              </>
            )}
          </main>
        </div>
      )}
    </div>
  );
}
