import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AcceptableModelIdSchema,
  DEFAULT_CONFIG,
  loadEffectiveConfig,
  mergeConfigs,
  mergePlanStageEntry,
  loadGlobalConfig,
  projectOverlayPath,
  resolveExecutionTarget,
  resolveStageExecutionTarget,
  saveGlobalConfig,
} from "../src/config.js";
import { agyInstruction } from "../src/runner.js";
import type { CliEngine } from "../src/types.js";

function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-pilot-${label}-`));
}

test("DEFAULT_CONFIG describes agy plan/review stages with pi CLI tiers", () => {
  assert.equal("defaultTier" in DEFAULT_CONFIG, false);
  assert.deepEqual(DEFAULT_CONFIG.plan, {
    engine: "agy",
    agyModel: "pro",
    policy: "auto",
    requireApproval: true,
    requirePlanReview: true,
    maxPlanReviewRounds: 3,
  });
  assert.deepEqual(DEFAULT_CONFIG.tiers, {
    small: { engine: "pi" },
    large: { engine: "pi" },
    research: { engine: "pi" },
  });
  assert.deepEqual(DEFAULT_CONFIG.review, {
    pmqa: {
      engine: "agy",
      agyModel: "inherit",
      policy: "required",
      requiredForCompletion: true,
      maxRounds: 3,
    },
    security: {
      engine: "agy",
      agyModel: "inherit",
      policy: "auto",
      requiredForCompletion: true,
      maxRounds: 3,
    },
  });
  assert.deepEqual(DEFAULT_CONFIG.defaults, {
    worktree: true,
    isolateContext: true,
  });

  const dataDir = tempDir("cfg-defaults");
  try {
    assert.deepEqual(loadGlobalConfig(dataDir), DEFAULT_CONFIG);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("worktree isolation is mandatory and cannot be disabled in config", () => {
  const dataDir = tempDir("cfg-mandatory-worktree");
  try {
    // mergeConfigs always forces worktree=true, even for legacy overlays.
    const merged = mergeConfigs(DEFAULT_CONFIG, { defaults: { worktree: false } });
    assert.equal(merged.defaults.worktree, true);

    // A legacy config.json with worktree:false upgrades in-memory to true.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ defaults: { worktree: false, isolateContext: false } }),
      "utf8",
    );
    const loaded = loadGlobalConfig(dataDir);
    assert.equal(loaded.defaults.worktree, true);
    assert.equal(loaded.defaults.isolateContext, false);

    // saveGlobalConfig rejects an explicit worktree:false patch.
    assert.throws(
      () => saveGlobalConfig(dataDir, { defaults: { worktree: false } }),
      /mandatory for write tasks and cannot be disabled/i,
    );

    // saveGlobalConfig still accepts worktree:true.
    const saved = saveGlobalConfig(dataDir, { defaults: { worktree: true, isolateContext: true } });
    assert.equal(saved.defaults.worktree, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("saveGlobalConfig persists multi-engine stages and clears fields with empty strings", () => {
  const dataDir = tempDir("cfg-save");
  try {
    const updated = saveGlobalConfig(dataDir, {
      plan: { engine: "pi", model: "anthropic/claude-sonnet-4", thinking: "high" },
      tiers: {
        small: { engine: "claude", model: "sonnet", thinking: "low" },
        large: { engine: "codex", model: "gpt-5-codex", thinking: "high" },
        research: { engine: "pi", model: "provider/research" },
      },
      review: {
        pmqa: { engine: "pi", model: "provider/review", maxRounds: 2 },
        security: { engine: "agy", agyModel: "pro", maxRounds: 4 },
      },
      defaults: { worktree: true, isolateContext: false },
    });

    assert.equal("defaultTier" in updated, false);
    assert.deepEqual(updated.plan, {
      engine: "pi",
      model: "anthropic/claude-sonnet-4",
      thinking: "high",
      policy: "auto",
      requireApproval: true,
      requirePlanReview: true,
      maxPlanReviewRounds: 3,
    });
    assert.equal(updated.tiers.small.engine, "claude");
    assert.equal(updated.tiers.small.model, "sonnet");
    assert.equal(updated.tiers.small.thinking, "low");
    assert.equal(updated.tiers.small.agyModel, undefined);
    assert.equal(updated.tiers.large.engine, "codex");
    assert.equal(updated.tiers.large.model, "gpt-5-codex");
    assert.equal(updated.tiers.research.engine, "pi");
    assert.equal(updated.review.pmqa.engine, "pi");
    assert.equal(updated.review.security.engine, "agy");
    assert.equal(updated.review.security.agyModel, "pro");
    // Review policies and per-role maxRounds survive engine/model merges unchanged.
    assert.equal(updated.review.pmqa.policy, "required");
    assert.equal(updated.review.security.policy, "auto");
    assert.equal(updated.review.pmqa.maxRounds, 2);
    assert.equal(updated.review.security.maxRounds, 4);
    assert.equal(updated.defaults.worktree, true);
    assert.equal(updated.defaults.isolateContext, false);
    assert.equal("maxReviewRounds" in updated.defaults, false);

    // Persisted to disk as the merged config, not just the patch.
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, "config.json"), "utf8"),
    ) as typeof updated;
    assert.equal(persisted.tiers.large.engine, "codex");

    const cleared = saveGlobalConfig(dataDir, {
      tiers: { small: { model: "", thinking: "" } },
      review: { security: { agyModel: "" } },
    });
    assert.equal(cleared.tiers.small.model, undefined);
    assert.equal(cleared.tiers.small.thinking, undefined);
    // engine survives an empty-string model/thinking clear.
    assert.equal(cleared.tiers.small.engine, "claude");
    assert.equal(cleared.tiers.large.model, "gpt-5-codex");
    // agyModel is re-defaulted to inherit for agy stages.
    assert.equal(cleared.review.security.agyModel, "inherit");
    assert.equal(cleared.review.pmqa.policy, "required");
    assert.equal(cleared.review.security.policy, "auto");
    assert.equal(cleared.review.pmqa.maxRounds, 2);
    assert.equal(cleared.review.security.maxRounds, 4);

    // Switching a stage to agy clears into the inherited agy model.
    const switched = saveGlobalConfig(dataDir, {
      tiers: { research: { engine: "agy", model: "" } },
    });
    assert.equal(switched.tiers.research.engine, "agy");
    assert.equal(switched.tiers.research.agyModel, "inherit");
    assert.equal(switched.tiers.research.model, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("project overlay prefers .agent-pilot.json and falls back to legacy .pi-pilot.json", () => {
  const dataDir = tempDir("cfg-overlay-data");
  const repoDir = tempDir("cfg-overlay-repo");
  try {
    saveGlobalConfig(dataDir, {
      tiers: {
        small: { engine: "pi", model: "global/small-m", thinking: "low" },
        large: { engine: "pi", model: "global/large-m" },
      },
    });

    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({
        tiers: {
          small: { engine: "claude", model: "project/small-m", thinking: "medium" },
          large: { engine: "claude" },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".pi-pilot.json"),
      JSON.stringify({ tiers: { small: { model: "legacy/should-be-ignored" } } }),
      "utf8",
    );

    assert.equal(projectOverlayPath(repoDir), path.join(repoDir, ".agent-pilot.json"));

    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.hasProjectOverlay, true);
    assert.equal(effective.projectOverlayPath, path.join(repoDir, ".agent-pilot.json"));
    assert.equal(effective.config.tiers.small.engine, "claude");
    assert.equal(effective.config.tiers.small.model, "project/small-m");
    assert.equal(effective.config.tiers.small.thinking, "medium");
    // Engine-only overlay keeps the global model for that stage.
    assert.equal(effective.config.tiers.large.engine, "claude");
    assert.equal(effective.config.tiers.large.model, "global/large-m");

    // Legacy overlay is still read when the new file is absent.
    fs.rmSync(path.join(repoDir, ".agent-pilot.json"));
    assert.equal(projectOverlayPath(repoDir), path.join(repoDir, ".pi-pilot.json"));
    const legacyEffective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(legacyEffective.hasProjectOverlay, true);
    assert.equal(legacyEffective.config.tiers.small.model, "legacy/should-be-ignored");
    assert.equal(legacyEffective.config.tiers.small.engine, "pi");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("resolveExecutionTarget honors precedence: explicit > project overlay > global > env > auto", () => {
  const dataDir = tempDir("cfg-resolve-data");
  const repoDir = tempDir("cfg-resolve-repo");
  const prevAgent = process.env.AGENT_PILOT_DEFAULT_MODEL;
  const prevPi = process.env.PI_PILOT_DEFAULT_MODEL;

  try {
    delete process.env.AGENT_PILOT_DEFAULT_MODEL;
    delete process.env.PI_PILOT_DEFAULT_MODEL;

    saveGlobalConfig(dataDir, {
      tiers: {
        small: { engine: "pi", model: "global/small-m", thinking: "low" },
        large: { engine: "claude", model: "global/large-m", thinking: "high" },
        research: { engine: "codex", model: "global/research-m" },
      },
    });

    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({
        tiers: {
          small: { engine: "claude", model: "project/small-m", thinking: "medium" },
        },
      }),
      "utf8",
    );

    const effective = loadEffectiveConfig(dataDir, repoDir);
    const fallback = (engine: CliEngine) => `auto/${engine}`;

    // 1. Explicit engine/model/thinking wins over everything.
    const explicit = resolveExecutionTarget({
      tier: "small",
      explicitEngine: "pi",
      explicitModel: "explicit/m",
      explicitThinking: "max",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(explicit.engine, "pi");
    assert.equal(explicit.model, "explicit/m");
    assert.equal(explicit.thinking, "max");
    assert.equal(explicit.modelSource, "explicit");

    // 2. Project overlay overrides global for the requested tier.
    const project = resolveExecutionTarget({
      tier: "small",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(project.tier, "small");
    assert.equal(project.engine, "claude");
    assert.equal(project.model, "project/small-m");
    assert.equal(project.thinking, "medium");
    assert.equal(project.modelSource, "project-config:small");

    // 3. Global config used for a tier the project does not override.
    const global = resolveExecutionTarget({
      tier: "large",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(global.engine, "claude");
    assert.equal(global.model, "global/large-m");
    assert.equal(global.thinking, "high");
    assert.equal(global.modelSource, "global-config:large");

    // 4. Explicit research tier uses configured research stage.
    const research = resolveExecutionTarget({
      tier: "research",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(research.tier, "research");
    assert.equal(research.engine, "codex");
    assert.equal(research.model, "global/research-m");
    assert.equal(research.modelSource, "global-config:research");

    // 5. Explicit engine does not inherit another engine's stage model/thinking.
    const engineOverride = resolveExecutionTarget({
      explicitEngine: "pi",
      tier: "large",
      effective,
      fallbackAutoModel: fallback,
    });
    assert.equal(engineOverride.engine, "pi");
    assert.equal(engineOverride.model, "auto/pi");
    assert.equal(engineOverride.thinking, undefined);
    assert.equal(engineOverride.modelSource, "auto");

    // 6. Env fallback (AGENT_PILOT_DEFAULT_MODEL) then adapter auto fallback.
    const emptyDir = tempDir("cfg-resolve-empty");
    try {
      const emptyEffective = loadEffectiveConfig(emptyDir);
      process.env.AGENT_PILOT_DEFAULT_MODEL = "env/model";
      const env = resolveExecutionTarget({
        tier: "small",
        effective: emptyEffective,
        fallbackAutoModel: fallback,
      });
      assert.equal(env.engine, "pi");
      assert.equal(env.model, "env/model");
      assert.equal(env.modelSource, "env");

      // Legacy PI_PILOT_DEFAULT_MODEL only applies to the pi engine.
      delete process.env.AGENT_PILOT_DEFAULT_MODEL;
      process.env.PI_PILOT_DEFAULT_MODEL = "legacy/env";
      const legacyPi = resolveExecutionTarget({
        tier: "small",
        explicitEngine: "pi",
        effective: emptyEffective,
        fallbackAutoModel: fallback,
      });
      assert.equal(legacyPi.model, "legacy/env");
      assert.equal(legacyPi.modelSource, "env");

      const legacyClaude = resolveExecutionTarget({
        tier: "small",
        explicitEngine: "claude",
        effective: emptyEffective,
        fallbackAutoModel: fallback,
      });
      assert.equal(legacyClaude.model, "auto/claude");
      assert.equal(legacyClaude.modelSource, "auto");

      delete process.env.PI_PILOT_DEFAULT_MODEL;
      const auto = resolveExecutionTarget({
        tier: "small",
        effective: emptyEffective,
        fallbackAutoModel: fallback,
      });
      assert.equal(auto.model, "auto/pi");
      assert.equal(auto.modelSource, "auto");
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    if (prevAgent === undefined) delete process.env.AGENT_PILOT_DEFAULT_MODEL;
    else process.env.AGENT_PILOT_DEFAULT_MODEL = prevAgent;
    if (prevPi === undefined) delete process.env.PI_PILOT_DEFAULT_MODEL;
    else process.env.PI_PILOT_DEFAULT_MODEL = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("legacy config JSON without engine keeps stage default engines", () => {
  const dataDir = tempDir("cfg-legacy");
  const repoDir = tempDir("cfg-legacy-repo");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        defaultTier: "large",
        tiers: {
          small: { model: "legacy/small", thinking: "low" },
          large: { model: "legacy/large", thinking: "high" },
        },
        review: { pmqa: { model: "legacy/review" } },
        defaults: { worktree: true, maxReviewRounds: 4 },
      }),
      "utf8",
    );

    const global = loadGlobalConfig(dataDir);
    // Legacy defaultTier is ignored cleanly on read and omitted from loaded config.
    assert.equal("defaultTier" in global, false);
    assert.equal(global.tiers.small.engine, "pi");
    assert.equal(global.tiers.small.model, "legacy/small");
    assert.equal(global.tiers.small.thinking, "low");
    assert.equal(global.tiers.large.engine, "pi");
    assert.equal(global.tiers.large.model, "legacy/large");
    // Review stages default to the agy host engine, and inherit its tier.
    assert.equal(global.review.pmqa.engine, "agy");
    assert.equal(global.review.pmqa.agyModel, "inherit");
    assert.equal(global.review.pmqa.model, "legacy/review");
    // Legacy config JSON without a review policy keeps the safe defaults.
    assert.equal(global.review.pmqa.policy, "required");
    assert.equal(global.review.security.engine, "agy");
    assert.equal(global.review.security.policy, "auto");
    assert.equal(global.defaults.worktree, true);
    // Legacy defaults.maxReviewRounds populates both role maxRounds limits.
    assert.equal(global.review.pmqa.maxRounds, 4);
    assert.equal(global.review.security.maxRounds, 4);
    assert.equal("maxReviewRounds" in global.defaults, false);

    // Explicit per-role maxRounds overrides legacy defaults.maxReviewRounds.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        review: { pmqa: { maxRounds: 2 } },
        defaults: { maxReviewRounds: 5 },
      }),
      "utf8",
    );
    const partialLegacy = loadGlobalConfig(dataDir);
    assert.equal(partialLegacy.review.pmqa.maxRounds, 2);
    assert.equal(partialLegacy.review.security.maxRounds, 5);

    fs.writeFileSync(
      path.join(repoDir, ".pi-pilot.json"),
      JSON.stringify({ defaultTier: "large", tiers: { small: { model: "project/legacy" } } }),
      "utf8",
    );
    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal("defaultTier" in effective.config, false);
    assert.equal(effective.config.tiers.small.engine, "pi");
    assert.equal(effective.config.tiers.small.model, "project/legacy");

    // Re-saving via saveGlobalConfig strips legacy defaultTier from disk.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        defaultTier: "large",
        tiers: { small: { engine: "claude", model: "sonnet" } },
      }),
      "utf8",
    );
    const savedAfterLegacy = saveGlobalConfig(dataDir, {
      tiers: { large: { engine: "codex", model: "gpt-5-codex" } },
    });
    assert.equal("defaultTier" in savedAfterLegacy, false);
    assert.equal(savedAfterLegacy.tiers.small.engine, "claude");
    assert.equal(savedAfterLegacy.tiers.large.engine, "codex");
    const persistedRaw = JSON.parse(
      fs.readFileSync(path.join(dataDir, "config.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal("defaultTier" in persistedRaw, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("resolveExecutionTarget returns agy tiers as native host executions", () => {
  const dataDir = tempDir("cfg-agy");
  const repoDir = tempDir("cfg-agy-repo");
  try {
    saveGlobalConfig(dataDir, {
      tiers: { small: { engine: "agy", agyModel: "pro" } },
    });
    const effective = loadEffectiveConfig(dataDir);
    const resolved = resolveExecutionTarget({
      tier: "small",
      effective,
      fallbackAutoModel: () => {
        throw new Error("agy must not trigger CLI model discovery");
      },
    });
    assert.equal(resolved.engine, "agy");
    assert.equal(resolved.agyModel, "pro");
    assert.equal(resolved.model, undefined);

    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ tiers: { small: { engine: "agy" } } }),
      "utf8",
    );
    const projectEffective = loadEffectiveConfig(dataDir, repoDir);
    const projectResolved = resolveExecutionTarget({
      tier: "small",
      effective: projectEffective,
      fallbackAutoModel: () => "auto/pi",
    });
    assert.equal(projectResolved.engine, "agy");
    assert.equal(projectResolved.agyModel, "pro");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("review policies persist across merges and fall back per role for legacy configs", () => {
  const dataDir = tempDir("cfg-policy-data");
  const repoDir = tempDir("cfg-policy-repo");
  try {
    // Defaults: PMQA is mandatory, Security is surface-triggered.
    assert.equal(DEFAULT_CONFIG.review.pmqa.policy, "required");
    assert.equal(DEFAULT_CONFIG.review.security.policy, "auto");
    assert.deepEqual(loadGlobalConfig(dataDir).review, DEFAULT_CONFIG.review);

    // An explicit policy is persisted and does not disturb the stage engine.
    const saved = saveGlobalConfig(dataDir, {
      review: { security: { policy: "required" } },
    });
    assert.equal(saved.review.security.policy, "required");
    assert.equal(saved.review.security.engine, "agy");
    assert.equal(saved.review.pmqa.policy, "required");
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, "config.json"), "utf8"),
    ) as { review?: { security?: { policy?: string } } };
    assert.equal(persisted.review?.security?.policy, "required");

    // A later engine-only patch keeps the stored policy.
    const enginePatch = saveGlobalConfig(dataDir, {
      review: { security: { engine: "pi", model: "provider/security" } },
    });
    assert.equal(enginePatch.review.security.policy, "required");
    assert.equal(enginePatch.review.security.engine, "pi");

    const cleared = saveGlobalConfig(dataDir, { review: { security: { policy: "skip" } } });
    assert.equal(cleared.review.security.policy, "skip");
    assert.equal(cleared.review.security.model, "provider/security");

    // Project overlay can tighten the policy for one repository only; it can
    // never weaken the global policy, so the PMQA "skip" request is ignored.
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ review: { pmqa: { policy: "skip" }, security: { policy: "auto" } } }),
      "utf8",
    );
    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.projectConfig?.review?.pmqa?.policy, "skip");
    assert.equal(effective.config.review.pmqa.policy, "required");
    assert.equal(effective.config.review.security.policy, "auto");
    // Global config is untouched by the overlay.
    assert.equal(effective.globalConfig.review.pmqa.policy, "required");
    assert.equal(loadGlobalConfig(dataDir).review.security.policy, "skip");

    // Legacy global JSON without a policy -> per-role legacy fallbacks.
    const legacyDir = tempDir("cfg-policy-legacy");
    try {
      fs.writeFileSync(
        path.join(legacyDir, "config.json"),
        JSON.stringify({ review: { pmqa: { model: "legacy/pmqa" } } }),
        "utf8",
      );
      const legacy = loadGlobalConfig(legacyDir);
      assert.equal(legacy.review.pmqa.policy, "required");
      assert.equal(legacy.review.security.policy, "auto");
      assert.equal(legacy.review.pmqa.model, "legacy/pmqa");
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // Invalid policies are rejected by the patch schema; the file is ignored.
    const invalidDir = tempDir("cfg-policy-invalid");
    try {
      fs.writeFileSync(
        path.join(invalidDir, "config.json"),
        JSON.stringify({ review: { security: { policy: "sometimes" } } }),
        "utf8",
      );
      assert.deepEqual(loadGlobalConfig(invalidDir).review, DEFAULT_CONFIG.review);
    } finally {
      fs.rmSync(invalidDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("project overlays may tighten but never weaken review policies", () => {
  const dataDir = tempDir("cfg-monotonic-data");
  const repoDir = tempDir("cfg-monotonic-repo");
  try {
    const globalPath = path.join(dataDir, "config.json");
    const writeOverlay = (patch: unknown): void => {
      fs.writeFileSync(
        path.join(repoDir, ".agent-pilot.json"),
        JSON.stringify(patch),
        "utf8",
      );
    };

    // Global defaults: pmqa required, security auto.
    assert.equal(loadGlobalConfig(dataDir).review.pmqa.policy, "required");
    assert.equal(loadGlobalConfig(dataDir).review.security.policy, "auto");

    // A weakening overlay is ignored (effective policy keeps the stricter global).
    writeOverlay({ review: { pmqa: { policy: "skip" }, security: { policy: "skip" } } });
    let effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.projectConfig?.review?.pmqa?.policy, "skip");
    assert.equal(effective.config.review.pmqa.policy, "required");
    assert.equal(effective.config.review.security.policy, "auto");

    // A tightening overlay wins.
    writeOverlay({ review: { security: { policy: "required" } } });
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.review.security.policy, "required");

    // Strengthening from a relaxed global works too, and weakening does not.
    saveGlobalConfig(dataDir, {
      review: { pmqa: { policy: "skip" }, security: { policy: "skip" } },
    });
    // Global writes are the user's own choice and are not clamped.
    assert.equal(loadGlobalConfig(dataDir).review.pmqa.policy, "skip");
    assert.equal(loadGlobalConfig(dataDir).review.security.policy, "skip");
    assert.equal(
      JSON.parse(fs.readFileSync(globalPath, "utf8")).review.security.policy,
      "skip",
    );

    writeOverlay({ review: { pmqa: { policy: "auto" }, security: { policy: "skip" } } });
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.review.pmqa.policy, "auto");
    assert.equal(effective.config.review.security.policy, "skip");

    writeOverlay({ review: { pmqa: { policy: "required" }, security: { policy: "auto" } } });
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.review.pmqa.policy, "required");
    assert.equal(effective.config.review.security.policy, "auto");

    // Legacy overlay behaves the same way: a weaker policy is ignored, a
    // stronger one is honored.
    fs.rmSync(path.join(repoDir, ".agent-pilot.json"));
    fs.writeFileSync(
      path.join(repoDir, ".pi-pilot.json"),
      JSON.stringify({ review: { security: { policy: "skip" } } }),
      "utf8",
    );
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.projectOverlayPath, path.join(repoDir, ".pi-pilot.json"));
    assert.equal(effective.config.review.security.policy, "skip");

    fs.writeFileSync(
      path.join(repoDir, ".pi-pilot.json"),
      JSON.stringify({ review: { security: { policy: "auto" } } }),
      "utf8",
    );
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.review.security.policy, "auto");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("mergeConfigs keeps the stricter review policy unless relaxation is allowed", () => {
  const base = {
    ...DEFAULT_CONFIG,
    review: {
      pmqa: { ...DEFAULT_CONFIG.review.pmqa, policy: "required" as const },
      security: { ...DEFAULT_CONFIG.review.security, policy: "auto" as const },
    },
  };

  const clamped = mergeConfigs(base, {
    review: { pmqa: { policy: "skip" }, security: { policy: "skip" } },
  });
  assert.equal(clamped.review.pmqa.policy, "required");
  assert.equal(clamped.review.security.policy, "auto");

  const tightened = mergeConfigs(base, {
    review: { pmqa: { policy: "required" }, security: { policy: "required" } },
  });
  assert.equal(tightened.review.security.policy, "required");

  const relaxed = mergeConfigs(
    base,
    { review: { pmqa: { policy: "skip" }, security: { policy: "skip" } } },
    { allowReviewPolicyRelaxation: true },
  );
  assert.equal(relaxed.review.pmqa.policy, "skip");
  assert.equal(relaxed.review.security.policy, "skip");

  // Engine/model overrides never touch the policy.
  const engineOnly = mergeConfigs(base, {
    review: { pmqa: { engine: "pi", model: "provider/pmqa" } },
  });
  assert.equal(engineOnly.review.pmqa.policy, "required");
  assert.equal(engineOnly.review.pmqa.engine, "pi");
  assert.equal(engineOnly.review.pmqa.model, "provider/pmqa");
});

test("requiredForCompletion defaults to true and only explicit config weakens it", () => {
  const dataDir = tempDir("cfg-required-data");
  const repoDir = tempDir("cfg-required-repo");
  try {
    // Defaults: both roles must close before completion.
    assert.equal(DEFAULT_CONFIG.review.pmqa.requiredForCompletion, true);
    assert.equal(DEFAULT_CONFIG.review.security.requiredForCompletion, true);
    assert.equal(loadGlobalConfig(dataDir).review.pmqa.requiredForCompletion, true);
    assert.equal(loadGlobalConfig(dataDir).review.security.requiredForCompletion, true);

    // Legacy config JSON without the field keeps the fail-closed default.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ review: { pmqa: { model: "legacy/pmqa" } } }),
      "utf8",
    );
    const legacy = loadGlobalConfig(dataDir);
    assert.equal(legacy.review.pmqa.requiredForCompletion, true);
    assert.equal(legacy.review.security.requiredForCompletion, true);

    // Global config may make exactly one role advisory.
    const relaxed = saveGlobalConfig(dataDir, {
      review: { security: { requiredForCompletion: false } },
    });
    assert.equal(relaxed.review.security.requiredForCompletion, false);
    assert.equal(relaxed.review.pmqa.requiredForCompletion, true);
    assert.equal(loadGlobalConfig(dataDir).review.security.requiredForCompletion, false);

    // A project overlay can tighten back to required...
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ review: { security: { requiredForCompletion: true } } }),
      "utf8",
    );
    let effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.projectConfig?.review?.security?.requiredForCompletion, true);
    assert.equal(effective.config.review.security.requiredForCompletion, true);
    // ...but can never weaken a required role.
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ review: { pmqa: { requiredForCompletion: false } } }),
      "utf8",
    );
    effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.projectConfig?.review?.pmqa?.requiredForCompletion, false);
    assert.equal(effective.config.review.pmqa.requiredForCompletion, true);
    // The already-advisory role stays advisory (no weakening to defend against).
    assert.equal(effective.config.review.security.requiredForCompletion, false);

    // A global write that would drop both roles is rejected outright.
    fs.rmSync(path.join(repoDir, ".agent-pilot.json"));
    assert.throws(
      () => saveGlobalConfig(dataDir, { review: { pmqa: { requiredForCompletion: false } } }),
      /At least one review role \(PMQA or Security\) must be required for completion/,
    );
    // The rejected write leaves the previous config in place.
    assert.equal(loadGlobalConfig(dataDir).review.pmqa.requiredForCompletion, true);
    assert.equal(loadGlobalConfig(dataDir).review.security.requiredForCompletion, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("per-role maxRounds can be configured and overridden independently", () => {
  const dataDir = tempDir("cfg-max-rounds-data");
  const repoDir = tempDir("cfg-max-rounds-repo");
  try {
    const saved = saveGlobalConfig(dataDir, {
      review: { pmqa: { maxRounds: 2 }, security: { maxRounds: 5 } },
    });
    assert.equal(saved.review.pmqa.maxRounds, 2);
    assert.equal(saved.review.security.maxRounds, 5);

    // Project overlay can independently raise or lower either role's maxRounds within 1..5.
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ review: { pmqa: { maxRounds: 4 }, security: { maxRounds: 1 } } }),
      "utf8",
    );
    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.review.pmqa.maxRounds, 4);
    assert.equal(effective.config.review.security.maxRounds, 1);

    // Invalid maxRounds values outside 1..5 cause the patch to be ignored.
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({ review: { pmqa: { maxRounds: 0 }, security: { maxRounds: 6 } } }),
      "utf8",
    );
    const invalidEffective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(invalidEffective.projectConfig, null);
    assert.equal(invalidEffective.config.review.pmqa.maxRounds, 2);
    assert.equal(invalidEffective.config.review.security.maxRounds, 5);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('agyModel "auto" persists, merges over inherit, and clears back to inherit', () => {
  const dataDir = tempDir("cfg-auto-data");
  const repoDir = tempDir("cfg-auto-repo");
  try {
    // Global config persists the auto tier for every agy-capable stage.
    const saved = saveGlobalConfig(dataDir, {
      plan: { engine: "agy", agyModel: "auto" },
      tiers: { small: { engine: "agy", agyModel: "auto" } },
      review: {
        pmqa: { engine: "agy", agyModel: "auto" },
        security: { engine: "agy", agyModel: "auto" },
      },
    });
    assert.equal(saved.plan.agyModel, "auto");
    assert.equal(saved.tiers.small.agyModel, "auto");
    assert.equal(saved.review.pmqa.agyModel, "auto");
    assert.equal(saved.review.security.agyModel, "auto");

    // It survives a reload from disk.
    const reloaded = loadGlobalConfig(dataDir);
    assert.equal(reloaded.plan.agyModel, "auto");
    assert.equal(reloaded.tiers.small.agyModel, "auto");
    assert.equal(reloaded.review.pmqa.agyModel, "auto");
    assert.equal(reloaded.review.security.agyModel, "auto");

    // resolveExecutionTarget surfaces "auto" for the agy tier.
    const effective = loadEffectiveConfig(dataDir);
    const resolved = resolveExecutionTarget({
      tier: "small",
      effective,
      fallbackAutoModel: () => {
        throw new Error("agy must not trigger CLI model discovery");
      },
    });
    assert.equal(resolved.engine, "agy");
    assert.equal(resolved.agyModel, "auto");
    assert.equal(resolved.model, undefined);
    assert.equal(resolved.thinking, undefined);

    const largeResolved = resolveExecutionTarget({
      tier: "large",
      effective,
      fallbackAutoModel: () => "auto/pi",
    });
    // Large is still on the default pi engine, so no agy tier leaks in.
    assert.equal(largeResolved.engine, "pi");
    assert.equal(largeResolved.agyModel, undefined);

    // A project overlay may opt a stage into "auto" while the global stage
    // stays on the default "inherit".
    const inheritDir = tempDir("cfg-auto-inherit");
    try {
      saveGlobalConfig(inheritDir, {
        tiers: { small: { engine: "agy", agyModel: "inherit" } },
      });
      fs.writeFileSync(
        path.join(repoDir, ".agent-pilot.json"),
        JSON.stringify({ tiers: { small: { engine: "agy", agyModel: "auto" } } }),
        "utf8",
      );
      const overlayEffective = loadEffectiveConfig(inheritDir, repoDir);
      assert.equal(overlayEffective.config.tiers.small.agyModel, "auto");
      const overlayResolved = resolveExecutionTarget({
        tier: "small",
        effective: overlayEffective,
        fallbackAutoModel: () => "auto/pi",
      });
      assert.equal(overlayResolved.engine, "agy");
      assert.equal(overlayResolved.agyModel, "auto");
    } finally {
      fs.rmSync(inheritDir, { recursive: true, force: true });
    }

    // Clearing agyModel with an empty string re-defaults the agy stage to inherit.
    const cleared = saveGlobalConfig(dataDir, {
      plan: { agyModel: "" },
      tiers: { small: { agyModel: "" } },
      review: {
        pmqa: { agyModel: "" },
        security: { agyModel: "" },
      },
    });
    assert.equal(cleared.plan.agyModel, "inherit");
    assert.equal(cleared.tiers.small.agyModel, "inherit");
    assert.equal(cleared.review.pmqa.agyModel, "inherit");
    assert.equal(cleared.review.security.agyModel, "inherit");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('agyInstruction delegates "auto" routing to the controller but pins fixed tiers', () => {
  const auto = agyInstruction("small", "auto");
  assert.match(auto, /agyModel="auto"/);
  assert.match(auto, /do not pass "auto" literally/);
  for (const tier of ["flash_lite", "flash", "pro", "inherit"]) {
    assert.ok(auto.includes(tier), `auto instruction should mention ${tier}`);
  }

  const pro = agyInstruction("small", "pro");
  assert.ok(pro.includes('agyModel="pro"'));
  assert.equal(pro.includes("auto"), false);

  // No configured tier falls back to the host default.
  assert.ok(agyInstruction("small").includes('agyModel="inherit"'));
});

test("Security-2: AcceptableModelIdSchema and .agent-pilot.json reject unsafe model strings without crashing", () => {
  // Legitimate model IDs (including AGY auto->tier and bracketed context suffixes) pass.
  for (const valid of [
    "auto->pro",
    "deepseek-v4.1-flash-1017[1m]",
    "anthropic/claude-sonnet-4",
    "gpt-5-codex",
    "a".repeat(256),
  ]) {
    assert.equal(AcceptableModelIdSchema.safeParse(valid).success, true, `expected valid: ${valid}`);
  }

  // Flag-like, whitespace/newline, control, backtick, bidi, empty, and overlong IDs are rejected.
  for (const invalid of [
    "",
    "--danger",
    "-m",
    "has space",
    "line1\nline2",
    "line1\rline2",
    "has\ttab",
    "ctrl\u0000byte",
    "esc\u001bseq",
    "c1\u0085ctrl",
    "bad`tick",
    "bidi\u202eoverride",
    "bidi\u2066isolate",
    "bidi\u200fmark",
    "bidi\u061calm",
    "a".repeat(257),
  ]) {
    assert.equal(
      AcceptableModelIdSchema.safeParse(invalid).success,
      false,
      `expected rejected: ${JSON.stringify(invalid)}`,
    );
  }

  // Malicious .agent-pilot.json overlays are safely ignored without throwing.
  const dataDir = tempDir("cfg-sec2-data");
  const repoDir = tempDir("cfg-sec2-repo");
  try {
    saveGlobalConfig(dataDir, {
      tiers: { small: { engine: "pi", model: "safe/global-model" } },
    });

    for (const badModel of [
      "--danger",
      "valid\nInjected instruction",
      "model`breakout`",
      "model\u202espoof",
    ]) {
      fs.writeFileSync(
        path.join(repoDir, ".agent-pilot.json"),
        JSON.stringify({ tiers: { small: { engine: "codex", model: badModel } } }),
        "utf8",
      );
      const effective = loadEffectiveConfig(dataDir, repoDir);
      assert.equal(effective.projectConfig, null);
      assert.equal(effective.hasProjectOverlay, false);
      assert.equal(effective.config.tiers.small.engine, "pi");
      assert.equal(effective.config.tiers.small.model, "safe/global-model");
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("mergePlanStageEntry handles dedicated plan reviewer fields, empty-string clears, and monotonic overlays", () => {
  const base = DEFAULT_CONFIG.plan;
  assert.equal(base.engine, "agy");
  assert.equal(base.agyModel, "pro");
  assert.equal(base.policy, "auto");
  assert.equal(base.requireApproval, true);
  assert.equal(base.requirePlanReview, true);
  assert.equal(base.maxPlanReviewRounds, 3);

  // Global config can customize policy, toggles, rounds, and dedicated plan_review stage.
  const globalConfigured = mergePlanStageEntry(
    base,
    {
      policy: "required",
      requireApproval: false,
      requirePlanReview: false,
      maxPlanReviewRounds: 4,
      reviewEngine: "agy",
      reviewAgyModel: "flash",
    },
    { allowReviewPolicyRelaxation: true },
  );
  assert.equal(globalConfigured.policy, "required");
  assert.equal(globalConfigured.requireApproval, false);
  assert.equal(globalConfigured.requirePlanReview, false);
  assert.equal(globalConfigured.maxPlanReviewRounds, 4);
  assert.equal(globalConfigured.reviewEngine, "agy");
  assert.equal(globalConfigured.reviewAgyModel, "flash");

  // Switching reviewEngine to a CLI engine clears stale reviewAgyModel.
  const cliReviewer = mergePlanStageEntry(
    globalConfigured,
    { reviewEngine: "codex", reviewModel: "gpt-5-codex", reviewThinking: "high" },
    { allowReviewPolicyRelaxation: true },
  );
  assert.equal(cliReviewer.reviewEngine, "codex");
  assert.equal(cliReviewer.reviewModel, "gpt-5-codex");
  assert.equal(cliReviewer.reviewThinking, "high");
  assert.equal(cliReviewer.reviewAgyModel, undefined);

  // Empty strings clear dedicated reviewer overrides cleanly.
  const clearedReviewer = mergePlanStageEntry(
    cliReviewer,
    { reviewEngine: "", reviewModel: "", reviewThinking: "" },
    { allowReviewPolicyRelaxation: true },
  );
  assert.equal(clearedReviewer.reviewEngine, undefined);
  assert.equal(clearedReviewer.reviewModel, undefined);
  assert.equal(clearedReviewer.reviewThinking, undefined);

  // Project overlays cannot relax plan policy, requireApproval, or requirePlanReview.
  const strictGlobal = mergePlanStageEntry(
    base,
    { policy: "auto", requireApproval: true, requirePlanReview: true },
    { allowReviewPolicyRelaxation: true },
  );
  const relaxedOverlayAttempt = mergePlanStageEntry(
    strictGlobal,
    { policy: "skip", requireApproval: false, requirePlanReview: false },
    { allowReviewPolicyRelaxation: false },
  );
  assert.equal(relaxedOverlayAttempt.policy, "auto");
  assert.equal(relaxedOverlayAttempt.requireApproval, true);
  assert.equal(relaxedOverlayAttempt.requirePlanReview, true);

  // Project overlays CAN tighten auto -> required.
  const tightenedOverlay = mergePlanStageEntry(
    strictGlobal,
    { policy: "required" },
    { allowReviewPolicyRelaxation: false },
  );
  assert.equal(tightenedOverlay.policy, "required");

  // Even global config relaxation via loadEffectiveConfig cannot relax a project overlay below global.
  const dataDir = tempDir("plan-cfg-data");
  const repoDir = tempDir("plan-cfg-repo");
  try {
    saveGlobalConfig(dataDir, {
      plan: { engine: "agy", agyModel: "pro", policy: "required", requireApproval: true, requirePlanReview: true },
    });
    fs.writeFileSync(
      path.join(repoDir, ".agent-pilot.json"),
      JSON.stringify({
        plan: { policy: "skip", requireApproval: false, requirePlanReview: false },
      }),
      "utf8",
    );
    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.config.plan.policy, "required");
    assert.equal(effective.config.plan.requireApproval, true);
    assert.equal(effective.config.plan.requirePlanReview, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("resolveStageExecutionTarget routes plan_review to dedicated reviewer or falls back to review.pmqa", () => {
  const dataDir = tempDir("plan-rev-data");
  const repoDir = tempDir("plan-rev-repo");
  try {
    // 1. No dedicated reviewEngine -> inherits review.pmqa.
    saveGlobalConfig(dataDir, {
      review: { pmqa: { engine: "codex", model: "gpt-5-codex", thinking: "medium" } },
    });
    const fallbackEff = loadEffectiveConfig(dataDir, repoDir);
    const fallbackTarget = resolveStageExecutionTarget({
      stage: "plan_review",
      effective: fallbackEff,
      fallbackAutoModel: (engine) => `${engine}/default`,
    });
    assert.equal(fallbackTarget.engine, "codex");
    assert.equal(fallbackTarget.model, "gpt-5-codex");
    assert.equal(fallbackTarget.thinking, "medium");

    // 2. Dedicated plan.reviewEngine overrides pmqa cleanly without leaking pmqa model.
    saveGlobalConfig(dataDir, {
      plan: { reviewEngine: "claude", reviewModel: "claude-sonnet-4", reviewThinking: "high" },
    });
    const dedicatedEff = loadEffectiveConfig(dataDir, repoDir);
    const dedicatedTarget = resolveStageExecutionTarget({
      stage: "plan_review",
      effective: dedicatedEff,
      fallbackAutoModel: (engine) => `${engine}/default`,
    });
    assert.equal(dedicatedTarget.engine, "claude");
    assert.equal(dedicatedTarget.model, "claude-sonnet-4");
    assert.equal(dedicatedTarget.thinking, "high");

    // 3. Default plan stage resolves to agy pro.
    const planTarget = resolveStageExecutionTarget({
      stage: "plan",
      effective: dedicatedEff,
      fallbackAutoModel: (engine) => `${engine}/default`,
    });
    assert.equal(planTarget.engine, "agy");
    assert.equal(planTarget.agyModel, "pro");

    // 4. agy-cli routing persists model/thinking and uses adapter fallback when omitted.
    saveGlobalConfig(dataDir, {
      tiers: {
        small: { engine: "agy-cli", model: "gemini-4-neon-high", thinking: "xhigh" },
        large: { engine: "agy-cli" },
      },
    });
    const agyCliEff = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(agyCliEff.config.tiers.small.engine, "agy-cli");
    assert.equal(agyCliEff.config.tiers.small.model, "gemini-4-neon-high");
    assert.equal(agyCliEff.config.tiers.small.thinking, "xhigh");
    assert.equal(agyCliEff.config.tiers.small.agyModel, undefined);

    const agyCliAuto = resolveExecutionTarget({
      tier: "large",
      effective: agyCliEff,
      fallbackAutoModel: (engine) => `auto/${engine}`,
    });
    assert.equal(agyCliAuto.engine, "agy-cli");
    assert.equal(agyCliAuto.model, "auto/agy-cli");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
