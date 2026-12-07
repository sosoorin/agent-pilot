import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "pi-pilot");

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function main() {
  const distServer = path.join(projectRoot, "dist", "server.mjs");
  const distHtml = path.join(projectRoot, "dist", "console.html");

  if (!fs.existsSync(distServer) || !fs.existsSync(distHtml)) {
    throw new Error("Missing build artifacts in dist/. Run `pnpm run build` first.");
  }

  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(path.join(targetDir, "data"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "bin"), { recursive: true });

  copyFile(path.join(projectRoot, "plugin-assets", "plugin.json"), path.join(targetDir, "plugin.json"));
  copyFile(path.join(projectRoot, "plugin-assets", "mcp_config.json"), path.join(targetDir, "mcp_config.json"));
  copyFile(
    path.join(projectRoot, "plugin-assets", "assets", "logo.svg"),
    path.join(targetDir, "assets", "logo.svg"),
  );
  copyFile(
    path.join(projectRoot, "plugin-assets", "skills", "pi-pilot", "SKILL.md"),
    path.join(targetDir, "skills", "pi-pilot", "SKILL.md"),
  );
  copyFile(distServer, path.join(targetDir, "dist", "server.mjs"));
  copyFile(distHtml, path.join(targetDir, "dist", "console.html"));

  const wrapperPath = path.join(targetDir, "bin", "pi-pilot-mcp");
  const wrapperScript = `#!/bin/sh
set -eu
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec node "$SCRIPT_DIR/../dist/server.mjs" "$@"
`;
  fs.writeFileSync(wrapperPath, wrapperScript, "utf8");
  fs.chmodSync(wrapperPath, 0o755);

  console.log(`Deployed pi-pilot plugin to: ${targetDir}`);
}

main();
