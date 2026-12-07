import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type {
  ModelTier,
  PiPilotConfig,
  ThinkingLevel,
  TierModelConfig,
  ToolProfile,
} from "./types.js";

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

export const TierModelConfigPatchSchema = z.object({
  model: z.string().optional(),
  thinking: z.union([ThinkingLevelSchema, z.literal("")]).optional(),
});

export const PiPilotConfigPatchSchema = z.object({
  defaultTier: ModelTierSchema.optional(),
  tiers: z
    .object({
      small: TierModelConfigPatchSchema.optional(),
      large: TierModelConfigPatchSchema.optional(),
      research: TierModelConfigPatchSchema.optional(),
    })
    .optional(),
  review: z
    .object({
      pmqa: TierModelConfigPatchSchema.optional(),
      security: TierModelConfigPatchSchema.optional(),
    })
    .optional(),
  defaults: z
    .object({
      worktree: z.boolean().optional(),
      isolateContext: z.boolean().optional(),
      maxReviewRounds: z.number().int().min(1).max(5).optional(),
    })
    .optional(),
});

export type PiPilotConfigPatch = z.infer<typeof PiPilotConfigPatchSchema>;

export const DEFAULT_CONFIG: PiPilotConfig = {
  defaultTier: "small",
  tiers: {
    small: {},
    large: {},
    research: {},
  },
  review: {
    pmqa: {},
    security: {},
  },
  defaults: {
    worktree: false,
    isolateContext: true,
    maxReviewRounds: 3,
  },
};

export interface EffectiveConfigResult {
  config: PiPilotConfig;
  globalConfig: PiPilotConfig;
  projectConfig: PiPilotConfigPatch | null;
  globalPath: string;
  projectOverlayPath?: string;
  hasProjectOverlay: boolean;
}

export function globalConfigPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "config.json");
}

export function projectOverlayPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), ".pi-pilot.json");
}

export function readConfigFile(filePath: string): PiPilotConfigPatch | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = PiPilotConfigPatchSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function mergeTierEntry(
  base: TierModelConfig,
  patch?: { model?: string; thinking?: ThinkingLevel | "" },
): TierModelConfig {
  const next: TierModelConfig = { ...base };
  if (!patch) return next;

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

  return next;
}

export function mergeConfigs(
  base: PiPilotConfig,
  override?: PiPilotConfigPatch | null,
): PiPilotConfig {
  const cloned: PiPilotConfig = {
    defaultTier: override?.defaultTier ?? base.defaultTier,
    tiers: {
      small: mergeTierEntry(base.tiers.small, override?.tiers?.small),
      large: mergeTierEntry(base.tiers.large, override?.tiers?.large),
      research: mergeTierEntry(base.tiers.research, override?.tiers?.research),
    },
    review: {
      pmqa: mergeTierEntry(base.review.pmqa, override?.review?.pmqa),
      security: mergeTierEntry(base.review.security, override?.review?.security),
    },
    defaults: {
      worktree: override?.defaults?.worktree ?? base.defaults.worktree,
      isolateContext: override?.defaults?.isolateContext ?? base.defaults.isolateContext,
      maxReviewRounds: override?.defaults?.maxReviewRounds ?? base.defaults.maxReviewRounds,
    },
  };
  return cloned;
}

export function loadGlobalConfig(dataDir: string): PiPilotConfig {
  const filePath = globalConfigPath(dataDir);
  const raw = readConfigFile(filePath);
  return mergeConfigs(DEFAULT_CONFIG, raw);
}

export function saveGlobalConfig(dataDir: string, patch: PiPilotConfigPatch): PiPilotConfig {
  const filePath = globalConfigPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const current = loadGlobalConfig(dataDir);
  const next = mergeConfigs(current, patch);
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

export interface ResolveExecutionModelInput {
  explicitModel?: string;
  explicitThinking?: ThinkingLevel;
  tier?: ModelTier;
  toolProfile?: ToolProfile;
  effective: EffectiveConfigResult;
  fallbackAutoModel: () => string;
}

export interface ResolvedExecutionModel {
  tier: ModelTier;
  model: string;
  thinking?: ThinkingLevel;
  modelSource: string;
}

export function resolveExecutionModel(
  input: ResolveExecutionModelInput,
): ResolvedExecutionModel {
  const tier: ModelTier =
    input.tier ??
    (input.toolProfile === "read_only" ? "research" : input.effective.config.defaultTier);

  const projectTier = input.effective.projectConfig?.tiers?.[tier];
  const globalTier = input.effective.globalConfig.tiers[tier];

  let model: string;
  let modelSource: string;

  const explicit = input.explicitModel?.trim();
  const projectModel = projectTier?.model?.trim();
  const globalModel = globalTier?.model?.trim();
  const envModel = process.env.PI_PILOT_DEFAULT_MODEL?.trim();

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
    model = input.fallbackAutoModel();
    modelSource = "auto";
  }

  const thinking: ThinkingLevel | undefined =
    input.explicitThinking ??
    (projectTier?.thinking && projectTier.thinking !== ("" as string)
      ? (projectTier.thinking as ThinkingLevel)
      : undefined) ??
    globalTier?.thinking;

  return { tier, model, thinking, modelSource };
}
