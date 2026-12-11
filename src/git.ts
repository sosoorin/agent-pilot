import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ChangedFileStat,
  DiffSummary,
  MergeStrategy,
  ReviewWhitelistResult,
  TaskGitState,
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

/**
 * Rejects unsafe Git branch names before they are passed to any subprocess
 * argv array. Never used with shell interpolation.
 */
export function assertSafeGitRefName(ref: string, label: string, repoRoot?: string): void {
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (ref.startsWith("-")) {
    throw new Error(`${label} must not start with "-".`);
  }
  // A leading "+" would be parsed by `git push` as a force-push refspec.
  if (ref.startsWith("+")) {
    throw new Error(`${label} must not start with "+".`);
  }
  if (/[\u0000-\u001f\u007f\s]/.test(ref)) {
    throw new Error(`${label} must not contain control or whitespace characters.`);
  }
  for (const bad of ["..", "@{", "~", "^", ":", "?", "*", "[", "\\"]) {
    if (ref.includes(bad)) {
      throw new Error(`${label} contains the invalid sequence "${bad}".`);
    }
  }
  const checkRes = runGit(repoRoot ?? process.cwd(), ["check-ref-format", "--branch", ref]);
  if (!checkRes.ok) {
    throw new Error(`${label} is not a valid Git branch name: ${checkRes.stderr || checkRes.stdout}`);
  }
}

/** Returns the branch checked out in `workdir`, or "HEAD" when detached. */
export function getCheckedOutBranch(workdir: string): string | undefined {
  const res = runGit(workdir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!res.ok) return undefined;
  const branch = res.stdout.trim();
  return branch ? branch : undefined;
}

/**
 * Fails closed unless the worktree is checked out on the expected task branch
 * AND that branch ref resolves to the current HEAD commit. Prevents auditing
 * or merging a commit that does not actually belong to `agent-pilot/<taskId>`
 * (e.g. a detached HEAD, or a manually switched branch).
 */
export function assertWorktreeOnTaskBranch(
  workdir: string,
  expectedBranch: string | undefined,
): void {
  if (!expectedBranch) {
    throw new Error(
      "Cannot verify the worktree branch: the task has no expected branch recorded.",
    );
  }
  assertSafeGitRefName(expectedBranch, "Expected task branch", workdir);

  const current = getCheckedOutBranch(workdir);
  if (!current) {
    throw new Error(`Cannot resolve the checked-out branch of worktree ${workdir}.`);
  }
  if (current === "HEAD") {
    throw new Error(
      `Worktree ${workdir} is on a detached HEAD; it must stay checked out on task branch "${expectedBranch}". Check the branch out again before committing, reviewing, or merging.`,
    );
  }
  if (current !== expectedBranch) {
    throw new Error(
      `Worktree ${workdir} is on branch "${current}" but the task branch is "${expectedBranch}". Check "${expectedBranch}" out again before committing, reviewing, or merging.`,
    );
  }

  const headRes = runGit(workdir, ["rev-parse", "HEAD"]);
  const branchRes = runGit(workdir, ["rev-parse", `refs/heads/${expectedBranch}`]);
  if (!headRes.ok || !branchRes.ok) {
    throw new Error(
      `Cannot resolve HEAD and refs/heads/${expectedBranch} in worktree ${workdir}: ${headRes.stderr || branchRes.stderr || "unknown error"}`,
    );
  }
  const headCommit = headRes.stdout.trim();
  const branchCommit = branchRes.stdout.trim();
  if (!headCommit || headCommit !== branchCommit) {
    throw new Error(
      `Worktree ${workdir} HEAD (${headCommit.slice(0, 8)}) does not match branch "${expectedBranch}" (${branchCommit.slice(0, 8)}). Re-check the task branch out before committing, reviewing, or merging.`,
    );
  }
}

/** Rejects remote names that could be misread as flags or option injection. */
export function assertSafeRemoteName(remote: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(remote)) {
    throw new Error(`Invalid Git remote name: ${JSON.stringify(remote)}.`);
  }
}

/** Rejects empty/oversized/NUL-containing commit messages. */
export function assertSafeCommitMessage(msg: string, label: string): void {
  const trimmed = typeof msg === "string" ? msg.trim() : "";
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (trimmed.length > 4000) {
    throw new Error(`${label} exceeds 4000 characters.`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} must not contain NUL bytes.`);
  }
}

/** Rejects paths that are empty, absolute, flag-like, or escape the workdir. */
export function assertSafeRelativePath(p: string, workdir: string): void {
  if (typeof p !== "string" || p.length === 0) {
    throw new Error("Path must be a non-empty string.");
  }
  if (p.includes("\0")) {
    throw new Error("Path must not contain NUL bytes.");
  }
  if (p.startsWith("-")) {
    throw new Error(`Path must not start with "-": ${p}`);
  }
  if (path.isAbsolute(p)) {
    throw new Error(`Path must be relative to the workdir: ${p}`);
  }
  const root = path.resolve(workdir);
  const resolved = path.resolve(root, p);
  const rel = path.relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes the workdir: ${p}`);
  }
}

/**
 * Canonicalizes a path that may or may not exist on disk: existing paths are
 * resolved through `fs.realpathSync` (so symlinks like /tmp -> /private/tmp
 * collapse to one canonical form), missing paths fall back to `path.resolve`.
 */
export function canonicalizeExistingPath(inputPath: string): string {
  if (typeof inputPath !== "string" || inputPath.includes("\0")) {
    throw new Error("Path must be a string without NUL bytes.");
  }
  try {
    return fs.realpathSync(inputPath);
  } catch {
    return path.resolve(inputPath);
  }
}

/**
 * Resolves the canonical main worktree root of the repository containing
 * `cwd` (Kander convention: the first `worktree <path>` entry of
 * `git worktree list --porcelain`). Returns `undefined` outside a Git
 * repository.
 *
 * Fails closed on spoofed `.git` files/symlinks: when `rev-parse
 * --show-toplevel` reports a toplevel that is not a registered worktree of
 * the referenced Git metadata (a `.git` file like `gitdir: /victim/.git` or
 * a `.git` symlink), this throws instead of binding to the victim repo.
 */
export function resolveMainWorktreeRoot(cwd: string): string | undefined {
  const rootRes = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return undefined;
  }
  const canonicalToplevel = canonicalizeExistingPath(rootRes.stdout.trim());
  const wtRes = runGit(cwd, ["worktree", "list", "--porcelain"]);
  if (wtRes.ok) {
    const worktrees = wtRes.stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim())
      .filter((raw) => raw.length > 0)
      .map((raw) => canonicalizeExistingPath(raw));
    if (worktrees.length > 0) {
      if (!worktrees.includes(canonicalToplevel)) {
        // Never fall back to worktrees[0] or leak it: the toplevel reported by
        // `rev-parse` is not a registered worktree of the referenced metadata,
        // which is the signature of a spoofed `.git` file or symlink.
        throw new Error(
          `Refusing to resolve Git repository: "${canonicalToplevel}" is not a registered worktree of its referenced Git metadata.`,
        );
      }
      return worktrees[0];
    }
  }
  // Older git edge case: the worktree list itself failed or was empty.
  return canonicalToplevel;
}

export function inspectRepo(cwd: string): RepoInspection {
  const rootRes = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!rootRes.ok || !rootRes.stdout.trim()) {
    return { isGitRepo: false, dirty: false };
  }
  // `repoRoot` is the canonical main worktree root so tasks dispatched from a
  // subdirectory or a linked worktree still share one project identity and one
  // config overlay location. HEAD/branch/dirty keep inspecting `cwd` itself.
  const repoRoot = resolveMainWorktreeRoot(cwd) ?? canonicalizeExistingPath(rootRes.stdout.trim());
  const headRes = runGit(cwd, ["rev-parse", "HEAD"]);
  const branchRes = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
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
    if (ch === undefined) break;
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
  if (taskKind === "feature" || taskKind === "bug" || taskKind === "perf") {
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

const HEX_COMMIT_RE = /^[0-9a-f]{7,40}$/i;

function resolveCommitObject(repoRoot: string, ref: string | undefined): string | undefined {
  if (!ref || !HEX_COMMIT_RE.test(ref.trim())) return undefined;
  const res = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref.trim()}^{commit}`]);
  const sha = res.ok ? res.stdout.trim() : "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
}

function resolveRefCommit(repoRoot: string, refSpec: string): string | undefined {
  const res = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${refSpec}^{commit}`]);
  const sha = res.ok ? res.stdout.trim() : "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
}

/**
 * Resolves the effective comparison base commit for a worktree task so parallel
 * commits merged from `baseBranch` / `targetBranch` into the task branch are
 * not falsely attributed to the task diff. Post-merge lookups never query
 * mutable branch heads (which already contain the merged task commit).
 */
function resolveEffectiveBaseCommit(
  workdir: string,
  task: TaskRecord,
  headCommit: string | undefined,
  targetBranch?: string,
): string | undefined {
  if (targetBranch !== undefined) {
    assertSafeGitRefName(targetBranch, "Target branch", workdir);
  }
  if (task.worktree !== true || !task.baseCommit || !headCommit) {
    return task.baseCommit;
  }
  const baseSha = resolveCommitObject(workdir, task.baseCommit);
  if (!baseSha) {
    return task.baseCommit;
  }

  if (task.mergedAt) {
    const mb = resolveCommitObject(workdir, task.mergeBaseCommit);
    if (
      mb &&
      mb !== headCommit &&
      isAncestorCommit(workdir, baseSha, mb) &&
      isAncestorCommit(workdir, mb, headCommit)
    ) {
      return mb;
    }
    if (task.mergeStrategy !== "squash" && task.mergeStrategy !== "ff-only") {
      const mergeSha = resolveCommitObject(workdir, task.mergeCommit);
      if (mergeSha && resolveRefCommit(workdir, `${mergeSha}^2`)) {
        const parent1 = resolveRefCommit(workdir, `${mergeSha}^1`);
        if (parent1) {
          const mbRes = runGit(workdir, ["merge-base", parent1, headCommit]);
          const legacyMb = mbRes.ok ? mbRes.stdout.trim() : "";
          if (
            /^[0-9a-f]{40}$/i.test(legacyMb) &&
            legacyMb !== headCommit &&
            isAncestorCommit(workdir, baseSha, legacyMb) &&
            isAncestorCommit(workdir, legacyMb, headCommit)
          ) {
            return legacyMb;
          }
        }
      }
    }
    return task.baseCommit;
  }

  const candidateBranch = targetBranch ?? task.baseBranch?.trim();
  if (!candidateBranch || candidateBranch === task.branch) {
    return task.baseCommit;
  }
  if (targetBranch === undefined) {
    try {
      assertSafeGitRefName(candidateBranch, "Base branch", workdir);
    } catch {
      return task.baseCommit;
    }
  }
  const branchSha = resolveRefCommit(workdir, `refs/heads/${candidateBranch}`);
  if (!branchSha) {
    return task.baseCommit;
  }
  const mbRes = runGit(workdir, ["merge-base", branchSha, headCommit]);
  const mb = mbRes.ok ? mbRes.stdout.trim() : "";
  if (/^[0-9a-f]{40}$/i.test(mb) && mb !== baseSha && isAncestorCommit(workdir, baseSha, mb)) {
    return mb;
  }
  return task.baseCommit;
}

function parseNameStatus(stdout: string): Map<string, ChangedFileStat["status"]> {
  const statusMap = new Map<string, ChangedFileStat["status"]>();
  for (const line of stdout.split("\n")) {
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
  return statusMap;
}

function parseNumstatFiles(
  numstatStdout: string,
  statusMap: Map<string, ChangedFileStat["status"]>,
  forbiddenPatterns: string[],
): { files: ChangedFileStat[]; seen: Set<string> } {
  const files: ChangedFileStat[] = [];
  const seen = new Set<string>();
  for (const line of numstatStdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addedRaw = parts[0] ?? "";
    const deletedRaw = parts[1] ?? "";
    const filePath = parts.slice(2).join("\t");
    const binary = addedRaw === "-" || deletedRaw === "-";
    const added = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    const forbidden = matchesFilePattern(filePath, forbiddenPatterns);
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
  return { files, seen };
}

function computeCleanedWorktreeDiff(
  task: TaskRecord,
  fallbackWorkdir: string,
  options: { includePatch?: boolean; maxPatchBytes?: number },
): DiffSummary {
  const repoRoot = task.repoRoot && fs.existsSync(task.repoRoot) ? task.repoRoot : undefined;
  const baseSha = repoRoot ? resolveCommitObject(repoRoot, task.baseCommit) : undefined;

  let reviewedSha: string | undefined;
  if (repoRoot && Array.isArray(task.reviews)) {
    for (let i = task.reviews.length - 1; i >= 0; i -= 1) {
      const candidate = resolveCommitObject(repoRoot, task.reviews[i]?.reviewedCommit);
      if (candidate) {
        reviewedSha = candidate;
        break;
      }
    }
  }
  const mergeSha = repoRoot ? resolveCommitObject(repoRoot, task.mergeCommit) : undefined;

  let fromSha: string | undefined;
  let toSha: string | undefined;
  if (repoRoot && baseSha && reviewedSha) {
    toSha = reviewedSha;
    fromSha = resolveEffectiveBaseCommit(repoRoot, task, reviewedSha) ?? baseSha;
  } else if (repoRoot && mergeSha) {
    toSha = mergeSha;
    if (
      task.mergeStrategy === "squash" ||
      (task.mergeStrategy !== "ff-only" && Boolean(resolveRefCommit(repoRoot, `${mergeSha}^2`)))
    ) {
      fromSha = resolveRefCommit(repoRoot, `${mergeSha}^1`) ?? baseSha;
    } else {
      fromSha = resolveEffectiveBaseCommit(repoRoot, task, mergeSha) ?? baseSha;
    }
  }

  if (!repoRoot || !fromSha || !toSha) {
    return {
      taskId: task.taskId,
      isGitRepo: true,
      workdir: repoRoot ?? fallbackWorkdir,
      baseCommit: task.baseCommit,
      headCommit: toSha ?? mergeSha ?? reviewedSha,
      files: [],
      forbiddenViolations: [],
      reviewWhitelist: evaluateReviewWhitelist([], task.taskKind),
    };
  }

  const numstatRes = runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--numstat",
    "--no-renames",
    fromSha,
    toSha,
  ]);
  const nameStatusRes = runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-status",
    "--no-renames",
    fromSha,
    toSha,
  ]);

  if (!numstatRes.ok) {
    return {
      taskId: task.taskId,
      isGitRepo: true,
      workdir: repoRoot,
      baseCommit: fromSha,
      headCommit: toSha,
      files: [],
      forbiddenViolations: [],
      reviewWhitelist: evaluateReviewWhitelist([], task.taskKind),
    };
  }

  const statusMap: Map<string, ChangedFileStat["status"]> = nameStatusRes.ok
    ? parseNameStatus(nameStatusRes.stdout)
    : new Map<string, ChangedFileStat["status"]>();
  const { files } = parseNumstatFiles(numstatRes.stdout, statusMap, task.forbiddenFiles);
  const forbiddenViolations = files.filter((f) => f.forbidden).map((f) => f.path);
  const reviewWhitelist = evaluateReviewWhitelist(files, task.taskKind);

  let patch: string | undefined;
  let patchTruncated = false;
  if (options.includePatch) {
    const maxBytes = options.maxPatchBytes ?? 64 * 1024;
    const patchRes = runGit(repoRoot, ["diff", fromSha, toSha]);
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
    workdir: repoRoot,
    baseCommit: fromSha,
    headCommit: toSha,
    files,
    forbiddenViolations,
    reviewWhitelist,
    patch,
    patchTruncated,
  };
}

export function computeDiff(
  task: TaskRecord,
  options: { includePatch?: boolean; maxPatchBytes?: number; targetBranch?: string } = {},
): DiffSummary {
  const workdir = task.worktreePath ?? task.cwd;
  if (options.targetBranch !== undefined) {
    const validationCwd = fs.existsSync(workdir)
      ? workdir
      : task.repoRoot && fs.existsSync(task.repoRoot)
        ? task.repoRoot
        : undefined;
    assertSafeGitRefName(options.targetBranch, "Target branch", validationCwd);
  }

  if (!task.isGitRepo || !task.baseCommit) {
    const headCommit =
      task.isGitRepo && fs.existsSync(workdir) ? getHeadCommit(workdir) : undefined;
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

  // Once a worktree has been cleaned up—or when a read-only in-place task
  // ran inside another task's now-removed worktree—fall back to the immutable
  // commit range in repoRoot (or an empty summary) instead of failing with ENOENT.
  // Write-capable tasks and worktree-owning tasks without cleanedUpAt still fail
  // closed with a clear error if their working directory vanished.
  if (!fs.existsSync(workdir)) {
    if (Boolean(task.cleanedUpAt) || (!task.worktree && task.toolProfile === "read_only")) {
      return computeCleanedWorktreeDiff(task, workdir, options);
    }
    throw new Error(
      `Task working directory no longer exists for task "${task.taskId}": ${workdir}`,
    );
  }

  const headCommit = getHeadCommit(workdir);
  const effectiveBase =
    resolveEffectiveBaseCommit(workdir, task, headCommit, options.targetBranch) ?? task.baseCommit;

  // `core.quotePath=false` keeps non-ASCII paths literal so pattern checks see
  // the real file name; `--no-renames` prevents a rename from hiding the new
  // path behind a single "renamed" entry.
  const numstatRes = runGit(workdir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--numstat",
    "--no-renames",
    effectiveBase,
  ]);
  const nameStatusRes = runGit(workdir, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--name-status",
    "--no-renames",
    effectiveBase,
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
      `Failed to compute git diff --numstat for task "${task.taskId}" (base ${effectiveBase}): ${numstatRes.stderr || numstatRes.stdout}`,
    );
  }
  if (!untrackedRes.ok) {
    throw new Error(
      `Failed to list untracked files for task "${task.taskId}" in ${workdir}: ${untrackedRes.stderr || untrackedRes.stdout}`,
    );
  }

  const statusMap: Map<string, ChangedFileStat["status"]> = nameStatusRes.ok
    ? parseNameStatus(nameStatusRes.stdout)
    : new Map<string, ChangedFileStat["status"]>();
  const { files, seen } = parseNumstatFiles(numstatRes.stdout, statusMap, task.forbiddenFiles);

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
    const patchRes = runGit(workdir, ["diff", effectiveBase]);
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
    baseCommit: effectiveBase,
    headCommit,
    files,
    forbiddenViolations,
    reviewWhitelist,
    patch,
    patchTruncated,
  };
}

/**
 * Inspects a task's Git worktree for the pre-review commit gate, the merge
 * gate, and the console. Always returns a complete `TaskGitState`; when the
 * worktree no longer exists it falls back to persisted lifecycle metadata.
 */
export function inspectTaskGitState(task: TaskRecord): TaskGitState {
  const persisted = {
    mergedAt: task.mergedAt,
    mergeCommit: task.mergeCommit,
    mergeStrategy: task.mergeStrategy,
    mergedIntoBranch: task.mergedIntoBranch,
    pushedAt: task.pushedAt,
    pushedRemote: task.pushedRemote,
    pushedBranch: task.pushedBranch,
    prUrl: task.prUrl,
  };
  const merged = Boolean(task.mergedAt);

  if (!task.isGitRepo) {
    return {
      isGitRepo: false,
      worktree: Boolean(task.worktree),
      branch: task.branch,
      baseBranch: task.baseBranch,
      baseCommit: task.baseCommit,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      aheadCount: 0,
      readyForReview: false,
      merged,
      ...persisted,
    };
  }

  const workdir = task.worktreePath ?? task.cwd;
  if (!fs.existsSync(workdir)) {
    return {
      isGitRepo: true,
      worktree: Boolean(task.worktree),
      branch: task.branch,
      baseBranch: task.baseBranch,
      baseCommit: task.baseCommit,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      aheadCount: 0,
      readyForReview: false,
      merged,
      ...persisted,
    };
  }

  const headCommit = getHeadCommit(workdir);
  const statusRes = runGit(workdir, ["-c", "core.quotePath=false", "status", "--porcelain=v1"]);
  if (!statusRes.ok) {
    throw new Error(
      `Failed to inspect git status for task "${task.taskId}" in ${workdir}: ${statusRes.stderr || statusRes.stdout}`,
    );
  }

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  for (const line of statusRes.stdout.split("\n")) {
    if (line.length < 2) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") {
      untrackedCount += 1;
      continue;
    }
    if (x !== " ") stagedCount += 1;
    if (y !== " ") unstagedCount += 1;
  }
  const dirty = stagedCount + unstagedCount + untrackedCount > 0;

  let aheadCount = 0;
  const effectiveBase = resolveEffectiveBaseCommit(workdir, task, headCommit) ?? task.baseCommit;
  if (effectiveBase) {
    const aheadRes = runGit(workdir, ["rev-list", "--count", `${effectiveBase}..HEAD`]);
    if (aheadRes.ok) {
      aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
    }
  }

  return {
    isGitRepo: true,
    worktree: Boolean(task.worktree),
    branch: task.branch,
    baseBranch: task.baseBranch,
    baseCommit: task.baseCommit,
    headCommit,
    dirty,
    stagedCount,
    unstagedCount,
    untrackedCount,
    aheadCount,
    readyForReview: !dirty && (task.worktree ? aheadCount > 0 : true),
    merged,
    ...persisted,
  };
}

/** True when `ancestor` is an ancestor of (or equal to) `descendant`. */
export function isAncestorCommit(cwd: string, ancestor: string, descendant: string): boolean {
  const res = runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return res.ok;
}

/** Stages and commits worktree changes, returning the new HEAD sha + summary. */
export function commitWorktreeChanges(
  workdir: string,
  message: string,
  paths?: string[],
): { commitSha: string; summary: string } {
  assertSafeCommitMessage(message, "Commit message");
  if (paths !== undefined) {
    for (const p of paths) assertSafeRelativePath(p, workdir);
  }

  if (paths && paths.length > 0) {
    const addRes = runGit(workdir, ["add", "--", ...paths]);
    if (!addRes.ok) {
      throw new Error(`Failed to stage paths: ${addRes.stderr || addRes.stdout}`);
    }
  } else {
    const addRes = runGit(workdir, ["add", "-A"]);
    if (!addRes.ok) {
      throw new Error(`Failed to stage changes: ${addRes.stderr || addRes.stdout}`);
    }
  }

  const cachedRes = runGit(workdir, ["diff", "--cached", "--quiet"]);
  if (cachedRes.ok) {
    throw new Error("No changes to commit in worktree.");
  }

  const commitRes = runGit(workdir, ["commit", "-m", message]);
  if (!commitRes.ok) {
    throw new Error(`Failed to commit worktree changes: ${commitRes.stderr || commitRes.stdout}`);
  }

  const commitSha = getHeadCommit(workdir);
  if (!commitSha) {
    throw new Error("Commit succeeded but HEAD could not be resolved.");
  }
  return { commitSha, summary: message.split("\n")[0] ?? message };
}

export interface MergeWorktreeOptions {
  targetBranch?: string;
  strategy?: MergeStrategy;
  commitMessage?: string;
}

/**
 * Merges a worktree branch into a target branch in the main repository,
 * aborting/resetting on any conflict so `repoRoot` is never left half-merged.
 */
export function mergeWorktreeBranch(
  repoRoot: string,
  branch: string,
  options: MergeWorktreeOptions = {},
): { mergeCommit: string; targetBranch: string; strategy: MergeStrategy } {
  assertSafeGitRefName(branch, "Source branch", repoRoot);
  const strategy = options.strategy ?? "merge";

  const currentBranchRes = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout.trim() : "";
  if (!currentBranch || currentBranch === "HEAD") {
    throw new Error(`Cannot merge: repository at ${repoRoot} is on a detached HEAD.`);
  }

  const targetBranch = options.targetBranch ?? currentBranch;
  assertSafeGitRefName(targetBranch, "Target branch", repoRoot);

  const statusRes = runGit(repoRoot, ["status", "--porcelain"]);
  if (!statusRes.ok) {
    throw new Error(`Failed to check repository status: ${statusRes.stderr || statusRes.stdout}`);
  }
  if (statusRes.stdout.trim().length > 0) {
    throw new Error(
      `Cannot merge: repository working tree at ${repoRoot} has uncommitted changes.`,
    );
  }

  if (currentBranch !== targetBranch) {
    throw new Error(
      `Cannot merge: repository is on branch "${currentBranch}" but targetBranch is "${targetBranch}". Switch branches manually before merging.`,
    );
  }

  let commitMessage = options.commitMessage?.trim();
  if (strategy !== "ff-only") {
    if (!commitMessage) commitMessage = `Merge ${branch}`;
    assertSafeCommitMessage(commitMessage, "Merge commit message");
  }

  const failMerge = (detail: string): never => {
    // Always leave the main repository clean, never half-merged.
    if (strategy === "squash") {
      runGit(repoRoot, ["reset", "--merge"]);
    } else {
      runGit(repoRoot, ["merge", "--abort"]);
    }
    throw new Error(`Merge failed: ${detail}`);
  };

  if (strategy === "ff-only") {
    const res = runGit(repoRoot, ["merge", "--ff-only", branch]);
    if (!res.ok) failMerge(res.stderr || res.stdout);
  } else if (strategy === "merge") {
    const res = runGit(repoRoot, ["merge", "--no-ff", "-m", commitMessage as string, branch]);
    if (!res.ok) failMerge(res.stderr || res.stdout);
  } else {
    const squashRes = runGit(repoRoot, ["merge", "--squash", branch]);
    if (!squashRes.ok) failMerge(squashRes.stderr || squashRes.stdout);
    const commitRes = runGit(repoRoot, ["commit", "-m", commitMessage as string]);
    if (!commitRes.ok) failMerge(commitRes.stderr || commitRes.stdout);
  }

  const mergeCommit = getHeadCommit(repoRoot);
  if (!mergeCommit) {
    throw new Error("Merge succeeded but HEAD could not be resolved.");
  }
  return { mergeCommit, targetBranch, strategy };
}

/** Pushes a branch. Never passes `--force` / `-f`. */
export function pushBranch(
  repoRoot: string,
  remote: string,
  branch: string,
  setUpstream = false,
): void {
  assertSafeRemoteName(remote);
  assertSafeGitRefName(branch, "Branch", repoRoot);
  const args = ["push"];
  if (setUpstream) args.push("-u");
  // Fully-qualified refspec: Git can never reinterpret the ref as a force push,
  // a tag, or a deletion (`:branch`).
  args.push(remote, `refs/heads/${branch}`);
  const res = runGit(repoRoot, args);
  if (!res.ok) {
    throw new Error(`git push failed: ${res.stderr || res.stdout}`);
  }
}

/** Opens a GitHub PR via the `gh` CLI, returning the trimmed PR URL. */
export function createGitHubPr(
  repoRoot: string,
  opts: { base: string; head: string; title: string; body: string; draft?: boolean },
): string {
  assertSafeGitRefName(opts.base, "PR base branch", repoRoot);
  assertSafeGitRefName(opts.head, "PR head branch", repoRoot);

  const title = opts.title.trim();
  if (!title) throw new Error("PR title must be a non-empty string.");
  if (title.length > 4000) throw new Error("PR title exceeds 4000 characters.");
  if (title.includes("\0")) throw new Error("PR title must not contain NUL bytes.");
  const body = opts.body.trim();
  if (!body) throw new Error("PR body must be a non-empty string.");
  if (body.includes("\0")) throw new Error("PR body must not contain NUL bytes.");

  const args = [
    "pr",
    "create",
    "--base",
    opts.base,
    "--head",
    opts.head,
    "--title",
    title,
    "--body",
    body,
  ];
  if (opts.draft) args.push("--draft");

  let stdout: string;
  try {
    stdout = execFileSync("gh", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { code?: string; stderr?: Buffer | string; message?: string };
    if (e.code === "ENOENT") {
      throw new Error(
        "GitHub CLI (`gh`) is required to create a pull request but was not found on PATH.",
        { cause: err },
      );
    }
    const detail =
      typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? e.message ?? "";
    throw new Error(`gh pr create failed: ${detail}`, { cause: err });
  }

  // Treat gh output as untrusted: it must be exactly one line and a well-formed
  // http(s) URL, otherwise the console would render an attacker-controlled link.
  const url = stdout.trim();
  if (!url) {
    throw new Error("gh pr create produced no output.");
  }
  if (/[\r\n]/.test(stdout.trim())) {
    throw new Error("gh pr create returned more than one line; refusing an unexpected PR URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`gh pr create returned an invalid PR URL: ${url.slice(0, 200)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `gh pr create returned a non-HTTP(S) PR URL (protocol "${parsed.protocol}"): ${url.slice(0, 200)}`,
    );
  }
  return url;
}

export function cleanupWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string | undefined,
  options: { deleteBranch?: boolean; force?: boolean; forceDeleteBranch?: boolean } = {},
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
    // `forceDeleteBranch` is used only internally after a verified squash merge
    // so the squashed branch can be removed cleanly without forcing worktree
    // deletion of dirty files.
    const branchArgs = ["branch", options.force || options.forceDeleteBranch ? "-D" : "-d", branch];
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
