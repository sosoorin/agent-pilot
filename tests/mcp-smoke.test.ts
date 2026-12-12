import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { canonicalizeExistingPath } from "../src/git.js";
import { resolveProject } from "../src/project.js";

test("Built MCP server serves pilot_* tools, app_* tools, and the Agent Pilot console resource", async () => {
  const projectRoot = path.resolve(import.meta.dirname, "..");
  const serverEntry = path.join(projectRoot, "dist", "server.mjs");
  const uiHtml = path.join(projectRoot, "dist", "console.html");

  assert.equal(fs.existsSync(serverEntry), true, "dist/server.mjs must be built before smoke test");
  assert.equal(fs.existsSync(uiHtml), true, "dist/console.html must be built before smoke test");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-mcp-smoke-"));
  // A second plain directory forms a second project for cross-project checks.
  const otherProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-mcp-other-"));
  const expectedIdentity = resolveProject(projectRoot);
  const otherIdentity = resolveProject(otherProjectDir);

  // Seed deterministic task records in the LEGACY flat layout so the boot
  // migration has to move them into projects/<projectId>/tasks/ before the
  // review-gate tools can be exercised over the MCP stdio wire.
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
  // Lives in a different project and must never leak into `cwd`-scoped views.
  const crossTaskId = "20260101-mcp-gate-0004";
  const crossTask = {
    ...seededTask,
    taskId: crossTaskId,
    title: "Seeded other-project task",
    cwd: otherProjectDir,
    sessionDir: path.join(dataDir, "tasks", crossTaskId, "sessions"),
  };
  for (const task of [seededTask, unreviewedTask, blockedTask, crossTask]) {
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
      "pilot_plan",
      "pilot_record_plan",
      "pilot_record_plan_review",
      "pilot_approve_plan",
      "pilot_dispatch",
      "pilot_resume",
      "pilot_run_stage",
      "pilot_update_task",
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
      "pilot_compare",
      "pilot_compare_status",
      "pilot_select_winner",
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
      "app_archive_task",
      "app_archive_completed",
      "app_approve_plan",
      "app_delete_task",
      "app_list_compares",
      "app_get_compare_detail",
      "app_select_compare_winner",
    ]) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }
    assert.equal(names.filter((n) => n.startsWith("pilot_")).length, 24);
    assert.equal(names.includes("pilot_record_review"), false);
    assert.equal(names.filter((n) => n.startsWith("app_")).length, 16);

    // Every model-facing pilot_* task tool REQUIRES a non-empty cwd.
    for (const [tool, args] of [
      ["pilot_plan", { title: "Plan", goal: "Goal" }],
      [
        "pilot_record_plan",
        {
          taskId: seededTaskId,
          summary: "s",
          recommendedTier: "small",
          tierReason: "r",
          steps: [{ title: "Step", description: "Desc" }],
          contract: "c",
          acceptanceCriteria: ["a"],
        },
      ],
      ["pilot_record_plan_review", { taskId: seededTaskId, verdict: "PASS", summary: "s" }],
      ["pilot_approve_plan", { taskId: seededTaskId, decision: "approve" }],
      ["pilot_status", {}],
      ["pilot_resume", { taskId: seededTaskId, message: "m" }],
      ["pilot_run_stage", { taskId: seededTaskId, stage: "pmqa", prompt: "review" }],
      ["pilot_update_task", { taskId: seededTaskId, eventMessage: "note" }],
      ["pilot_wait", { taskIds: [seededTaskId] }],
      ["pilot_stop", { taskId: seededTaskId }],
      ["pilot_diff", { taskId: seededTaskId }],
      ["pilot_record_pmqa", { taskId: seededTaskId, verdict: "PASS", summary: "s" }],
      ["pilot_record_security", { taskId: seededTaskId, verdict: "PASS", summary: "s" }],
      ["pilot_commit", { taskId: seededTaskId, message: "m" }],
      ["pilot_merge", { taskId: seededTaskId }],
      ["pilot_cleanup", { taskId: seededTaskId }],
      [
        "pilot_compare",
        {
          title: "Missing cwd",
          goal: "Goal",
          candidates: [
            { engine: "agy", tier: "small" },
            { engine: "agy", tier: "small" },
          ],
        },
      ],
      ["pilot_compare_status", {}],
      [
        "pilot_select_winner",
        { compareId: "20261211-cmp-missing-0001", winnerTaskId: seededTaskId },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await client.callTool({ name: tool, arguments: args });
      assert.equal(res.isError, true, `${tool} must reject a missing cwd`);
      const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      assert.match(text, /cwd/i, `${tool} error must mention cwd`);
    }
    // Global tools keep working without cwd.
    const bareEngines = await client.callTool({ name: "pilot_list_engines", arguments: {} });
    assert.equal(bareEngines.isError, undefined);
    const bareConfig = await client.callTool({ name: "pilot_config_get", arguments: {} });
    assert.equal(bareConfig.isError, undefined);
    // The bare console entrypoint ({} from the sidebar/side-pane) still works.
    const bareConsole = await client.callTool({ name: "pilot_console", arguments: {} });
    assert.equal(bareConsole.isError, undefined);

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
    assert.ok(content);
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.ok("text" in content && content.text.includes('<div id="root"></div>'));

    const consoleCall = await client.callTool({ name: "pilot_console", arguments: {} });
    assert.equal(consoleCall.isError, undefined);
    const consolePayload = consoleCall.structuredContent as {
      tasks?: Array<{ taskId: string; projectName?: string }>;
      projects?: Array<{ projectId: string; projectName: string; projectRoot: string; taskCount: number }>;
      selectedProjectId?: string;
      selectedTaskId?: string;
    };
    assert.ok(Array.isArray(consolePayload.tasks));
    assert.ok(Array.isArray(consolePayload.projects));
    assert.deepEqual(
      consolePayload.projects?.map((p) => p.projectId).sort(),
      [expectedIdentity.projectId, otherIdentity.projectId].sort(),
    );
    const repoProjectSummary = consolePayload.projects?.find(
      (p) => p.projectId === expectedIdentity.projectId,
    );
    assert.equal(repoProjectSummary?.taskCount, 3);
    assert.equal(repoProjectSummary?.projectName, expectedIdentity.projectName);
    const otherProjectSummary = consolePayload.projects?.find(
      (p) => p.projectId === otherIdentity.projectId,
    );
    assert.equal(otherProjectSummary?.taskCount, 1);
    // Migration happened on boot: legacy tasks now physically live under projects/.
    assert.ok(
      consolePayload.projects?.every((p) => p.projectRoot.includes(path.sep)),
      "project roots must be absolute paths",
    );
    // The default selection is projects[0] (most recently updated project).
    assert.equal(consolePayload.selectedProjectId, consolePayload.projects?.[0]?.projectId);
    assert.equal(
      consolePayload.tasks?.length,
      consolePayload.selectedProjectId === expectedIdentity.projectId ? 3 : 1,
    );
    assert.ok(consolePayload.selectedTaskId);

    // Selecting the repo project via cwd scopes tasks and reports the project.
    const consoleByCwd = await client.callTool({
      name: "pilot_console",
      arguments: { cwd: projectRoot },
    });
    const byCwdPayload = consoleByCwd.structuredContent as {
      tasks?: Array<{ taskId: string }>;
      selectedProjectId?: string;
    };
    assert.equal(byCwdPayload.selectedProjectId, expectedIdentity.projectId);
    assert.equal(byCwdPayload.tasks?.length, 3);
    assert.equal(byCwdPayload.tasks?.some((t) => t.taskId === crossTaskId), false);
    const byCwdText =
      (consoleByCwd.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(byCwdText, /3 task\(s\)/);
    assert.match(byCwdText, /1 blocked/);

    // Explicit "all" and per-project selection.
    const consoleAll = await client.callTool({
      name: "pilot_console",
      arguments: { projectId: "all" },
    });
    assert.equal(
      (consoleAll.structuredContent as { selectedProjectId?: string }).selectedProjectId,
      "all",
    );
    const consoleByProjectId = await client.callTool({
      name: "pilot_console",
      arguments: { projectId: expectedIdentity.projectId },
    });
    const byProjectPayload = consoleByProjectId.structuredContent as {
      tasks?: Array<{ taskId: string }>;
      selectedProjectId?: string;
    };
    assert.equal(byProjectPayload.selectedProjectId, expectedIdentity.projectId);
    assert.equal(byProjectPayload.tasks?.length, 3);
    // Selecting a task focuses its owning project.
    const consoleByTask = await client.callTool({
      name: "pilot_console",
      arguments: { selectedTaskId: crossTaskId },
    });
    assert.equal(
      (consoleByTask.structuredContent as { selectedProjectId?: string }).selectedProjectId,
      otherIdentity.projectId,
    );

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
      sessionDir?: string;
    };

    const statusListCall = await client.callTool({
      name: "pilot_status",
      arguments: { cwd: projectRoot },
    });
    assert.equal(statusListCall.isError, undefined);
    const statusListPayload = statusListCall.structuredContent as
      | { project?: { projectId: string }; tasks?: BlockedWire[]; total?: number }
      | null;
    assert.equal(statusListPayload?.project?.projectId, expectedIdentity.projectId);
    assert.equal(statusListPayload?.total, 3);
    const listedBlocked = statusListPayload?.tasks?.find((t) => t.status === "blocked");
    assert.deepEqual(listedBlocked?.blocked, expectedBlocked);

    const blockedDetailCall = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: blockedTaskId, cwd: projectRoot },
    });
    assert.equal(blockedDetailCall.isError, undefined);
    const blockedDetailPayload = blockedDetailCall.structuredContent as
      | { project?: { projectId: string }; task?: BlockedWire; events?: unknown[]; stderrTail?: string; gitState?: unknown; reviewGate?: unknown }
      | null;
    assert.equal(blockedDetailPayload?.project?.projectId, expectedIdentity.projectId);
    assert.equal(blockedDetailPayload?.task?.status, "blocked");
    assert.deepEqual(blockedDetailPayload?.task?.blocked, expectedBlocked);
    // The boot migration rewrote the persisted sessionDir into the project layout.
    assert.ok(blockedDetailPayload?.task?.sessionDir?.includes(`${path.sep}projects${path.sep}`));
    assert.ok(Array.isArray(blockedDetailPayload?.events));
    assert.equal(typeof blockedDetailPayload?.stderrTail, "string");

    // Cross-project access is rejected without leaking the other project.
    const crossStatus = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: crossTaskId, cwd: projectRoot },
    });
    assert.equal(crossStatus.isError, true);
    const crossText =
      (crossStatus.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    assert.match(crossText, /does not belong to project/);
    assert.equal(crossText.includes(otherProjectDir), false);
    assert.equal(crossText.includes(otherIdentity.projectName), false);
    assert.equal(crossText.includes(otherIdentity.projectRoot), false);

    // A totally unknown task still reports a plain not-found error.
    const unknownTask = await client.callTool({
      name: "pilot_status",
      arguments: { taskId: "20260101-missing-9999", cwd: projectRoot },
    });
    assert.equal(unknownTask.isError, true);
    assert.match(
      (unknownTask.content as Array<{ type: string; text?: string }>)[0]?.text ?? "",
      /Task not found/,
    );

    // pilot_wait rejects a cross-project id BEFORE waiting on anything.
    const crossWait = await client.callTool({
      name: "pilot_wait",
      arguments: { cwd: projectRoot, taskIds: [seededTaskId, crossTaskId], timeoutSeconds: 1 },
    });
    assert.equal(crossWait.isError, true);
    assert.match(
      (crossWait.content as Array<{ type: string; text?: string }>)[0]?.text ?? "",
      /does not belong to project/,
    );

    // A same-project wait with no active run settles immediately.
    const waitCall = await client.callTool({
      name: "pilot_wait",
      arguments: { cwd: projectRoot, taskIds: [seededTaskId], timeoutSeconds: 1 },
    });
    assert.equal(waitCall.isError, undefined);
    assert.equal((waitCall.structuredContent as { timedOut?: boolean }).timedOut, false);

    // Every remaining pilot_* task tool rejects a cross-project taskId without
    // leaking the other project's metadata, and app_list_tasks honors cwd.
    const crossTaskArgs: Array<[string, Record<string, unknown>]> = [
      [
        "pilot_record_plan",
        {
          taskId: crossTaskId,
          cwd: projectRoot,
          summary: "s",
          recommendedTier: "small",
          tierReason: "r",
          steps: [{ title: "Step", description: "Desc" }],
          contract: "c",
          acceptanceCriteria: ["a"],
        },
      ],
      [
        "pilot_record_plan_review",
        { taskId: crossTaskId, cwd: projectRoot, verdict: "PASS", summary: "s" },
      ],
      [
        "pilot_approve_plan",
        { taskId: crossTaskId, cwd: projectRoot, decision: "approve" },
      ],
      ["pilot_resume", { taskId: crossTaskId, message: "m", cwd: projectRoot }],
      ["pilot_run_stage", { taskId: crossTaskId, stage: "pmqa", prompt: "review", cwd: projectRoot }],
      ["pilot_update_task", { taskId: crossTaskId, eventMessage: "note", cwd: projectRoot }],
      ["pilot_stop", { taskId: crossTaskId, cwd: projectRoot }],
      ["pilot_diff", { taskId: crossTaskId, cwd: projectRoot }],
      ["pilot_record_pmqa", { taskId: crossTaskId, verdict: "PASS", summary: "s", cwd: projectRoot }],
      [
        "pilot_record_security",
        { taskId: crossTaskId, verdict: "PASS", summary: "s", cwd: projectRoot },
      ],
      ["pilot_commit", { taskId: crossTaskId, message: "m", cwd: projectRoot }],
      ["pilot_merge", { taskId: crossTaskId, cwd: projectRoot }],
      ["pilot_cleanup", { taskId: crossTaskId, cwd: projectRoot }],
    ];
    for (const [tool, args] of crossTaskArgs) {
      const res = await client.callTool({ name: tool, arguments: args });
      assert.equal(res.isError, true, `${tool} must reject a cross-project taskId`);
      const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      assert.match(text, /does not belong to project/, `${tool} error must name the mismatch`);
      assert.equal(text.includes(otherProjectDir), false, `${tool} must not leak the other root`);
      assert.equal(text.includes(otherIdentity.projectName), false, `${tool} must not leak the name`);
    }
    const appStopCross = await client.callTool({
      name: "app_stop_task",
      arguments: { taskId: seededTaskId, projectId: otherIdentity.projectId },
    });
    assert.equal(appStopCross.isError, true);
    assert.match(
      (appStopCross.content as Array<{ type: string; text?: string }>)[0]?.text ?? "",
      /does not belong to project/,
    );

    const appListByCwd = await client.callTool({
      name: "app_list_tasks",
      arguments: { cwd: projectRoot },
    });
    assert.equal(appListByCwd.isError, undefined);
    const byCwdList = appListByCwd.structuredContent as {
      tasks?: Array<{ taskId: string }>;
      activeProjectId?: string;
    };
    assert.equal(byCwdList.activeProjectId, expectedIdentity.projectId);
    assert.equal(byCwdList.tasks?.length, 3);
    assert.equal(byCwdList.tasks?.some((t) => t.taskId === crossTaskId), false);

    const appListCall = await client.callTool({ name: "app_list_tasks", arguments: {} });
    assert.equal(appListCall.isError, undefined);
    const appListPayload = appListCall.structuredContent as
      | { tasks?: BlockedWire[]; projects?: unknown[]; activeProjectId?: string }
      | null;
    const appListedTasks = appListPayload?.tasks;
    assert.equal(appListedTasks?.length, 4);
    assert.equal(appListPayload?.activeProjectId, "all");
    assert.ok(Array.isArray(appListPayload?.projects));
    const appListedBlocked = appListedTasks?.find((t) => t.status === "blocked");
    assert.deepEqual(appListedBlocked?.blocked, expectedBlocked);

    const appListByProject = await client.callTool({
      name: "app_list_tasks",
      arguments: { projectId: expectedIdentity.projectId },
    });
    assert.equal(appListByProject.isError, undefined);
    const byProjectList = appListByProject.structuredContent as {
      tasks?: Array<{ taskId: string }>;
      activeProjectId?: string;
    };
    assert.equal(byProjectList.activeProjectId, expectedIdentity.projectId);
    assert.equal(byProjectList.tasks?.length, 3);
    assert.equal(byProjectList.tasks?.some((t) => t.taskId === crossTaskId), false);

    const appDetailCall = await client.callTool({
      name: "app_get_task_detail",
      arguments: { taskId: blockedTaskId, projectId: expectedIdentity.projectId },
    });
    assert.equal(appDetailCall.isError, undefined);
    const appDetail = (appDetailCall.structuredContent as { task?: BlockedWire } | null)?.task;
    assert.equal(appDetail?.status, "blocked");
    assert.deepEqual(appDetail?.blocked, expectedBlocked);

    // app_get_task_detail honors the projectId ownership guard too.
    const appCrossDetail = await client.callTool({
      name: "app_get_task_detail",
      arguments: { taskId: crossTaskId, projectId: expectedIdentity.projectId },
    });
    assert.equal(appCrossDetail.isError, true);
    assert.match(
      (appCrossDetail.content as Array<{ type: string; text?: string }>)[0]?.text ?? "",
      /does not belong to project/,
    );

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
      ["pi", "claude", "codex", "agy-cli", "agy"],
    );
    const agyCli = enginesData.engines?.find((e) => e.engine === "agy-cli");
    assert.equal(agyCli?.kind, "cli");
    assert.ok((agyCli?.models.length ?? 0) >= 12);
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
        cwd: projectRoot,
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
      arguments: { taskId: seededTaskId, cwd: projectRoot },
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
      arguments: { taskId: seededTaskId, cwd: projectRoot },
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
        cwd: projectRoot,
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
      arguments: { taskId: unreviewedTaskId, cwd: projectRoot },
    });
    const unreviewedPayload = unreviewedStatus.structuredContent as
      | { task?: { reviews?: unknown[] }; reviewGate?: { closed?: boolean; nextAction?: string } }
      | null;
    assert.equal(unreviewedPayload?.task?.reviews?.length, 0);
    assert.equal(unreviewedPayload?.reviewGate?.closed, false);

    const setCfgCall = await client.callTool({
      name: "pilot_config_set",
      arguments: {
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
    assert.equal("defaultTier" in (cfgData.config ?? {}), false);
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
    assert.equal(cfgData.engines?.length, 5);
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
      config?: { tiers?: Record<string, { engine?: string }> };
      globalPath?: string;
      engines?: Array<{ engine: string }>;
    };
    assert.equal("defaultTier" in (appCfg.config ?? {}), false);
    assert.equal(appCfg.config?.tiers?.small?.engine, "claude");
    assert.equal(appCfg.engines?.length, 5);

    // Worktree isolation is mandatory: an explicit worktree:false is rejected.
    const worktreeOffCall = await client.callTool({
      name: "pilot_config_set",
      arguments: { defaults: { worktree: false } },
    });
    assert.equal(worktreeOffCall.isError, true);
    assert.match(textOf(worktreeOffCall), /worktree isolation is mandatory/i);

    // pilot_dispatch rejects omitted tier at the MCP schema layer.
    const dispatchMissingTier = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Missing tier over MCP",
        cwd: projectRoot,
        engine: "agy",
        goal: "Must reject missing tier",
      },
    });
    assert.equal(dispatchMissingTier.isError, true);

    // pilot_dispatch rejects whitespace-only or oversized tierReason at the MCP schema layer.
    const dispatchBlankReason = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Blank tierReason over MCP",
        cwd: projectRoot,
        engine: "agy",
        tier: "research",
        tierReason: "   ",
        toolProfile: "read_only",
        goal: "Must reject blank tierReason",
      },
    });
    assert.equal(dispatchBlankReason.isError, true);

    const dispatchLongReason = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Oversized tierReason over MCP",
        cwd: projectRoot,
        engine: "agy",
        tier: "research",
        tierReason: "x".repeat(301),
        toolProfile: "read_only",
        goal: "Must reject >300 char tierReason",
      },
    });
    assert.equal(dispatchLongReason.isError, true);

    // Native agy write tasks still enforce mandatory worktree isolation.
    const agyNoWorktree = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Native agy write without worktree",
        cwd: projectRoot,
        engine: "agy",
        tier: "small",
        worktree: false,
        goal: "Must reject worktree=false for code profile",
      },
    });
    assert.equal(agyNoWorktree.isError, true);
    assert.match(textOf(agyNoWorktree), /worktree isolation is mandatory/i);

    // --- Archive lifecycle & guarded delete (app-only tools) ---
    // Archiving a completed (open-gate) task succeeds and reports archivedAt.
    const archiveRes = await client.callTool({
      name: "app_archive_task",
      arguments: {
        taskId: unreviewedTaskId,
        archived: true,
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(archiveRes.isError, undefined);
    const archivedTask = (archiveRes.structuredContent as { task?: { archivedAt?: string } }).task;
    assert.ok(archivedTask?.archivedAt);

    // Cross-project archiving is refused without leaking the other project.
    const archiveCross = await client.callTool({
      name: "app_archive_task",
      arguments: {
        taskId: crossTaskId,
        archived: true,
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(archiveCross.isError, true);
    assert.match(textOf(archiveCross), /does not belong to project/);
    assert.equal(textOf(archiveCross).includes(otherProjectDir), false);

    // includeArchived=false omits archived tasks; the default keeps them.
    const listNoArch = await client.callTool({
      name: "app_list_tasks",
      arguments: { projectId: expectedIdentity.projectId, includeArchived: false },
    });
    assert.equal(listNoArch.isError, undefined);
    const noArchList = listNoArch.structuredContent as { tasks?: Array<{ taskId: string }> };
    assert.equal(noArchList.tasks?.length, 2);
    assert.equal(noArchList.tasks?.some((t) => t.taskId === unreviewedTaskId), false);

    const listWithArch = await client.callTool({
      name: "app_list_tasks",
      arguments: { projectId: expectedIdentity.projectId },
    });
    assert.equal(listWithArch.isError, undefined);
    const withArchList = listWithArch.structuredContent as { tasks?: Array<{ taskId: string }> };
    assert.equal(withArchList.tasks?.length, 3);

    // Project summaries report archivedCount next to an accurate taskCount.
    const listAll = await client.callTool({ name: "app_list_tasks", arguments: {} });
    assert.equal(listAll.isError, undefined);
    const listAllPayload = listAll.structuredContent as {
      tasks?: Array<{ taskId: string }>;
      projects?: Array<{ projectId: string; taskCount: number; archivedCount: number }>;
    };
    assert.equal(listAllPayload.tasks?.length, 4);
    const repoSummary = listAllPayload.projects?.find(
      (p) => p.projectId === expectedIdentity.projectId,
    );
    assert.equal(repoSummary?.taskCount, 3);
    assert.equal(repoSummary?.archivedCount, 1);
    const otherSummary = listAllPayload.projects?.find(
      (p) => p.projectId === otherIdentity.projectId,
    );
    assert.equal(otherSummary?.taskCount, 1);
    assert.equal(otherSummary?.archivedCount, 0);

    // Batch archive sweeps exactly the settled completed tasks of the project:
    // seededTask is in-place with a closed review gate (PMQA PASS + Security N/A).
    const batchRes = await client.callTool({
      name: "app_archive_completed",
      arguments: { projectId: expectedIdentity.projectId },
    });
    assert.equal(batchRes.isError, undefined);
    assert.deepEqual(batchRes.structuredContent, {
      archivedTaskIds: [seededTaskId],
      archivedCount: 1,
    });

    // The cross-project sweep archives nothing new: the other project's task
    // is completed but unsettled (open review gate), the blocked task is not
    // completed, and both repo tasks are already archived.
    const batchAll = await client.callTool({ name: "app_archive_completed", arguments: {} });
    assert.equal(batchAll.isError, undefined);
    assert.deepEqual(batchAll.structuredContent, { archivedTaskIds: [], archivedCount: 0 });

    const listNoArchAll = await client.callTool({
      name: "app_list_tasks",
      arguments: { includeArchived: false },
    });
    assert.equal(listNoArchAll.isError, undefined);
    const noArchAll = listNoArchAll.structuredContent as { tasks?: Array<{ taskId: string }> };
    assert.deepEqual(
      noArchAll.tasks?.map((t) => t.taskId).sort(),
      [blockedTaskId, crossTaskId].sort(),
    );

    // pilot_console honors includeArchived the same way.
    const consoleNoArch = await client.callTool({
      name: "pilot_console",
      arguments: { projectId: expectedIdentity.projectId, includeArchived: false },
    });
    assert.equal(consoleNoArch.isError, undefined);
    const consoleNoArchPayload = consoleNoArch.structuredContent as {
      tasks?: Array<{ taskId: string }>;
    };
    assert.deepEqual(consoleNoArchPayload.tasks?.map((t) => t.taskId), [blockedTaskId]);

    // Deletion is refused without an explicit confirmDelete=true.
    const deleteNoConfirm = await client.callTool({
      name: "app_delete_task",
      arguments: {
        taskId: unreviewedTaskId,
        confirmDelete: false,
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(deleteNoConfirm.isError, true);
    assert.match(textOf(deleteNoConfirm), /confirmDelete: true/);
    assert.equal(
      fs.existsSync(
        path.join(dataDir, "projects", expectedIdentity.projectId, "tasks", unreviewedTaskId),
      ),
      true,
    );

    // A missing confirmDelete fails schema validation outright.
    const deleteMissing = await client.callTool({
      name: "app_delete_task",
      arguments: { taskId: unreviewedTaskId, projectId: expectedIdentity.projectId },
    });
    assert.equal(deleteMissing.isError, true);

    // With confirmDelete=true a settled non-worktree task deletes permanently.
    const deleteOk = await client.callTool({
      name: "app_delete_task",
      arguments: {
        taskId: unreviewedTaskId,
        confirmDelete: true,
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(deleteOk.isError, undefined);
    assert.deepEqual(deleteOk.structuredContent, {
      deleted: true,
      taskId: unreviewedTaskId,
      projectId: expectedIdentity.projectId,
    });
    assert.equal(
      fs.existsSync(
        path.join(dataDir, "projects", expectedIdentity.projectId, "tasks", unreviewedTaskId),
      ),
      false,
    );

    // The blocked task (not running, no worktree) deletes too, and deleted
    // tasks disappear from every surface.
    const deleteBlocked = await client.callTool({
      name: "app_delete_task",
      arguments: {
        taskId: blockedTaskId,
        confirmDelete: true,
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(deleteBlocked.isError, undefined);
    assert.equal((deleteBlocked.structuredContent as { deleted?: boolean }).deleted, true);

    const detailGone = await client.callTool({
      name: "app_get_task_detail",
      arguments: { taskId: blockedTaskId, projectId: expectedIdentity.projectId },
    });
    assert.equal(detailGone.isError, true);
    assert.match(textOf(detailGone), /Task not found/);

    // --- Native AGY read-only task + pilot_update_task + pilot_run_stage over MCP ---
    const agyReadOnlyDispatch = await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        title: "Native agy research smoke",
        cwd: projectRoot,
        engine: "agy",
        tier: "research",
        tierReason: "Standalone read-only inspection of MCP tool registrations",
        toolProfile: "read_only",
        taskKind: "research",
        goal: "Inspect server tool registrations",
      },
    });
    assert.equal(agyReadOnlyDispatch.isError, undefined);
    const agyDispatchPayload = agyReadOnlyDispatch.structuredContent as {
      task?: {
        taskId: string;
        engine: string;
        modelTier?: string;
        tierReason?: string;
        status: string;
        activeStage?: string;
        activeEngine?: string;
        enginesUsed?: string[];
        worktree: boolean;
      };
      workdir?: string;
      brief?: string;
      agyExecution?: { engine: string; stage: string; agyModel: string; workdir: string };
    };
    assert.ok(agyDispatchPayload.task?.taskId);
    const agyTaskId = agyDispatchPayload.task.taskId;
    assert.equal(agyDispatchPayload.task.engine, "agy");
    assert.equal(agyDispatchPayload.task.modelTier, "research");
    assert.equal(
      agyDispatchPayload.task.tierReason,
      "Standalone read-only inspection of MCP tool registrations",
    );
    assert.equal(agyDispatchPayload.task.status, "running");
    assert.equal(agyDispatchPayload.task.activeStage, "research");
    assert.equal(agyDispatchPayload.task.activeEngine, "agy");
    assert.deepEqual(agyDispatchPayload.task.enginesUsed, ["agy"]);
    assert.equal(agyDispatchPayload.task.worktree, false);
    assert.equal(agyDispatchPayload.workdir, canonicalizeExistingPath(projectRoot));
    assert.match(agyDispatchPayload.brief ?? "", /Inspect server tool registrations/);
    assert.match(
      agyDispatchPayload.brief ?? "",
      /\*\*Tier:\*\* `research` — \*\*Tier Reason:\*\* Standalone read-only inspection of MCP tool registrations/,
    );
    assert.equal(agyDispatchPayload.agyExecution?.engine, "agy");
    assert.equal(agyDispatchPayload.agyExecution?.stage, "research");

    // pilot_status (list summary) also exposes tierReason.
    const statusWithReason = await client.callTool({
      name: "pilot_status",
      arguments: { cwd: projectRoot },
    });
    assert.equal(statusWithReason.isError, undefined);
    const statusList = (
      statusWithReason.structuredContent as {
        tasks?: Array<{ taskId: string; modelTier?: string; tierReason?: string }>;
      }
    ).tasks;
    const summarizedAgy = statusList?.find((t) => t.taskId === agyTaskId);
    assert.equal(summarizedAgy?.modelTier, "research");
    assert.equal(
      summarizedAgy?.tierReason,
      "Standalone read-only inspection of MCP tool registrations",
    );

    // Console app_resume_task refuses native agy tasks with a clear message.
    const appResumeAgy = await client.callTool({
      name: "app_resume_task",
      arguments: {
        taskId: agyTaskId,
        message: "Follow up",
        projectId: expectedIdentity.projectId,
      },
    });
    assert.equal(appResumeAgy.isError, true);
    assert.match(textOf(appResumeAgy), /Send to Chat|natively/i);

    // Settle the AGY task via pilot_update_task.
    const agyUpdate = await client.callTool({
      name: "pilot_update_task",
      arguments: {
        taskId: agyTaskId,
        cwd: projectRoot,
        status: "completed",
        summary: "Verified all 17 pilot tools",
        eventMessage: "Inspected src/server.ts",
      },
    });
    assert.equal(agyUpdate.isError, undefined);
    const agyUpdatePayload = agyUpdate.structuredContent as {
      task?: { status: string; activeStage?: string; activeEngine?: string; runCount: number };
      run?: { runNumber: number; status: string; finalResponse?: string };
    };
    assert.equal(agyUpdatePayload.task?.status, "completed");
    assert.equal(agyUpdatePayload.task?.activeStage, undefined);
    assert.equal(agyUpdatePayload.task?.activeEngine, undefined);
    assert.equal(agyUpdatePayload.task?.runCount, 1);
    assert.equal(agyUpdatePayload.run?.finalResponse, "Verified all 17 pilot tools");

    // Attach a host-managed plan stage via pilot_run_stage and settle via pilot_update_task.
    const stageAttach = await client.callTool({
      name: "pilot_run_stage",
      arguments: {
        taskId: agyTaskId,
        cwd: projectRoot,
        stage: "plan",
        engine: "agy",
        prompt: "Draft implementation plan",
      },
    });
    assert.equal(stageAttach.isError, undefined);
    const stageAttachPayload = stageAttach.structuredContent as {
      task?: { status: string; activeStage?: string; runCount: number };
      run?: { runNumber: number; kind: string; stage: string; engine: string };
      agyExecution?: { engine: string; stage: string };
    };
    assert.equal(stageAttachPayload.task?.status, "running");
    assert.equal(stageAttachPayload.task?.activeStage, "plan");
    assert.equal(stageAttachPayload.task?.runCount, 2);
    assert.equal(stageAttachPayload.run?.kind, "stage");
    assert.equal(stageAttachPayload.run?.stage, "plan");
    assert.equal(stageAttachPayload.agyExecution?.stage, "plan");

    const stageSettle = await client.callTool({
      name: "pilot_update_task",
      arguments: {
        taskId: agyTaskId,
        cwd: projectRoot,
        stage: "plan",
        status: "completed",
        summary: "Plan finalized",
      },
    });
    assert.equal(stageSettle.isError, undefined);
    const stageSettlePayload = stageSettle.structuredContent as {
      task?: { status: string; activeStage?: string; runCount: number };
      run?: { runNumber: number; status: string; finalResponse?: string };
    };
    assert.equal(stageSettlePayload.task?.status, "completed");
    assert.equal(stageSettlePayload.task?.activeStage, undefined);
    assert.equal(stageSettlePayload.task?.runCount, 2);
    assert.equal(stageSettlePayload.run?.runNumber, 2);
    assert.equal(stageSettlePayload.run?.finalResponse, "Plan finalized");

    // --- Kander-style Plan Stage wire smoke test (pilot_plan -> pilot_record_plan -> plan_review -> app_approve_plan -> pilot_dispatch(taskId)) ---
    // Verify pilot_dispatch still enforces title/goal when taskId is omitted.
    const missingTitleCall = await client.callTool({
      name: "pilot_dispatch",
      arguments: { cwd: projectRoot, tier: "small", goal: "No title" },
    });
    assert.equal(missingTitleCall.isError, true);
    assert.match(textOf(missingTitleCall), /title is required/i);

    // Use an isolated temporary Git repo so worktree promotion never touches the host repo branches.
    const planRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-mcp-plan-repo-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: planRepoDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: planRepoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: planRepoDir });
      fs.writeFileSync(path.join(planRepoDir, "README.md"), "# Plan Smoke\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: planRepoDir });
      execFileSync("git", ["commit", "-m", "chore: init"], { cwd: planRepoDir });
      const planIdentity = resolveProject(planRepoDir);

      const startedPlanCall = await client.callTool({
        name: "pilot_plan",
        arguments: {
          cwd: planRepoDir,
          title: "MCP plan wire smoke",
          goal: "Document plan gate over MCP",
          taskKind: "feature",
        },
      });
      assert.equal(startedPlanCall.isError, undefined);
      const startedPlanPayload = startedPlanCall.structuredContent as {
        task?: { taskId: string; status: string; activeStage?: string; planStatus?: string };
        agyExecution?: { agyModel?: string; stage?: string };
        planGate?: { status: string; readyForExecution: boolean };
      };
      const planTaskId = startedPlanPayload.task?.taskId ?? "";
      assert.ok(planTaskId);
      assert.equal(startedPlanPayload.task?.status, "running");
      assert.equal(startedPlanPayload.task?.activeStage, "plan");
      assert.equal(startedPlanPayload.agyExecution?.stage, "plan");
      assert.equal(startedPlanPayload.agyExecution?.agyModel, "pro");
      assert.equal(startedPlanPayload.planGate?.readyForExecution, false);

      const recPlan1 = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          summary: "Update README note",
          recommendedTier: "large",
          tierReason: "Exercises large tier plan gate over MCP",
          steps: [{ title: "Step 1", description: "Edit README.md", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid markdown",
          acceptanceCriteria: ["README updated"],
        },
      });
      assert.equal(recPlan1.isError, undefined);
      const recPlan1Payload = recPlan1.structuredContent as {
        task?: { status: string; planVersion?: number; planStatus?: string };
        planGate?: { planReviewPassed: boolean; approved: boolean; readyForExecution: boolean };
      };
      assert.equal(recPlan1Payload.task?.status, "planning");
      assert.equal(recPlan1Payload.task?.planVersion, 1);
      assert.equal(recPlan1Payload.task?.planStatus, "drafted");
      assert.equal(recPlan1Payload.planGate?.planReviewPassed, false);

      const revStageCall = await client.callTool({
        name: "pilot_run_stage",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          stage: "plan_review",
          prompt: "Audit Plan v1",
        },
      });
      assert.equal(revStageCall.isError, undefined);
      const revStagePayload = revStageCall.structuredContent as {
        run?: { stage?: string; kind?: string };
        task?: { activeStage?: string };
      };
      assert.equal(revStagePayload.task?.activeStage, "plan_review");
      assert.equal(revStagePayload.run?.stage, "plan_review");

      const recRev1 = await client.callTool({
        name: "pilot_record_plan_review",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          verdict: "PASS",
          summary: "Contract complete and scoped to README.md",
          reviewerEngine: "agy",
          reviewerModel: "flash",
        },
      });
      assert.equal(recRev1.isError, undefined);
      const recRev1Payload = recRev1.structuredContent as {
        task?: { status: string; planStatus?: string };
        planGate?: { planReviewPassed: boolean; approved: boolean };
      };
      assert.equal(recRev1Payload.task?.status, "planning");
      assert.equal(recRev1Payload.task?.planStatus, "reviewed");
      assert.equal(recRev1Payload.planGate?.planReviewPassed, true);

      const detailCall = await client.callTool({
        name: "app_get_task_detail",
        arguments: { taskId: planTaskId, projectId: planIdentity.projectId },
      });
      assert.equal(detailCall.isError, undefined);
      const detailPayload = detailCall.structuredContent as {
        planMarkdown?: string;
        planGate?: { planReviewPassed: boolean };
      };
      assert.match(detailPayload.planMarkdown ?? "", /## Plan v1/);
      assert.match(detailPayload.planMarkdown ?? "", /Contract complete and scoped/);
      assert.equal(detailPayload.planGate?.planReviewPassed, true);

      const rejectViaPilot = await client.callTool({
        name: "pilot_approve_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          decision: "reject",
          note: "Add explicit test expectation",
        },
      });
      assert.equal(rejectViaPilot.isError, undefined);
      assert.equal(
        (rejectViaPilot.structuredContent as { planGate?: { approved: boolean } }).planGate?.approved,
        false,
      );

      // Record v2, pass Plan Review, and approve via app_approve_plan before promoting.
      const recPlan2 = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          summary: "Update README note (v2)",
          recommendedTier: "large",
          tierReason: "Verified large tier plan revision",
          steps: [{ title: "Step 1", description: "Edit README.md", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid markdown with header",
          acceptanceCriteria: ["README updated cleanly"],
        },
      });
      assert.equal(recPlan2.isError, undefined);
      const recRev2 = await client.callTool({
        name: "pilot_record_plan_review",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          verdict: "PASS",
          summary: "Plan v2 approved by reviewer",
        },
      });
      assert.equal(recRev2.isError, undefined);

      const appApprove = await client.callTool({
        name: "app_approve_plan",
        arguments: {
          taskId: planTaskId,
          projectId: planIdentity.projectId,
          decision: "approve",
          note: "Approved in Console",
          planVersion: 1,
        },
      });
      assert.equal(appApprove.isError, true, "stale planVersion=1 must be rejected on v2");
      assert.match(textOf(appApprove), /Plan version mismatch/i);

      // Security-2 & Security-5 checks over MCP wire: reject relative cwd and unsafe model IDs.
      const relPlanCall = await client.callTool({
        name: "pilot_plan",
        arguments: { cwd: ".", title: "Bad", goal: "Relative cwd" },
      });
      assert.equal(relPlanCall.isError, true);
      assert.match(textOf(relPlanCall), /absolute/i);

      const unsafePlannerModel = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          summary: "Bad model",
          recommendedTier: "small",
          tierReason: "test",
          steps: [{ title: "s", description: "d" }],
          contract: "c",
          acceptanceCriteria: ["a"],
          plannerModel: "--danger-flag",
        },
      });
      assert.equal(unsafePlannerModel.isError, true);

      const unsafeReviewerModel = await client.callTool({
        name: "pilot_record_plan_review",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          verdict: "PASS",
          summary: "Bad reviewer model",
          reviewerModel: "bad`model",
        },
      });
      assert.equal(unsafeReviewerModel.isError, true);

      const appApproveV2 = await client.callTool({
        name: "app_approve_plan",
        arguments: {
          taskId: planTaskId,
          projectId: planIdentity.projectId,
          decision: "approve",
          note: "Approved in Console",
          planVersion: 2,
        },
      });
      assert.equal(appApproveV2.isError, undefined);
      assert.equal(
        (appApproveV2.structuredContent as { planGate?: { readyForExecution: boolean } }).planGate?.readyForExecution,
        true,
      );

      const promotedCall = await client.callTool({
        name: "pilot_dispatch",
        arguments: {
          cwd: planRepoDir,
          taskId: planTaskId,
          engine: "agy",
        },
      });
      assert.equal(promotedCall.isError, undefined);
      const promotedPayload = promotedCall.structuredContent as {
        task?: { taskId: string; status: string; activeStage?: string; worktree: boolean; modelTier?: string };
        brief?: string;
      };
      assert.equal(promotedPayload.task?.taskId, planTaskId);
      assert.equal(promotedPayload.task?.status, "running");
      assert.equal(promotedPayload.task?.activeStage, "implement");
      assert.equal(promotedPayload.task?.worktree, true);
      assert.equal(promotedPayload.task?.modelTier, "large");
      assert.match(promotedPayload.brief ?? "", /\*\*Plan:\*\* `Plan v2`/);

      const stopPromoted = await client.callTool({
        name: "pilot_stop",
        arguments: { cwd: planRepoDir, taskId: planTaskId },
      });
      assert.equal(stopPromoted.isError, undefined);

      // --- Cross-Engine Compare MCP Wire Smoke, Scoping & Traversal Checks ---
      const missingCompareIdNote = await client.callTool({
        name: "pilot_compare_status",
        arguments: {
          cwd: planRepoDir,
          judgeNote: { note: "Missing compareId must reject" },
        },
      });
      assert.equal(missingCompareIdNote.isError, true);
      assert.match(textOf(missingCompareIdNote), /compareId is required/i);

      const missingCompareIdCancel = await client.callTool({
        name: "pilot_compare_status",
        arguments: {
          cwd: planRepoDir,
          cancel: true,
        },
      });
      assert.equal(missingCompareIdCancel.isError, true);
      assert.match(textOf(missingCompareIdCancel), /compareId is required/i);

      const compareCreate = await client.callTool({
        name: "pilot_compare",
        arguments: {
          cwd: planRepoDir,
          title: "MCP Bake-Off Wire Test",
          goal: "Update README.md cleanly",
          allowedFiles: ["README.md"],
          candidates: [
            { engine: "agy", tier: "small", agyModel: "pro" },
            { engine: "agy", tier: "small", agyModel: "flash" },
          ],
        },
      });
      assert.equal(compareCreate.isError, undefined);
      const comparePayload = compareCreate.structuredContent as {
        compare?: { compareId: string; status: string };
        candidates?: Array<{ taskId: string; workdir: string }>;
        agyCandidates?: Array<{ taskId: string; agyExecution: { stage: string } }>;
      };
      const compareId = comparePayload.compare?.compareId ?? "";
      assert.ok(compareId);
      assert.equal(comparePayload.compare?.status, "running");
      assert.equal(comparePayload.candidates?.length, 2);
      assert.equal(comparePayload.agyCandidates?.length, 2);

      const cand1 = comparePayload.candidates![0]!;
      const cand2 = comparePayload.candidates![1]!;
      fs.writeFileSync(path.join(cand1.workdir, "README.md"), "# Plan Smoke\n\nCandidate 1.\n", "utf8");
      fs.writeFileSync(path.join(cand2.workdir, "README.md"), "# Plan Smoke\n\nCandidate 2.\n", "utf8");

      for (const cand of [cand1, cand2]) {
        const settled = await client.callTool({
          name: "pilot_update_task",
          arguments: {
            cwd: planRepoDir,
            taskId: cand.taskId,
            status: "completed",
            summary: `Settled ${cand.taskId}`,
          },
        });
        assert.equal(settled.isError, undefined);
      }

      // Cross-project and path-traversal compareId rejections across pilot_* and app_* tools.
      const crossCompareStatus = await client.callTool({
        name: "pilot_compare_status",
        arguments: { cwd: otherProjectDir, compareId },
      });
      assert.equal(crossCompareStatus.isError, true);
      assert.match(textOf(crossCompareStatus), /does not belong to project/);
      assert.equal(textOf(crossCompareStatus).includes(planRepoDir), false);

      const crossSelectWinner = await client.callTool({
        name: "pilot_select_winner",
        arguments: { cwd: otherProjectDir, compareId, winnerTaskId: cand1.taskId },
      });
      assert.equal(crossSelectWinner.isError, true);
      assert.match(textOf(crossSelectWinner), /does not belong to project/);

      const traversalStatus = await client.callTool({
        name: "pilot_compare_status",
        arguments: { cwd: planRepoDir, compareId: "../escape" },
      });
      assert.equal(traversalStatus.isError, true);
      assert.match(textOf(traversalStatus), /Invalid compareId/);

      const appCrossDetailCmp = await client.callTool({
        name: "app_get_compare_detail",
        arguments: { compareId, projectId: otherIdentity.projectId },
      });
      assert.equal(appCrossDetailCmp.isError, true);
      assert.match(textOf(appCrossDetailCmp), /does not belong to project/);

      const appTraversalCmp = await client.callTool({
        name: "app_get_compare_detail",
        arguments: { compareId: "../escape", projectId: planIdentity.projectId },
      });
      assert.equal(appTraversalCmp.isError, true);
      assert.match(textOf(appTraversalCmp), /Invalid compareId/);

      // Live inspect with patches + judgeNote.
      const inspectCmp = await client.callTool({
        name: "pilot_compare_status",
        arguments: {
          cwd: planRepoDir,
          compareId,
          includePatches: true,
          judgeNote: {
            note: "Candidate 1 has cleaner phrasing",
            criterion: "Scope & Code Quality",
            candidateTaskId: cand1.taskId,
          },
        },
      });
      assert.equal(inspectCmp.isError, undefined);
      const inspectPayload = inspectCmp.structuredContent as {
        compare?: { status: string; judgeNotes: unknown[] };
        candidates?: Array<{ taskId: string; changedFiles: number; patch?: string }>;
      };
      assert.equal(inspectPayload.compare?.status, "ready");
      assert.equal(inspectPayload.compare?.judgeNotes.length, 1);
      assert.equal(inspectPayload.candidates?.[0]?.changedFiles, 1);
      assert.match(inspectPayload.candidates?.[0]?.patch ?? "", /\+Candidate 1\./);

      const appListCmp = await client.callTool({
        name: "app_list_compares",
        arguments: { projectId: planIdentity.projectId },
      });
      assert.equal(appListCmp.isError, undefined);
      assert.equal(
        (appListCmp.structuredContent as { compares?: Array<{ compare: { compareId: string } }> })
          .compares?.length,
        1,
      );

      const appDetailCmp = await client.callTool({
        name: "app_get_compare_detail",
        arguments: { compareId, includePatches: true, projectId: planIdentity.projectId },
      });
      assert.equal(appDetailCmp.isError, undefined);
      assert.match(
        (appDetailCmp.structuredContent as { candidates?: Array<{ patch?: string }> })
          .candidates?.[0]?.patch ?? "",
        /\+Candidate 1\./,
      );

      // Select AGY winner with graftNotes via app_select_compare_winner -> returns agyResume.
      const appSelectWin = await client.callTool({
        name: "app_select_compare_winner",
        arguments: {
          compareId,
          winnerTaskId: cand1.taskId,
          graftNotes: "Include Candidate 2 polish",
          projectId: planIdentity.projectId,
        },
      });
      assert.equal(appSelectWin.isError, undefined);
      const selectPayload = appSelectWin.structuredContent as {
        compare?: { status: string; winnerTaskId?: string };
        winner?: { taskId: string; compareGroupId?: string; compareRole?: string };
        cleanedLoserIds?: string[];
        archivedLoserIds?: string[];
        agyResume?: { taskId: string; prompt: string };
      };
      assert.equal(selectPayload.compare?.status, "selected");
      assert.equal(selectPayload.compare?.winnerTaskId, cand1.taskId);
      assert.equal(selectPayload.winner?.compareGroupId, compareId);
      assert.equal(selectPayload.winner?.compareRole, "winner");
      assert.deepEqual(selectPayload.cleanedLoserIds, [cand2.taskId]);
      assert.deepEqual(selectPayload.archivedLoserIds, [cand2.taskId]);
      assert.equal(selectPayload.agyResume?.taskId, cand1.taskId);

      // Cancel after winner selection must fail closed.
      const cancelAfterWin = await client.callTool({
        name: "pilot_compare_status",
        arguments: { cwd: planRepoDir, compareId, cancel: true },
      });
      assert.equal(cancelAfterWin.isError, true);
      assert.match(textOf(cancelAfterWin), /winner .* has already been selected/i);

      // Second compare: top-level tier: "small" + tierReason succeeds under plan.policy: "auto" without planTaskId,
      // persists tierReason on candidate TaskRecords + brief.md, and cancel: true stops running candidates cleanly.
      const invalidTopTier = await client.callTool({
        name: "pilot_compare",
        arguments: {
          cwd: planRepoDir,
          title: "Invalid top-level tier",
          goal: "Should fail schema validation",
          tier: "research",
          candidates: [{ engine: "agy" }, { engine: "agy" }],
        },
      });
      assert.equal(invalidTopTier.isError, true);

      const blankTierReason = await client.callTool({
        name: "pilot_compare",
        arguments: {
          cwd: planRepoDir,
          title: "Blank tierReason",
          goal: "Should fail schema validation",
          tier: "small",
          tierReason: "   ",
          candidates: [{ engine: "agy" }, { engine: "agy" }],
        },
      });
      assert.equal(blankTierReason.isError, true);

      const compareToCancel = await client.callTool({
        name: "pilot_compare",
        arguments: {
          cwd: planRepoDir,
          title: "Cancelable Bake-Off",
          goal: "Will be cancelled",
          tier: "small",
          tierReason: "Small localized README update",
          candidates: [{ engine: "agy" }, { engine: "agy", agyModel: "flash" }],
        },
      });
      assert.equal(compareToCancel.isError, undefined);
      const cancelPayload = compareToCancel.structuredContent as {
        compare?: { compareId: string };
        candidates?: Array<{ taskId: string }>;
        agyCandidates?: Array<{ taskId: string; brief: string }>;
      };
      const cancelId = cancelPayload.compare?.compareId ?? "";
      assert.ok(cancelId);
      assert.equal(cancelPayload.agyCandidates?.length, 2);
      for (const agyCand of cancelPayload.agyCandidates ?? []) {
        assert.match(agyCand.brief, /\*\*Tier:\*\* `small`/);
        assert.match(agyCand.brief, /\*\*Tier Reason:\*\* Small localized README update/);
        const candDetail = await client.callTool({
          name: "app_get_task_detail",
          arguments: { taskId: agyCand.taskId, projectId: planIdentity.projectId },
        });
        assert.equal(candDetail.isError, undefined);
        const candDetailPayload = candDetail.structuredContent as {
          task?: { modelTier?: string; tierReason?: string };
          brief?: string;
        };
        assert.equal(candDetailPayload.task?.modelTier, "small");
        assert.equal(candDetailPayload.task?.tierReason, "Small localized README update");
        assert.match(candDetailPayload.brief ?? "", /\*\*Tier:\*\* `small`/);
        assert.match(candDetailPayload.brief ?? "", /\*\*Tier Reason:\*\* Small localized README update/);
      }

      const cancelRes = await client.callTool({
        name: "pilot_compare_status",
        arguments: {
          cwd: planRepoDir,
          compareId: cancelId,
          cancel: true,
          cancelReason: "Aborted in MCP smoke",
        },
      });
      assert.equal(cancelRes.isError, undefined);
      const cancelResPayload = cancelRes.structuredContent as {
        compare?: { status: string; cancelReason?: string };
        candidates?: Array<{ status: string }>;
      };
      assert.equal(cancelResPayload.compare?.status, "cancelled");
      assert.equal(cancelResPayload.compare?.cancelReason, "Aborted in MCP smoke");
      assert.ok(cancelResPayload.candidates?.every((c) => c.status === "stopped"));

      // Approved "large" planTaskId rejects top-level tier: "small" downgrade over MCP wire.
      const largeComparePlan = await client.callTool({
        name: "pilot_plan",
        arguments: {
          cwd: planRepoDir,
          title: "Large Compare Plan Gate",
          goal: "Verify top-level tier cannot downgrade large plan",
          taskKind: "feature",
        },
      });
      assert.equal(largeComparePlan.isError, undefined);
      const largeComparePlanId =
        (largeComparePlan.structuredContent as { task?: { taskId: string } }).task?.taskId ?? "";
      assert.ok(largeComparePlanId);

      const recLargeCmpPlan = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: largeComparePlanId,
          summary: "Large README contract",
          recommendedTier: "large",
          tierReason: "Requires full review",
          steps: [{ title: "Step 1", description: "Edit README.md", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid",
          acceptanceCriteria: ["README updated"],
        },
      });
      assert.equal(recLargeCmpPlan.isError, undefined);

      const revLargeCmpPlan = await client.callTool({
        name: "pilot_record_plan_review",
        arguments: {
          cwd: planRepoDir,
          taskId: largeComparePlanId,
          verdict: "PASS",
          summary: "Large compare plan reviewed",
        },
      });
      assert.equal(revLargeCmpPlan.isError, undefined);

      const appLargeCmpPlan = await client.callTool({
        name: "pilot_approve_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: largeComparePlanId,
          decision: "approve",
        },
      });
      assert.equal(appLargeCmpPlan.isError, undefined);

      const downgradeTopTier = await client.callTool({
        name: "pilot_compare",
        arguments: {
          cwd: planRepoDir,
          planTaskId: largeComparePlanId,
          tier: "small",
          candidates: [{ engine: "agy" }, { engine: "agy" }],
        },
      });
      assert.equal(downgradeTopTier.isError, true);
      assert.match(textOf(downgradeTopTier), /Cannot downgrade approved Plan v1/);

      // --- perf taskKind & evidenceRequirement wire checks across pilot_plan, pilot_record_plan, and pilot_dispatch ---
      const perfPlanCall = await client.callTool({
        name: "pilot_plan",
        arguments: {
          cwd: planRepoDir,
          title: "Perf wire smoke",
          goal: "Verify perf taskKind and evidenceRequirement over MCP",
          taskKind: "perf",
          evidenceRequirement: "Capture identical-condition benchmark before and after",
        },
      });
      assert.equal(perfPlanCall.isError, undefined);
      const perfPlanPayload = perfPlanCall.structuredContent as {
        task?: { taskId: string; taskKind?: string };
        brief?: string;
      };
      const perfTaskId = perfPlanPayload.task?.taskId ?? "";
      assert.ok(perfTaskId);
      assert.equal(perfPlanPayload.task?.taskKind, "perf");
      assert.match(perfPlanPayload.brief ?? "", /\*\*Task Kind:\*\* `perf`/);
      assert.match(
        perfPlanPayload.brief ?? "",
        /### Required Behavioral Evidence\nCapture identical-condition benchmark before and after/,
      );

      const perfRec1 = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          summary: "Perf v1",
          recommendedTier: "small",
          tierReason: "Single benchmark target",
          steps: [{ title: "Benchmark", description: "Measure baseline and optimized", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid",
          acceptanceCriteria: ["Benchmark improved"],
        },
      });
      assert.equal(perfRec1.isError, undefined);
      const perfRec1Payload = perfRec1.structuredContent as {
        spec?: { taskKind?: string; evidenceRequirement?: string };
        planMarkdown?: string;
      };
      assert.equal(perfRec1Payload.spec?.taskKind, "perf");
      assert.equal(
        perfRec1Payload.spec?.evidenceRequirement,
        "Capture identical-condition benchmark before and after",
      );
      assert.match(
        perfRec1Payload.planMarkdown ?? "",
        /### Evidence Requirement\nCapture identical-condition benchmark before and after/,
      );

      // Passing whitespace-only clears the carried-forward evidenceRequirement over MCP.
      const perfRec2Clear = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          summary: "Perf v2 cleared",
          recommendedTier: "small",
          tierReason: "Single benchmark target",
          steps: [{ title: "Benchmark", description: "Measure baseline", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid",
          acceptanceCriteria: ["Benchmark improved"],
          evidenceRequirement: "   ",
        },
      });
      assert.equal(perfRec2Clear.isError, undefined);
      assert.equal(
        (perfRec2Clear.structuredContent as { spec?: { evidenceRequirement?: string } }).spec
          ?.evidenceRequirement,
        undefined,
      );

      // Re-record v3 with evidenceRequirement, review + approve, and promote via pilot_dispatch(taskId).
      const perfRec3 = await client.callTool({
        name: "pilot_record_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          summary: "Perf v3",
          recommendedTier: "small",
          tierReason: "Single benchmark target",
          steps: [{ title: "Benchmark", description: "Measure baseline and optimized", files: ["README.md"] }],
          allowedFiles: ["README.md"],
          contract: "Keep README valid",
          acceptanceCriteria: ["Benchmark improved"],
          evidenceRequirement: "Verify before/after timing delta",
        },
      });
      assert.equal(perfRec3.isError, undefined);
      const perfPlanReview = await client.callTool({
        name: "pilot_record_plan_review",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          verdict: "PASS",
          summary: "Perf plan v3 passes contract gate",
        },
      });
      assert.equal(perfPlanReview.isError, undefined);
      const perfApprove = await client.callTool({
        name: "pilot_approve_plan",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          decision: "approve",
          planVersion: 3,
        },
      });
      assert.equal(perfApprove.isError, undefined);
      const perfConflictDispatch = await client.callTool({
        name: "pilot_dispatch",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          engine: "agy",
          evidenceRequirement: "Conflicting requirement",
        },
      });
      assert.equal(perfConflictDispatch.isError, true);
      assert.match(textOf(perfConflictDispatch), /evidenceRequirement/);
      const perfPromoted = await client.callTool({
        name: "pilot_dispatch",
        arguments: {
          cwd: planRepoDir,
          taskId: perfTaskId,
          engine: "agy",
          evidenceRequirement: "Verify before/after timing delta",
        },
      });
      assert.equal(perfPromoted.isError, undefined);
      const perfPromotedPayload = perfPromoted.structuredContent as {
        task?: { taskKind?: string; worktree: boolean };
        brief?: string;
      };
      assert.equal(perfPromotedPayload.task?.taskKind, "perf");
      assert.equal(perfPromotedPayload.task?.worktree, true);
      assert.match(
        perfPromotedPayload.brief ?? "",
        /### Required Behavioral Evidence\nVerify before\/after timing delta/,
      );
      await client.callTool({
        name: "pilot_stop",
        arguments: { cwd: planRepoDir, taskId: perfTaskId },
      });

      // Direct pilot_dispatch forwards taskKind="perf" & evidenceRequirement, and enforces 4000-char limit.
      const oversizedEvidence = await client.callTool({
        name: "pilot_dispatch",
        arguments: {
          cwd: planRepoDir,
          title: "Oversized evidence",
          engine: "agy",
          tier: "research",
          toolProfile: "read_only",
          goal: "Test max length",
          evidenceRequirement: "x".repeat(4001),
        },
      });
      assert.equal(oversizedEvidence.isError, true);

      const directPerfRo = await client.callTool({
        name: "pilot_dispatch",
        arguments: {
          cwd: planRepoDir,
          title: "Direct perf read-only smoke",
          engine: "agy",
          tier: "research",
          toolProfile: "read_only",
          taskKind: "perf",
          goal: "Profile read path",
          evidenceRequirement: "Report p50/p95 timings",
        },
      });
      assert.equal(directPerfRo.isError, undefined);
      const directPerfPayload = directPerfRo.structuredContent as {
        task?: { taskKind?: string };
        brief?: string;
      };
      assert.equal(directPerfPayload.task?.taskKind, "perf");
      assert.match(directPerfPayload.brief ?? "", /\*\*Task Kind:\*\* `perf`/);
      assert.match(directPerfPayload.brief ?? "", /### Required Behavioral Evidence\nReport p50\/p95 timings/);
    } finally {
      fs.rmSync(planRepoDir, { recursive: true, force: true });
    }
  } finally {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otherProjectDir, { recursive: true, force: true });
  }
});
