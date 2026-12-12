#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

function rel(filePath) {
  return path.relative(ROOT, filePath).split(path.sep).join("/");
}

/**
 * Replaces comment and string contents with spaces/newlines while preserving
 * line numbers so regex checks can inspect code structure accurately.
 */
function maskCommentsAndStrings(source, options = { maskStrings: false, isCss: false }) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment (JS/TS only)
    if (!options.isCss && ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    // Block comment (JS/TS/CSS)
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    if (options.maskStrings && (ch === "'" || ch === '"' || ch === "`")) {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          out += " ";
          i += 1;
          if (i < n) {
            out += source[i] === "\n" ? "\n" : " ";
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out += quote;
          i += 1;
          break;
        }
        out += c === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

const failures = [];
function fail(check, filePath, line, message) {
  const loc = line ? `${rel(filePath)}:${line}` : rel(filePath);
  failures.push(`[${check}] ${loc}: ${message}`);
}

// ---------------------------------------------------------------------------
// 1. Architecture Dependency DAG & Isolation
// ---------------------------------------------------------------------------
const ALLOWED_SRC_IMPORTS = new Map([
  ["src/types.ts", []],
  ["src/blocked.ts", ["src/types.ts"]],
  ["src/brief-discipline.ts", ["src/types.ts"]],
  ["src/git.ts", ["src/types.ts"]],
  ["src/adapters/types.ts", ["src/types.ts"]],
  ["src/adapters/stream-utils.ts", ["src/types.ts"]],
  [
    "src/adapters/pi.ts",
    ["src/types.ts", "src/adapters/types.ts", "src/adapters/stream-utils.ts"],
  ],
  [
    "src/adapters/claude.ts",
    ["src/types.ts", "src/adapters/types.ts", "src/adapters/stream-utils.ts"],
  ],
  [
    "src/adapters/codex.ts",
    ["src/types.ts", "src/adapters/types.ts", "src/adapters/stream-utils.ts"],
  ],
  [
    "src/adapters/agy-cli.ts",
    ["src/types.ts", "src/adapters/types.ts", "src/adapters/stream-utils.ts"],
  ],
  [
    "src/adapters/registry.ts",
    [
      "src/types.ts",
      "src/adapters/types.ts",
      "src/adapters/pi.ts",
      "src/adapters/claude.ts",
      "src/adapters/codex.ts",
      "src/adapters/agy-cli.ts",
    ],
  ],
  ["src/config.ts", ["src/types.ts", "src/adapters/stream-utils.ts"]],
  ["src/project.ts", ["src/types.ts", "src/git.ts"]],
  ["src/review-gate.ts", ["src/types.ts", "src/config.ts"]],
  ["src/plan-gate.ts", ["src/types.ts", "src/config.ts", "src/blocked.ts"]],
  ["src/compare.ts", ["src/types.ts", "src/blocked.ts"]],
  ["src/store.ts", ["src/types.ts", "src/config.ts", "src/project.ts", "src/compare.ts"]],
  [
    "src/runner.ts",
    [
      "src/types.ts",
      "src/brief-discipline.ts",
      "src/config.ts",
      "src/git.ts",
      "src/plan-gate.ts",
      "src/project.ts",
      "src/store.ts",
      "src/adapters/registry.ts",
      "src/adapters/types.ts",
      "src/blocked.ts",
      "src/review-gate.ts",
      "src/compare.ts",
    ],
  ],
  [
    "src/server.ts",
    ["src/types.ts", "src/config.ts", "src/project.ts", "src/runner.ts", "src/compare.ts"],
  ],
  ["src/index.ts", ["src/runner.ts", "src/server.ts", "src/store.ts"]],
]);

function normalizeModuleTarget(fromFile, specifier) {
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    resolved,
    resolved.replace(/\.js$/, ".ts"),
    resolved.replace(/\.jsx$/, ".tsx"),
    `${resolved}.ts`,
    `${resolved}.tsx`,
    path.join(resolved, "index.ts"),
    path.join(resolved, "index.tsx"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return rel(c);
    }
  }
  return rel(resolved.replace(/\.js$/, ".ts"));
}

function extractRelativeSpecifiers(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const stripped = maskCommentsAndStrings(raw, { maskStrings: false, isCss: false });
  const specs = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    specs.push({
      specifier: match[1],
      line: lineNumberAt(stripped, match.index),
    });
  }
  return specs;
}

const srcFiles = walkFiles(path.join(ROOT, "src"), (f) => f.endsWith(".ts"));
const uiFiles = walkFiles(path.join(ROOT, "ui/src"), (f) => f.endsWith(".ts") || f.endsWith(".tsx"));
const srcGraph = new Map();

for (const filePath of srcFiles) {
  const key = rel(filePath);
  const allowed = ALLOWED_SRC_IMPORTS.get(key);
  if (!allowed) {
    fail(
      "arch-dag",
      filePath,
      1,
      `Unregistered module "${key}". Register its allowed dependencies in scripts/check-guardrails.mjs.`,
    );
    continue;
  }

  const deps = [];
  for (const { specifier, line } of extractRelativeSpecifiers(filePath)) {
    const target = normalizeModuleTarget(filePath, specifier);
    if (target.startsWith("ui/")) {
      fail("arch-isolation", filePath, line, `Backend module "${key}" must not import UI module "${target}".`);
      continue;
    }
    if (!allowed.includes(target)) {
      fail(
        "arch-dag",
        filePath,
        line,
        `Disallowed internal dependency "${key}" -> "${target}". Allowed: ${allowed.join(", ") || "(none)"}.`,
      );
      continue;
    }
    deps.push(target);
  }
  srcGraph.set(key, deps);
}

for (const filePath of uiFiles) {
  const key = rel(filePath);
  for (const { specifier, line } of extractRelativeSpecifiers(filePath)) {
    const target = normalizeModuleTarget(filePath, specifier);
    if (target.startsWith("src/")) {
      fail("arch-isolation", filePath, line, `UI module "${key}" must not import backend module "${target}".`);
    }
  }
}

// Cycle detection in src/
const visitState = new Map();
function dfsCycle(node, stack) {
  const state = visitState.get(node) ?? 0;
  if (state === 1) {
    const idx = stack.indexOf(node);
    const cycle = [...stack.slice(idx), node].join(" -> ");
    failures.push(`[arch-dag] ${node}: Circular dependency detected: ${cycle}`);
    return;
  }
  if (state === 2) return;
  visitState.set(node, 1);
  stack.push(node);
  for (const dep of srcGraph.get(node) ?? []) {
    dfsCycle(dep, stack);
  }
  stack.pop();
  visitState.set(node, 2);
}
for (const node of srcGraph.keys()) {
  if ((visitState.get(node) ?? 0) === 0) dfsCycle(node, []);
}

// ---------------------------------------------------------------------------
// 2. Anti-Escape-Hatch & Shell Safety
// ---------------------------------------------------------------------------
const testFiles = walkFiles(path.join(ROOT, "tests"), (f) => f.endsWith(".ts"));

for (const filePath of [...srcFiles, ...uiFiles]) {
  const raw = fs.readFileSync(filePath, "utf8");
  const eslintMatch = /\beslint-disable(?:-next-line|-line)?\b/.exec(raw);
  if (eslintMatch) {
    fail(
      "no-escape-hatch",
      filePath,
      lineNumberAt(raw, eslintMatch.index),
      "eslint-disable comments are forbidden in src/ and ui/src/.",
    );
  }
  const execImport = /\bimport\s*\{[^}]*\b(exec|execSync)\b[^}]*\}\s*from\s*["'](?:node:)?child_process["']/.exec(
    maskCommentsAndStrings(raw, { maskStrings: false, isCss: false }),
  );
  if (execImport) {
    fail(
      "shell-safety",
      filePath,
      lineNumberAt(raw, execImport.index),
      `Forbidden child_process import "${execImport[1]}"; use execFileSync/execFile/spawn with argv arrays.`,
    );
  }
  const masked = maskCommentsAndStrings(raw, { maskStrings: true, isCss: false });
  const shellTrue = /\bshell\s*:\s*true\b/.exec(masked);
  if (shellTrue) {
    fail(
      "shell-safety",
      filePath,
      lineNumberAt(masked, shellTrue.index),
      "shell: true is forbidden in src/ and ui/src/.",
    );
  }
}

for (const filePath of [...srcFiles, ...uiFiles, ...testFiles]) {
  const raw = fs.readFileSync(filePath, "utf8");
  const tsBan = /@ts-(?:ignore|nocheck)\b/.exec(raw);
  if (tsBan) {
    fail(
      "no-escape-hatch",
      filePath,
      lineNumberAt(raw, tsBan.index),
      `${tsBan[0]} is forbidden; fix the type or use documented @ts-expect-error only if unavoidable.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Test Integrity
// ---------------------------------------------------------------------------
for (const filePath of testFiles) {
  if (!filePath.endsWith(".test.ts")) continue;
  const raw = fs.readFileSync(filePath, "utf8");
  const masked = maskCommentsAndStrings(raw, { maskStrings: true, isCss: false });
  const skipOnlyCall = /\b(?:test|it|describe)\s*\.\s*(skip|only)\s*\(/.exec(masked);
  if (skipOnlyCall) {
    fail(
      "test-integrity",
      filePath,
      lineNumberAt(masked, skipOnlyCall.index),
      `Focused or skipped test ".${skipOnlyCall[1]}(" is forbidden.`,
    );
  }
  const skipOnlyOpt = /\b(?:test|it|describe)\s*\([^)]*\{[^}]*\b(skip|only)\s*:\s*true\b/.exec(masked);
  if (skipOnlyOpt) {
    fail(
      "test-integrity",
      filePath,
      lineNumberAt(masked, skipOnlyOpt.index),
      `Focused or skipped test option "${skipOnlyOpt[1]}: true" is forbidden.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 4. UI Design Token Enforcement
// ---------------------------------------------------------------------------
const cssFiles = walkFiles(path.join(ROOT, "ui/src"), (f) => f.endsWith(".css"));
const RAW_COLOR_RE =
  /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\s*\(/g;

for (const filePath of cssFiles) {
  const name = path.basename(filePath);
  if (name === "tokens.generated.css" || name === "theme.css") continue;
  const raw = fs.readFileSync(filePath, "utf8");
  const masked = maskCommentsAndStrings(raw, { maskStrings: true, isCss: true });
  let match;
  RAW_COLOR_RE.lastIndex = 0;
  while ((match = RAW_COLOR_RE.exec(masked)) !== null) {
    fail(
      "design-tokens",
      filePath,
      lineNumberAt(masked, match.index),
      `Hardcoded color "${match[0]}" outside theme.css/tokens.generated.css; use a CSS variable token.`,
    );
  }
}

for (const filePath of uiFiles) {
  const raw = fs.readFileSync(filePath, "utf8");
  const maskedCommentsOnly = maskCommentsAndStrings(raw, { maskStrings: false, isCss: false });
  let match;
  RAW_COLOR_RE.lastIndex = 0;
  while ((match = RAW_COLOR_RE.exec(maskedCommentsOnly)) !== null) {
    fail(
      "design-tokens",
      filePath,
      lineNumberAt(maskedCommentsOnly, match.index),
      `Hardcoded color "${match[0]}" in TSX/TS; derive styling from DESIGN.md CSS tokens.`,
    );
  }
}

if (failures.length > 0) {
  console.error(`Guardrails failed (${failures.length} violation(s)):\n`);
  for (const item of failures) {
    console.error(`- ${item}`);
  }
  process.exit(1);
}

console.log(
  `Guardrails passed: ${srcFiles.length} backend modules (DAG ok), ${uiFiles.length} UI modules, ${testFiles.length} test files, ${cssFiles.length} stylesheets.`,
);
