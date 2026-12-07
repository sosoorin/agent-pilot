import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { ModelTierSchema, PiPilotConfigPatchSchema } from "./config.js";
import type { PiRunner } from "./runner.js";
import type { TaskRecord } from "./types.js";

export const CONSOLE_RESOURCE_URI = "ui://pi-pilot/console.html";

export interface ServerOptions {
  uiHtmlPath: string;
}

function summarizeTask(task: TaskRecord) {
  const lastRun = task.runs[task.runs.length - 1];
  const lastReview = task.reviews[task.reviews.length - 1];
  return {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    model: task.model,
    modelTier: task.modelTier,
    modelSource: task.modelSource,
    thinking: task.thinking,
    taskKind: task.taskKind,
    cwd: task.cwd,
    workdir: task.worktreePath ?? task.cwd,
    worktree: task.worktree,
    worktreePath: task.worktreePath,
    branch: task.branch,
    baseCommit: task.baseCommit,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    runCount: task.runs.length,
    toolCallCount: lastRun?.toolCallCount ?? 0,
    toolErrorCount: lastRun?.toolErrorCount ?? 0,
    stopReason: lastRun?.stopReason,
    usage: lastRun?.usage ?? null,
    finalResponsePreview: lastRun?.finalResponse
      ? lastRun.finalResponse.slice(0, 600)
      : undefined,
    lastError: task.lastError,
    overlapWarnings: task.overlapWarnings,
    cleanedUpAt: task.cleanedUpAt,
    reviewCount: task.reviews.length,
    maxReviewRounds: task.maxReviewRounds,
    lastReview: lastReview
      ? {
          round: lastReview.round,
          role: lastReview.role,
          verdict: lastReview.verdict,
          findingsCount: lastReview.findings.length,
        }
      : null,
  };
}

function jsonTextResult(data: unknown, text?: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: text ?? JSON.stringify(data, null, 2),
      },
    ],
    structuredContent:
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { data },
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

function loadConsoleHtml(defaultPath: string): string {
  const override = process.env.PI_PILOT_UI_HTML?.trim();
  const target = override || defaultPath;
  if (!fs.existsSync(target)) {
    return `<!doctype html><html><body><pre>Pi Pilot UI bundle not found at: ${target}</pre></body></html>`;
  }
  return fs.readFileSync(target, "utf8");
}

export function createPiPilotServer(runner: PiRunner, options: ServerOptions): McpServer {
  const server = new McpServer(
    { name: "pi-pilot", version: "0.1.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // Register the interactive MCP App HTML resource
  registerAppResource(
    server,
    "Pi Pilot Console",
    CONSOLE_RESOURCE_URI,
    {
      description: "Interactive desktop console for monitoring and controlling pi CLI workers",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: CONSOLE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadConsoleHtml(options.uiHtmlPath),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // 1. pi_list_models
  server.registerTool(
    "pi_list_models",
    {
      title: "List Pi Models",
      description:
        "Inspect local pi CLI binary version and available provider/model IDs before dispatching tasks.",
      inputSchema: {},
    },
    async () => {
      try {
        const info = runner.listModels();
        return jsonTextResult(info);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 2. pi_dispatch
  server.registerTool(
    "pi_dispatch",
    {
      title: "Dispatch Task to Pi Worker",
      description:
        "Dispatch a scoped coding or read-only research task to an isolated local pi CLI worker with a frozen Git baseline, optional Git worktree isolation, structured brief, and live JSON event tracking.",
      inputSchema: {
        title: z.string().min(1).describe("Short imperative task title."),
        cwd: z.string().min(1).describe("Absolute path to the target project directory."),
        tier: ModelTierSchema.optional().describe(
          "Configured model tier ('small' for routine edits, 'large' for complex tasks, 'research' for read-only exploration). Defaults to 'research' when toolProfile is 'read_only', otherwise config.defaultTier.",
        ),
        model: z
          .string()
          .optional()
          .describe(
            "Explicit model ID override (e.g. provider/model from pi_list_models). Overrides configured tier.",
          ),
        toolProfile: z
          .enum(["code", "read_only", "custom"])
          .optional()
          .describe("Tool allowlist profile. Defaults to 'code'."),
        customTools: z
          .string()
          .optional()
          .describe("Comma-separated pi tool allowlist when toolProfile is 'custom'."),
        thinking: z
          .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("Optional pi thinking level."),
        worktree: z
          .boolean()
          .optional()
          .describe("Create an isolated Git worktree and branch pi-pilot/<taskId>. Recommended for parallel or high-risk tasks."),
        isolateContext: z
          .boolean()
          .optional()
          .describe("Pass --no-extensions --no-mcp --no-context-files so user rules don't leak into worker. Defaults to true."),
        keepProjectContext: z
          .boolean()
          .optional()
          .describe("Keep repository AGENTS.md/CLAUDE.md while still disabling extensions and Kander rules injection. Defaults to false."),
        wait: z
          .boolean()
          .optional()
          .describe("Wait for completion up to waitTimeoutSeconds (default true). Set false for parallel async dispatch."),
        waitTimeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(1800)
          .optional()
          .describe("Max seconds this call waits before returning current status (default 300)."),
        maxRuntimeSeconds: z
          .number()
          .int()
          .min(10)
          .max(7200)
          .optional()
          .describe("Hard process timeout in seconds (default 1800)."),
        maxReviewRounds: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Circuit-breaker limit for failed review rounds (default 3)."),
        goal: z.string().min(1).describe("Clear description of the desired change or analysis goal."),
        taskKind: z
          .enum(["feature", "bug", "refactor", "chore", "research"])
          .optional()
          .describe("Task category used by review whitelist evaluation (default 'feature')."),
        allowedFiles: z
          .array(z.string())
          .optional()
          .describe("Files/globs the worker is allowed to create or edit."),
        forbiddenFiles: z
          .array(z.string())
          .optional()
          .describe("Files/globs the worker must never modify."),
        contract: z
          .string()
          .optional()
          .describe("Interface signatures, schemas, edge cases, and behavioral contract."),
        acceptanceCriteria: z
          .array(z.string())
          .optional()
          .describe("Testable acceptance criteria and required test coverage."),
        verificationCommand: z
          .string()
          .optional()
          .describe("Exact build/lint/test command the worker must run before finishing."),
        extraContext: z
          .string()
          .optional()
          .describe("Additional pointers, references, or constraints."),
      },
    },
    async (args) => {
      try {
        const task = await runner.dispatch({
          title: args.title,
          cwd: args.cwd,
          tier: args.tier,
          model: args.model,
          toolProfile: args.toolProfile,
          customTools: args.customTools,
          thinking: args.thinking,
          worktree: args.worktree,
          isolateContext: args.isolateContext,
          keepProjectContext: args.keepProjectContext,
          wait: args.wait,
          waitTimeoutSeconds: args.waitTimeoutSeconds,
          maxRuntimeSeconds: args.maxRuntimeSeconds,
          maxReviewRounds: args.maxReviewRounds,
          brief: {
            goal: args.goal,
            taskKind: args.taskKind,
            allowedFiles: args.allowedFiles,
            forbiddenFiles: args.forbiddenFiles,
            contract: args.contract,
            acceptanceCriteria: args.acceptanceCriteria,
            verificationCommand: args.verificationCommand,
            extraContext: args.extraContext,
          },
        });
        return jsonTextResult({ task: summarizeTask(task), lastRun: task.runs[task.runs.length - 1] });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 3. pi_resume
  server.registerTool(
    "pi_resume",
    {
      title: "Resume Pi Worker Session",
      description:
        "Resume an existing pi worker task in-place using its persisted session for targeted rework or follow-up instructions. Rejects if the task is still running.",
      inputSchema: {
        taskId: z.string().min(1).describe("Existing Pi Pilot task ID."),
        message: z
          .string()
          .min(1)
          .describe("Targeted rework findings or follow-up instructions."),
        tier: ModelTierSchema.optional().describe(
          "Optional tier override (e.g. 'large' to escalate rework to a stronger model).",
        ),
        model: z.string().optional().describe("Optional explicit model override for this rework round."),
        thinking: z
          .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
          .optional(),
        wait: z.boolean().optional().describe("Wait for completion (default true)."),
        waitTimeoutSeconds: z.number().int().min(1).max(1800).optional(),
        maxRuntimeSeconds: z.number().int().min(10).max(7200).optional(),
      },
    },
    async (args) => {
      try {
        const task = await runner.resume(args);
        return jsonTextResult({ task: summarizeTask(task), lastRun: task.runs[task.runs.length - 1] });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 4. pi_status
  server.registerTool(
    "pi_status",
    {
      title: "Get Pi Worker Status",
      description:
        "Inspect one task in detail (with recent tool timeline and stderr tail) or list all tasks.",
      inputSchema: {
        taskId: z.string().optional().describe("Omit to list all tasks."),
        eventLimit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Recent timeline events to return when taskId is provided (default 60)."),
      },
    },
    async (args) => {
      try {
        if (!args.taskId) {
          const tasks = runner.store.listTasks().map(summarizeTask);
          return jsonTextResult({ tasks, total: tasks.length });
        }
        const task = runner.store.getTask(args.taskId);
        if (!task) {
          return errorResult(new Error(`Task not found: ${args.taskId}`));
        }
        const events = runner.store.readEvents(args.taskId, args.eventLimit ?? 60);
        const stderrTail = runner.store.readStderrTail(args.taskId, 4096);
        return jsonTextResult({ task, events, stderrTail });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 5. pi_wait
  server.registerTool(
    "pi_wait",
    {
      title: "Wait for Pi Workers",
      description:
        "Block until one or more asynchronously dispatched pi tasks settle or timeoutSeconds elapses.",
      inputSchema: {
        taskIds: z.array(z.string().min(1)).min(1).describe("Task IDs to wait for."),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(1800)
          .optional()
          .describe("Wait timeout in seconds (default 300)."),
      },
    },
    async (args) => {
      try {
        const res = await runner.waitForTasks(args.taskIds, args.timeoutSeconds ?? 300);
        return jsonTextResult({
          timedOut: res.timedOut,
          tasks: res.tasks.map(summarizeTask),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 6. pi_stop
  server.registerTool(
    "pi_stop",
    {
      title: "Stop Pi Worker",
      description: "Stop a running pi worker process cleanly (SIGTERM then SIGKILL fallback).",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID to stop."),
      },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(args.taskId);
        return jsonTextResult({ task: summarizeTask(task) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 7. pi_diff
  server.registerTool(
    "pi_diff",
    {
      title: "Inspect Task Diff & Review Whitelist",
      description:
        "Compute changed files since the frozen baseCommit, flag forbidden-file violations, and evaluate the review trigger whitelist.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID."),
        includePatch: z
          .boolean()
          .optional()
          .describe("Include unified git diff patch (truncated to 64 KiB). Defaults to false."),
      },
    },
    async (args) => {
      try {
        const diff = runner.getDiff(args.taskId, Boolean(args.includePatch));
        return jsonTextResult(diff);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 8. pi_record_review
  server.registerTool(
    "pi_record_review",
    {
      title: "Record Independent Review Round",
      description:
        "Persist an independent PMQA or Security review round verdict and findings on a task, tracking the circuit breaker.",
      inputSchema: {
        taskId: z.string().min(1),
        role: z.enum(["PMQA", "Security"]),
        verdict: z.enum(["PASS", "FAIL"]),
        reviewedCommit: z.string().optional(),
        summary: z.string().min(1),
        findings: z
          .array(
            z.object({
              id: z.string(),
              severity: z.enum(["blocking", "high", "medium", "low", "recommend", "suggest"]),
              location: z.string(),
              description: z.string(),
              mechanical: z.enum(["documentation", "dead-code", "redundant-test"]).optional(),
              resolved: z.boolean().optional(),
            }),
          )
          .optional(),
        nonBlocking: z
          .array(
            z.object({
              id: z.string(),
              severity: z.enum(["blocking", "high", "medium", "low", "recommend", "suggest"]),
              location: z.string(),
              description: z.string(),
            }),
          )
          .optional(),
      },
    },
    async (args) => {
      try {
        const res = runner.recordReview(args.taskId, {
          role: args.role,
          verdict: args.verdict,
          reviewedCommit: args.reviewedCommit,
          summary: args.summary,
          findings: args.findings ?? [],
          nonBlocking: args.nonBlocking ?? [],
        });
        return jsonTextResult({
          task: summarizeTask(res.task),
          circuitBreakerHit: res.circuitBreakerHit,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 9. pi_cleanup
  server.registerTool(
    "pi_cleanup",
    {
      title: "Cleanup Task Worktree",
      description:
        "Remove an isolated Git worktree (and optionally its pi-pilot/<taskId> branch) after verification and merge.",
      inputSchema: {
        taskId: z.string().min(1),
        deleteBranch: z.boolean().optional().describe("Delete pi-pilot/<taskId> branch too."),
        force: z
          .boolean()
          .optional()
          .describe("Force removal even if uncommitted changes or unmerged branch remain."),
      },
    },
    async (args) => {
      try {
        const res = runner.cleanupTask(args.taskId, {
          deleteBranch: args.deleteBranch,
          force: args.force,
        });
        return jsonTextResult({
          task: summarizeTask(res.task),
          removedWorktree: res.removedWorktree,
          deletedBranch: res.deletedBranch,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 10. pi_config_get
  server.registerTool(
    "pi_config_get",
    {
      title: "Get Pi Pilot Model & Tier Configuration",
      description:
        "Inspect effective Pi Pilot tiered model configuration (small, large, research, review.pmqa, review.security) and execution defaults, merging global config with any project .pi-pilot.json overlay.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional project directory to resolve .pi-pilot.json overlay."),
      },
    },
    async (args) => {
      try {
        const effective = runner.getEffectiveConfig(args.cwd);
        const availableModels = runner.listModelsSafe();
        return jsonTextResult({
          config: effective.config,
          globalConfig: effective.globalConfig,
          projectConfig: effective.projectConfig,
          globalPath: effective.globalPath,
          projectOverlayPath: effective.projectOverlayPath,
          hasProjectOverlay: effective.hasProjectOverlay,
          availableModels,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 11. pi_config_set
  server.registerTool(
    "pi_config_set",
    {
      title: "Update Pi Pilot Global Configuration",
      description:
        "Update and persist Pi Pilot global tiered model configuration (tiers.small, tiers.large, tiers.research, review.pmqa, review.security, defaults). Pass empty string '' for model or thinking to clear back to auto/inherit.",
      inputSchema: PiPilotConfigPatchSchema.shape,
    },
    async (args) => {
      try {
        const updated = runner.updateGlobalConfig(args);
        return jsonTextResult(updated);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 12. pi_console (Interactive Desktop Console MCP App)
  registerAppTool(
    server,
    "pi_console",
    {
      title: "Pi Pilot",
      description:
        "Open the interactive Pi Pilot desktop console to monitor live pi workers, inspect tool timelines and diffs, open changed files, stop/resume tasks, and track reviews.",
      inputSchema: {
        selectedTaskId: z.string().optional().describe("Optional task ID to focus initially."),
      },
      _meta: {
        ui: {
          resourceUri: CONSOLE_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Pi Pilot" },
            { type: "global", title: "Pi Pilot" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const tasks = runner.store.listTasks().map(summarizeTask);
        const runningCount = tasks.filter((t) => t.status === "running").length;
        const selectedTaskId = args.selectedTaskId ?? tasks[0]?.taskId;
        return jsonTextResult(
          {
            tasks,
            selectedTaskId,
            generatedAt: new Date().toISOString(),
          },
          `Pi Pilot Console: ${tasks.length} task(s) (${runningCount} running).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // App-only tools (visibility: ["app"]) used by the desktop console UI
  server.registerTool(
    "app_list_tasks",
    {
      title: "App List Tasks",
      description: "Internal UI tool: list all Pi Pilot tasks.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => {
      try {
        const tasks = runner.store.listTasks().map(summarizeTask);
        return jsonTextResult({ tasks, generatedAt: new Date().toISOString() });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_get_task_detail",
    {
      title: "App Get Task Detail",
      description: "Internal UI tool: load full task detail, events, brief, stderr, and diff.",
      inputSchema: {
        taskId: z.string().min(1),
        includePatch: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = runner.store.getTask(args.taskId);
        if (!task) return errorResult(new Error(`Task not found: ${args.taskId}`));
        const events = runner.store.readEvents(args.taskId, 150);
        const brief = runner.store.readBrief(args.taskId);
        const stderrTail = runner.store.readStderrTail(args.taskId, 8192);
        const diff = runner.getDiff(args.taskId, Boolean(args.includePatch));
        // Enrich files with absolute paths for com.google.antigravity/toggle-aux-pane
        const workdir = task.worktreePath ?? task.cwd;
        const filesWithAbs = diff.files.map((f) => ({
          ...f,
          absolutePath: path.join(workdir, f.path),
        }));
        return jsonTextResult({
          task,
          events,
          brief,
          stderrTail,
          diff: { ...diff, files: filesWithAbs },
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_stop_task",
    {
      title: "App Stop Task",
      description: "Internal UI tool: stop a running pi worker.",
      inputSchema: { taskId: z.string().min(1) },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(args.taskId);
        return jsonTextResult({ task: summarizeTask(task) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_resume_task",
    {
      title: "App Resume Task",
      description: "Internal UI tool: send a follow-up prompt to resume a pi worker.",
      inputSchema: {
        taskId: z.string().min(1),
        message: z.string().min(1),
        tier: ModelTierSchema.optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = await runner.resume({
          taskId: args.taskId,
          message: args.message,
          tier: args.tier,
          wait: false,
        });
        return jsonTextResult({ task: summarizeTask(task) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_get_config",
    {
      title: "App Get Config",
      description: "Internal UI tool: load global model tier configuration and available pi models.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => {
      try {
        const effective = runner.getEffectiveConfig();
        const availableModels = runner.listModelsSafe();
        return jsonTextResult({
          config: effective.globalConfig,
          globalPath: effective.globalPath,
          availableModels,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_save_config",
    {
      title: "App Save Config",
      description: "Internal UI tool: save global model tier configuration from desktop console.",
      inputSchema: PiPilotConfigPatchSchema.shape,
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const updated = runner.updateGlobalConfig(args);
        return jsonTextResult(updated);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_cleanup_task",
    {
      title: "App Cleanup Task",
      description: "Internal UI tool: remove an isolated git worktree.",
      inputSchema: {
        taskId: z.string().min(1),
        deleteBranch: z.boolean().optional(),
        force: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.cleanupTask(args.taskId, {
          deleteBranch: args.deleteBranch,
          force: args.force,
        });
        return jsonTextResult({
          task: summarizeTask(res.task),
          removedWorktree: res.removedWorktree,
          deletedBranch: res.deletedBranch,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
