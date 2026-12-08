import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ChangedFileStat,
  DiffSummary,
  ReviewWhitelistResult,
  TaskRecord,
} from "./types.js";

export interface RepoInspection {
  isGitRepo: boolean;
  repoRoot?: string;
  headCommit?: string;
  branch?: string;
  dirty: boolean;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: "" };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? e.message ?? "",
    };
  }
}

export function inspectRepo(cwd: string): RepoInspection {
  const rootRes = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return { isGitRepo: false, dirty: false };
  }
  const repoRoot = rootRes.stdout.trim();
  const headRes = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const branchRes = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const statusRes = runGit(cwd, ["status", "--porcelain"]);

  return {
    isGitRepo: true,
    repoRoot,
    headCommit: headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined,
    branch: branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : undefined,
    dirty: statusRes.ok && statusRes.stdout.trim().length > 0,
  };
}

export function getHeadCommit(cwd: string): string | undefined {
  const res = runGit(cwd, ["rev-parse", "HEAD"]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : undefined;
}

export function createWorktree(
  repoRoot: string,
  baseCommit: string,
  taskId: string,
  worktreeBaseDir: string,
): { worktreePath: string; branch: string } {
  const branch = `agent-pilot/${taskId}`;
  const worktreePath = path.join(worktreeBaseDir, taskId);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const res = runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommit]);
  if (!res.ok) {
    throw new Error(`Failed to create git worktree: ${res.stderr || res.stdout}`);
  }
  return { worktreePath, branch };
}

function globToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 3;
      } else {
        regex += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regex += "(?:/.*)?$";
  return new RegExp(regex);
}

export function matchesFilePattern(filePath: string, patterns: string[]): boolean {
  const normalized = filePath.replace(/^\.\//, "");
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (globToRegex(p).test(normalized)) {
      return true;
    }
  }
  return false;
}

const CREDENTIAL_SEGMENT =
  "(auth|security|permission|sandbox|crypto|credential|credentials|secret|token)";

/**
 * Credential surface detector: matches credential-ish file names
 * (`src/auth.ts`), directory segments (`src/auth/session.ts`, `auth/`),
 * infix hyphen/underscore names (`user-auth.ts`, `my_security_conf.json`),
 * and dotenv files (`.env`, `.env.local`, `config/.env.production`).
 */
const SECURITY_CREDENTIALS_REGEX = new RegExp(
  [
    `(^|/)${CREDENTIAL_SEGMENT}(/|[^/]*\\.)`,
    `(^|/)[^/]*[-_]${CREDENTIAL_SEGMENT}[^/]*\\.`,
    `(^|/)\\.env`,
  ].join("|"),
  "i",
);

const SENSITIVE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "security/auth/credentials", regex: SECURITY_CREDENTIALS_REGEX },
  { label: "package/dependency manifest", regex: /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements\.txt)$/ },
  { label: "build/CI/config", regex: /(^|\/)(\.github\/|Dockerfile|Makefile|tsconfig.*\.json$|vite\.config\.|plugin\.json$|mcp_config\.json$|\.(agent|pi)-pilot\.json$)/ },
  { label: "schema/migration", regex: /(^|\/).*(schema|migration)[^/]*\./i },
];

/**
 * Sensitive-path labels that also imply a security-sensitive surface and must
 * trigger the Stage 2 Security review (schema/migration is reviewed by PMQA).
 */
const SECURITY_SURFACE_LABELS = new Set([
  "security/auth/credentials",
  "package/dependency manifest",
  "build/CI/config",
]);

function isMarkdownOrDoc(filePath: string): boolean {
  return /\.(md|markdown)$/i.test(filePath);
}

export function evaluateReviewWhitelist(
  files: ChangedFileStat[],
  taskKind: TaskRecord["taskKind"],
): ReviewWhitelistResult {
  const reasons: string[] = [];
  if (taskKind === "feature" || taskKind === "bug") {
    reasons.push(`taskKind is ${taskKind}`);
  }

  let codeFiles = 0;
  let codeLines = 0;
  const sensitiveHits = new Set<string>();
  const securityHits = new Set<string>();

  for (const file of files) {
    for (const rule of SENSITIVE_PATTERNS) {
      if (rule.regex.test(file.path)) {
        const hit = `${rule.label} (${file.path})`;
        sensitiveHits.add(hit);
        if (SECURITY_SURFACE_LABELS.has(rule.label)) {
          securityHits.add(hit);
        }
      }
    }
    if (file.binary || isMarkdownOrDoc(file.path)) continue;
    codeFiles += 1;
    codeLines += file.added + file.deleted;
  }

  if (codeFiles > 1) {
    reasons.push(`modified ${codeFiles} code files (>1)`);
  }
  if (codeLines > 10) {
    reasons.push(`changed ${codeLines} code lines (>10)`);
  }
  for (const hit of sensitiveHits) {
    reasons.push(`touches sensitive path: ${hit}`);
  }

  const securityReasons = [...securityHits].map((hit) => `touches sensitive path: ${hit}`);

  return {
    required: reasons.length > 0,
    reasons,
    codeFiles,
    codeLines,
    securitySuggested: securityReasons.length > 0,
    securityReasons,
  };
}

/**
 * Counts lines for an untracked file, refusing symlinks and paths that escape
 * the workdir, and only reading files that are verified regular + <= 2 MiB.
 */
function countFileLines(
  absPath: string,
  workdir: string,
): { lines: number; binary: boolean } {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { lines: 0, binary: false };

    const resolvedRoot = path.resolve(workdir);
    const resolved = path.resolve(absPath);
    if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      return { lines: 0, binary: false };
    }

    if (stat.size > 2 * 1024 * 1024) return { lines: 0, binary: true };
    const buf = fs.readFileSync(resolved);
    if (buf.includes(0)) return { lines: 0, binary: true };
    const text = buf.toString("utf8");
    if (!text) return { lines: 0, binary: false };
    return { lines: text.split("\n").length, binary: false };
  } catch {
    return { lines: 0, binary: false };
  }
}

export function computeDiff(
  task: TaskRecord,
  options: { includePatch?: boolean; maxPatchBytes?: number } = {},
): DiffSummary {
  const workdir = task.worktreePath ?? task.cwd;
  const headCommit = task.isGitRepo ? getHeadCommit(workdir) : undefined;

  if (!task.isGitRepo || !task.baseCommit) {
    return {
      taskId: task.taskId,
      isGitRepo: false,
      workdir,
      headCommit,
      files: [],
      forbiddenViolations: [],
      reviewWhitelist: evaluateReviewWhitelist([], task.taskKind),
    };
  }

  // `core.quotePath=false` keeps non-ASCII paths literal so pattern checks see
  // the real file name; `--no-renames` prevents a rename from hiding the new
  // path behind a single "renamed" entry.
  const numstatRes = runGit(workdir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--numstat",
    "--no-renames",
    task.baseCommit,
  ]);
  const nameStatusRes = runGit(workdir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-status",
    "--no-renames",
    task.baseCommit,
  ]);
  const untrackedRes = runGit(workdir, [
    "-c",
    "core.quotePath=false",
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);

  // Fail closed: an unreadable diff must never silently produce an empty file
  // list (which would clear the review whitelist and the Security trigger).
  if (!numstatRes.ok) {
    throw new Error(
      `Failed to compute git diff --numstat for task "${task.taskId}" (base ${task.baseCommit}): ${numstatRes.stderr || numstatRes.stdout}`,
    );
  }
  if (!untrackedRes.ok) {
    throw new Error(
      `Failed to list untracked files for task "${task.taskId}" in ${workdir}: ${untrackedRes.stderr || untrackedRes.stdout}`,
    );
  }

  const statusMap = new Map<string, ChangedFileStat["status"]>();
  if (nameStatusRes.ok) {
    for (const line of nameStatusRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const code = parts[0]?.[0] ?? "M";
      const filePath = parts[parts.length - 1] ?? "";
      if (!filePath) continue;
      const status: ChangedFileStat["status"] =
        code === "A"
          ? "added"
          : code === "D"
            ? "deleted"
            : code === "R"
              ? "renamed"
              : "modified";
      statusMap.set(filePath, status);
    }
  }

  const files: ChangedFileStat[] = [];
  const seen = new Set<string>();

  for (const line of numstatRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addedRaw = parts[0];
    const deletedRaw = parts[1];
    const filePath = parts.slice(2).join("\t");
    const binary = addedRaw === "-" || deletedRaw === "-";
    const added = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    const forbidden = matchesFilePattern(filePath, task.forbiddenFiles);
    seen.add(filePath);
    files.push({
      path: filePath,
      added,
      deleted,
      binary,
      status: statusMap.get(filePath) ?? "modified",
      forbidden,
    });
  }

  for (const line of untrackedRes.stdout.split("\n")) {
    const filePath = line.trim();
    if (!filePath || seen.has(filePath)) continue;
    const { lines, binary } = countFileLines(path.join(workdir, filePath), workdir);
    const forbidden = matchesFilePattern(filePath, task.forbiddenFiles);
    files.push({
      path: filePath,
      added: lines,
      deleted: 0,
      binary,
      status: "untracked",
      forbidden,
    });
  }

  const forbiddenViolations = files.filter((f) => f.forbidden).map((f) => f.path);
  const reviewWhitelist = evaluateReviewWhitelist(files, task.taskKind);

  let patch: string | undefined;
  let patchTruncated = false;
  if (options.includePatch) {
    const maxBytes = options.maxPatchBytes ?? 64 * 1024;
    const patchRes = runGit(workdir, ["diff", task.baseCommit]);
    if (patchRes.ok) {
      if (Buffer.byteLength(patchRes.stdout, "utf8") > maxBytes) {
        patch = `${patchRes.stdout.slice(0, maxBytes)}\n... [patch truncated]`;
        patchTruncated = true;
      } else {
        patch = patchRes.stdout;
      }
    }
  }

  return {
    taskId: task.taskId,
    isGitRepo: true,
    workdir,
    baseCommit: task.baseCommit,
    headCommit,
    files,
    forbiddenViolations,
    reviewWhitelist,
    patch,
    patchTruncated,
  };
}

export function cleanupWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string | undefined,
  options: { deleteBranch?: boolean; force?: boolean } = {},
): { removedWorktree: boolean; deletedBranch: boolean } {
  let removedWorktree = false;
  let deletedBranch = false;

  if (fs.existsSync(worktreePath)) {
    const statusRes = runGit(worktreePath, ["status", "--porcelain"]);
    if (statusRes.ok && statusRes.stdout.trim().length > 0 && !options.force) {
      throw new Error(
        `Worktree ${worktreePath} has uncommitted changes. Commit/discard or pass force=true.`,
      );
    }
    const args = ["worktree", "remove"];
    if (options.force) args.push("--force");
    args.push(worktreePath);
    const removeRes = runGit(repoRoot, args);
    if (!removeRes.ok) {
      throw new Error(`Failed to remove worktree: ${removeRes.stderr || removeRes.stdout}`);
    }
    removedWorktree = true;
  }

  if (options.deleteBranch && branch) {
    const branchArgs = ["branch", options.force ? "-D" : "-d", branch];
    const brRes = runGit(repoRoot, branchArgs);
    if (!brRes.ok) {
      throw new Error(`Worktree removed, but failed to delete branch ${branch}: ${brRes.stderr || brRes.stdout}`);
    }
    deletedBranch = true;
  }

  return { removedWorktree, deletedBranch };
}

export function findOverlappingActiveTasks(
  activeTasks: TaskRecord[],
  repoRoot: string | undefined,
  cwd: string,
  allowedFiles: string[],
  usingWorktree: boolean,
): string[] {
  const warnings: string[] = [];
  for (const other of activeTasks) {
    if (other.status !== "running") continue;
    const sameRepo =
      (repoRoot && other.repoRoot && path.resolve(repoRoot) === path.resolve(other.repoRoot)) ||
      path.resolve(cwd) === path.resolve(other.cwd);
    if (!sameRepo) continue;

    if (!usingWorktree && !other.worktree) {
      warnings.push(
        `Active task "${other.taskId}" (${other.title}) is already running directly in this repository without worktree isolation.`,
      );
      continue;
    }

    if (allowedFiles.length > 0 && other.allowedFiles.length > 0) {
      const overlaps = allowedFiles.filter((f) => matchesFilePattern(f, other.allowedFiles));
      if (overlaps.length > 0) {
        warnings.push(
          `Allowed files overlap with active task "${other.taskId}": ${overlaps.join(", ")}`,
        );
      }
    }
  }
  return warnings;
}
