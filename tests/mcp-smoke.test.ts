import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

test("Built MCP server serves tools, MCP App console resource, and pi_list_models over stdio", async () => {
  const projectRoot = path.resolve(import.meta.dirname, "..");
  const serverEntry = path.join(projectRoot, "dist", "server.mjs");
  const uiHtml = path.join(projectRoot, "dist", "console.html");

  assert.equal(fs.existsSync(serverEntry), true, "dist/server.mjs must be built before smoke test");
  assert.equal(fs.existsSync(uiHtml), true, "dist/console.html must be built before smoke test");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-mcp-smoke-"));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, `--data_dir=${dataDir}`, `--ui_html=${uiHtml}`],
  });

  const client = new Client({ name: "pi-pilot-smoke", version: "0.1.0" });

  try {
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    for (const expected of [
      "pi_list_models",
      "pi_dispatch",
      "pi_resume",
      "pi_status",
      "pi_wait",
      "pi_stop",
      "pi_diff",
      "pi_record_review",
      "pi_cleanup",
      "pi_config_get",
      "pi_config_set",
      "pi_console",
      "app_list_tasks",
      "app_get_config",
      "app_save_config",
    ]) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }

    const consoleTool = toolsRes.tools.find((t) => t.name === "pi_console");
    assert.ok(consoleTool?._meta);
    const meta = consoleTool._meta as Record<string, unknown>;
    assert.deepEqual(meta.ui, { resourceUri: "ui://pi-pilot/console.html" });
    assert.ok(meta["com.google.antigravity/ui"]);

    const resourcesRes = await client.listResources();
    assert.ok(resourcesRes.resources.some((r) => r.uri === "ui://pi-pilot/console.html"));

    const readRes = await client.readResource({ uri: "ui://pi-pilot/console.html" });
    assert.equal(readRes.contents.length, 1);
    const content = readRes.contents[0];
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.ok("text" in content && content.text.includes("<div id=\"root\"></div>"));

    const consoleCall = await client.callTool({ name: "pi_console", arguments: {} });
    assert.equal(consoleCall.isError, undefined);
    assert.ok(consoleCall.structuredContent);
    assert.ok(Array.isArray((consoleCall.structuredContent as { tasks?: unknown[] }).tasks));

    const modelsCall = await client.callTool({ name: "pi_list_models", arguments: {} });
    assert.equal(modelsCall.isError, undefined);
    const modelsData = modelsCall.structuredContent as {
      version?: string;
      models?: Array<{ fullId: string }>;
    };
    assert.ok(modelsData.version);
    assert.ok(Array.isArray(modelsData.models) && modelsData.models.length > 0);

    const setCfgCall = await client.callTool({
      name: "pi_config_set",
      arguments: {
        defaultTier: "large",
        tiers: {
          small: { model: modelsData.models[0].fullId, thinking: "low" },
          large: { model: modelsData.models[0].fullId, thinking: "high" },
        },
        defaults: { worktree: true },
      },
    });
    assert.equal(setCfgCall.isError, undefined);

    const getCfgCall = await client.callTool({ name: "pi_config_get", arguments: {} });
    assert.equal(getCfgCall.isError, undefined);
    const cfgData = getCfgCall.structuredContent as {
      config?: {
        defaultTier?: string;
        tiers?: { large?: { model?: string; thinking?: string } };
        defaults?: { worktree?: boolean };
      };
    };
    assert.equal(cfgData.config?.defaultTier, "large");
    assert.equal(cfgData.config?.tiers?.large?.thinking, "high");
    assert.equal(cfgData.config?.defaults?.worktree, true);
  } finally {
    await client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
