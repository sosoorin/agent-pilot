import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

test("Built MCP server serves pilot_* tools, app_* tools, and the Agent Pilot console resource", async () => {
  const projectRoot = path.resolve(import.meta.dirname, "..");
  const serverEntry = path.join(projectRoot, "dist", "server.mjs");
  const uiHtml = path.join(projectRoot, "dist", "console.html");

  assert.equal(fs.existsSync(serverEntry), true, "dist/server.mjs must be built before smoke test");
  assert.equal(fs.existsSync(uiHtml), true, "dist/console.html must be built before smoke test");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-mcp-smoke-"));

  // Seed a deterministic task record so the review-gate tools can be exercised
  // over the MCP stdio wire without dispatching any model-backed worker.
  const seededTaskId = "20260101-mcp-gate-0001";
  const seededTask = {
    taskId: seededTaskId,
    title: "Seeded review gate task",
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    cwd: projectRoot,
    worktree: false,
    isGitRepo: false,
    engine: "pi",
    model: "example-provider/example-model",
    modelTier: "small",
    toolProfile: "code",
    tools: "read,grep,find,ls",
    isolateContext: true,
    keepProjectContext: false,
    sessionDir: path.join(dataDir, "tasks", seededTaskId, "sessions"),
    taskKind: "chore",
    allowedFiles: [],
    forbiddenFiles: [],
    overlapWarnings: [],
    maxPmqaRounds: 2,
    maxSecurityRounds: 4,
    runs: [],
    reviews: [],
  };
  const unreviewedTaskId = "20260101-mcp-gate-0002";
  const unreviewedTask = {
    ...seededTask,
    taskId: unreviewedTaskId,
    title: "Seeded unreviewed task",
    sessionDir: path.join(dataDir, "tasks", unreviewedTaskId, "sessions"),
  };
  const blockedTaskId = "20260101-mcp-gate-0003";
  const blockedTask = {
    ...seededTask,
    taskId: blockedTaskId,
    title: "Seeded blocked task",
    status: "blocked",
    sessionDir: path.join(dataDir, "tasks", blockedTaskId, "sessions"),
    blocked: {
      reason: "forbidden_file",
      question: "May I edit package.json to add the dependency?",
      options: ["Yes, allow package.json", "No, avoid the dependency"],
      affectedFiles: ["package.json"],
      detectedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  for (const task of [seededTask, unreviewedTask, blockedTask]) {
    fs.mkdirSync(path.join(dataDir, "tasks", task.taskId), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "tasks", task.taskId, "task.json"),
      JSON.stringify(task, null, 2),
      "utf8",
    );
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, `--data_dir=${dataDir}`, `--ui_html=${uiHtml}`],
  });

  const client = new Client({ name: "agent-pilot-smoke", version: "0.2.0" });

  try {
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    for (const expected of [
      "pilot_list_engines",
      "pilot_dispatch",
      "pilot_resume",
      "pilot_status",
      "pilot_wait",
      "pilot_stop",
      "pilot_diff",
      "pilot_record_pmqa",
      "pilot_record_security",
      "pilot_cleanup",
      "pilot_config_get",
      "pilot_config_set",
      "pilot_commit",
      "pilot_merge",
      "pilot_console",
      "app_list_tasks",
      "app_get_task_detail",
      "app_stop_task",
      "app_resume_task",
      "app_get_config",
      "app_save_config",
      "app_cleanup_task",
      "app_commit_task",
      "app_merge_task",
    ]) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }
    assert.equal(names.filter((n) => n.startsWith("pilot_")).length, 15);
    assert.equal(names.includes("pilot_record_review"), false);
    assert.equal(names.filter((n) => n.startsWith("app_")).length, 9);

    const consoleTool = toolsRes.tools.find((t) => t.name === "pilot_console");
    assert.ok(consoleTool?._meta);
    const meta = consoleTool._meta as Record<string, unknown>;
    assert.deepEqual(meta.ui, { resourceUri: "ui://agent-pilot/console.html" });
    const antigravity = meta["com.google.antigravity/ui"] as {
      entrypoints: Array<{ type: string; title: string }>;
    };
    assert.deepEqual(
      antigravity.entrypoints.map((e) => e.type),
      ["aux_pane", "global"],
    );
    assert.ok(antigravity.entrypoints.every((e) => e.title === "Agent Pilot"));

    const resourcesRes = await client.listResources();
    assert.ok(resourcesRes.resources.some((r) => r.uri === "ui://agent-pilot/console.html"));

    const readRes = await client.readResource({ uri: "ui://agent-pilot/console.html" });
    assert.equal(readRes.contents.length, 1);
    const content = readRes.contents[0];
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.ok("text" in content && content.text.includes('<div id="root"></div>'));

    const consoleCall = await client.callTool({ name: "pilot_console", arguments: {} });
    assert.equal(consoleCall.isError, undefined);
    assert.ok(consoleCall.structuredContent);
    assert.ok(Array.isArray((consoleCall.structuredContent as { tasks?: unknown[] }).tasks));
    const consoleText =
      (consoleCall.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(consoleText, /1 blocked/);

    // A blocked task's structured payload is serialized by every task surface.
    const expectedBlocked = {
      reason: "forbidden_file",
      question: "May I edit package.json to add the dependency?",
      options: ["Yes, allow package.json", "No, avoid the dependency"],
      affectedFiles: ["package.json"],
      detectedAt: "2026-01-01T00:00:00.000Z",
    };
    type BlockedWire = {
      status?: string;
      blocked?: typeof expectedBlocked;
    };

    const statusListCall = await client.callTool({ name: "pilot_status", arguments: {} });
    assert.equal(statusListCall.isError, undefined);
    const listedTasks = (statusListCall.structuredContent as { tasks?: BlockedWire[] } | null)
      ?.tasks;
    const listedBlocked = listedTasks?.find((t) => t.status === "blocked");
    assert.deepEqual(listedBlocked?.blocked, expectedBlocked);

    const blockedDetailCall = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: blockedTaskId },
    });
    assert.equal(blockedDetailCall.isError, undefined);
    const blockedDetail = (
      blockedDetailCall.structuredContent as { task?: BlockedWire } | null
    )?.task;
    assert.equal(blockedDetail?.status, "blocked");
    assert.deepEqual(blockedDetail?.blocked, expectedBlocked);

    const appListCall = await client.callTool({ name: "app_list_tasks", arguments: {} });
    assert.equal(appListCall.isError, undefined);
    const appListedTasks = (appListCall.structuredContent as { tasks?: BlockedWire[] } | null)
      ?.tasks;
    const appListedBlocked = appListedTasks?.find((t) => t.status === "blocked");
    assert.deepEqual(appListedBlocked?.blocked, expectedBlocked);

    const appDetailCall = await client.callTool({
      name: "app_get_task_detail",
      arguments: { taskId: blockedTaskId },
    });
    assert.equal(appDetailCall.isError, undefined);
    const appDetail = (appDetailCall.structuredContent as { task?: BlockedWire } | null)?.task;
    assert.equal(appDetail?.status, "blocked");
    assert.deepEqual(appDetail?.blocked, expectedBlocked);

    const enginesCall = await client.callTool({ name: "pilot_list_engines", arguments: {} });
    assert.equal(enginesCall.isError, undefined);
    const enginesData = enginesCall.structuredContent as {
      engines?: Array<{
        engine: string;
        kind: string;
        installed: boolean;
        models: Array<{ id: string }>;
      }>;
    };
    assert.deepEqual(
      (enginesData.engines ?? []).map((e) => e.engine),
      ["pi", "claude", "codex", "agy"],
    );
    const agy = enginesData.engines?.find((e) => e.engine === "agy");
    assert.equal(agy?.kind, "host");
    assert.equal(agy?.installed, true);
    assert.deepEqual(
      agy?.models.map((m) => m.id),
      ["auto", "inherit", "pro", "flash", "flash_lite"],
    );

    const initialCfgCall = await client.callTool({ name: "pilot_config_get", arguments: {} });
    assert.equal(initialCfgCall.isError, undefined);
    const initialCfg = initialCfgCall.structuredContent as {
      config?: {
        review?: Record<string, { policy?: string; maxRounds?: number }>;
        defaults?: Record<string, unknown>;
      };
    };
    assert.equal(initialCfg.config?.review?.pmqa?.policy, "required");
    assert.equal(initialCfg.config?.review?.security?.policy, "auto");
    assert.equal(initialCfg.config?.review?.pmqa?.maxRounds, 3);
    assert.equal(initialCfg.config?.review?.security?.maxRounds, 3);
    assert.equal("maxReviewRounds" in (initialCfg.config?.defaults ?? {}), false);
    assert.equal(initialCfg.config?.defaults?.worktree, true);

    type GateWire = {
      closed?: boolean;
      pmqaStatus?: string;
      securityStatus?: string;
      pmqaClosed?: boolean;
      securityClosed?: boolean;
      pmqaRounds?: number;
      pmqaFailCount?: number;
      pmqaMaxRounds?: number;
      securityRounds?: number;
      securityFailCount?: number;
      securityMaxRounds?: number;
      requiredRoles?: string[];
      securityTriggered?: boolean;
      nextAction?: string;
      unresolvedCount?: number;
    };
    type RoleGateWire = {
      role?: string;
      status?: string;
      closed?: boolean;
      requiredForCompletion?: boolean;
      circuitBreakerHit?: boolean;
      roundCount?: number;
      failCount?: number;
      maxRounds?: number;
      nextAction?: string;
    };
    type FullGateWire = {
      closed?: boolean;
      nextAction?: string;
      securityTriggered?: boolean;
      securityTriggerReason?: string;
      circuitBreakerHit?: boolean;
      requiredRoles?: string[];
      pmqa?: RoleGateWire;
      security?: RoleGateWire;
      unresolvedItems?: unknown[];
    };
    const compactGate = (
      payload: Record<string, unknown> | null | undefined,
    ): {
      taskSummary?: {
        pmqaReviewCount?: number;
        securityReviewCount?: number;
        maxPmqaRounds?: number;
        maxSecurityRounds?: number;
      };
      taskGate?: GateWire;
      gate?: FullGateWire;
      roleGate?: RoleGateWire;
    } => {
      const task = (payload?.task ?? {}) as {
        pmqaReviewCount?: number;
        securityReviewCount?: number;
        maxPmqaRounds?: number;
        maxSecurityRounds?: number;
        reviewGate?: GateWire;
      };
      return {
        taskSummary: task,
        taskGate: task.reviewGate,
        gate: payload?.reviewGate as FullGateWire,
        roleGate: payload?.roleGate as RoleGateWire,
      };
    };

    // Stage 1: PMQA passes -> gate stays open and asks for Stage 2.
    const reviewPmqa = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: seededTaskId,
        verdict: "PASS",
        summary: "Stage 1 clean",
      },
    });
    assert.equal(reviewPmqa.isError, undefined);
    const pmqaRound = compactGate(
      reviewPmqa.structuredContent as Record<string, unknown> | null,
    );
    assert.equal(pmqaRound.gate?.pmqa?.status, "passed");
    assert.equal(pmqaRound.gate?.security?.status, "pending");
    assert.equal(pmqaRound.gate?.securityTriggered, false);
    assert.equal(pmqaRound.gate?.closed, false);
    assert.equal(pmqaRound.gate?.circuitBreakerHit, false);
    assert.match(pmqaRound.gate?.nextAction ?? "", /Stage 2 Security review/);
    assert.equal(pmqaRound.taskGate?.pmqaStatus, "passed");
    assert.equal(pmqaRound.taskGate?.securityStatus, "pending");
    assert.equal(pmqaRound.taskGate?.pmqaClosed, true);
    assert.equal(pmqaRound.taskGate?.securityClosed, false);
    assert.equal(pmqaRound.taskGate?.pmqaRounds, 1);
    assert.equal(pmqaRound.taskGate?.pmqaFailCount, 0);
    assert.equal(pmqaRound.taskGate?.pmqaMaxRounds, 2);
    assert.equal(pmqaRound.taskGate?.securityRounds, 0);
    assert.equal(pmqaRound.taskGate?.securityFailCount, 0);
    assert.equal(pmqaRound.taskGate?.securityMaxRounds, 4);
    assert.equal(pmqaRound.taskSummary?.pmqaReviewCount, 1);
    assert.equal(pmqaRound.taskSummary?.securityReviewCount, 0);
    assert.equal(pmqaRound.taskSummary?.maxPmqaRounds, 2);
    assert.equal(pmqaRound.taskSummary?.maxSecurityRounds, 4);
    assert.deepEqual(pmqaRound.taskGate?.requiredRoles, ["PMQA", "Security"]);
    // The PMQA tool reports the PMQA role gate it just recorded.
    assert.equal(pmqaRound.roleGate?.role, "PMQA");
    assert.equal(pmqaRound.roleGate?.status, "passed");
    assert.equal(pmqaRound.roleGate?.closed, true);
    assert.equal(pmqaRound.roleGate?.requiredForCompletion, true);
    assert.equal(pmqaRound.roleGate?.circuitBreakerHit, false);
    assert.equal(pmqaRound.roleGate?.roundCount, 1);
    assert.equal(pmqaRound.roleGate?.maxRounds, 2);
    assert.equal(pmqaRound.roleGate?.nextAction, "PMQA closed (passed)");
    assert.equal(
      (reviewPmqa.structuredContent as { circuitBreakerHit?: boolean }).circuitBreakerHit,
      false,
    );

    // pilot_status (detail) and pilot_diff also serialize the gate.
    const statusDetail = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: seededTaskId },
    });
    assert.equal(statusDetail.isError, undefined);
    const statusGate = (
      statusDetail.structuredContent as { reviewGate?: FullGateWire } | null
    )?.reviewGate;
    assert.equal(statusGate?.pmqa?.status, "passed");
    assert.equal(statusGate?.security?.status, "pending");
    assert.equal(statusGate?.closed, false);

    const diffDetail = await client.callTool({
      name: "pilot_diff",
      arguments: { taskId: seededTaskId },
    });
    assert.equal(diffDetail.isError, undefined);
    const diffPayload = diffDetail.structuredContent as
      | {
          reviewWhitelist?: { securitySuggested?: boolean; securityReasons?: string[] };
          reviewGate?: FullGateWire;
        }
      | null;
    assert.equal(diffPayload?.reviewWhitelist?.securitySuggested, false);
    assert.deepEqual(diffPayload?.reviewWhitelist?.securityReasons, []);
    assert.equal(diffPayload?.reviewGate?.pmqa?.status, "passed");
    assert.equal(diffPayload?.reviewGate?.securityTriggered, false);

    // Stage 2 N/A is legal here (nothing security-sensitive) and closes the gate.
    const reviewSecurityNa = await client.callTool({
      name: "pilot_record_security",
      arguments: {
        taskId: seededTaskId,
        verdict: "N/A",
        summary: "seeded chore touches no security-sensitive surface",
      },
    });
    assert.equal(reviewSecurityNa.isError, undefined);
    const securityRound = compactGate(
      reviewSecurityNa.structuredContent as Record<string, unknown> | null,
    );
    assert.equal(securityRound.gate?.security?.status, "na");
    assert.equal(securityRound.gate?.closed, true);
    assert.equal(securityRound.gate?.nextAction, "Review gate closed (PMQA + Security accounted for)");
    assert.equal(securityRound.taskGate?.closed, true);
    assert.equal(securityRound.taskGate?.securityStatus, "na");
    assert.equal(securityRound.taskGate?.pmqaClosed, true);
    assert.equal(securityRound.taskGate?.securityClosed, true);
    // The Security tool reports the Security role gate it just recorded.
    assert.equal(securityRound.roleGate?.role, "Security");
    assert.equal(securityRound.roleGate?.status, "na");
    assert.equal(securityRound.roleGate?.closed, true);
    assert.equal(securityRound.roleGate?.requiredForCompletion, true);
    assert.equal(securityRound.roleGate?.roundCount, 1);
    assert.equal(securityRound.roleGate?.maxRounds, 4);
    assert.equal(securityRound.roleGate?.nextAction, "Security closed (N/A)");
    assert.deepEqual(securityRound.gate?.unresolvedItems, []);

    // PMQA N/A is refused while review.pmqa.policy is "required".
    const pmqaNaRejected = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: seededTaskId,
        verdict: "N/A",
        summary: "no code changed",
      },
    });
    assert.equal(pmqaNaRejected.isError, true);
    const pmqaNaText =
      (pmqaNaRejected.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(pmqaNaText, /review policy is "required"/i);

    const textOf = (res: unknown): string => {
      const content = (res as { content?: Array<{ type: string; text?: string }> }).content;
      return content?.[0]?.text ?? "";
    };

    // Stale/out-of-order Security N/A is refused before Stage 1 exists.
    const securityFirst = await client.callTool({
      name: "pilot_record_security",
      arguments: {
        taskId: unreviewedTaskId,
        verdict: "N/A",
        summary: "nothing to review yet",
      },
    });
    assert.equal(securityFirst.isError, true);
    assert.match(textOf(securityFirst), /before Stage 1 PMQA has been recorded/i);

    // Non-blocking notes cannot smuggle must-fix severities through the schema.
    const badSeverity = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: unreviewedTaskId,
        verdict: "PASS",
        summary: "looks fine",
        nonBlocking: [
          {
            id: "N-1",
            severity: "high",
            location: "src/a.ts:1",
            description: "must fix but recorded as non-blocking",
          },
        ],
      },
    });
    assert.equal(badSeverity.isError, true);

    // Blank summaries are rejected by the trimmed schema.
    const blankSummary = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: unreviewedTaskId,
        verdict: "PASS",
        summary: "   ",
      },
    });
    assert.equal(blankSummary.isError, true);

    // Oversized fields are bounded.
    const oversized = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: unreviewedTaskId,
        verdict: "PASS",
        summary: "x".repeat(4001),
      },
    });
    assert.equal(oversized.isError, true);

    // PASS with keyed findings is refused by the record validator.
    const passWithFindings = await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: unreviewedTaskId,
        verdict: "PASS",
        summary: "passed with open findings",
        findings: [
          {
            id: "F-1",
            severity: "blocking",
            location: "src/a.ts:1",
            description: "still broken",
          },
        ],
      },
    });
    assert.equal(passWithFindings.isError, true);
    assert.match(textOf(passWithFindings), /cannot be recorded as PASS while/);

    // The unreviewed task still has no rounds after all rejected attempts.
    const unreviewedStatus = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: unreviewedTaskId },
    });
    const unreviewedPayload = unreviewedStatus.structuredContent as
      | { task?: { reviews?: unknown[] }; reviewGate?: { closed?: boolean; nextAction?: string } }
      | null;
    assert.equal(unreviewedPayload?.task?.reviews?.length, 0);
    assert.equal(unreviewedPayload?.reviewGate?.closed, false);

    const setCfgCall = await client.callTool({
      name: "pilot_config_set",
      arguments: {
        defaultTier: "large",
        plan: { engine: "agy", agyModel: "pro" },
        tiers: {
          small: { engine: "claude", model: "sonnet", thinking: "low" },
          large: { engine: "codex", model: "gpt-5-codex", thinking: "high" },
          research: { engine: "pi", model: "provider/research" },
        },
        review: {
          pmqa: { engine: "agy", agyModel: "flash", maxRounds: 2 },
          security: { engine: "pi", model: "provider/review", maxRounds: 5 },
        },
        defaults: { worktree: true },
      },
    });
    assert.equal(setCfgCall.isError, undefined);

    const getCfgCall = await client.callTool({ name: "pilot_config_get", arguments: {} });
    assert.equal(getCfgCall.isError, undefined);
    const cfgData = getCfgCall.structuredContent as {
      config?: {
        defaultTier?: string;
        plan?: { engine?: string; agyModel?: string };
        tiers?: Record<string, { engine?: string; model?: string; thinking?: string }>;
        review?: Record<
          string,
          { engine?: string; agyModel?: string; model?: string; policy?: string; maxRounds?: number }
        >;
        defaults?: { worktree?: boolean };
      };
      engines?: Array<{ engine: string }>;
      globalPath?: string;
    };
    assert.equal(cfgData.config?.defaultTier, "large");
    assert.equal(cfgData.config?.plan?.engine, "agy");
    assert.equal(cfgData.config?.plan?.agyModel, "pro");
    assert.equal(cfgData.config?.tiers?.small?.engine, "claude");
    assert.equal(cfgData.config?.tiers?.large?.engine, "codex");
    assert.equal(cfgData.config?.tiers?.large?.thinking, "high");
    assert.equal(cfgData.config?.tiers?.research?.model, "provider/research");
    assert.equal(cfgData.config?.review?.pmqa?.agyModel, "flash");
    assert.equal(cfgData.config?.review?.pmqa?.maxRounds, 2);
    assert.equal(cfgData.config?.review?.security?.engine, "pi");
    assert.equal(cfgData.config?.review?.security?.maxRounds, 5);
    // Policies survive an engine-only config patch.
    assert.equal(cfgData.config?.review?.pmqa?.policy, "required");
    assert.equal(cfgData.config?.review?.security?.policy, "auto");
    assert.equal(cfgData.config?.defaults?.worktree, true);
    assert.equal("maxReviewRounds" in (cfgData.config?.defaults ?? {}), false);
    assert.equal(cfgData.engines?.length, 4);
    assert.equal(cfgData.globalPath, path.join(dataDir, "config.json"));

    // Review policy overrides are persisted through pilot_config_set.
    const setPolicyCall = await client.callTool({
      name: "pilot_config_set",
      arguments: { review: { security: { policy: "required" } } },
    });
    assert.equal(setPolicyCall.isError, undefined);
    const policyCfgCall = await client.callTool({ name: "pilot_config_get", arguments: {} });
    assert.equal(policyCfgCall.isError, undefined);
    const policyCfg = policyCfgCall.structuredContent as {
      config?: { review?: Record<string, { policy?: string; engine?: string }> };
    };
    assert.equal(policyCfg.config?.review?.security?.policy, "required");
    assert.equal(policyCfg.config?.review?.pmqa?.policy, "required");
    // Engine settings from the earlier patch are preserved.
    assert.equal(policyCfg.config?.review?.security?.engine, "pi");

    const skipPolicyCall = await client.callTool({
      name: "pilot_config_set",
      arguments: { review: { security: { policy: "skip" } } },
    });
    assert.equal(skipPolicyCall.isError, undefined);
    const skipCfgCall = await client.callTool({ name: "pilot_config_get", arguments: {} });
    const skipCfg = skipCfgCall.structuredContent as {
      config?: { review?: Record<string, { policy?: string }> };
    };
    assert.equal(skipCfg.config?.review?.security?.policy, "skip");

    const appCfgCall = await client.callTool({ name: "app_get_config", arguments: {} });
    assert.equal(appCfgCall.isError, undefined);
    const appCfg = appCfgCall.structuredContent as {
      config?: { defaultTier?: string };
      globalPath?: string;
      engines?: Array<{ engine: string }>;
    };
    assert.equal(appCfg.config?.defaultTier, "large");
    assert.equal(appCfg.engines?.length, 4);

    // Worktree isolation is mandatory: an explicit worktree:false is rejected.
    const worktreeOffCall = await client.callTool({
      name: "pilot_config_set",
      arguments: { defaults: { worktree: false } },
    });
    assert.equal(worktreeOffCall.isError, true);
    assert.match(textOf(worktreeOffCall), /worktree isolation is mandatory/i);

    // agy stages must be dispatched natively, not spawned by this server.
    const agyDispatch = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Native agy stage",
        cwd: projectRoot,
        engine: "agy",
        goal: "Do something natively",
      },
    });
    assert.equal(agyDispatch.isError, true);
    const agyText = (agyDispatch.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(agyText, /agy/);
    assert.match(agyText, /invoke_subagent/);
  } finally {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
