import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import {
  AgentPilotConfigPatchSchema,
  ExecutionEngineSchema,
  MaxReviewRoundsSchema,
  ModelTierSchema,
} from "./config.js";
import type { AgentRunner } from "./runner.js";
import type {
  ExecutionEngine,
  ReviewDisposition,
  ReviewFinding,
  ReviewGateSummary,
  ReviewRole,
  ReviewRound,
  ReviewVerdict,
  TaskRecord,
} from "./types.js";

export const CONSOLE_RESOURCE_URI = "ui://agent-pilot/console.html";

export interface ServerOptions {
  uiHtmlPath: string;
}

function summarizeTask(task: TaskRecord, reviewGate?: ReviewGateSummary) {
  const lastRun = task.runs[task.runs.length - 1];
  const lastReview = task.reviews[task.reviews.length - 1];
  const pmqaReviewCount = task.reviews.filter((r) => r.role === "PMQA").length;
  const securityReviewCount = task.reviews.filter((r) => r.role === "Security").length;
  return {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    engine: task.engine,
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
    blocked: task.blocked,
    overlapWarnings: task.overlapWarnings,
    cleanedUpAt: task.cleanedUpAt,
    reviewCount: task.reviews.length,
    pmqaReviewCount,
    securityReviewCount,
    maxPmqaRounds: task.maxPmqaRounds,
    maxSecurityRounds: task.maxSecurityRounds,
    lastReview: lastReview
      ? {
          round: lastReview.round,
          role: lastReview.role,
          verdict: lastReview.verdict,
          findingsCount: lastReview.findings.length,
          reviewerEngine: lastReview.reviewerEngine,
        }
      : null,
    reviewGate: reviewGate
      ? {
          closed: reviewGate.closed,
          pmqaStatus: reviewGate.pmqa.status,
          securityStatus: reviewGate.security.status,
          pmqaClosed: reviewGate.pmqa.closed,
          securityClosed: reviewGate.security.closed,
          pmqaRounds: reviewGate.pmqa.roundCount,
          pmqaFailCount: reviewGate.pmqa.failCount,
          pmqaMaxRounds: reviewGate.pmqa.maxRounds,
          securityRounds: reviewGate.security.roundCount,
          securityFailCount: reviewGate.security.failCount,
          securityMaxRounds: reviewGate.security.maxRounds,
          requiredRoles: reviewGate.requiredRoles,
          securityTriggered: reviewGate.securityTriggered,
          nextAction: reviewGate.nextAction,
          unresolvedCount: reviewGate.unresolvedItems.length,
        }
      : undefined,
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

const reviewFindingFields = {
  id: z.string().trim().min(1).max(512),
  severity: z.enum(["blocking", "high", "medium", "low", "recommend", "suggest"]),
  location: z.string().trim().min(1).max(512),
  description: z.string().trim().min(1).max(4000),
  mechanical: z.enum(["documentation", "dead-code", "redundant-test"]).optional(),
  resolved: z.boolean().optional(),
};

const nonBlockingReviewFindingFields = {
  id: z.string().trim().min(1).max(512),
  severity: z.enum(["low", "recommend", "suggest"]),
  location: z.string().trim().min(1).max(512),
  description: z.string().trim().min(1).max(4000),
};

/**
 * Fields shared by both `pilot_record_*` review tools. Each tool contributes
 * its own fixed role plus, for PMQA, the security-surface signals.
 */
const sharedReviewInputFields: Record<string, z.ZodTypeAny> = {
  taskId: z.string().trim().min(1).max(512),
  verdict: z.enum(["PASS", "FAIL", "N/A"]),
  reviewedCommit: z.string().trim().max(512).optional(),
  summary: z.string().trim().min(1).max(4000),
  dispositions: z
    .array(
      z.object({
        findingId: z.string().trim().min(1).max(512),
        status: z.enum(["fixed", "deferred", "rejected", "waived"]),
        basis: z.string().trim().min(1).max(4000),
      }),
    )
    .max(100)
    .optional()
    .describe("How findings from earlier rounds were resolved."),
  reviewerEngine: ExecutionEngineSchema.optional().describe(
    "Engine that performed the review (pi, claude, codex, or agy native).",
  ),
  reviewerModel: z.string().trim().max(512).optional().describe("Model used by the reviewer."),
  findings: z.array(z.object(reviewFindingFields)).max(100).optional(),
  nonBlocking: z.array(z.object(nonBlockingReviewFindingFields)).max(100).optional(),
};

const securitySurfaceInputFields: Record<string, z.ZodTypeAny> = {
  securitySurface: z
    .boolean()
    .optional()
    .describe(
      "PMQA only: whether this round exposed a security-sensitive surface, forcing Stage 2 Security review.",
    ),
  securitySurfaceReason: z
    .string()
    .trim()
    .max(4000)
    .optional()
    .describe("Why the PMQA round flagged a security surface."),
};

/** Input shape accepted by the PMQA record tool (Stage 1 owns the surface flag). */
const PMQA_REVIEW_INPUT_SCHEMA: Record<string, z.ZodTypeAny> = {
  taskId: sharedReviewInputFields.taskId,
  verdict: sharedReviewInputFields.verdict,
  reviewedCommit: sharedReviewInputFields.reviewedCommit,
  summary: sharedReviewInputFields.summary,
  ...securitySurfaceInputFields,
  dispositions: sharedReviewInputFields.dispositions,
  reviewerEngine: sharedReviewInputFields.reviewerEngine,
  reviewerModel: sharedReviewInputFields.reviewerModel,
  findings: sharedReviewInputFields.findings,
  nonBlocking: sharedReviewInputFields.nonBlocking,
};

/** Input shape accepted by the Security record tool (no surface flag of its own). */
const SECURITY_REVIEW_INPUT_SCHEMA: Record<string, z.ZodTypeAny> = {
  taskId: sharedReviewInputFields.taskId,
  verdict: sharedReviewInputFields.verdict,
  reviewedCommit: sharedReviewInputFields.reviewedCommit,
  summary: sharedReviewInputFields.summary,
  dispositions: sharedReviewInputFields.dispositions,
  reviewerEngine: sharedReviewInputFields.reviewerEngine,
  reviewerModel: sharedReviewInputFields.reviewerModel,
  findings: sharedReviewInputFields.findings,
  nonBlocking: sharedReviewInputFields.nonBlocking,
};

/** Wire shape of a `pilot_record_*` tool call, minus the fixed role. */
interface ReviewToolArgs {
  taskId: string;
  verdict: ReviewVerdict;
  reviewedCommit?: string;
  summary: string;
  securitySurface?: boolean;
  securitySurfaceReason?: string;
  dispositions?: ReviewDisposition[];
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  findings?: ReviewFinding[];
  nonBlocking?: ReviewFinding[];
}

/**
 * Builds the persisted review round from tool args. The security-surface
 * fields only exist for PMQA, so they are dropped for any other role.
 */
function toReviewRoundInput(
  role: ReviewRole,
  args: ReviewToolArgs,
): Omit<ReviewRound, "round" | "recordedAt"> {
  return {
    role,
    verdict: args.verdict,
    reviewedCommit: args.reviewedCommit,
    summary: args.summary,
    findings: args.findings ?? [],
    nonBlocking: args.nonBlocking ?? [],
    reviewerEngine: args.reviewerEngine,
    reviewerModel: args.reviewerModel,
    securitySurface: role === "PMQA" ? args.securitySurface : undefined,
    securitySurfaceReason: role === "PMQA" ? args.securitySurfaceReason : undefined,
    dispositions: args.dispositions,
  };
}

function loadConsoleHtml(defaultPath: string): string {
  const override =
    process.env.AGENT_PILOT_UI_HTML?.trim() || process.env.PI_PILOT_UI_HTML?.trim();
  const target = override || defaultPath;
  if (!fs.existsSync(target)) {
    return `<!doctype html><html><body><pre>Agent Pilot UI bundle not found at: ${target}</pre></body></html>`;
  }
  return fs.readFileSync(target, "utf8");
}

export function createAgentPilotServer(
  runner: AgentRunner,
  options: ServerOptions,
): McpServer {
  const server = new McpServer(
    { name: "agent-pilot", version: "0.2.0" },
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
    "Agent Pilot Console",
    CONSOLE_RESOURCE_URI,
    {
      description:
        "Interactive desktop console for orchestrating pi, claude, and codex CLI workers",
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

  // 1. pilot_list_engines
  server.registerTool(
    "pilot_list_engines",
    {
      title: "List Execution Engines",
      description:
        "Inspect every supported execution engine (pi, claude, codex CLI binaries plus the native Antigravity 'agy' host engine): install state, version, thinking support, and available models/tiers.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe(
            "Optional project directory used to discover local CLI model configuration (e.g. .claude/settings.local.json, .codex/config.toml).",
          ),
      },
    },
    async (args) => {
      try {
        return jsonTextResult({ engines: runner.listEngines(args.cwd) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 2. pilot_dispatch
  server.registerTool(
    "pilot_dispatch",
    {
      title: "Dispatch Task to CLI Worker",
      description:
        "Dispatch a scoped coding or read-only research task to an isolated local CLI worker (pi, claude, or codex) with a frozen Git baseline, optional Git worktree isolation, structured brief, and live JSON event tracking.",
      inputSchema: {
        title: z.string().min(1).describe("Short imperative task title."),
        cwd: z.string().min(1).describe("Absolute path to the target project directory."),
        engine: ExecutionEngineSchema.optional().describe(
          "Execution engine override ('pi' | 'claude' | 'codex' | 'agy'). 'agy' stages must be executed natively via Antigravity invoke_subagent, not through this server.",
        ),
        tier: ModelTierSchema.optional().describe(
          "Configured model tier ('small' for routine edits, 'large' for complex tasks, 'research' for read-only exploration). Defaults to 'research' when toolProfile is 'read_only', otherwise config.defaultTier.",
        ),
        model: z
          .string()
          .trim()
          .max(512)
          .optional()
          .describe(
            "Explicit model ID override (e.g. from pilot_list_engines). Overrides configured tier.",
          ),
        toolProfile: z
          .enum(["code", "read_only", "custom"])
          .optional()
          .describe("Tool allowlist profile. Defaults to 'code'."),
        customTools: z
          .string()
          .optional()
          .describe("Comma-separated tool allowlist when toolProfile is 'custom'."),
        thinking: z
          .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("Optional thinking/reasoning effort level (mapped per engine)."),
        worktree: z
          .boolean()
          .optional()
          .describe(
            "Create an isolated Git worktree and branch agent-pilot/<taskId>. Recommended for parallel or high-risk tasks.",
          ),
        isolateContext: z
          .boolean()
          .optional()
          .describe(
            "Isolate user-level context/extensions/MCP servers from the worker. Defaults to true.",
          ),
        keepProjectContext: z
          .boolean()
          .optional()
          .describe(
            "Keep repository AGENTS.md/CLAUDE.md while still disabling extensions and Kander rules injection. Defaults to false.",
          ),
        wait: z
          .boolean()
          .optional()
          .describe(
            "Wait for completion up to waitTimeoutSeconds (default true). Set false for parallel async dispatch.",
          ),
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
        maxPmqaRounds: MaxReviewRoundsSchema.optional().describe(
          "Circuit-breaker limit for failed Stage 1 PMQA review rounds (1-5, defaults to review.pmqa.maxRounds).",
        ),
        maxSecurityRounds: MaxReviewRoundsSchema.optional().describe(
          "Circuit-breaker limit for failed Stage 2 Security review rounds (1-5, defaults to review.security.maxRounds).",
        ),
        maxReviewRounds: MaxReviewRoundsSchema.optional().describe(
          "Deprecated shared circuit-breaker limit; applies to both PMQA and Security when per-role limits are omitted.",
        ),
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
          engine: args.engine,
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
          maxPmqaRounds: args.maxPmqaRounds,
          maxSecurityRounds: args.maxSecurityRounds,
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
        return jsonTextResult({
          task: summarizeTask(task, runner.getReviewGate(task)),
          lastRun: task.runs[task.runs.length - 1],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 3. pilot_resume
  server.registerTool(
    "pilot_resume",
    {
      title: "Resume CLI Worker Session",
      description:
        "Resume an existing worker task in-place on the same engine using its persisted session for targeted rework or follow-up instructions. Also use this to answer a `blocked` task's question and resume it in-place. Rejects if the task is still running.",
      inputSchema: {
        taskId: z.string().min(1).describe("Existing Agent Pilot task ID."),
        message: z
          .string()
          .min(1)
          .describe("Targeted rework findings or follow-up instructions."),
        tier: ModelTierSchema.optional().describe(
          "Optional tier override (e.g. 'large' to escalate rework to a stronger model).",
        ),
        model: z
          .string()
          .trim()
          .max(512)
          .optional()
          .describe("Optional explicit model override for this rework round."),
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
        return jsonTextResult({
          task: summarizeTask(task, runner.getReviewGate(task)),
          lastRun: task.runs[task.runs.length - 1],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 4. pilot_status
  server.registerTool(
    "pilot_status",
    {
      title: "Get CLI Worker Status",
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
          const tasks = runner.store.listTasks().map((t) => summarizeTask(t, runner.getReviewGate(t)));
          return jsonTextResult({ tasks, total: tasks.length });
        }
        const task = runner.store.getTask(args.taskId);
        if (!task) {
          return errorResult(new Error(`Task not found: ${args.taskId}`));
        }
        const events = runner.store.readEvents(args.taskId, args.eventLimit ?? 60);
        const stderrTail = runner.store.readStderrTail(args.taskId, 4096);
        const diff = runner.getDiff(args.taskId);
        return jsonTextResult({
          task,
          events,
          stderrTail,
          reviewGate: runner.getReviewGate(task, diff.reviewWhitelist),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 5. pilot_wait
  server.registerTool(
    "pilot_wait",
    {
      title: "Wait for CLI Workers",
      description:
        "Block until one or more asynchronously dispatched tasks settle or timeoutSeconds elapses. A `blocked` task has settled awaiting input; answer it with `pilot_resume`.",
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
          tasks: res.tasks.map((t) => summarizeTask(t, runner.getReviewGate(t))),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 6. pilot_stop
  server.registerTool(
    "pilot_stop",
    {
      title: "Stop CLI Worker",
      description: "Stop a running worker process cleanly (SIGTERM then SIGKILL fallback).",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID to stop."),
      },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(args.taskId);
        return jsonTextResult({ task: summarizeTask(task, runner.getReviewGate(task)) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 7. pilot_diff
  server.registerTool(
    "pilot_diff",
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
        const task = runner.store.getTask(args.taskId);
        if (!task) return errorResult(new Error(`Task not found: ${args.taskId}`));
        return jsonTextResult({
          ...diff,
          reviewGate: runner.getReviewGate(task, diff.reviewWhitelist),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 8. pilot_record_pmqa / pilot_record_security (shared registration builder)
  const registerReviewRecordTool = (spec: {
    name: string;
    title: string;
    description: string;
    role: ReviewRole;
    inputSchema: Record<string, z.ZodTypeAny>;
  }): void => {
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
      },
      async (args) => {
        try {
          const input = args as unknown as ReviewToolArgs;
          const res = runner.recordReview(input.taskId, toReviewRoundInput(spec.role, input));
          return jsonTextResult({
            task: summarizeTask(res.task, res.reviewGate),
            circuitBreakerHit: res.circuitBreakerHit,
            reviewGate: res.reviewGate,
            roleGate:
              spec.role === "PMQA" ? res.reviewGate.pmqa : res.reviewGate.security,
          });
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  };

  registerReviewRecordTool({
    name: "pilot_record_pmqa",
    title: "Record Stage 1 PMQA Review Round",
    description:
      "Record a Stage 1 PMQA review round verdict and findings on a task (optionally recording reviewer engine/model and securitySurface), tracking the PMQA gate and circuit breaker.",
    role: "PMQA",
    inputSchema: PMQA_REVIEW_INPUT_SCHEMA,
  });

  registerReviewRecordTool({
    name: "pilot_record_security",
    title: "Record Stage 2 Security Review Round",
    description:
      "Record a Stage 2 Security review round verdict and findings on a task (optionally recording reviewer engine/model), tracking the Security gate and circuit breaker.",
    role: "Security",
    inputSchema: SECURITY_REVIEW_INPUT_SCHEMA,
  });

  // 9. pilot_cleanup
  server.registerTool(
    "pilot_cleanup",
    {
      title: "Cleanup Task Worktree",
      description:
        "Remove an isolated Git worktree (and optionally its agent-pilot/<taskId> branch) after verification and merge.",
      inputSchema: {
        taskId: z.string().min(1),
        deleteBranch: z.boolean().optional().describe("Delete agent-pilot/<taskId> branch too."),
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
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
          removedWorktree: res.removedWorktree,
          deletedBranch: res.deletedBranch,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 10. pilot_config_get
  server.registerTool(
    "pilot_config_get",
    {
      title: "Get Agent Pilot Configuration",
      description:
        "Inspect effective Agent Pilot configuration: plan, tiers (small, large, research), review roles (pmqa, security), execution defaults, and available engines/models. Merges global config with any project .agent-pilot.json overlay (or legacy .pi-pilot.json).",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional project directory to resolve the project overlay."),
      },
    },
    async (args) => {
      try {
        const effective = runner.getEffectiveConfig(args.cwd);
        return jsonTextResult({
          config: effective.config,
          globalConfig: effective.globalConfig,
          projectConfig: effective.projectConfig,
          globalPath: effective.globalPath,
          projectOverlayPath: effective.projectOverlayPath,
          hasProjectOverlay: effective.hasProjectOverlay,
          engines: runner.listEngines(args.cwd),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 11. pilot_config_set
  server.registerTool(
    "pilot_config_set",
    {
      title: "Update Agent Pilot Global Configuration",
      description:
        "Update and persist global Agent Pilot configuration (plan, tiers.small/large/research, review.pmqa/security, defaults), including per-stage engine ('pi', 'claude', 'codex', 'agy'), model, thinking, and agyModel ('auto' | 'inherit' | 'pro' | 'flash' | 'flash_lite'). review.pmqa/security also support policy ('auto' | 'required' | 'skip'), requiredForCompletion (default true; at least one role must stay required), and maxRounds (1-5 failed rounds circuit breaker). Pass empty string '' for model, thinking, or agyModel to clear back to auto/inherit.",
      inputSchema: AgentPilotConfigPatchSchema.shape,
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

  // 12. pilot_console (Interactive Desktop Console MCP App)
  registerAppTool(
    server,
    "pilot_console",
    {
      title: "Agent Pilot",
      description:
        "Open the interactive Agent Pilot desktop console to monitor live CLI workers across engines, inspect tool timelines and diffs, open changed files, stop/resume tasks, and track reviews.",
      inputSchema: {
        selectedTaskId: z.string().optional().describe("Optional task ID to focus initially."),
      },
      _meta: {
        ui: {
          resourceUri: CONSOLE_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Agent Pilot" },
            { type: "global", title: "Agent Pilot" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const tasks = runner.store.listTasks().map((t) => summarizeTask(t, runner.getReviewGate(t)));
        const runningCount = tasks.filter((t) => t.status === "running").length;
        const blockedCount = tasks.filter((t) => t.status === "blocked").length;
        const selectedTaskId = args.selectedTaskId ?? tasks[0]?.taskId;
        return jsonTextResult(
          {
            tasks,
            selectedTaskId,
            generatedAt: new Date().toISOString(),
          },
          `Agent Pilot Console: ${tasks.length} task(s) (${runningCount} running${blockedCount > 0 ? `, ${blockedCount} blocked` : ""}).`,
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
      description: "Internal UI tool: list all Agent Pilot tasks.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => {
      try {
        const tasks = runner.store.listTasks().map((t) => summarizeTask(t, runner.getReviewGate(t)));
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
          reviewGate: runner.getReviewGate(task, diff.reviewWhitelist),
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
      description: "Internal UI tool: stop a running CLI worker.",
      inputSchema: { taskId: z.string().min(1) },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(args.taskId);
        return jsonTextResult({ task: summarizeTask(task, runner.getReviewGate(task)) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_resume_task",
    {
      title: "App Resume Task",
      description: "Internal UI tool: send a follow-up prompt to resume a CLI worker.",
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
        return jsonTextResult({ task: summarizeTask(task, runner.getReviewGate(task)) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_get_config",
    {
      title: "App Get Config",
      description:
        "Internal UI tool: load global Agent Pilot configuration, config path, and all execution engines with their models.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => {
      try {
        const effective = runner.getEffectiveConfig();
        return jsonTextResult({
          config: effective.globalConfig,
          globalPath: effective.globalPath,
          engines: runner.listEngines(),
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
      description: "Internal UI tool: save global Agent Pilot configuration from desktop console.",
      inputSchema: AgentPilotConfigPatchSchema.shape,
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
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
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
