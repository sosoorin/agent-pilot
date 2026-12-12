import { AgyCliAdapter } from "./agy-cli.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { PiAdapter } from "./pi.js";
import type { CliAdapter, EngineInfo } from "./types.js";
import type { CliEngine, ExecutionEngine } from "../types.js";

export type { CliAdapter } from "./types.js";

const adapters: Record<CliEngine, CliAdapter> = {
  pi: new PiAdapter(),
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
  "agy-cli": new AgyCliAdapter(),
};

/**
 * `agy` is not a CLI engine: it is executed natively by Antigravity through
 * `invoke_subagent`. It is still listed so controllers can discover tiers that
 * are configured for native execution.
 */
const AGY_ENGINE_INFO: EngineInfo = {
  engine: "agy",
  displayName: "Antigravity (native)",
  kind: "host",
  installed: true,
  supportsThinking: false,
  supportsModelDiscovery: false,
  models: [
    { id: "auto", label: "Auto (by complexity)" },
    { id: "inherit", label: "Inherit" },
    { id: "pro", label: "Pro" },
    { id: "flash", label: "Flash" },
    { id: "flash_lite", label: "Flash Lite" },
  ],
};

export function getCliAdapter(engine: CliEngine): CliAdapter {
  const adapter = adapters[engine];
  if (!adapter) {
    throw new Error(`Unknown CLI engine: ${String(engine)}`);
  }
  return adapter;
}

export function isCliEngine(engine: ExecutionEngine): engine is CliEngine {
  return (
    engine === "pi" ||
    engine === "claude" ||
    engine === "codex" ||
    engine === "agy-cli"
  );
}

export function listAllEngines(cwd?: string): EngineInfo[] {
  return [
    adapters.pi.probe(cwd),
    adapters.claude.probe(cwd),
    adapters.codex.probe(cwd),
    adapters["agy-cli"].probe(cwd),
    { ...AGY_ENGINE_INFO, models: AGY_ENGINE_INFO.models.map((m) => ({ ...m })) },
  ];
}
