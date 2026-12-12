import type {
  AgentPilotConfig,
  AgyModelTier,
  EngineInfo,
  EngineModelOption,
  ExecutionEngine,
  ReviewPolicy,
  ReviewRole,
  ReviewRoleGateState,
  ReviewStageConfig,
  StageEngineConfig,
  StageSlot,
  StageValue,
  TaskSummary,
  ThinkingLevel,
} from "../types.js";

export const ENGINE_OPTIONS: Array<{ value: ExecutionEngine; label: string }> = [
  { value: "pi", label: "pi" },
  { value: "claude", label: "claude" },
  { value: "codex", label: "codex" },
  { value: "agy-cli", label: "agy-cli" },
  { value: "agy", label: "agy" },
];

export const AGY_MODEL_OPTIONS: Array<{ value: AgyModelTier; label: string }> = [
  { value: "auto", label: "auto (by complexity)" },
  { value: "inherit", label: "inherit (host default)" },
  { value: "pro", label: "pro" },
  { value: "flash", label: "flash" },
  { value: "flash_lite", label: "flash_lite" },
];

export const PI_THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const CLAUDE_EFFORT_LEVELS: ThinkingLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const CODEX_EFFORT_LEVELS: ThinkingLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

export const AGY_CLI_EFFORT_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function effectiveReviewPolicy(
  role: "pmqa" | "security",
  stage: ReviewStageConfig,
): ReviewPolicy {
  return stage.policy ?? (role === "pmqa" ? "required" : "auto");
}

export function effectiveMaxRounds(
  stage: ReviewStageConfig,
  fallback = 3,
): number {
  if (typeof stage.maxRounds === "number" && Number.isFinite(stage.maxRounds)) {
    return Math.min(5, Math.max(1, Math.trunc(stage.maxRounds)));
  }
  return Math.min(5, Math.max(1, Math.trunc(fallback)));
}

export function resolveRoleMaxRounds(
  role: ReviewRole,
  state: ReviewRoleGateState | undefined,
  task: Pick<TaskSummary, "maxPmqaRounds" | "maxSecurityRounds" | "maxReviewRounds">,
): number {
  const fromState = state?.maxRounds;
  if (typeof fromState === "number" && Number.isFinite(fromState) && fromState >= 1) {
    return fromState;
  }
  const fromTask = role === "PMQA" ? task.maxPmqaRounds : task.maxSecurityRounds;
  if (typeof fromTask === "number" && Number.isFinite(fromTask) && fromTask >= 1) {
    return fromTask;
  }
  if (
    typeof task.maxReviewRounds === "number" &&
    Number.isFinite(task.maxReviewRounds) &&
    task.maxReviewRounds >= 1
  ) {
    return task.maxReviewRounds;
  }
  return 3;
}

export function getStage(config: AgentPilotConfig, slot: StageSlot): StageValue {
  switch (slot) {
    case "plan":
      return config.plan;
    case "plan_review":
      return {
        engine: config.plan.reviewEngine ?? "",
        model: config.plan.reviewModel,
        thinking: config.plan.reviewThinking,
        agyModel: config.plan.reviewAgyModel,
      };
    case "small":
      return config.tiers.small;
    case "large":
      return config.tiers.large;
    case "research":
      return config.tiers.research;
    case "pmqa":
      return config.review.pmqa;
    case "security":
      return config.review.security;
  }
}

export function withStage(
  config: AgentPilotConfig,
  slot: StageSlot,
  next: StageValue,
): AgentPilotConfig {
  const concreteEngine: ExecutionEngine = next.engine || "agy";
  const asConcrete: StageEngineConfig = {
    engine: concreteEngine,
    model: next.model,
    thinking: next.thinking,
    agyModel: next.agyModel,
  };
  switch (slot) {
    case "plan":
      return {
        ...config,
        plan: {
          ...config.plan,
          engine: concreteEngine,
          model: next.model,
          thinking: next.thinking,
          agyModel: next.agyModel,
        },
      };
    case "plan_review":
      return {
        ...config,
        plan: {
          ...config.plan,
          reviewEngine: next.engine ? next.engine : undefined,
          reviewModel: next.engine ? next.model : undefined,
          reviewThinking: next.engine ? next.thinking : undefined,
          reviewAgyModel:
            next.engine === "agy" ? (next.agyModel ?? "inherit") : undefined,
        },
      };
    case "small":
      return { ...config, tiers: { ...config.tiers, small: asConcrete } };
    case "large":
      return { ...config, tiers: { ...config.tiers, large: asConcrete } };
    case "research":
      return { ...config, tiers: { ...config.tiers, research: asConcrete } };
    case "pmqa":
      return {
        ...config,
        review: {
          ...config.review,
          pmqa: {
            ...asConcrete,
            policy: next.policy,
            requiredForCompletion: next.requiredForCompletion,
            maxRounds: next.maxRounds,
          },
        },
      };
    case "security":
      return {
        ...config,
        review: {
          ...config.review,
          security: {
            ...asConcrete,
            policy: next.policy,
            requiredForCompletion: next.requiredForCompletion,
            maxRounds: next.maxRounds,
          },
        },
      };
  }
}

export function modelsFor(
  engines: EngineInfo[],
  engine: ExecutionEngine,
): EngineModelOption[] {
  return engines.find((e) => e.engine === engine)?.models ?? [];
}
