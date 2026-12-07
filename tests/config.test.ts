import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  DEFAULT_CONFIG,
  loadEffectiveConfig,
  loadGlobalConfig,
  resolveExecutionModel,
  saveGlobalConfig,
} from "../src/config.js";

test("saveGlobalConfig persists updates atomically and clears fields with empty strings", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-cfg-"));
  try {
    const initial = loadGlobalConfig(dataDir);
    assert.deepEqual(initial, DEFAULT_CONFIG);

    const updated = saveGlobalConfig(dataDir, {
      defaultTier: "large",
      tiers: {
        small: { model: "p1/fast", thinking: "low" },
        large: { model: "p1/pro", thinking: "high" },
      },
      defaults: { worktree: true, maxReviewRounds: 2 },
    });

    assert.equal(updated.defaultTier, "large");
    assert.equal(updated.tiers.small.model, "p1/fast");
    assert.equal(updated.tiers.large.thinking, "high");
    assert.equal(updated.defaults.worktree, true);
    assert.equal(updated.defaults.maxReviewRounds, 2);

    const cleared = saveGlobalConfig(dataDir, {
      tiers: { small: { model: "", thinking: "" } },
    });
    assert.equal(cleared.tiers.small.model, undefined);
    assert.equal(cleared.tiers.small.thinking, undefined);
    assert.equal(cleared.tiers.large.model, "p1/pro");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("resolveExecutionModel honors precedence: explicit > project overlay > global > env > auto", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-cfg-data-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-cfg-repo-"));
  const prevEnv = process.env.PI_PILOT_DEFAULT_MODEL;

  try {
    saveGlobalConfig(dataDir, {
      defaultTier: "small",
      tiers: {
        small: { model: "global/small-m", thinking: "low" },
        large: { model: "global/large-m", thinking: "high" },
        research: { model: "global/research-m" },
      },
    });

    fs.writeFileSync(
      path.join(repoDir, ".pi-pilot.json"),
      JSON.stringify({
        tiers: {
          small: { model: "project/small-m", thinking: "medium" },
        },
      }),
      "utf8",
    );

    const effective = loadEffectiveConfig(dataDir, repoDir);
    assert.equal(effective.hasProjectOverlay, true);

    // 1. Explicit wins over everything
    const explicitRes = resolveExecutionModel({
      explicitModel: "explicit/m",
      explicitThinking: "max",
      effective,
      fallbackAutoModel: () => "auto/m",
    });
    assert.equal(explicitRes.model, "explicit/m");
    assert.equal(explicitRes.thinking, "max");
    assert.equal(explicitRes.modelSource, "explicit");

    // 2. Project overlay overrides global for small tier
    const projectRes = resolveExecutionModel({
      effective,
      fallbackAutoModel: () => "auto/m",
    });
    assert.equal(projectRes.tier, "small");
    assert.equal(projectRes.model, "project/small-m");
    assert.equal(projectRes.thinking, "medium");
    assert.equal(projectRes.modelSource, "project-config:small");

    // 3. Global config used for large tier when project doesn't override it
    const globalRes = resolveExecutionModel({
      tier: "large",
      effective,
      fallbackAutoModel: () => "auto/m",
    });
    assert.equal(globalRes.tier, "large");
    assert.equal(globalRes.model, "global/large-m");
    assert.equal(globalRes.thinking, "high");
    assert.equal(globalRes.modelSource, "global-config:large");

    // 4. read_only toolProfile auto-selects research tier when tier omitted
    const researchRes = resolveExecutionModel({
      toolProfile: "read_only",
      effective,
      fallbackAutoModel: () => "auto/m",
    });
    assert.equal(researchRes.tier, "research");
    assert.equal(researchRes.model, "global/research-m");
    assert.equal(researchRes.modelSource, "global-config:research");

    // 5. Env and Auto fallbacks when unconfigured
    const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-cfg-empty-"));
    try {
      const emptyEffective = loadEffectiveConfig(emptyDataDir);
      process.env.PI_PILOT_DEFAULT_MODEL = "env/model";
      const envRes = resolveExecutionModel({
        effective: emptyEffective,
        fallbackAutoModel: () => "auto/m",
      });
      assert.equal(envRes.model, "env/model");
      assert.equal(envRes.modelSource, "env");

      delete process.env.PI_PILOT_DEFAULT_MODEL;
      const autoRes = resolveExecutionModel({
        effective: emptyEffective,
        fallbackAutoModel: () => "auto/m",
      });
      assert.equal(autoRes.model, "auto/m");
      assert.equal(autoRes.modelSource, "auto");
    } finally {
      fs.rmSync(emptyDataDir, { recursive: true, force: true });
    }
  } finally {
    if (prevEnv === undefined) {
      delete process.env.PI_PILOT_DEFAULT_MODEL;
    } else {
      process.env.PI_PILOT_DEFAULT_MODEL = prevEnv;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
