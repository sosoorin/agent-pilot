import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRunner } from "./runner.js";
import { createAgentPilotServer } from "./server.js";
import { TaskStore } from "./store.js";

function ensurePathEntries(): void {
  const extra = ["/opt/homebrew/bin", "/usr/local/bin"];
  const current = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of extra.reverse()) {
    if (!current.includes(dir)) {
      current.unshift(dir);
    }
  }
  process.env.PATH = current.join(path.delimiter);
}

function parseCliArgs(argv: string[]): { dataDir: string; uiHtmlPath: string } {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  let dataDir = path.join(os.homedir(), ".gemini", "config", "plugins", "agent-pilot", "data");
  let uiHtmlPath = path.resolve(__dirname, "..", "dist", "console.html");
  // When bundled into <plugin>/dist/server.mjs, console.html sits right beside server.mjs.
  const siblingHtml = path.resolve(__dirname, "console.html");
  if (!uiHtmlPath.endsWith("dist/console.html") || __dirname.endsWith("dist")) {
    uiHtmlPath = siblingHtml;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    const nextArg = argv[i + 1];
    if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    } else if (arg === "--data_dir" && nextArg) {
      dataDir = nextArg;
      i += 1;
    } else if (arg.startsWith("--ui_html=")) {
      uiHtmlPath = arg.slice("--ui_html=".length);
    } else if (arg === "--ui_html" && nextArg) {
      uiHtmlPath = nextArg;
      i += 1;
    }
  }

  return { dataDir, uiHtmlPath };
}

async function main(): Promise<void> {
  ensurePathEntries();
  const { dataDir, uiHtmlPath } = parseCliArgs(process.argv.slice(2));
  const store = new TaskStore(dataDir);
  // Migrate the legacy flat tasks/ layout into projects/<projectId>/ before
  // reconciling, so boot-time reconciliation sees the physical new layout.
  const migration = store.migrateLegacyTasks();
  if (migration.errors.length > 0) {
    for (const error of migration.errors) {
      console.error("agent-pilot legacy task migration:", error);
    }
  }
  store.reconcileOnBoot();

  const runner = new AgentRunner(store);
  const server = createAgentPilotServer(runner, { uiHtmlPath });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("agent-pilot MCP server fatal error:", err);
  process.exit(1);
});
