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
  AcceptableModelIdSchema,
  AgentPilotConfigPatchSchema,
  AttachableStageSchema,
  ExecutionEngineSchema,
  MaxReviewRoundsSchema,
  ModelTierSchema,
  RunStageSchema,
  ThinkingLevelSchema,
} from "./config.js";
import { assertSafeProjectId } from "./project.js";
import { buildAgyExecutionContext, type AgentRunner } from "./runner.js";
import type {
  ExecutionEngine,
  ReviewDisposition,
  ReviewFinding,
  ReviewGateSummary,
  ReviewRole,
  ReviewRound,
  ReviewVerdict,
  TaskRecord,
  UsageSummary,
} from "./types.js";

export const CONSOLE_RESOURCE_URI = "ui://agent-pilot/console.html";

export interface ServerOptions {
  uiHtmlPath: string;
}

/** Required project cwd shared by every model-facing pilot_* task tool. */
const REQUIRED_CWD_FIELD = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Required absolute path inside the project (Git repository) that owns the task. Resolved to the canonical project identity for strict task-ownership checks.",
  );

const OPTIONAL_PROJECT_ID_FIELD = z
  .string()
  .trim()
  .max(128)
  .optional()
  .describe(
    "Optional owning projectId. When provided, the task must belong to this project.",
  );

function summarizeTask(task: TaskRecord, reviewGate?: ReviewGateSummary) {
  const lastRun = task.runs[task.runs.length - 1];
  const lastReview = task.reviews[task.reviews.length - 1];
  const pmqaReviewCount = task.reviews.filter((r) => r.role === "PMQA").length;
  const securityReviewCount = task.reviews.filter((r) => r.role === "Security").length;
  const activeRun =
    task.status === "running"
      ? ([...task.runs].reverse().find((r) => r.status === "running") ?? lastRun)
      : undefined;
  const activeEngine: ExecutionEngine | undefined =
    task.status === "running" ? (activeRun?.engine ?? task.engine) : undefined;
  const enginesUsed: ExecutionEngine[] = [];
  const pushEngine = (eng?: ExecutionEngine) => {
    if (eng && !enginesUsed.includes(eng)) enginesUsed.push(eng);
  };
  pushEngine(task.engine);
  for (const run of task.runs) pushEngine(run.engine);
  for (const review of task.reviews) pushEngine(review.reviewerEngine);

  const totalToolCallCount = task.runs.reduce((acc, run) => acc + (run.toolCallCount ?? 0), 0);
  const totalUsage: UsageSummary | null =
    task.runs.length === 0
      ? null
      : task.runs.reduce<UsageSummary>(
          (acc, run) => ({
            input: acc.input + (run.usage?.input ?? 0),
            output: acc.output + (run.usage?.output ?? 0),
            cacheRead: acc.cacheRead + (run.usage?.cacheRead ?? 0),
            cacheWrite: acc.cacheWrite + (run.usage?.cacheWrite ?? 0),
            totalTokens: acc.totalTokens + (run.usage?.totalTokens ?? 0),
            costTotal: acc.costTotal + (run.usage?.costTotal ?? 0),
          }),
          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 },
        );

  return {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    engine: task.engine,
    model: task.model,
    modelTier: task.modelTier,
    ...(task.tierReason ? { tierReason: task.tierReason } : {}),
    modelSource: task.modelSource,
    agyModel: task.agyModel,
    activeStage: task.activeStage,
    activeEngine,
    enginesUsed,
    thinking: task.thinking,
    taskKind: task.taskKind,
    cwd: task.cwd,
    projectId: task.projectId,
    projectName: task.projectName,
    projectRoot: task.projectRoot,
    repoRoot: task.repoRoot,
    workdir: task.worktreePath ?? task.cwd,
    worktree: task.worktree,
    worktreePath: task.worktreePath,
    branch: task.branch,
    baseBranch: task.baseBranch,
    baseCommit: task.baseCommit,
    mergedAt: task.mergedAt,
    mergeCommit: task.mergeCommit,
    mergeStrategy: task.mergeStrategy,
    mergedIntoBranch: task.mergedIntoBranch,
    pushedAt: task.pushedAt,
    pushedRemote: task.pushedRemote,
    pushedBranch: task.pushedBranch,
    prUrl: task.prUrl,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    runCount: task.runs.length,
    toolCallCount: lastRun?.toolCallCount ?? 0,
    toolErrorCount: lastRun?.toolErrorCount ?? 0,
    totalToolCallCount,
    stopReason: lastRun?.stopReason,
    usage: lastRun?.usage ?? null,
    totalUsage,
    finalResponsePreview: lastRun?.finalResponse
      ? lastRun.finalResponse.slice(0, 600)
      : undefined,
    lastError: task.lastError,
    blocked: task.blocked,
    overlapWarnings: task.overlapWarnings,
    cleanedUpAt: task.cleanedUpAt,
    archivedAt: task.archivedAt,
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
  runNumber: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional attached stage run number associated with this review round."),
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
  cwd: REQUIRED_CWD_FIELD,
  verdict: sharedReviewInputFields.verdict,
  reviewedCommit: sharedReviewInputFields.reviewedCommit,
  summary: sharedReviewInputFields.summary,
  ...securitySurfaceInputFields,
  dispositions: sharedReviewInputFields.dispositions,
  reviewerEngine: sharedReviewInputFields.reviewerEngine,
  reviewerModel: sharedReviewInputFields.reviewerModel,
  runNumber: sharedReviewInputFields.runNumber,
  findings: sharedReviewInputFields.findings,
  nonBlocking: sharedReviewInputFields.nonBlocking,
};

/** Input shape accepted by the Security record tool (no surface flag of its own). */
const SECURITY_REVIEW_INPUT_SCHEMA: Record<string, z.ZodTypeAny> = {
  taskId: sharedReviewInputFields.taskId,
  cwd: REQUIRED_CWD_FIELD,
  verdict: sharedReviewInputFields.verdict,
  reviewedCommit: sharedReviewInputFields.reviewedCommit,
  summary: sharedReviewInputFields.summary,
  dispositions: sharedReviewInputFields.dispositions,
  reviewerEngine: sharedReviewInputFields.reviewerEngine,
  reviewerModel: sharedReviewInputFields.reviewerModel,
  runNumber: sharedReviewInputFields.runNumber,
  findings: sharedReviewInputFields.findings,
  nonBlocking: sharedReviewInputFields.nonBlocking,
};

/** Wire shape of a `pilot_record_*` tool call, minus the fixed role. */
interface ReviewToolArgs {
  taskId: string;
  cwd: string;
  verdict: ReviewVerdict;
  reviewedCommit?: string;
  summary: string;
  securitySurface?: boolean;
  securitySurfaceReason?: string;
  dispositions?: ReviewDisposition[];
  reviewerEngine?: ExecutionEngine;
  reviewerModel?: string;
  runNumber?: number;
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
    runNumber: args.runNumber,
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
      title: "Dispatch Task Card",
      description:
        "Open a task card for either a local CLI worker (pi, claude, or codex) or a native Antigravity ('agy') host task with a frozen Git baseline, mandatory Git worktree isolation for all write-capable tasks, a structured brief, and live event tracking. Write-capable tasks (toolProfile 'code' or 'custom') always run on an isolated agent-pilot/<taskId> worktree; toolProfile 'read_only' runs in-place by default. For 'agy', returns the persisted task, workdir, brief, and agyExecution context so the host executes natively and reports status via pilot_update_task.",
      inputSchema: {
        title: z.string().min(1).describe("Short imperative task title."),
        cwd: z.string().trim().min(1).describe("Absolute path to the target project directory."),
        engine: ExecutionEngineSchema.optional().describe(
          "Execution engine override ('pi' | 'claude' | 'codex' | 'agy'). CLI engines spawn a worker subprocess; 'agy' opens a host-managed task card (with worktree isolation for write tasks) and returns agyExecution context.",
        ),
        tier: ModelTierSchema.describe(
          "Required worker tier chosen autonomously by the controller ('small' | 'large' | 'research'). Evaluate 5 dimensions: Scope (cross-module / >3 files), Contract (public API / schema / persistence / lifecycle / CLI), State (concurrency / caching / migration / retry / ordering), Security (auth / permissions / untrusted input / external command / path / secrets), Uncertainty (unclear root cause / fuzzy requirements / risky refactor). Choose 'large' if ANY applies or when uncertain; choose 'small' only when all 5 are low-risk and bounded; choose 'research' for standalone read_only tasks.",
        ),
        tierReason: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .optional()
          .describe(
            "Optional concise (1-sentence, max 300 chars) rationale explaining why this tier was selected.",
          ),
        model: AcceptableModelIdSchema.optional().describe(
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
            "Worktree isolation is mandatory for write-capable tasks ('code'/'custom' tool profiles): passing worktree=false is rejected and the task always runs on an isolated agent-pilot/<taskId> worktree. For toolProfile 'read_only', defaults to false (run in-place); pass worktree=true to force isolation.",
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
          tierReason: args.tierReason,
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
        const lastRun = task.runs[task.runs.length - 1];
        const workdir = task.worktreePath ?? task.cwd;
        return jsonTextResult({
          task: summarizeTask(task, runner.getReviewGate(task)),
          lastRun,
          workdir,
          ...(task.engine === "agy" && lastRun
            ? {
                brief: runner.store.readBrief(task.taskId, task.projectId),
                agyExecution: buildAgyExecutionContext(task, lastRun),
              }
            : {}),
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
      title: "Resume Task Session",
      description:
        "Resume an existing task in-place on the same engine (CLI worker via its persisted session, or native 'agy' task via a new rework run) for targeted rework or follow-up instructions. Also use this to answer a `blocked` task's question and resume it in-place. Rejects if the task is still running. The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().min(1).describe("Existing Agent Pilot task ID."),
        cwd: REQUIRED_CWD_FIELD,
        message: z
          .string()
          .min(1)
          .describe("Targeted rework findings or follow-up instructions."),
        tier: ModelTierSchema.optional().describe(
          "Optional tier override (e.g. 'large' to escalate rework to a stronger model).",
        ),
        model: AcceptableModelIdSchema.optional().describe(
          "Optional explicit model override for this rework round.",
        ),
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
        const lastRun = task.runs[task.runs.length - 1];
        const workdir = task.worktreePath ?? task.cwd;
        return jsonTextResult({
          task: summarizeTask(task, runner.getReviewGate(task)),
          lastRun,
          workdir,
          ...(task.engine === "agy" && lastRun
            ? { agyExecution: buildAgyExecutionContext(task, lastRun) }
            : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 3b. pilot_run_stage
  server.registerTool(
    "pilot_run_stage",
    {
      title: "Attach Stage Run to Existing Task",
      description:
        "Attach a read-only sub-stage ('pmqa', 'security', 'plan', or 'research') to an existing parent task card instead of creating a separate task card. CLI engines execute in the parent's workdir with read_only tools and an isolated session directory; 'agy' opens a host-managed stage run and returns agyExecution context. Preserves the parent task's engine, model, session, and pre-stage status.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Parent Agent Pilot task ID."),
        stage: AttachableStageSchema.describe(
          "Stage to attach to the parent task ('pmqa' | 'security' | 'plan' | 'research').",
        ),
        prompt: z.string().min(1).describe("Instructions/prompt for the attached stage run."),
        engine: ExecutionEngineSchema.optional().describe(
          "Optional engine override ('pi' | 'claude' | 'codex' | 'agy'); defaults to configured stage engine.",
        ),
        model: AcceptableModelIdSchema.optional().describe(
          "Optional explicit model override for this stage run.",
        ),
        thinking: ThinkingLevelSchema.optional().describe(
          "Optional thinking/reasoning effort level for CLI stage runs.",
        ),
        isolateContext: z
          .boolean()
          .optional()
          .describe("Isolate user-level context/extensions/MCP servers (inherits parent default)."),
        keepProjectContext: z
          .boolean()
          .optional()
          .describe("Keep repository AGENTS.md/CLAUDE.md (inherits parent default)."),
        wait: z
          .boolean()
          .optional()
          .describe("Wait for CLI stage run completion (default true)."),
        waitTimeoutSeconds: z.number().int().min(1).max(1800).optional(),
        maxRuntimeSeconds: z.number().int().min(10).max(7200).optional(),
      },
    },
    async (args) => {
      try {
        const res = await runner.runStage(args);
        return jsonTextResult({
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
          run: res.run,
          workdir: res.workdir,
          ...(res.agyExecution ? { agyExecution: res.agyExecution } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 3c. pilot_update_task
  server.registerTool(
    "pilot_update_task",
    {
      title: "Update Host-Managed Task or Stage",
      description:
        "Report lifecycle transitions, summaries, blocked escalations, or timeline events for a native 'agy' task or an attached host-managed stage run. Refuses manual status overrides while a CLI subprocess is running or on CLI-managed primary runs (use eventMessage alone to append a timeline note on a CLI task).",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Target Agent Pilot task ID."),
        status: z
          .enum(["running", "blocked", "completed", "failed", "stopped"])
          .optional()
          .describe("New lifecycle status for a host-managed task or attached stage run."),
        stage: RunStageSchema.optional().describe(
          "Optional stage ('implement' | 'rework' | 'pmqa' | 'security' | 'plan' | 'research') targeted by this update.",
        ),
        model: AcceptableModelIdSchema.optional().describe(
          "Optional concrete model name used by the host execution.",
        ),
        summary: z
          .string()
          .trim()
          .max(8000)
          .optional()
          .describe("Concise outcome summary stored on the run and emitted to the timeline."),
        finalResponse: z
          .string()
          .max(64000)
          .optional()
          .describe("Full final response text for the run."),
        error: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe("Failure or stop reason when status is 'failed' or 'stopped'."),
        eventMessage: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe("Optional progress note appended as a system timeline event."),
        blocked: z
          .object({
            reason: z
              .enum(["forbidden_file", "ambiguous_requirement", "missing_prerequisite", "other"])
              .optional(),
            question: z.string().trim().min(1).max(2000),
            options: z.array(z.string().trim().max(500)).max(10).optional(),
            affectedFiles: z.array(z.string().trim().max(512)).max(50).optional(),
          })
          .optional()
          .describe("Required escalation details when status is 'blocked'."),
      },
    },
    async (args) => {
      try {
        const res = runner.updateTask(args);
        return jsonTextResult({
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
          run: res.run,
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
        "Inspect one task in detail (with recent tool timeline and stderr tail) or list every task of the project resolved from the required `cwd`. Strictly project-scoped: tasks from other projects are never returned.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().optional().describe("Omit to list all tasks of `cwd`'s project."),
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
        const project = runner.resolveProjectScope(args.cwd);
        if (!args.taskId) {
          const tasks = runner.store
            .listTasks(project.projectId)
            .map((t) => summarizeTask(t, runner.getReviewGate(t)));
          return jsonTextResult({ project, tasks, total: tasks.length });
        }
        const task = runner.assertTaskInProject(args.taskId, { cwd: args.cwd });
        const events = runner.store.readEvents(args.taskId, args.eventLimit ?? 60, project.projectId);
        const stderrTail = runner.store.readStderrTail(args.taskId, 4096, project.projectId);
        const diff = runner.getDiff(args.taskId, false, { projectId: project.projectId });
        const gitState = runner.getGitState(args.taskId, { projectId: project.projectId });
        return jsonTextResult({
          project,
          task,
          events,
          stderrTail,
          gitState,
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
        "Block until one or more asynchronously dispatched tasks settle or timeoutSeconds elapses. A `blocked` task has settled awaiting input; answer it with `pilot_resume`. Every `taskId` must belong to the project resolved from the required `cwd`; ownership is verified before waiting.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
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
        const project = runner.resolveProjectScope(args.cwd);
        for (const taskId of args.taskIds) {
          runner.assertTaskInProject(taskId, { cwd: args.cwd });
        }
        const res = await runner.waitForTasks(args.taskIds, args.timeoutSeconds ?? 300, {
          projectId: project.projectId,
        });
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
      description:
        "Stop a running worker process cleanly (SIGTERM then SIGKILL fallback). The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID to stop."),
        cwd: REQUIRED_CWD_FIELD,
      },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(args.taskId, { cwd: args.cwd });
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
        "Compute changed files since the frozen baseCommit, flag forbidden-file violations, and evaluate the review trigger whitelist. The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID."),
        cwd: REQUIRED_CWD_FIELD,
        includePatch: z
          .boolean()
          .optional()
          .describe("Include unified git diff patch (truncated to 64 KiB). Defaults to false."),
      },
    },
    async (args) => {
      try {
        const task = runner.assertTaskInProject(args.taskId, { cwd: args.cwd });
        const diff = runner.getDiff(args.taskId, Boolean(args.includePatch), {
          projectId: task.projectId,
        });
        return jsonTextResult({
          ...diff,
          gitState: runner.getGitState(args.taskId, { projectId: task.projectId }),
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
          const res = runner.recordReview(input.taskId, toReviewRoundInput(spec.role, input), {
            cwd: input.cwd,
          });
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
        "Remove an isolated Git worktree (and optionally its agent-pilot/<taskId> branch) after verification and merge. The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().min(1),
        cwd: REQUIRED_CWD_FIELD,
        deleteBranch: z.boolean().optional().describe("Delete agent-pilot/<taskId> branch too."),
        force: z
          .boolean()
          .optional()
          .describe("Force removal even if uncommitted changes or unmerged branch remain."),
      },
    },
    async (args) => {
      try {
        const res = runner.cleanupTask(
          args.taskId,
          {
            deleteBranch: args.deleteBranch,
            force: args.force,
          },
          { cwd: args.cwd },
        );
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
        "Update and persist global Agent Pilot configuration (plan, tiers.small/large/research, review.pmqa/security, defaults), including per-stage engine ('pi', 'claude', 'codex', 'agy'), model, thinking, and agyModel ('auto' | 'inherit' | 'pro' | 'flash' | 'flash_lite'). review.pmqa/security also support policy ('auto' | 'required' | 'skip'), requiredForCompletion (default true; at least one role must stay required), and maxRounds (1-5 failed rounds circuit breaker). Pass empty string '' for model, thinking, or agyModel to clear back to auto/inherit. Git worktree isolation is mandatory for all write-capable tasks and cannot be disabled: defaults.worktree=false is rejected.",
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

  // 12. pilot_commit — pre-review commit gate
  server.registerTool(
    "pilot_commit",
    {
      title: "Commit Worktree Changes",
      description:
        "Commit the worktree changes of a worktree-backed task cleanly on its agent-pilot/<taskId> branch (Conventional Commit message, optional path allowlist) before recording a review, so reviewedCommit matches the audited snapshot. The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().trim().min(1).max(512),
        cwd: REQUIRED_CWD_FIELD,
        message: z.string().trim().min(1).max(4000),
        paths: z.array(z.string()).max(500).optional().describe("Optional relative paths to stage; omit to stage all changes."),
      },
    },
    async (args) => {
      try {
        const res = runner.commitTask(
          args.taskId,
          { message: args.message, paths: args.paths },
          { cwd: args.cwd },
        );
        return jsonTextResult({
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
          commitSha: res.commitSha,
          branch: res.branch,
          gitState: res.gitState,
          diff: res.diff,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 13. pilot_merge — review-gated integration
  server.registerTool(
    "pilot_merge",
    {
      title: "Merge Task Branch",
      description:
        "Integrate a worktree-backed task branch after the review gate closes: local merge/squash/ff-only into a target branch with optional worktree+branch cleanup, or an opt-in push + GitHub PR creation (createPr=true requires push=true). Never force-pushes. The task must belong to the project resolved from the required `cwd`.",
      inputSchema: {
        taskId: z.string().trim().min(1).max(512),
        cwd: REQUIRED_CWD_FIELD,
        targetBranch: z.string().trim().min(1).max(256).optional().describe("Branch to merge into (defaults to the task's baseBranch or repo HEAD branch)."),
        strategy: z.enum(["merge", "squash", "ff-only"]).optional().describe("Merge strategy (default 'merge')."),
        commitMessage: z.string().trim().max(4000).optional().describe("Merge/squash commit message."),
        cleanup: z.boolean().optional().describe("Remove the worktree and branch after a successful local merge (default true in merge mode, false in PR mode)."),
        push: z.boolean().optional().describe("Push the merged target branch (local merge) or the task branch (PR mode). Required for createPr."),
        remote: z.string().trim().max(64).optional().describe("Git remote name (default 'origin')."),
        createPr: z.boolean().optional().describe("Opt-in: open a GitHub PR instead of merging locally."),
        prTitle: z.string().trim().max(512).optional().describe("PR title (defaults to the task title)."),
        prBody: z.string().trim().max(16000).optional().describe("PR body (defaults to a generated summary)."),
        prDraft: z.boolean().optional().describe("Open the PR as a draft."),
        prBase: z.string().trim().min(1).max(256).optional().describe("PR base branch."),
      },
    },
    async (args) => {
      try {
        const res = runner.mergeTask(args.taskId, args, { cwd: args.cwd });
        return jsonTextResult({
          task: summarizeTask(res.task, res.reviewGate),
          mode: res.mode,
          mergeCommit: res.mergeCommit,
          targetBranch: res.targetBranch,
          strategy: res.strategy,
          prUrl: res.prUrl,
          pushedRemote: res.pushedRemote,
          pushedBranch: res.pushedBranch,
          removedWorktree: res.removedWorktree,
          deletedBranch: res.deletedBranch,
          gitState: res.gitState,
          reviewGate: res.reviewGate,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 14. pilot_console (Interactive Desktop Console MCP App)
  registerAppTool(
    server,
    "pilot_console",
    {
      title: "Agent Pilot",
      description:
        "Open the interactive Agent Pilot desktop console to monitor live CLI workers across engines and projects, inspect tool timelines and diffs, open changed files, stop/resume tasks, and track reviews. `cwd`, `projectId`, and `selectedTaskId` are all optional so the bare entrypoint always works.",
      inputSchema: {
        cwd: z
          .string()
          .trim()
          .max(4096)
          .optional()
          .describe("Optional project directory whose project is preselected in the switcher."),
        projectId: z
          .string()
          .trim()
          .max(128)
          .optional()
          .describe("Optional project to select ('all' for the cross-project view)."),
        selectedTaskId: z.string().optional().describe("Optional task ID to focus initially."),
        includeArchived: z
          .boolean()
          .optional()
          .describe(
            "Include archived tasks in the task list (default true). Pass false to omit tasks with archivedAt set.",
          ),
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
        const projects = runner.store.listProjects();
        let selectedProjectId: string;
        if (typeof args.cwd === "string" && args.cwd.trim().length > 0) {
          const project = runner.resolveProjectScope(args.cwd);
          if (!projects.some((p) => p.projectId === project.projectId)) {
            projects.unshift({
              ...project,
              taskCount: 0,
              runningCount: 0,
              blockedCount: 0,
              archivedCount: 0,
            });
          }
          selectedProjectId = project.projectId;
        } else if (args.projectId !== undefined && args.projectId !== "") {
          if (args.projectId === "all") {
            selectedProjectId = "all";
          } else {
            assertSafeProjectId(args.projectId);
            selectedProjectId = args.projectId;
          }
        } else if (args.selectedTaskId) {
          const task = runner.store.getTask(args.selectedTaskId);
          selectedProjectId = task?.projectId ?? projects[0]?.projectId ?? "all";
        } else {
          selectedProjectId = projects[0]?.projectId ?? "all";
        }
        const includeArchived = args.includeArchived ?? true;
        const tasks = (
          selectedProjectId === "all"
            ? runner.store.listTasks(undefined, { includeArchived })
            : runner.store.listTasks(selectedProjectId, { includeArchived })
        ).map((t) => summarizeTask(t, runner.getReviewGate(t)));
        const runningCount = tasks.filter((t) => t.status === "running").length;
        const blockedCount = tasks.filter((t) => t.status === "blocked").length;
        const selectedTaskId = args.selectedTaskId ?? tasks[0]?.taskId;
        return jsonTextResult(
          {
            tasks,
            projects,
            selectedProjectId,
            selectedTaskId,
            generatedAt: new Date().toISOString(),
          },
          `Agent Pilot Console: ${tasks.length} task(s) (${runningCount} running${
            blockedCount > 0 ? `, ${blockedCount} blocked` : ""
          }).`,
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
      description: "Internal UI tool: list Agent Pilot tasks plus every project summary.",
      inputSchema: {
        projectId: z
          .string()
          .trim()
          .max(128)
          .optional()
          .describe("Filter by projectId ('all' or omitted returns every task)."),
        cwd: z
          .string()
          .trim()
          .max(4096)
          .optional()
          .describe("Optional project directory overriding projectId filtering."),
        includeArchived: z
          .boolean()
          .optional()
          .describe(
            "Include archived tasks (default true). Pass false to omit tasks with archivedAt set.",
          ),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const projects = runner.store.listProjects();
        let activeProjectId = "all";
        if (typeof args.cwd === "string" && args.cwd.trim().length > 0) {
          activeProjectId = runner.resolveProjectScope(args.cwd).projectId;
        } else if (args.projectId !== undefined && args.projectId !== "" && args.projectId !== "all") {
          assertSafeProjectId(args.projectId);
          activeProjectId = args.projectId;
        }
        const includeArchived = args.includeArchived ?? true;
        const tasks = (
          activeProjectId === "all"
            ? runner.store.listTasks(undefined, { includeArchived })
            : runner.store.listTasks(activeProjectId, { includeArchived })
        ).map((t) => summarizeTask(t, runner.getReviewGate(t)));
        return jsonTextResult({ tasks, projects, activeProjectId, generatedAt: new Date().toISOString() });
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
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const scope = args.projectId ? { projectId: args.projectId } : {};
        const task = runner.assertTaskInProject(args.taskId, scope);
        const events = runner.store.readEvents(args.taskId, 150, task.projectId);
        const brief = runner.store.readBrief(args.taskId, task.projectId);
        const stderrTail = runner.store.readStderrTail(args.taskId, 8192, task.projectId);
        const diff = runner.getDiff(args.taskId, Boolean(args.includePatch), {
          projectId: task.projectId,
        });
        // Enrich files with absolute paths for com.google.antigravity/toggle-aux-pane.
        // Use `diff.workdir` so cleaned-up worktrees resolve files inside `repoRoot`.
        const filesWithAbs = diff.files.map((f) => ({
          ...f,
          absolutePath: path.join(diff.workdir, f.path),
        }));
        return jsonTextResult({
          task,
          events,
          brief,
          stderrTail,
          diff: { ...diff, files: filesWithAbs },
          gitState: runner.getGitState(args.taskId, { projectId: task.projectId }),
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
      inputSchema: { taskId: z.string().min(1), projectId: OPTIONAL_PROJECT_ID_FIELD },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = await runner.stopTask(
          args.taskId,
          args.projectId ? { projectId: args.projectId } : {},
        );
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
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const existing = runner.assertTaskInProject(
          args.taskId,
          args.projectId ? { projectId: args.projectId } : {},
        );
        if (existing.engine === "agy") {
          throw new Error(
            `Task "${args.taskId}" uses the native "agy" engine and resumes natively via Antigravity ("Send to Chat") rather than spawning a CLI worker.`,
          );
        }
        const task = await runner.resume({
          taskId: args.taskId,
          message: args.message,
          tier: args.tier,
          wait: false,
          ...(args.projectId ? { projectId: args.projectId } : {}),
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
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.cleanupTask(
          args.taskId,
          {
            deleteBranch: args.deleteBranch,
            force: args.force,
          },
          args.projectId ? { projectId: args.projectId } : {},
        );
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

  server.registerTool(
    "app_commit_task",
    {
      title: "App Commit Task",
      description: "Internal UI tool: commit worktree changes for a task (pre-review gate).",
      inputSchema: {
        taskId: z.string().min(1),
        message: z.string().min(1).max(4000),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.commitTask(
          args.taskId,
          { message: args.message },
          args.projectId ? { projectId: args.projectId } : {},
        );
        return jsonTextResult({
          task: summarizeTask(res.task, runner.getReviewGate(res.task)),
          commitSha: res.commitSha,
          branch: res.branch,
          gitState: res.gitState,
          diff: res.diff,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_merge_task",
    {
      title: "App Merge Task",
      description: "Internal UI tool: merge a task branch locally (strictly local; no push/createPr).",
      inputSchema: {
        taskId: z.string().min(1),
        targetBranch: z.string().trim().min(1).max(256).optional(),
        strategy: z.enum(["merge", "squash", "ff-only"]).optional(),
        commitMessage: z.string().trim().max(4000).optional(),
        cleanup: z.boolean().optional(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.mergeTask(
          args.taskId,
          {
            targetBranch: args.targetBranch,
            strategy: args.strategy,
            commitMessage: args.commitMessage,
            cleanup: args.cleanup,
            push: false,
            createPr: false,
          },
          args.projectId ? { projectId: args.projectId } : {},
        );
        return jsonTextResult({
          task: summarizeTask(res.task, res.reviewGate),
          mode: res.mode,
          mergeCommit: res.mergeCommit,
          targetBranch: res.targetBranch,
          strategy: res.strategy,
          removedWorktree: res.removedWorktree,
          deletedBranch: res.deletedBranch,
          gitState: res.gitState,
          reviewGate: res.reviewGate,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_archive_task",
    {
      title: "App Archive Task",
      description:
        "Internal UI tool: archive (or unarchive) a task. Archiving is a soft delete that keeps the audit history; running tasks are refused.",
      inputSchema: {
        taskId: z.string().min(1),
        archived: z.boolean(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const task = runner.archiveTask(
          args.taskId,
          args.archived,
          args.projectId ? { projectId: args.projectId } : {},
        );
        return jsonTextResult({ task: summarizeTask(task, runner.getReviewGate(task)) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_archive_completed",
    {
      title: "App Archive Completed Tasks",
      description:
        "Internal UI tool: batch-archive every settled completed task (merged, cleaned up, research, or a closed review gate on an in-place task). projectId 'all' or omitted sweeps every project; cwd overrides projectId scoping.",
      inputSchema: {
        projectId: OPTIONAL_PROJECT_ID_FIELD,
        cwd: z
          .string()
          .trim()
          .max(4096)
          .optional()
          .describe("Optional project directory overriding projectId scoping."),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const scope =
          typeof args.cwd === "string" && args.cwd.trim().length > 0
            ? { cwd: args.cwd }
            : args.projectId && args.projectId !== "all"
              ? { projectId: args.projectId }
              : {};
        return jsonTextResult(runner.archiveCompletedTasks(scope));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_delete_task",
    {
      title: "App Delete Task",
      description:
        "Internal UI tool: permanently delete a task directory. Requires explicit confirmDelete=true and refuses running tasks or tasks with an uncleaned worktree; prefer archiving to keep audit history.",
      inputSchema: {
        taskId: z.string().min(1),
        confirmDelete: z.boolean(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.deleteTask(
          args.taskId,
          { confirmDelete: args.confirmDelete },
          args.projectId ? { projectId: args.projectId } : {},
        );
        return jsonTextResult(res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
