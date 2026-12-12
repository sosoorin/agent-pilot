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
  AgyModelTierSchema,
  AttachableStageSchema,
  ExecutionEngineSchema,
  MaxReviewRoundsSchema,
  ModelTierSchema,
  RunStageSchema,
  ThinkingLevelSchema,
} from "./config.js";
import {
  MAX_COMPARE_CANDIDATES,
  MAX_RUBRIC_CRITERIA,
  MIN_COMPARE_CANDIDATES,
  MIN_RUBRIC_CRITERIA,
} from "./compare.js";
import { assertSafeProjectId } from "./project.js";
import { buildAgyExecutionContext, type AgentRunner } from "./runner.js";
import type {
  ExecutionEngine,
  PlanGateSummary,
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

const TaskKindSchema = z.enum(["feature", "bug", "refactor", "perf", "chore", "research"]);

const EVIDENCE_REQUIREMENT_FIELD = z
  .string()
  .trim()
  .max(4000)
  .optional()
  .describe(
    "Optional concrete behavioral proof required before completion (e.g. failing-then-passing regression proof, before/after benchmark comparison, or contract parity checks).",
  );

function summarizeTask(
  task: TaskRecord,
  reviewGate?: ReviewGateSummary,
  planGate?: PlanGateSummary,
) {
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
  for (const rev of task.plan?.revisions ?? []) pushEngine(rev.plannerEngine);
  for (const rev of task.plan?.reviews ?? []) pushEngine(rev.reviewerEngine);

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
    ...(task.compareGroupId ? { compareGroupId: task.compareGroupId } : {}),
    ...(task.compareRole ? { compareRole: task.compareRole } : {}),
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
    planVersion: task.plan?.currentVersion ?? 0,
    planStatus:
      task.plan?.status ?? (task.toolProfile === "read_only" ? "skipped" : "none"),
    planGate: planGate
      ? {
          required: planGate.required,
          policy: planGate.policy,
          requireApproval: planGate.requireApproval,
          requirePlanReview: planGate.requirePlanReview,
          status: planGate.status,
          readyForExecution: planGate.readyForExecution,
          planReviewPassed: planGate.planReviewPassed,
          approved: planGate.approved,
          currentVersion: planGate.currentVersion,
          reviewRoundCount: planGate.reviewRoundCount,
          reviewFailCount: planGate.reviewFailCount,
          maxPlanReviewRounds: planGate.maxPlanReviewRounds,
          circuitBreakerHit: planGate.circuitBreakerHit,
          nextAction: planGate.nextAction,
          unresolvedCount: planGate.unresolvedItems.length,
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
const sharedReviewInputFields = {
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
    "Engine that performed the review (pi, claude, codex, agy-cli, or agy native).",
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
} satisfies Record<string, z.ZodTypeAny>;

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
const PMQA_REVIEW_INPUT_SCHEMA = {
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
} satisfies Record<string, z.ZodTypeAny>;

/** Input shape accepted by the Security record tool (no surface flag of its own). */
const SECURITY_REVIEW_INPUT_SCHEMA = {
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
} satisfies Record<string, z.ZodTypeAny>;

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

  const summarize = (
    task: TaskRecord,
    reviewGate?: ReviewGateSummary,
    planGate?: PlanGateSummary,
  ) =>
    summarizeTask(
      task,
      reviewGate ?? runner.getReviewGate(task),
      planGate ?? runner.getPlanGate(task),
    );

  // Register the interactive MCP App HTML resource
  registerAppResource(
    server,
    "Agent Pilot Console",
    CONSOLE_RESOURCE_URI,
    {
      description:
        "Interactive desktop console for orchestrating pi, claude, codex, and agy-cli CLI workers",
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
        "Inspect every supported execution engine (pi, claude, codex, agy-cli CLI binaries plus the native Antigravity 'agy' host engine): install state, version, thinking support, and available models/tiers.",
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

  // 1b. pilot_plan, pilot_record_plan, pilot_record_plan_review, pilot_approve_plan
  server.registerTool(
    "pilot_plan",
    {
      title: "Start Planning Stage",
      description:
        "Open a task card in the read-only Planning stage (1 Task = 1 Card) routed to the configured `plan` engine (defaults to native `agy` with `agyModel: \"pro\"`). Runs in-place with `read_only` tools before Plan Review (`pilot_record_plan_review`) and User Approval (`pilot_approve_plan`) promote the task into an isolated execution worktree via `pilot_dispatch(taskId, cwd)`.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        title: z.string().trim().min(1).max(500).describe("Short imperative task title."),
        goal: z
          .string()
          .trim()
          .min(1)
          .max(16000)
          .describe("Clear description of the desired change or goal to plan."),
        engine: ExecutionEngineSchema.optional().describe(
          "Optional planner engine override ('pi' | 'claude' | 'codex' | 'agy-cli' | 'agy'); defaults to config.plan.engine.",
        ),
        model: AcceptableModelIdSchema.optional().describe("Optional explicit model ID override."),
        thinking: ThinkingLevelSchema.optional().describe("Optional thinking/reasoning effort level."),
        extraContext: z
          .string()
          .max(32000)
          .optional()
          .describe("Additional background context or constraints."),
        taskKind: TaskKindSchema.optional().describe("Task category (default 'feature')."),
        evidenceRequirement: EVIDENCE_REQUIREMENT_FIELD,
        wait: z.boolean().optional().describe("Wait for CLI planning completion (default true)."),
        waitTimeoutSeconds: z.number().int().min(1).max(1800).optional(),
        maxRuntimeSeconds: z.number().int().min(10).max(7200).optional(),
      },
    },
    async (args) => {
      try {
        const res = await runner.startPlan(args);
        return jsonTextResult({
          task: summarize(res.task, undefined, res.planGate),
          lastRun: res.lastRun,
          workdir: res.workdir,
          planGate: res.planGate,
          ...(res.agyExecution
            ? {
                brief: runner.store.readBrief(res.task.taskId, res.task.projectId),
                agyExecution: res.agyExecution,
              }
            : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pilot_record_plan",
    {
      title: "Record Drafted Plan Revision",
      description:
        "Persist a structured plan revision (`v1`, `v2`, ...) on a planning task card, auto-settling any active host-managed `agy` `plan` run, updating `plan.md`, and invalidating prior approvals/older reviews. The task must belong to `cwd`'s project and not be frozen.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Planning task ID."),
        summary: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("Concise executive summary of the plan."),
        recommendedTier: ModelTierSchema.describe(
          "Recommended execution tier ('small' | 'large' | 'research').",
        ),
        tierReason: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .describe("Concise 1-sentence rationale for the recommended tier."),
        goal: z
          .string()
          .trim()
          .min(1)
          .max(16000)
          .optional()
          .describe("Refined task goal (defaults to prior goal)."),
        taskKind: TaskKindSchema.optional().describe("Task category."),
        steps: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(300),
              description: z.string().trim().min(1).max(4000),
              files: z.array(z.string().trim().min(1).max(512)).max(100).optional(),
            }),
          )
          .min(1)
          .max(100)
          .describe("Ordered implementation steps."),
        allowedFiles: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
        forbiddenFiles: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
        contract: z
          .string()
          .trim()
          .min(1)
          .max(16000)
          .describe("Frozen interface, schema, and behavior contract."),
        acceptanceCriteria: z
          .array(z.string().trim().min(1).max(2000))
          .min(1)
          .max(100)
          .describe("Testable acceptance criteria."),
        verificationCommand: z.string().trim().max(2000).optional(),
        evidenceRequirement: EVIDENCE_REQUIREMENT_FIELD,
        risks: z.array(z.string().trim().min(1).max(2000)).max(50).optional(),
        openQuestions: z.array(z.string().trim().min(1).max(2000)).max(50).optional(),
        designDecisions: z.array(z.string().trim().min(1).max(2000)).max(50).optional(),
        extraContext: z.string().max(32000).optional(),
        selfCheckSummary: z.string().trim().max(4000).optional(),
        plannerEngine: ExecutionEngineSchema.optional(),
        plannerModel: AcceptableModelIdSchema.optional(),
        runNumber: z.number().int().min(1).optional(),
      },
    },
    async (args) => {
      try {
        const res = runner.recordPlan(args);
        return jsonTextResult({
          task: summarize(res.task, undefined, res.planGate),
          plan: res.plan,
          spec: res.spec,
          planGate: res.planGate,
          planMarkdown: runner.store.readPlanMarkdown(res.task.taskId, res.task.projectId),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pilot_record_plan_review",
    {
      title: "Record Plan Review Verdict",
      description:
        "Record an independent read-only Plan Review (`CARD_REVIEW`) verdict (`PASS` or `FAIL`) on the current plan revision. Auto-settles any open `agy` `plan_review` stage run and tracks the failed-round circuit breaker.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Planning task ID."),
        verdict: z.enum(["PASS", "FAIL"]).describe("Plan Review verdict."),
        summary: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("2-4 sentence Plan Review summary with concrete evidence."),
        findings: z.array(z.object(reviewFindingFields)).max(100).optional(),
        nonBlocking: z.array(z.object(nonBlockingReviewFindingFields)).max(100).optional(),
        dispositions: sharedReviewInputFields.dispositions,
        reviewerEngine: ExecutionEngineSchema.optional(),
        reviewerModel: AcceptableModelIdSchema.optional(),
        runNumber: z.number().int().min(1).optional(),
      },
    },
    async (args) => {
      try {
        const res = runner.recordPlanReview(args);
        return jsonTextResult({
          task: summarize(res.task, undefined, res.planGate),
          plan: res.plan,
          planGate: res.planGate,
          circuitBreakerHit: res.circuitBreakerHit,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pilot_approve_plan",
    {
      title: "Approve or Reject Plan (Intake Gate)",
      description:
        "Record the user's explicit confirmation (`approve` or `reject`) for the current reviewed plan revision before promoting the task to execution with `pilot_dispatch(taskId, cwd)`.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Planning task ID."),
        decision: z.enum(["approve", "reject"]).describe("User decision for the current plan revision."),
        note: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe(
            "Optional approval note or requested revision details (required when overriding circuit breaker).",
          ),
        overrideCircuitBreaker: z
          .boolean()
          .optional()
          .describe(
            "Set true alongside a non-empty `note` to approve when the Plan Review circuit breaker has been hit.",
          ),
        planVersion: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Expected plan version being approved or rejected (fails closed if stale)."),
      },
    },
    async (args) => {
      try {
        const res = runner.approvePlan(args);
        return jsonTextResult({
          task: summarize(res.task, undefined, res.planGate),
          plan: res.plan,
          planGate: res.planGate,
        });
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
        "Open a new task card or promote an approved `planning` task card (`taskId`) onto an isolated execution worktree (1 Task = 1 Card). Under plan policy `required` (or `auto` with tier `large`), write tasks must pass `pilot_plan -> Plan Review -> User Approval` before `pilot_dispatch(taskId, cwd)`. Write-capable tasks always run on an isolated `agent-pilot/<taskId>` worktree; `read_only` runs in-place by default.",
      inputSchema: {
        taskId: z
          .string()
          .trim()
          .min(1)
          .max(512)
          .optional()
          .describe(
            "Optional existing `planning` task ID to freeze and promote into implementation on a mandatory isolated worktree (1 Task = 1 Card). When provided, title/tier/goal default from the approved PlanSpec.",
          ),
        title: z
          .string()
          .min(1)
          .optional()
          .describe("Short imperative task title (required when taskId is omitted)."),
        cwd: z.string().trim().min(1).describe("Absolute path to the target project directory."),
        engine: ExecutionEngineSchema.optional().describe(
          "Execution engine override ('pi' | 'claude' | 'codex' | 'agy-cli' | 'agy'). CLI engines spawn a worker subprocess; 'agy' opens a host-managed task card (with worktree isolation for write tasks) and returns agyExecution context.",
        ),
        tier: ModelTierSchema.optional().describe(
          "Worker tier ('small' | 'large' | 'research'). Required when dispatching a new write task directly without taskId; defaults to the approved plan's recommendedTier when promoting taskId.",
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
        planSkipReason: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe("Optional reason recorded when dispatching directly without a plan (where policy allows)."),
        goal: z
          .string()
          .min(1)
          .optional()
          .describe("Clear description of the desired change or analysis goal (required when taskId is omitted)."),
        taskKind: TaskKindSchema.optional().describe(
          "Task category used by review whitelist evaluation and brief execution discipline (default 'feature').",
        ),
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
        evidenceRequirement: EVIDENCE_REQUIREMENT_FIELD,
        extraContext: z
          .string()
          .optional()
          .describe("Additional pointers, references, or constraints."),
      },
    },
    async (args) => {
      try {
        if (!args.taskId) {
          if (!args.title?.trim()) {
            throw new Error("title is required when taskId is omitted.");
          }
          if (!args.goal?.trim()) {
            throw new Error("goal is required when taskId is omitted.");
          }
        }
        const task = await runner.dispatch({
          taskId: args.taskId,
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
          planSkipReason: args.planSkipReason,
          brief: {
            goal: args.goal,
            taskKind: args.taskKind,
            allowedFiles: args.allowedFiles,
            forbiddenFiles: args.forbiddenFiles,
            contract: args.contract,
            acceptanceCriteria: args.acceptanceCriteria,
            verificationCommand: args.verificationCommand,
            evidenceRequirement: args.evidenceRequirement,
            extraContext: args.extraContext,
          },
        });
        const lastRun = task.runs[task.runs.length - 1];
        const workdir = task.worktreePath ?? task.cwd;
        const planGate = runner.getPlanGate(task);
        return jsonTextResult({
          task: summarize(task, undefined, planGate),
          lastRun,
          workdir,
          planGate,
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
          task: summarize(task),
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
        "Attach a read-only sub-stage ('pmqa', 'security', 'plan', 'plan_review', or 'research') to an existing parent task card instead of creating a separate task card. CLI engines execute in the parent's workdir with read_only tools and an isolated session directory; 'agy' opens a host-managed stage run and returns agyExecution context. Preserves the parent task's engine, model, session, and pre-stage status.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        taskId: z.string().trim().min(1).max(512).describe("Parent Agent Pilot task ID."),
        stage: AttachableStageSchema.describe(
          "Stage to attach to the parent task ('pmqa' | 'security' | 'plan' | 'plan_review' | 'research').",
        ),
        prompt: z.string().min(1).describe("Instructions/prompt for the attached stage run."),
        engine: ExecutionEngineSchema.optional().describe(
          "Optional engine override ('pi' | 'claude' | 'codex' | 'agy-cli' | 'agy'); defaults to configured stage engine.",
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
          task: summarize(res.task),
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
          "Optional stage ('implement' | 'rework' | 'pmqa' | 'security' | 'plan' | 'plan_review' | 'research') targeted by this update.",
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
          task: summarize(res.task),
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
            .map((t) => summarize(t));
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
          planGate: runner.getPlanGate(task),
          planMarkdown: runner.store.readPlanMarkdown(args.taskId, project.projectId),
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
          tasks: res.tasks.map((t) => summarize(t)),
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
        return jsonTextResult({ task: summarize(task) });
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
          planGate: runner.getPlanGate(task),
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
            task: summarize(res.task, res.reviewGate),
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
          task: summarize(res.task),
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
        "Update and persist global Agent Pilot configuration (plan, tiers.small/large/research, review.pmqa/security, defaults), including per-stage engine ('pi', 'claude', 'codex', 'agy-cli', 'agy'), model, thinking, and agyModel ('auto' | 'inherit' | 'pro' | 'flash' | 'flash_lite'). `plan` also supports policy ('auto' | 'required' | 'skip'), requireApproval (boolean, default true), requirePlanReview (boolean, default true), maxPlanReviewRounds (1-5, default 3), and dedicated Plan Reviewer routing (reviewEngine, reviewModel, reviewThinking, reviewAgyModel — pass '' to clear back to inheriting review.pmqa). review.pmqa/security also support policy ('auto' | 'required' | 'skip'), requiredForCompletion (default true; at least one role must stay required), and maxRounds (1-5 failed rounds circuit breaker). Pass empty string '' for model, thinking, or agyModel to clear back to auto/inherit. Git worktree isolation is mandatory for all write-capable tasks and cannot be disabled: defaults.worktree=false is rejected.",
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
          task: summarize(res.task),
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
          task: summarize(res.task, res.reviewGate),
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

  // 13b. Cross-engine compare (bake-off) tools
  server.registerTool(
    "pilot_compare",
    {
      title: "Start Cross-Engine Compare (Bake-Off)",
      description:
        "Fan out 2-4 isolated candidate worktree tasks across configured engines/models with a shared contract and 3-6 evaluation rubric criteria. Respects Stage 0 Plan Gate (requires approved `planTaskId` when plan policy is `required`, or `auto` with any resolved candidate tier `large`). Returns `{ compare, candidates, agyCandidates }` immediately by default (`wait: false`).",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        title: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe("Short imperative title (required when planTaskId is omitted)."),
        planTaskId: z
          .string()
          .trim()
          .min(1)
          .max(512)
          .optional()
          .describe(
            "Optional approved same-project planning task ID from pilot_plan -> Plan Review -> User Approval. Clones the frozen PlanRecord onto each candidate and settles the source plan card after all candidates launch.",
          ),
        tier: z
          .enum(["small", "large"])
          .optional()
          .describe(
            "Optional default candidate tier ('small' | 'large') used when a candidate omits `tier`. Defaults to the approved plan's `recommendedTier` when `planTaskId` is set, or `'large'` otherwise.",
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
        candidates: z
          .array(
            z.object({
              engine: ExecutionEngineSchema,
              model: AcceptableModelIdSchema.optional(),
              thinking: ThinkingLevelSchema.optional(),
              agyModel: AgyModelTierSchema.optional(),
              tier: z.enum(["small", "large"]).optional(),
            }),
          )
          .min(MIN_COMPARE_CANDIDATES)
          .max(MAX_COMPARE_CANDIDATES)
          .describe("2 to 4 candidate engine/model specs to run in parallel worktrees."),
        rubric: z
          .array(z.string().trim().min(1).max(500))
          .min(MIN_RUBRIC_CRITERIA)
          .max(MAX_RUBRIC_CRITERIA)
          .optional()
          .describe("Optional 3-6 evaluation rubric criteria (defaults to standard 4 criteria)."),
        goal: z
          .string()
          .trim()
          .min(1)
          .max(16000)
          .optional()
          .describe("Shared goal description (required when planTaskId is omitted)."),
        taskKind: TaskKindSchema.optional().describe(
          "Task category (default 'feature'; 'research' is rejected for write compares).",
        ),
        allowedFiles: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
        forbiddenFiles: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
        contract: z.string().trim().min(1).max(16000).optional(),
        acceptanceCriteria: z.array(z.string().trim().min(1).max(2000)).max(100).optional(),
        verificationCommand: z.string().trim().max(2000).optional(),
        evidenceRequirement: EVIDENCE_REQUIREMENT_FIELD,
        extraContext: z.string().max(32000).optional(),
        isolateContext: z.boolean().optional(),
        keepProjectContext: z.boolean().optional(),
        wait: z
          .boolean()
          .optional()
          .describe("Wait for CLI candidates to settle in parallel (default false)."),
        waitTimeoutSeconds: z.number().int().min(1).max(1800).optional(),
        maxRuntimeSeconds: z.number().int().min(10).max(7200).optional(),
        maxPmqaRounds: MaxReviewRoundsSchema.optional(),
        maxSecurityRounds: MaxReviewRoundsSchema.optional(),
        planSkipReason: z.string().trim().max(500).optional(),
      },
    },
    async (args) => {
      try {
        const res = await runner.createCompare({
          cwd: args.cwd,
          title: args.title,
          planTaskId: args.planTaskId,
          tier: args.tier,
          tierReason: args.tierReason,
          candidates: args.candidates,
          rubric: args.rubric,
          isolateContext: args.isolateContext,
          keepProjectContext: args.keepProjectContext,
          wait: args.wait,
          waitTimeoutSeconds: args.waitTimeoutSeconds,
          maxRuntimeSeconds: args.maxRuntimeSeconds,
          maxPmqaRounds: args.maxPmqaRounds,
          maxSecurityRounds: args.maxSecurityRounds,
          planSkipReason: args.planSkipReason,
          brief: {
            goal: args.goal,
            taskKind: args.taskKind,
            allowedFiles: args.allowedFiles,
            forbiddenFiles: args.forbiddenFiles,
            contract: args.contract,
            acceptanceCriteria: args.acceptanceCriteria,
            verificationCommand: args.verificationCommand,
            evidenceRequirement: args.evidenceRequirement,
            extraContext: args.extraContext,
          },
        });
        return jsonTextResult({
          compare: res.compare,
          candidates: res.candidates,
          agyCandidates: res.agyCandidates,
          ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
          ...(res.sourcePlanTask ? { sourcePlanTask: summarize(res.sourcePlanTask) } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pilot_compare_status",
    {
      title: "Inspect or Judge Cross-Engine Compare",
      description:
        "Inspect live side-by-side diff stats, finalResponse snippets, and optional unified patches for a comparison (`compareId`), or list comparisons in `cwd`'s project. Also supports recording `judgeNote` entries or `cancel: true` (stopping running candidates) when `compareId` is provided.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        compareId: z
          .string()
          .trim()
          .min(1)
          .max(512)
          .optional()
          .describe("Comparison ID (omit to list comparisons in cwd's project)."),
        includePatches: z
          .boolean()
          .optional()
          .describe("Include unified git diff patches per candidate (default false)."),
        judgeNote: z
          .object({
            note: z.string().trim().min(1).max(2000),
            criterion: z.string().trim().min(1).max(500).optional(),
            candidateTaskId: z.string().trim().min(1).max(512).optional(),
          })
          .optional()
          .describe("Optional evaluation note to record on the comparison (requires compareId)."),
        cancel: z
          .boolean()
          .optional()
          .describe("Cancel the comparison and stop running candidates (requires compareId; rejected after winner selection)."),
        cancelReason: z.string().trim().max(500).optional(),
      },
    },
    async (args) => {
      try {
        const project = runner.resolveProjectScope(args.cwd);
        if (!args.compareId) {
          if (args.judgeNote !== undefined || args.cancel === true) {
            throw new Error(
              "compareId is required when recording a judgeNote or cancelling a comparison.",
            );
          }
          const compares = runner.listCompares(
            { projectId: project.projectId },
            { includePatches: args.includePatches },
          );
          return jsonTextResult({
            project,
            compares,
            total: compares.length,
          });
        }
        const res = await runner.getCompareStatus({
          cwd: args.cwd,
          compareId: args.compareId,
          includePatches: args.includePatches,
          judgeNote: args.judgeNote,
          cancel: args.cancel,
          cancelReason: args.cancelReason,
        });
        return jsonTextResult({
          project,
          compare: res.compare,
          candidates: res.candidates,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pilot_select_winner",
    {
      title: "Select Bake-Off Winner",
      description:
        "Promote one winning candidate from a comparison into the standard Commit -> PMQA -> Security -> Merge pipeline, optionally applying non-blocking `graftNotes` rework from losing candidates while stopping/cleaning/archiving losing worktrees.",
      inputSchema: {
        cwd: REQUIRED_CWD_FIELD,
        compareId: z.string().trim().min(1).max(512).describe("Comparison ID."),
        winnerTaskId: z.string().trim().min(1).max(512).describe("Winning candidate task ID."),
        graftNotes: z
          .string()
          .trim()
          .min(1)
          .max(8000)
          .optional()
          .describe("Optional rework instructions to graft strengths from losing candidates onto the winner."),
        cleanupLosers: z
          .boolean()
          .optional()
          .describe("Clean up losing candidate worktrees and branches (default true)."),
        archiveLosers: z
          .boolean()
          .optional()
          .describe("Soft-archive losing candidate task cards (default true)."),
      },
    },
    async (args) => {
      try {
        const res = await runner.selectCompareWinner({
          cwd: args.cwd,
          compareId: args.compareId,
          winnerTaskId: args.winnerTaskId,
          graftNotes: args.graftNotes,
          cleanupLosers: args.cleanupLosers,
          archiveLosers: args.archiveLosers,
        });
        return jsonTextResult({
          compare: res.compare,
          winner: summarize(res.winner),
          candidates: res.candidates,
          cleanedLoserIds: res.cleanedLoserIds,
          archivedLoserIds: res.archivedLoserIds,
          ...(res.graftPrompt ? { graftPrompt: res.graftPrompt } : {}),
          ...(res.agyResume ? { agyResume: res.agyResume } : {}),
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
        ).map((t) => summarize(t));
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
        ).map((t) => summarize(t));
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
          planMarkdown: runner.store.readPlanMarkdown(args.taskId, task.projectId),
          stderrTail,
          diff: { ...diff, files: filesWithAbs },
          gitState: runner.getGitState(args.taskId, { projectId: task.projectId }),
          reviewGate: runner.getReviewGate(task, diff.reviewWhitelist),
          planGate: runner.getPlanGate(task),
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
        return jsonTextResult({ task: summarize(task) });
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
        return jsonTextResult({ task: summarize(task) });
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
          task: summarize(res.task),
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
          task: summarize(res.task),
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
          task: summarize(res.task, res.reviewGate),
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
        return jsonTextResult({ task: summarize(task) });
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
    "app_approve_plan",
    {
      title: "App Approve Plan",
      description:
        "Internal UI tool: approve or request revisions on a planning task's current plan revision from the desktop console.",
      inputSchema: {
        taskId: z.string().trim().min(1).max(512),
        decision: z.enum(["approve", "reject"]),
        note: z.string().trim().max(4000).optional(),
        overrideCircuitBreaker: z.boolean().optional(),
        planVersion: z.number().int().min(1).optional(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const res = runner.approvePlan({
          taskId: args.taskId,
          decision: args.decision,
          note: args.note,
          overrideCircuitBreaker: args.overrideCircuitBreaker,
          planVersion: args.planVersion,
          ...(args.projectId ? { projectId: args.projectId } : {}),
        });
        return jsonTextResult({
          task: summarize(res.task, undefined, res.planGate),
          plan: res.plan,
          planGate: res.planGate,
        });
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

  server.registerTool(
    "app_list_compares",
    {
      title: "App List Compares",
      description: "Internal UI tool: list cross-engine comparisons and candidate summaries.",
      inputSchema: {
        projectId: OPTIONAL_PROJECT_ID_FIELD,
        cwd: z
          .string()
          .trim()
          .max(4096)
          .optional()
          .describe("Optional project directory overriding projectId filtering."),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        let activeProjectId = "all";
        if (typeof args.cwd === "string" && args.cwd.trim().length > 0) {
          activeProjectId = runner.resolveProjectScope(args.cwd).projectId;
        } else if (args.projectId !== undefined && args.projectId !== "" && args.projectId !== "all") {
          assertSafeProjectId(args.projectId);
          activeProjectId = args.projectId;
        }
        const compares = runner.listCompares(
          activeProjectId === "all" ? {} : { projectId: activeProjectId },
          { includePatches: false },
        );
        return jsonTextResult({
          compares,
          activeProjectId,
          generatedAt: new Date().toISOString(),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_get_compare_detail",
    {
      title: "App Get Compare Detail",
      description: "Internal UI tool: load full comparison metadata, live diffs, and optional patches.",
      inputSchema: {
        compareId: z.string().trim().min(1).max(512),
        includePatches: z.boolean().optional(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const scope =
          args.projectId && args.projectId !== "all" ? { projectId: args.projectId } : {};
        const res = await runner.getCompareStatus({
          compareId: args.compareId,
          includePatches: Boolean(args.includePatches),
          ...scope,
        });
        return jsonTextResult({
          compare: res.compare,
          candidates: res.candidates,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "app_select_compare_winner",
    {
      title: "App Select Compare Winner",
      description:
        "Internal UI tool: select a comparison winner (with optional non-blocking graftNotes) and clean up/archive losing candidates.",
      inputSchema: {
        compareId: z.string().trim().min(1).max(512),
        winnerTaskId: z.string().trim().min(1).max(512),
        graftNotes: z.string().trim().min(1).max(8000).optional(),
        cleanupLosers: z.boolean().optional(),
        archiveLosers: z.boolean().optional(),
        projectId: OPTIONAL_PROJECT_ID_FIELD,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      try {
        const scope =
          args.projectId && args.projectId !== "all" ? { projectId: args.projectId } : {};
        const res = await runner.selectCompareWinner({
          compareId: args.compareId,
          winnerTaskId: args.winnerTaskId,
          graftNotes: args.graftNotes,
          cleanupLosers: args.cleanupLosers,
          archiveLosers: args.archiveLosers,
          ...scope,
        });
        return jsonTextResult({
          compare: res.compare,
          winner: summarize(res.winner),
          candidates: res.candidates,
          cleanedLoserIds: res.cleanedLoserIds,
          archivedLoserIds: res.archivedLoserIds,
          ...(res.graftPrompt ? { graftPrompt: res.graftPrompt } : {}),
          ...(res.agyResume ? { agyResume: res.agyResume } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
