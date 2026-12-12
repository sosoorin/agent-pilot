import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { isAcceptableModelId, MAX_MODEL_ID_LEN } from "./adapters/stream-utils.js";
import type {
  AgentPilotConfig,
  AgyModelTier,
  AttachableStage,
  CliEngine,
  ExecutionEngine,
  ModelTier,
  PlanPolicy,
  PlanStageConfig,
  ReviewPolicy,
  ReviewStageConfig,
  StageEngineConfig,
  ThinkingLevel,
} from "./types.js";

export const ExecutionEngineSchema = z.enum(["pi", "claude", "codex", "agy-cli", "agy"]);

export const CliEngineSchema = z.enum(["pi", "claude", "codex", "agy-cli"]);

export const AgyModelTierSchema = z.enum(["auto", "inherit", "pro", "flash", "flash_lite"]);

export const RunStageSchema = z.enum([
  "implement",
  "rework",
  "pmqa",
  "security",
  "plan",
  "plan_review",
  "research",
]);

export const AttachableStageSchema = z.enum([
  "pmqa",
  "security",
  "plan",
  "plan_review",
  "research",
]);

export const ThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const ModelTierSchema = z.enum(["small", "large", "research"]);

export const ReviewPolicySchema = z.enum(["auto", "required", "skip"]);

export const PlanPolicySchema = z.enum(["auto", "required", "skip"]);

export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

export const MaxReviewRoundsSchema = z.number().int().min(1).max(5);

const MODEL_ID_FORBIDDEN_RE =
  /[`\u0080-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

/**
 * Validates a model ID from config files or MCP inputs: rejects leading `-`
 * (CLI flag smuggling), whitespace, C0/C1 control characters, backticks,
 * Unicode bidi overrides/isolates, and values longer than 256 characters.
 */
export const AcceptableModelIdSchema = z
  .string()
  .min(1)
  .max(MAX_MODEL_ID_LEN)
  .refine((val) => isAcceptableModelId(val) && !MODEL_ID_FORBIDDEN_RE.test(val), {
    message:
      "Model ID must not start with '-', exceed 256 characters, or contain whitespace, control characters, backticks, or Unicode bidi characters.",
  });

export const StageEngineConfigPatchSchema = z.object({
  engine: ExecutionEngineSchema.optional(),
  model: z.union([AcceptableModelIdSchema, z.literal("")]).optional(),
  thinking: z.union([ThinkingLevelSchema, z.literal("")]).optional(),
  agyModel: z.union([AgyModelTierSchema, z.literal("")]).optional(),
});

export const ReviewStageConfigPatchSchema = StageEngineConfigPatchSchema.extend({
  policy: ReviewPolicySchema.optional(),
  requiredForCompletion: z.boolean().optional(),
  maxRounds: MaxReviewRoundsSchema.optional(),
});

export const PlanStageConfigPatchSchema = StageEngineConfigPatchSchema.extend({
  policy: PlanPolicySchema.optional(),
  requireApproval: z.boolean().optional(),
  requirePlanReview: z.boolean().optional(),
  reviewEngine: z.union([ExecutionEngineSchema, z.literal("")]).optional(),
  reviewModel: z.union([AcceptableModelIdSchema, z.literal("")]).optional(),
  reviewThinking: z.union([ThinkingLevelSchema, z.literal("")]).optional(),
  reviewAgyModel: z.union([AgyModelTierSchema, z.literal("")]).optional(),
  maxPlanReviewRounds: MaxReviewRoundsSchema.optional(),
});

export const AgentPilotConfigPatchSchema = z.object({
  plan: PlanStageConfigPatchSchema.optional(),
  tiers: z
    .object({
      small: StageEngineConfigPatchSchema.optional(),
      large: StageEngineConfigPatchSchema.optional(),
      research: StageEngineConfigPatchSchema.optional(),
    })
    .optional(),
  review: z
    .object({
      pmqa: ReviewStageConfigPatchSchema.optional(),
      security: ReviewStageConfigPatchSchema.optional(),
    })
    .optional(),
  defaults: z
    .object({
      worktree: z.boolean().optional(),
      isolateContext: z.boolean().optional(),
      /** @deprecated Legacy shared circuit-breaker limit; sets both roles when per-role maxRounds is omitted. */
      maxReviewRounds: MaxReviewRoundsSchema.optional(),
    })
    .optional(),
});

export type StageEngineConfigPatch = z.infer<typeof StageEngineConfigPatchSchema>;
export type ReviewStageConfigPatch = z.infer<typeof ReviewStageConfigPatchSchema>;
export type PlanStageConfigPatch = z.infer<typeof PlanStageConfigPatchSchema>;
export type AgentPilotConfigPatch = z.infer<typeof AgentPilotConfigPatchSchema>;

export interface MergeConfigOptions {
  /**
   * Allow an override to weaken `review.pmqa/security.policy`
   * (`required` > `auto` > `skip`). Project overlays must never weaken the
   * global review policy, so only global config writes/loads set this.
   */
  allowReviewPolicyRelaxation?: boolean;
}

const REVIEW_POLICY_RANK: Record<ReviewPolicy, number> = {
  skip: 0,
  auto: 1,
  required: 2,
};

/** Returns the stricter of two review policies (`required` > `auto` > `skip`). */
export function stricterReviewPolicy(a: ReviewPolicy, b: ReviewPolicy): ReviewPolicy {
  return REVIEW_POLICY_RANK[a] >= REVIEW_POLICY_RANK[b] ? a : b;
}

/** @deprecated kept as an alias for older imports. */
export type TierModelConfig = StageEngineConfig;

export const DEFAULT_CONFIG: AgentPilotConfig = {
  plan: {
    engine: "agy",
    agyModel: "pro",
    policy: "auto",
    requireApproval: true,
    requirePlanReview: true,
    maxPlanReviewRounds: DEFAULT_MAX_REVIEW_ROUNDS,
  },
  tiers: {
    small: { engine: "pi" },
    large: { engine: "pi" },
    research: { engine: "pi" },
  },
  review: {
    pmqa: {
      engine: "agy",
      agyModel: "inherit",
      policy: "required",
      requiredForCompletion: true,
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
    },
    security: {
      engine: "agy",
      agyModel: "inherit",
      policy: "auto",
      requiredForCompletion: true,
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
    },
  },
  defaults: {
    worktree: true,
    isolateContext: true,
  },
};

export interface EffectiveConfigResult {
  config: AgentPilotConfig;
  globalConfig: AgentPilotConfig;
  projectConfig: AgentPilotConfigPatch | null;
  globalPath: string;
  projectOverlayPath?: string;
  hasProjectOverlay: boolean;
}

export function globalConfigPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "config.json");
}

/**
 * Returns `.agent-pilot.json` when present. When it is absent but a legacy
 * `.pi-pilot.json` overlay exists, that legacy path is returned for reading so
 * existing repositories keep working.
 */
export function projectOverlayPath(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  const agentPilot = path.join(resolved, ".agent-pilot.json");
  const legacy = path.join(resolved, ".pi-pilot.json");
  if (!fs.existsSync(agentPilot) && fs.existsSync(legacy)) {
    return legacy;
  }
  return agentPilot;
}

export function readConfigFile(filePath: string): AgentPilotConfigPatch | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = AgentPilotConfigPatchSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function mergeStageEntry(
  base: StageEngineConfig,
  patch?: StageEngineConfigPatch,
): StageEngineConfig {
  const next: StageEngineConfig = { ...base };
  if (!patch) {
    if (next.engine === "agy" && !next.agyModel) next.agyModel = "inherit";
    return next;
  }

  if (patch.engine !== undefined) {
    next.engine = patch.engine;
  }
  // Legacy JSON without an explicit engine keeps the stage default engine.

  if (patch.model !== undefined) {
    const trimmed = patch.model.trim();
    if (trimmed) {
      next.model = trimmed;
    } else {
      delete next.model;
    }
  }

  if (patch.thinking !== undefined) {
    if (patch.thinking === "") {
      delete next.thinking;
    } else {
      next.thinking = patch.thinking;
    }
  }

  if (patch.agyModel !== undefined) {
    if (patch.agyModel === "") {
      delete next.agyModel;
    } else {
      next.agyModel = patch.agyModel;
    }
  }

  if (next.engine === "agy") {
    if (!next.agyModel) next.agyModel = "inherit";
  } else if (patch.agyModel === undefined) {
    // Stale agy tier metadata must not survive an engine switch to a CLI.
    delete next.agyModel;
  }

  return next;
}

const DEFAULT_REVIEW_POLICY: Record<keyof AgentPilotConfig["review"], ReviewPolicy> = {
  pmqa: "required",
  security: "auto",
};

/**
 * Merge a review stage (engine/model/thinking/agyModel) while preserving the
 * two-key review `policy`. Legacy configs without an explicit policy fall back
 * to `required` for PMQA and `auto` for Security.
 */
export function mergeReviewStageEntry(
  base: ReviewStageConfig,
  patch: ReviewStageConfigPatch | undefined,
  fallbackPolicy: ReviewPolicy,
  options: MergeConfigOptions = {},
  legacyMaxRounds?: number,
): ReviewStageConfig {
  const merged: ReviewStageConfig = mergeStageEntry(base, patch);
  const basePolicy = base.policy ?? fallbackPolicy;
  const requested = patch?.policy ?? basePolicy;
  merged.policy = options.allowReviewPolicyRelaxation
    ? requested
    : stricterReviewPolicy(basePolicy, requested);
  const baseRequired = base.requiredForCompletion ?? true;
  const requestedRequired = patch?.requiredForCompletion ?? baseRequired;
  merged.requiredForCompletion = options.allowReviewPolicyRelaxation
    ? requestedRequired
    : baseRequired || requestedRequired;
  merged.maxRounds =
    patch?.maxRounds ?? legacyMaxRounds ?? base.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
  return merged;
}

/**
 * Merge a planning stage entry while enforcing fail-closed policy/gate defaults:
 * project overlays (`allowReviewPolicyRelaxation: false`) may tighten
 * `policy` (`required` > `auto` > `skip`), `requireApproval`, or
 * `requirePlanReview`, but never weaken them.
 */
export function mergePlanStageEntry(
  base: PlanStageConfig,
  patch?: PlanStageConfigPatch,
  options: MergeConfigOptions = {},
): PlanStageConfig {
  const merged: PlanStageConfig = mergeStageEntry(base, patch);
  const basePolicy: PlanPolicy = base.policy ?? "auto";
  const requestedPolicy: PlanPolicy = patch?.policy ?? basePolicy;
  merged.policy = options.allowReviewPolicyRelaxation
    ? requestedPolicy
    : stricterReviewPolicy(basePolicy, requestedPolicy);

  const baseRequireApproval = base.requireApproval ?? true;
  const requestedRequireApproval = patch?.requireApproval ?? baseRequireApproval;
  merged.requireApproval = options.allowReviewPolicyRelaxation
    ? requestedRequireApproval
    : baseRequireApproval || requestedRequireApproval;

  const baseRequirePlanReview = base.requirePlanReview ?? true;
  const requestedRequirePlanReview = patch?.requirePlanReview ?? baseRequirePlanReview;
  merged.requirePlanReview = options.allowReviewPolicyRelaxation
    ? requestedRequirePlanReview
    : baseRequirePlanReview || requestedRequirePlanReview;

  if (base.reviewEngine !== undefined) merged.reviewEngine = base.reviewEngine;
  if (base.reviewModel !== undefined) merged.reviewModel = base.reviewModel;
  if (base.reviewThinking !== undefined) merged.reviewThinking = base.reviewThinking;
  if (base.reviewAgyModel !== undefined) merged.reviewAgyModel = base.reviewAgyModel;

  if (patch) {
    if (patch.reviewEngine === "") {
      delete merged.reviewEngine;
      delete merged.reviewModel;
      delete merged.reviewThinking;
      delete merged.reviewAgyModel;
    } else {
      if (patch.reviewEngine !== undefined) {
        merged.reviewEngine = patch.reviewEngine;
      }

      if (patch.reviewModel !== undefined) {
        const trimmed = patch.reviewModel.trim();
        if (trimmed) {
          merged.reviewModel = trimmed;
        } else {
          delete merged.reviewModel;
        }
      }

      if (patch.reviewThinking !== undefined) {
        if (patch.reviewThinking === "") {
          delete merged.reviewThinking;
        } else {
          merged.reviewThinking = patch.reviewThinking;
        }
      }

      if (patch.reviewAgyModel !== undefined) {
        if (patch.reviewAgyModel === "") {
          delete merged.reviewAgyModel;
        } else {
          merged.reviewAgyModel = patch.reviewAgyModel;
        }
      }

      if (merged.reviewEngine === "agy") {
        if (!merged.reviewAgyModel) merged.reviewAgyModel = "inherit";
      } else if (merged.reviewEngine !== undefined) {
        if (patch.reviewAgyModel === undefined || patch.reviewAgyModel === "") {
          delete merged.reviewAgyModel;
        }
      }
    }
  } else if (merged.reviewEngine === "agy" && !merged.reviewAgyModel) {
    merged.reviewAgyModel = "inherit";
  }

  merged.maxPlanReviewRounds =
    patch?.maxPlanReviewRounds ?? base.maxPlanReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;

  return merged;
}

export function mergeConfigs(
  base: AgentPilotConfig,
  override?: AgentPilotConfigPatch | null,
  options: MergeConfigOptions = {},
): AgentPilotConfig {
  const legacyMaxRounds = override?.defaults?.maxReviewRounds;
  return {
    plan: mergePlanStageEntry(base.plan, override?.plan, options),
    tiers: {
      small: mergeStageEntry(base.tiers.small, override?.tiers?.small),
      large: mergeStageEntry(base.tiers.large, override?.tiers?.large),
      research: mergeStageEntry(base.tiers.research, override?.tiers?.research),
    },
    review: {
      pmqa: mergeReviewStageEntry(
        base.review.pmqa,
        override?.review?.pmqa,
        DEFAULT_REVIEW_POLICY.pmqa,
        options,
        legacyMaxRounds,
      ),
      security: mergeReviewStageEntry(
        base.review.security,
        override?.review?.security,
        DEFAULT_REVIEW_POLICY.security,
        options,
        legacyMaxRounds,
      ),
    },
    defaults: {
      // Worktree isolation is mandatory for all write-capable tasks. Legacy
      // config.json / .agent-pilot.json files with `worktree: false` are
      // upgraded in-memory without crashing.
      worktree: true,
      isolateContext: override?.defaults?.isolateContext ?? base.defaults.isolateContext,
    },
  };
}

export function loadGlobalConfig(dataDir: string): AgentPilotConfig {
  const filePath = globalConfigPath(dataDir);
  const raw = readConfigFile(filePath);
  // Global config is the user's own choice: it may relax a policy.
  return mergeConfigs(DEFAULT_CONFIG, raw, { allowReviewPolicyRelaxation: true });
}

export function saveGlobalConfig(
  dataDir: string,
  patch: AgentPilotConfigPatch,
): AgentPilotConfig {
  if (patch.defaults?.worktree === false) {
    throw new Error(
      "Git worktree isolation is mandatory for write tasks and cannot be disabled in configuration.",
    );
  }
  const filePath = globalConfigPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const current = loadGlobalConfig(dataDir);
  const next = mergeConfigs(current, patch, { allowReviewPolicyRelaxation: true });
  if (
    next.review.pmqa.requiredForCompletion === false &&
    next.review.security.requiredForCompletion === false
  ) {
    throw new Error(
      "At least one review role (PMQA or Security) must be required for completion.",
    );
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
  return next;
}

export function loadEffectiveConfig(
  dataDir: string,
  repoRoot?: string,
): EffectiveConfigResult {
  const globalPath = globalConfigPath(dataDir);
  const globalConfig = loadGlobalConfig(dataDir);
  const overlayPath = repoRoot ? projectOverlayPath(repoRoot) : undefined;
  const projectConfig = overlayPath ? readConfigFile(overlayPath) : null;
  // A project overlay may tighten the review policy but never weaken it.
  const config = mergeConfigs(globalConfig, projectConfig);

  return {
    config,
    globalConfig,
    projectConfig,
    globalPath,
    projectOverlayPath: overlayPath,
    hasProjectOverlay: Boolean(projectConfig),
  };
}

export interface ResolveExecutionTargetInput {
  explicitEngine?: ExecutionEngine;
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  tier: ModelTier;
  effective: EffectiveConfigResult;
  /**
   * Adapter-provided auto fallback (pi: first `pi --list-models` entry,
   * claude/codex/agy-cli: "default").
   */
  fallbackAutoModel: (engine: CliEngine) => string;
}

export interface ResolvedExecutionTarget {
  tier: ModelTier;
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
  modelSource: string;
}

function stageFor(
  effective: EffectiveConfigResult,
  tier: ModelTier,
): {
  project?: StageEngineConfigPatch;
  global: StageEngineConfig;
} {
  return {
    project: effective.projectConfig?.tiers?.[tier],
    global: effective.globalConfig.tiers[tier],
  };
}

/**
 * Resolve the execution engine + model for a stage using this precedence:
 * explicit request > project overlay > global config > env > adapter auto.
 */
export function resolveExecutionTarget(
  input: ResolveExecutionTargetInput,
): ResolvedExecutionTarget {
  const tier: ModelTier = input.tier;

  const { project, global } = stageFor(input.effective, tier);

  const engine: ExecutionEngine =
    input.explicitEngine ?? project?.engine ?? global.engine ?? "pi";

  // A stage configured for a different engine must not leak its model or
  // thinking level into an explicit engine override (e.g. resuming a pi task
  // while the tier is configured for claude).
  const projectUsable =
    input.explicitEngine === undefined ||
    project === undefined ||
    (project.engine ?? input.explicitEngine) === input.explicitEngine;
  const globalUsable =
    input.explicitEngine === undefined ||
    (global.engine ?? input.explicitEngine) === input.explicitEngine;
  const projectStage = projectUsable ? project : undefined;
  const globalStage = globalUsable ? global : undefined;

  if (engine === "agy") {
    const projectAgy =
      projectStage?.agyModel && (projectStage.agyModel as string) !== ""
        ? projectStage.agyModel
        : undefined;
    const globalAgy =
      globalStage?.agyModel && (globalStage.agyModel as string) !== ""
        ? globalStage.agyModel
        : undefined;
    const agyModel: AgyModelTier = projectAgy ?? globalAgy ?? "inherit";
    return {
      tier,
      engine,
      agyModel,
      model: undefined,
      thinking: undefined,
      modelSource: projectStage?.engine ? `project-config:${tier}` : "global-config",
    };
  }

  const projectModel = projectStage?.model?.trim();
  const globalModel = globalStage?.model?.trim();
  const explicit = input.explicitModel?.trim();
  const envModel =
    process.env.AGENT_PILOT_DEFAULT_MODEL?.trim() ||
    (engine === "pi" ? process.env.PI_PILOT_DEFAULT_MODEL?.trim() : undefined);

  let model: string | undefined;
  let modelSource: string;

  if (explicit) {
    model = explicit;
    modelSource = "explicit";
  } else if (projectModel) {
    model = projectModel;
    modelSource = `project-config:${tier}`;
  } else if (globalModel) {
    model = globalModel;
    modelSource = `global-config:${tier}`;
  } else if (envModel) {
    model = envModel;
    modelSource = "env";
  } else {
    model = input.fallbackAutoModel(engine);
    modelSource = "auto";
  }

  const projectThinking: ThinkingLevel | undefined =
    projectStage?.thinking && (projectStage.thinking as string) !== ""
      ? projectStage.thinking
      : undefined;
  const thinking: ThinkingLevel | undefined =
    input.explicitThinking ?? projectThinking ?? globalStage?.thinking ?? undefined;

  return { tier, engine, model, thinking, modelSource };
}

export interface ResolveStageTargetInput {
  stage: AttachableStage;
  explicitEngine?: ExecutionEngine;
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  effective: EffectiveConfigResult;
  fallbackAutoModel: (engine: CliEngine) => string;
}

export interface ResolvedStageTarget {
  stage: AttachableStage;
  engine: ExecutionEngine;
  model?: string;
  thinking?: ThinkingLevel;
  agyModel?: AgyModelTier;
  modelSource: string;
}

function attachableStageFor(
  effective: EffectiveConfigResult,
  stage: AttachableStage,
): {
  project?: StageEngineConfigPatch;
  global: StageEngineConfig;
  defaultEngine: ExecutionEngine;
} {
  switch (stage) {
    case "pmqa":
      return {
        project: effective.projectConfig?.review?.pmqa,
        global: effective.globalConfig.review.pmqa,
        defaultEngine: DEFAULT_CONFIG.review.pmqa.engine,
      };
    case "security":
      return {
        project: effective.projectConfig?.review?.security,
        global: effective.globalConfig.review.security,
        defaultEngine: DEFAULT_CONFIG.review.security.engine,
      };
    case "plan":
      return {
        project: effective.projectConfig?.plan,
        global: effective.globalConfig.plan,
        defaultEngine: DEFAULT_CONFIG.plan.engine,
      };
    case "plan_review": {
      const projectPlan = effective.projectConfig?.plan;
      const globalPlan = effective.globalConfig.plan;
      const hasPlanReviewFields = (
        entry?: PlanStageConfigPatch | PlanStageConfig,
      ): boolean =>
        Boolean(
          entry &&
            (entry.reviewEngine ||
              entry.reviewModel ||
              entry.reviewThinking ||
              entry.reviewAgyModel),
        );
      if (hasPlanReviewFields(projectPlan) || hasPlanReviewFields(globalPlan)) {
        const pmqa = effective.globalConfig.review.pmqa;
        const resolvedGlobalEngine = globalPlan.reviewEngine ?? pmqa.engine;
        const globalMatchesPmqa = !globalPlan.reviewEngine || globalPlan.reviewEngine === pmqa.engine;
        return {
          project: hasPlanReviewFields(projectPlan)
            ? {
                engine: projectPlan?.reviewEngine ? projectPlan.reviewEngine : undefined,
                model: projectPlan?.reviewModel,
                thinking: projectPlan?.reviewThinking,
                agyModel: projectPlan?.reviewAgyModel,
              }
            : undefined,
          global: {
            engine: resolvedGlobalEngine,
            model: globalPlan.reviewModel ?? (globalMatchesPmqa ? pmqa.model : undefined),
            thinking: globalPlan.reviewThinking ?? (globalMatchesPmqa ? pmqa.thinking : undefined),
            agyModel: globalPlan.reviewAgyModel ?? (globalMatchesPmqa ? pmqa.agyModel : undefined),
          },
          defaultEngine: DEFAULT_CONFIG.review.pmqa.engine,
        };
      }
      return {
        project: effective.projectConfig?.review?.pmqa,
        global: effective.globalConfig.review.pmqa,
        defaultEngine: DEFAULT_CONFIG.review.pmqa.engine,
      };
    }
    case "research":
      return {
        project: effective.projectConfig?.tiers?.research,
        global: effective.globalConfig.tiers.research,
        defaultEngine: DEFAULT_CONFIG.tiers.research.engine,
      };
  }
}

/**
 * Resolve the execution engine + model for an attachable stage
 * (`pmqa` | `security` | `plan` | `research`) using precedence:
 * explicit request > project overlay > global config > env > adapter auto.
 */
export function resolveStageExecutionTarget(
  input: ResolveStageTargetInput,
): ResolvedStageTarget {
  const { project, global, defaultEngine } = attachableStageFor(input.effective, input.stage);

  const engine: ExecutionEngine =
    input.explicitEngine ?? project?.engine ?? global.engine ?? defaultEngine;

  // Never leak another engine's configured model/thinking/agyModel when
  // explicitEngine or project overlay changes the stage's resolved engine.
  const projectUsable =
    project !== undefined && (project.engine ?? global.engine ?? defaultEngine) === engine;
  const globalUsable = (global.engine ?? defaultEngine) === engine;
  const projectStage = projectUsable ? project : undefined;
  const globalStage = globalUsable ? global : undefined;

  if (engine === "agy") {
    const projectAgy: AgyModelTier | undefined =
      projectStage?.agyModel && (projectStage.agyModel as string) !== ""
        ? projectStage.agyModel
        : undefined;
    const agyModel: AgyModelTier = projectAgy ?? globalStage?.agyModel ?? "inherit";
    const modelSource =
      input.explicitEngine === "agy" && !projectAgy && !globalStage?.agyModel
        ? "explicit"
        : projectStage?.engine || projectAgy
          ? `project-config:${input.stage}`
          : `global-config:${input.stage}`;
    return {
      stage: input.stage,
      engine,
      agyModel,
      model: undefined,
      thinking: undefined,
      modelSource,
    };
  }

  const projectModel = projectStage?.model?.trim();
  const globalModel = globalStage?.model?.trim();
  const explicit = input.explicitModel?.trim();
  const envModel =
    process.env.AGENT_PILOT_DEFAULT_MODEL?.trim() ||
    (engine === "pi" ? process.env.PI_PILOT_DEFAULT_MODEL?.trim() : undefined);

  let model: string | undefined;
  let modelSource: string;

  if (explicit) {
    model = explicit;
    modelSource = "explicit";
  } else if (projectModel) {
    model = projectModel;
    modelSource = `project-config:${input.stage}`;
  } else if (globalModel) {
    model = globalModel;
    modelSource = `global-config:${input.stage}`;
  } else if (envModel) {
    model = envModel;
    modelSource = "env";
  } else {
    model = input.fallbackAutoModel(engine);
    modelSource = "auto";
  }

  const projectThinking: ThinkingLevel | undefined =
    projectStage?.thinking && (projectStage.thinking as string) !== ""
      ? projectStage.thinking
      : undefined;
  const thinking: ThinkingLevel | undefined =
    input.explicitThinking ?? projectThinking ?? globalStage?.thinking ?? undefined;

  return { stage: input.stage, engine, model, thinking, modelSource };
}
