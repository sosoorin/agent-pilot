import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalizeExistingPath, inspectRepo } from "./git.js";
import type { ProjectIdentity, TaskRecord } from "./types.js";

export { canonicalizeExistingPath };

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Fails closed unless `projectId` is a safe single path segment. */
export function assertSafeProjectId(projectId: string): void {
  if (typeof projectId !== "string" || projectId === "." || projectId === "..") {
    throw new Error(`Invalid projectId: ${JSON.stringify(projectId)}`);
  }
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(
      `Invalid projectId: ${JSON.stringify(projectId)} must match ${PROJECT_ID_PATTERN.toString()}.`,
    );
  }
}

/**
 * Stable Kander-style project id: `<slug>-<12-hex-sha256>` of the canonical
 * project root. The slug is the lowercased basename reduced to `[a-z0-9-]+`
 * (max 32 chars), so identical roots always collide onto one project and
 * renamed sibling directories stay distinct.
 */
export function deriveProjectId(projectRoot: string): string {
  const normalizedRoot = path.resolve(projectRoot);
  const slug =
    path
      .basename(normalizedRoot)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "project";
  const hash = crypto.createHash("sha256").update(normalizedRoot).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

/**
 * Resolves the canonical project identity for a required working directory:
 * Git repositories bind to their main worktree root, plain directories bind
 * to the canonical directory itself.
 */
export function resolveProject(cwd: string): ProjectIdentity {
  if (typeof cwd !== "string" || cwd.trim().length === 0 || cwd.includes("\0")) {
    throw new Error("cwd must be a non-empty string without NUL bytes.");
  }
  const trimmed = cwd.trim();
  // Relative paths like "." or ".." would silently bind to the MCP server's
  // own process.cwd(); require an absolute path from every caller.
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`cwd must be an absolute path: ${trimmed}`);
  }
  const canonicalCwd = canonicalizeExistingPath(trimmed);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(canonicalCwd);
  } catch {
    throw new Error(`Working directory does not exist: ${canonicalCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${canonicalCwd}`);
  }
  const repo = inspectRepo(canonicalCwd);
  const projectRoot =
    repo.isGitRepo && repo.repoRoot ? repo.repoRoot : canonicalizeExistingPath(canonicalCwd);
  return {
    projectId: deriveProjectId(projectRoot),
    projectName: path.basename(projectRoot),
    projectRoot,
    isGitRepo: repo.isGitRepo,
  };
}

/**
 * Derives the canonical `ProjectIdentity` for a persisted (possibly legacy)
 * task record: re-resolves through `inspectRepo` when the stored directory
 * still exists on disk, otherwise falls back to the normalized
 * `projectRoot ?? repoRoot ?? cwd` path.
 */
export function deriveProjectForTask(
  task: Pick<
    TaskRecord,
    "cwd" | "repoRoot" | "isGitRepo" | "projectId" | "projectName" | "projectRoot"
  >,
): ProjectIdentity {
  if (typeof task.cwd === "string" && task.cwd.trim().length > 0 && fs.existsSync(task.cwd)) {
    return resolveProject(task.cwd);
  }
  const fallback =
    (typeof task.projectRoot === "string" && task.projectRoot.trim().length > 0
      ? task.projectRoot
      : undefined) ??
    (typeof task.repoRoot === "string" && task.repoRoot.trim().length > 0
      ? task.repoRoot
      : undefined) ??
    (typeof task.cwd === "string" && task.cwd.trim().length > 0
      ? task.cwd
      : undefined) ??
    process.cwd();
  const projectRoot = canonicalizeExistingPath(path.resolve(fallback));
  return {
    projectId: deriveProjectId(projectRoot),
    projectName:
      typeof task.projectName === "string" && task.projectName.trim().length > 0
        ? task.projectName
        : path.basename(projectRoot),
    projectRoot,
    isGitRepo: Boolean(task.isGitRepo),
  };
}
