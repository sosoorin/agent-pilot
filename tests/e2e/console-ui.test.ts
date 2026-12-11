import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER_ENTRY = path.join(PROJECT_ROOT, "dist", "server.mjs");
const UI_HTML = path.join(PROJECT_ROOT, "dist", "console.html");

function resolveChromeExecutable(): string {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `No local Chrome/Chromium binary found (checked: ${candidates.join(", ")}). Set PLAYWRIGHT_CHROME_PATH to run UI E2E.`,
  );
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "UI E2E");
  git(repoDir, "config", "user.email", "ui-e2e@example.com");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 1;\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "chore: initial commit");
}

function parseJsonTool(raw: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const res = raw as { isError?: unknown; content?: unknown; structuredContent?: unknown };
  if (res.isError) {
    throw new Error(`MCP tool returned error: ${JSON.stringify(res.content)}`);
  }
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as Record<string, unknown>;
  }
  const blocks = Array.isArray(res.content) ? res.content : [];
  const firstText = blocks.find(
    (b): b is { type: string; text: string } =>
      Boolean(b) && typeof b === "object" && "text" in b && typeof b.text === "string",
  );
  if (!firstText) {
    throw new Error(`Unexpected MCP tool response: ${JSON.stringify(res)}`);
  }
  return JSON.parse(firstText.text) as Record<string, unknown>;
}

const HOST_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Agent Pilot E2E Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    iframe { width: 100vw; height: 100vh; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="console-frame" src="http://agent-pilot.e2e/console.html"></iframe>
  <script>
    const frame = document.getElementById("console-frame");
    window.addEventListener("message", async (event) => {
      if (event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;

      // Ignore one-way notifications
      if (msg.id === undefined) return;

      const reply = (result) => {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
      };
      const replyError = (code, message) => {
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code, message } }, "*");
      };

      try {
        if (msg.method === "ui/initialize") {
          reply({
            protocolVersion: "2026-01-26",
            hostInfo: { name: "agent-pilot-e2e-host", version: "1.0.0" },
            hostCapabilities: {
              serverTools: {},
              message: { text: {} },
            },
            hostContext: {
              theme: "light",
              displayMode: "inline",
            },
          });
          return;
        }
        if (msg.method === "tools/call") {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          reply(result);
          return;
        }
        if (msg.method === "ui/message") {
          await window.__mcpRecordMessage(msg.params);
          reply({});
          return;
        }
        reply({});
      } catch (err) {
        replyError(-32000, err instanceof Error ? err.message : String(err));
      }
    });
  </script>
</body>
</html>`;

test("E2E Console UI renders real MCP server data, approves plan, saves config, and passes desktop + mobile layout checks", async (t) => {
  assert.equal(fs.existsSync(SERVER_ENTRY), true, "dist/server.mjs must be built before UI E2E");
  assert.equal(fs.existsSync(UI_HTML), true, "dist/console.html must be built before UI E2E");
  const executablePath = resolveChromeExecutable();

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-e2e-ui-"));
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  initRepo(repoDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY, `--data_dir=${dataDir}`, `--ui_html=${UI_HTML}`],
  });
  const client = new Client({ name: "e2e-console-ui", version: "1.0.0" }, {});
  await client.connect(transport);

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu"],
  });

  t.after(async () => {
    await browser.close().catch(() => {});
    await client.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Seed Task A: Completed AGY worktree task with real diff, commit, PMQA PASS, Security N/A
  const taskADispatch = parseJsonTool(
    await client.callTool({
      name: "pilot_dispatch",
      arguments: {
        cwd: repoDir,
        title: "Bump app version to 2",
        engine: "agy",
        tier: "small",
        tierReason: "Single-file version bump",
        goal: "Set version = 2 in src/app.ts",
        allowedFiles: ["src/app.ts"],
        forbiddenFiles: [],
      },
    }),
  );
  const taskAId = (taskADispatch.task as { taskId: string }).taskId;
  const taskAWorkdir = taskADispatch.workdir as string;
  fs.writeFileSync(path.join(taskAWorkdir, "src", "app.ts"), "export const version = 2;\n", "utf8");

  parseJsonTool(
    await client.callTool({
      name: "pilot_update_task",
      arguments: {
        taskId: taskAId,
        cwd: repoDir,
        status: "completed",
        model: "inherit",
        summary: "Updated src/app.ts version to 2",
        finalResponse: "Updated version = 2 cleanly.",
      },
    }),
  );
  parseJsonTool(
    await client.callTool({
      name: "pilot_commit",
      arguments: { taskId: taskAId, cwd: repoDir, message: "feat: bump version to 2" },
    }),
  );
  parseJsonTool(
    await client.callTool({
      name: "pilot_record_pmqa",
      arguments: {
        taskId: taskAId,
        cwd: repoDir,
        verdict: "PASS",
        summary: "PMQA verified version bump in src/app.ts.",
        securitySurface: false,
      },
    }),
  );
  parseJsonTool(
    await client.callTool({
      name: "pilot_record_security",
      arguments: {
        taskId: taskAId,
        cwd: repoDir,
        verdict: "N/A",
        summary: "Constant bump only; no untrusted input.",
      },
    }),
  );

  // Seed Task B: Reviewed plan awaiting user approval in Console UI
  const taskBOpen = parseJsonTool(
    await client.callTool({
      name: "pilot_plan",
      arguments: {
        cwd: repoDir,
        title: "Plan UI approval check",
        goal: "Introduce typed feature flag helper",
        model: "pro",
      },
    }),
  );
  const taskBId = (taskBOpen.task as { taskId: string }).taskId;
  parseJsonTool(
    await client.callTool({
      name: "pilot_record_plan",
      arguments: {
        taskId: taskBId,
        cwd: repoDir,
        summary: "Add feature flag helper",
        recommendedTier: "large",
        tierReason: "Touches shared config",
        goal: "Introduce typed feature flag helper",
        steps: [{ title: "Create flags.ts", description: "Add typed flags", files: ["src/flags.ts"] }],
        allowedFiles: ["src/flags.ts"],
        forbiddenFiles: ["package.json"],
        contract: "Export isEnabled(flag): boolean",
        acceptanceCriteria: ["Unit tests pass"],
      },
    }),
  );
  parseJsonTool(
    await client.callTool({
      name: "pilot_record_plan_review",
      arguments: {
        taskId: taskBId,
        cwd: repoDir,
        verdict: "PASS",
        summary: "Plan v1 passed independent review.",
      },
    }),
  );

  // Launch headless local Chrome and mount dist/console.html via virtual origin (no TCP port)
  const consoleHtml = fs.readFileSync(UI_HTML, "utf8");
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
    return await client.callTool({ name, arguments: args });
  });
  await page.exposeFunction("__mcpRecordMessage", async () => {});

  await page.route("http://agent-pilot.e2e/**", async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.pathname === "/host.html") {
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: HOST_HTML });
      return;
    }
    if (reqUrl.pathname === "/console.html") {
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: consoleHtml });
      return;
    }
    await route.abort();
  });

  await page.goto("http://agent-pilot.e2e/host.html", { waitUntil: "domcontentloaded" });

  const frame = page.frameLocator("#console-frame");

  // 1. Both Task B (planning) and Task A (completed worktree pending merge) render in Active
  await frame.getByText("Plan UI approval check").first().waitFor({ state: "visible", timeout: 10000 });
  await frame.getByText("Bump app version to 2").first().waitFor({ state: "visible", timeout: 10000 });

  // 2. Inspect Task A: Timeline -> Brief -> Diff -> Review (PMQA + Security sub-tabs)
  await frame.getByText("Bump app version to 2").first().click();
  await frame.locator("#detail-tab-brief").click();
  await frame.getByText("Set version = 2 in src/app.ts").waitFor({ state: "visible", timeout: 5000 });

  await frame.locator("#detail-tab-diff").click();
  await frame.getByText(/Unified Patch/).click();
  await frame.getByText("export const version = 2;").waitFor({ state: "visible", timeout: 5000 });

  await frame.locator("#detail-tab-review").click();
  await frame.getByText("PMQA verified version bump in src/app.ts.").waitFor({ state: "visible", timeout: 5000 });
  await frame.locator("#review-tab-Security").click();
  await frame
    .getByText("Constant bump only; no untrusted input.", { exact: true })
    .waitFor({ state: "visible", timeout: 5000 });

  // 3. Inspect Task B -> Approve Plan v1 through the live UI -> verify backend state!
  await frame.getByText("Plan UI approval check").first().click();
  await frame.locator("#detail-tab-plan").click();
  await frame.getByRole("button", { name: "Approve Plan v1" }).click();
  await frame.getByText(/Policy: auto · Ready for execution/).waitFor({ state: "visible", timeout: 5000 });

  const taskBStatus = parseJsonTool(
    await client.callTool({ name: "pilot_status", arguments: { taskId: taskBId, cwd: repoDir } }),
  );
  assert.equal((taskBStatus.planGate as { status: string; approved: boolean }).status, "approved");
  assert.equal((taskBStatus.planGate as { approved: boolean }).approved, true);

  // 4. Open Config view, change PMQA Max rounds to 4, Save, and verify backend config persisted!
  await frame.getByRole("button", { name: "Config" }).click();
  const pmqaMaxRoundsInput = frame.locator("#pmqa-max-rounds-input");
  await pmqaMaxRoundsInput.waitFor({ state: "visible", timeout: 5000 });
  await pmqaMaxRoundsInput.fill("4");
  await frame.getByRole("button", { name: "Save Configuration" }).click();
  await frame.getByText("Configuration saved.").waitFor({ state: "visible", timeout: 5000 });

  const cfgRes = parseJsonTool(await client.callTool({ name: "pilot_config_get", arguments: {} }));
  const savedPmqaMaxRounds = (cfgRes.config as { review: { pmqa: { maxRounds: number } } }).review.pmqa.maxRounds;
  assert.equal(savedPmqaMaxRounds, 4);

  await frame.getByRole("button", { name: "Back to Tasks" }).click();

  // Desktop horizontal overflow check
  const desktopOverflow = await frame.locator("html").evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  assert.ok(
    desktopOverflow.scrollWidth <= desktopOverflow.clientWidth + 2,
    `Desktop horizontal overflow: scrollWidth=${desktopOverflow.scrollWidth} > clientWidth=${desktopOverflow.clientWidth}`,
  );

  // 5. Narrow Side-Pane viewport (420x800): verify zero horizontal overflow & mobile navigation
  await page.setViewportSize({ width: 420, height: 800 });
  await page.waitForTimeout(150);

  const mobileOverflow = await frame.locator("html").evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  assert.ok(
    mobileOverflow.scrollWidth <= mobileOverflow.clientWidth + 2,
    `Side-pane (420px) horizontal overflow: scrollWidth=${mobileOverflow.scrollWidth} > clientWidth=${mobileOverflow.clientWidth}`,
  );

  const backBtn = frame.getByRole("button", { name: "Back to task list" });
  if (await backBtn.isVisible()) {
    await backBtn.click();
    await frame
      .locator(".task-queue-pane")
      .getByText("Plan UI approval check")
      .first()
      .waitFor({ state: "visible", timeout: 5000 });
  }

  assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `Unexpected console.error(s): ${consoleErrors.join("; ")}`);
});
