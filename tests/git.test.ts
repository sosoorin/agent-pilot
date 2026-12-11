import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  assertSafeCommitMessage,
  assertSafeGitRefName,
  assertSafeRelativePath,
  assertSafeRemoteName,
  assertWorktreeOnTaskBranch,
  canonicalizeExistingPath,
  cleanupWorktree,
  commitWorktreeChanges,
  computeDiff,
  createGitHubPr,
  createWorktree,
  evaluateReviewWhitelist,
  findOverlappingActiveTasks,
  getCheckedOutBranch,
  inspectRepo,
  inspectTaskGitState,
  isAncestorCommit,
  mergeWorktreeBranch,
  pushBranch,
  resolveMainWorktreeRoot,
} from "../src/git.js";
import { deriveProjectId } from "../src/project.js";
import type { ChangedFileStat, TaskRecord } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeRepo(root: string, name: string): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  return repo;
}

test("git helpers create worktree, compute diff + forbidden/whitelist checks, and clean up safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-"));
  const wtRoot = path.join(root, "_worktrees");
  const repo = path.join(root, "repo");

  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");

    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"demo"}\n', "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    const info = inspectRepo(repo);
    assert.equal(info.isGitRepo, true);
    assert.ok(info.headCommit);

    const taskId = "20261207-wt-test-0001";
    const wt = createWorktree(info.repoRoot!, info.headCommit!, taskId, wtRoot);
    assert.equal(fs.existsSync(wt.worktreePath), true);
    assert.equal(wt.branch, `agent-pilot/${taskId}`);
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");

    // Edit an allowed file, an untracked file, and a forbidden file in worktree
    fs.writeFileSync(
      path.join(wt.worktreePath, "index.ts"),
      Array.from({ length: 15 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(path.join(wt.worktreePath, "helper.ts"), "export const h = 1;\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "package.json"), '{"name":"tampered"}\n', "utf8");

    const task: TaskRecord = {
      taskId,
      title: "WT test",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: repo,
      projectId: deriveProjectId(info.repoRoot!),
      projectName: "repo",
      projectRoot: info.repoRoot!,
      worktree: true,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      repoRoot: info.repoRoot,
      isGitRepo: true,
      baseCommit: info.headCommit,
      engine: "pi",
      model: "example-provider/example-model",
      toolProfile: "code",
      tools: "read,write,edit,bash",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: path.join(root, "sessions"),
      taskKind: "chore",
      allowedFiles: ["index.ts", "helper.ts"],
      forbiddenFiles: ["package.json"],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [],
    };

    const diff = computeDiff(task, { includePatch: true });
    assert.deepEqual(diff.forbiddenViolations, ["package.json"]);
    assert.equal(diff.reviewWhitelist.required, true);
    assert.equal(diff.reviewWhitelist.codeFiles, 3);
    assert.ok((diff.patch ?? "").includes("export const v0"));
    // Touch of package.json also suggests the Stage 2 Security review.
    assert.equal(diff.reviewWhitelist.securitySuggested, true);
    assert.deepEqual(diff.reviewWhitelist.securityReasons, [
      "touches sensitive path: package/dependency manifest (package.json)",
    ]);

    // Overlap detection
    const warnings = findOverlappingActiveTasks(
      [{ ...task, status: "running" }],
      info.repoRoot,
      repo,
      ["index.ts"],
      true,
    );
    assert.equal(warnings.length, 1);

    // Dirty worktree refuses cleanup without force
    assert.throws(
      () => cleanupWorktree(info.repoRoot!, wt.worktreePath, wt.branch, { deleteBranch: true }),
      /uncommitted changes/i,
    );

    // Forced cleanup succeeds
    const cleaned = cleanupWorktree(info.repoRoot!, wt.worktreePath, wt.branch, {
      deleteBranch: true,
      force: true,
    });
    assert.equal(cleaned.removedWorktree, true);
    assert.equal(cleaned.deletedBranch, true);
    assert.equal(fs.existsSync(wt.worktreePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fileStat(filePath: string, added = 1, deleted = 0): ChangedFileStat {
  return {
    path: filePath,
    added,
    deleted,
    binary: false,
    status: "modified",
    forbidden: false,
  };
}

test("evaluateReviewWhitelist suggests Security only for security-sensitive surfaces", () => {
  const clean = evaluateReviewWhitelist([fileStat("src/util.ts", 1, 0)], "chore");
  assert.equal(clean.required, false);
  assert.equal(clean.securitySuggested, false);
  assert.deepEqual(clean.securityReasons, []);
  assert.deepEqual(clean.reasons, []);

  const auth = evaluateReviewWhitelist([fileStat("src/auth.ts", 2, 1)], "chore");
  assert.equal(auth.securitySuggested, true);
  assert.deepEqual(auth.securityReasons, [
    "touches sensitive path: security/auth/credentials (src/auth.ts)",
  ]);

  const manifest = evaluateReviewWhitelist([fileStat("pnpm-lock.yaml", 4, 2)], "chore");
  assert.equal(manifest.securitySuggested, true);
  assert.match(manifest.securityReasons[0] ?? "", /package\/dependency manifest/);

  const ci = evaluateReviewWhitelist([fileStat(".github/workflows/ci.yml", 3, 0)], "chore");
  assert.equal(ci.securitySuggested, true);
  assert.match(ci.securityReasons[0] ?? "", /build\/CI\/config/);

  // Schema/migration changes are sensitive for PMQA but not a Security surface.
  const migration = evaluateReviewWhitelist([fileStat("db/schema.sql", 5, 0)], "chore");
  assert.equal(migration.required, true);
  assert.equal(migration.securitySuggested, false);
  assert.deepEqual(migration.securityReasons, []);
  assert.match(migration.reasons.join(";"), /schema\/migration/);

  // Docs-only diffs stay out of both review triggers.
  const docs = evaluateReviewWhitelist([fileStat("README.md", 40, 0)], "chore");
  assert.equal(docs.required, false);
  assert.equal(docs.securitySuggested, false);
});

test("evaluateReviewWhitelist requires review for feature, bug, and perf taskKinds", () => {
  for (const kind of ["feature", "bug", "perf"] as const) {
    const result = evaluateReviewWhitelist([fileStat("src/util.ts", 1, 0)], kind);
    assert.equal(result.required, true, `${kind} must require review`);
    assert.ok(result.reasons.includes(`taskKind is ${kind}`));
    assert.equal(result.securitySuggested, false);
  }

  for (const kind of ["refactor", "chore", "research"] as const) {
    const result = evaluateReviewWhitelist([fileStat("src/util.ts", 1, 0)], kind);
    assert.equal(result.required, false, `1-line ${kind} on clean file must not trigger by taskKind`);
    assert.deepEqual(result.reasons, []);
  }
});

test("evaluateReviewWhitelist covers credential surfaces, .env files, and Pilot overlays", () => {
  const cases: Array<[string, RegExp]> = [
    ["src/auth/session.ts", /security\/auth\/credentials \(src\/auth\/session\.ts\)/],
    ["auth/handler.go", /security\/auth\/credentials \(auth\/handler\.go\)/],
    ["src/user-auth.ts", /security\/auth\/credentials \(src\/user-auth\.ts\)/],
    ["src/my_security_conf.json", /security\/auth\/credentials \(src\/my_security_conf\.json\)/],
    [".env", /security\/auth\/credentials \(\.env\)/],
    [".env.production", /security\/auth\/credentials \(\.env\.production\)/],
    ["config/.env.local", /security\/auth\/credentials \(config\/\.env\.local\)/],
    ["crypto/keyring.py", /security\/auth\/credentials \(crypto\/keyring\.py\)/],
    ["token_store.ts", /security\/auth\/credentials \(token_store\.ts\)/],
    [".agent-pilot.json", /build\/CI\/config \(\.agent-pilot\.json\)/],
    [".pi-pilot.json", /build\/CI\/config \(\.pi-pilot\.json\)/],
    ["nested/dir/.agent-pilot.json", /build\/CI\/config \(nested\/dir\/\.agent-pilot\.json\)/],
  ];

  for (const [filePath, pattern] of cases) {
    const result = evaluateReviewWhitelist([fileStat(filePath)], "chore");
    assert.equal(result.securitySuggested, true, `${filePath} must suggest Security`);
    assert.match(result.securityReasons.join("\n"), pattern);
  }

  // Ordinary source and docs stay clean.
  for (const cleanPath of ["src/util.ts", "src/README.md", "docs/guide.md"]) {
    const result = evaluateReviewWhitelist([fileStat(cleanPath)], "chore");
    assert.equal(result.securitySuggested, false, cleanPath);
  }
});

test("computeDiff fails closed when the diff cannot be inspected", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-failclosed-"));
  const repo = path.join(root, "repo");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    const task: TaskRecord = {
      taskId: "20260101-failclosed-0001",
      title: "Fail closed",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: repo,
      projectId: deriveProjectId(repo),
      projectName: "repo",
      projectRoot: repo,
      worktree: false,
      repoRoot: repo,
      isGitRepo: true,
      baseCommit: "0000000000000000000000000000000000000001",
      engine: "pi",
      model: "example-provider/example-model",
      toolProfile: "code",
      tools: "read,write,edit,bash",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: path.join(root, "sessions"),
      taskKind: "chore",
      allowedFiles: [],
      forbiddenFiles: [],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [],
    };

    // An unresolvable baseline must throw instead of returning an empty diff.
    assert.throws(() => computeDiff(task), /Failed to compute git diff --numstat/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeDiff disables renames and reads untracked files safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-rename-"));
  const repo = path.join(root, "repo");
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "outside"), { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "src", "util.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "outside", "payload.ts"), "export const p = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "keep.ts"), "export const k = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    const baseCommit = git(repo, "rev-parse", "HEAD");

    // Rename an innocuous file to a credential surface.
    git(repo, "mv", "src/util.ts", "src/auth.ts");
    // Untracked symlink must not be followed; regular untracked file is counted.
    fs.symlinkSync(path.join(repo, "outside", "payload.ts"), path.join(repo, "linked.ts"));
    fs.writeFileSync(path.join(repo, "extra.ts"), "export const b = 2;\n", "utf8");

    const task: TaskRecord = {
      taskId: "20260101-rename-0001",
      title: "Rename",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: repo,
      projectId: deriveProjectId(repo),
      projectName: "repo",
      projectRoot: repo,
      worktree: false,
      repoRoot: repo,
      isGitRepo: true,
      baseCommit,
      engine: "pi",
      model: "example-provider/example-model",
      toolProfile: "code",
      tools: "read,write,edit,bash",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: path.join(root, "sessions"),
      taskKind: "chore",
      allowedFiles: [],
      forbiddenFiles: [],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [],
    };

    const diff = computeDiff(task);
    const paths = diff.files.map((file) => file.path);
    assert.ok(paths.includes("src/auth.ts"), `rename target missing: ${paths.join(", ")}`);
    assert.equal(diff.reviewWhitelist.securitySuggested, true);
    assert.match(
      diff.reviewWhitelist.securityReasons.join("\n"),
      /security\/auth\/credentials \(src\/auth\.ts\)/,
    );

    // The symlink is skipped (no line count), the regular untracked file is counted.
    const linked = diff.files.find((file) => file.path === "linked.ts");
    const extra = diff.files.find((file) => file.path === "extra.ts");
    // Symlinked files are listed but never followed/counted.
    assert.equal(linked?.added, 0);
    assert.ok((extra?.added ?? 0) >= 1, "regular untracked file must be counted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("assertSafeGitRefName rejects unsafe branch names", () => {
  assert.doesNotThrow(() => assertSafeGitRefName("main", "ref"));
  assert.doesNotThrow(() => assertSafeGitRefName("agent-pilot/20261207-task", "ref"));
  for (const bad of ["", "-branch", "+main", "+refs/heads/main", "a b", "a..b", "a@{b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b"]) {
    assert.throws(() => assertSafeGitRefName(bad, "ref"));
  }
  // A leading "+" must be rejected explicitly: `git push` reads it as force.
  assert.throws(() => assertSafeGitRefName("+main", "ref"), /must not start with/);
  // git check-ref-format additionally rejects names ending in .lock
  assert.throws(() => assertSafeGitRefName("foo.lock", "ref"));
});

test("assertSafeRemoteName rejects unsafe remote names", () => {
  assert.doesNotThrow(() => assertSafeRemoteName("origin"));
  assert.doesNotThrow(() => assertSafeRemoteName("my-remote_1.2"));
  for (const bad of ["", "-origin", "or igin", "origin/", "a/b", "a@b", "x".repeat(65)]) {
    assert.throws(() => assertSafeRemoteName(bad));
  }
});

test("assertSafeCommitMessage validates commit messages", () => {
  assert.doesNotThrow(() => assertSafeCommitMessage("feat: add thing", "msg"));
  for (const bad of ["", "   ", "x".repeat(4001), "a\0b"]) {
    assert.throws(() => assertSafeCommitMessage(bad, "msg"));
  }
});

test("assertSafeRelativePath rejects unsafe paths", () => {
  const wd = "/tmp/agent-pilot-wd";
  assert.doesNotThrow(() => assertSafeRelativePath("src/a.ts", wd));
  assert.doesNotThrow(() => assertSafeRelativePath("a/b/../c.ts", wd));
  for (const bad of ["", "-file", "/abs/path", "../escape", "a/../../escape"]) {
    assert.throws(() => assertSafeRelativePath(bad, wd));
  }
});

function makeLifecycleTask(overrides: Partial<TaskRecord>): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "20261207-wt-lifecycle-0001",
    title: "Lifecycle test",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    cwd: "/tmp/repo",
    projectId: "repo-000000000000",
    projectName: "repo",
    projectRoot: "/tmp/repo",
    worktree: true,
    worktreePath: "/tmp/worktree",
    branch: "agent-pilot/20261207-wt-lifecycle-0001",
    repoRoot: "/tmp/repo",
    isGitRepo: true,
    engine: "pi",
    model: "example-provider/example-model",
    toolProfile: "code",
    tools: "read,write,edit,bash",
    isolateContext: true,
    keepProjectContext: false,
    sessionDir: "/tmp/sessions",
    taskKind: "feature",
    allowedFiles: [],
    forbiddenFiles: [],
    overlapWarnings: [],
    maxPmqaRounds: 3,
    maxSecurityRounds: 3,
    runs: [],
    reviews: [],
    ...overrides,
  };
}

test("commitWorktreeChanges, inspectTaskGitState, isAncestorCommit, and mergeWorktreeBranch lifecycle", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-lifecycle-"));
  const repo = path.join(root, "repo");
  const wtRoot = path.join(root, "_worktrees");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const taskId = "20261207-wt-lifecycle-0001";
    const wt = createWorktree(repo, baseCommit, taskId, wtRoot);
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");

    const task = makeLifecycleTask({
      cwd: repo,
      repoRoot: repo,
      baseCommit,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
    });

    const dirtyState = inspectTaskGitState(task);
    assert.equal(dirtyState.isGitRepo, true);
    assert.equal(dirtyState.dirty, true);
    assert.equal(dirtyState.stagedCount, 0);
    assert.equal(dirtyState.unstagedCount, 1);
    assert.equal(dirtyState.untrackedCount, 0);
    assert.equal(dirtyState.readyForReview, false);

    const { commitSha, summary } = commitWorktreeChanges(wt.worktreePath, "feat: bump value");
    assert.ok(commitSha);
    assert.equal(summary, "feat: bump value");

    const cleanState = inspectTaskGitState(task);
    assert.equal(cleanState.dirty, false);
    assert.equal(cleanState.aheadCount, 1);
    assert.equal(cleanState.readyForReview, true);
    assert.equal(cleanState.headCommit, commitSha);
    assert.equal(isAncestorCommit(wt.worktreePath, baseCommit, commitSha), true);
    assert.equal(isAncestorCommit(wt.worktreePath, commitSha, baseCommit), false);

    const merged = mergeWorktreeBranch(repo, wt.branch, { strategy: "ff-only" });
    assert.equal(merged.targetBranch, "main");
    assert.equal(merged.strategy, "ff-only");
    assert.ok(merged.mergeCommit);

    const cleaned = cleanupWorktree(repo, wt.worktreePath, wt.branch, { deleteBranch: true });
    assert.equal(cleaned.removedWorktree, true);
    assert.equal(cleaned.deletedBranch, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeWorktreeBranch squash merges and cleanup forceDeleteBranch removes the squashed branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-squash-"));
  const repo = path.join(root, "repo");
  const wtRoot = path.join(root, "_worktrees");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const taskId = "20261207-wt-squash-0001";
    const wt = createWorktree(repo, baseCommit, taskId, wtRoot);
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    commitWorktreeChanges(wt.worktreePath, "feat: change value");

    const merged = mergeWorktreeBranch(repo, wt.branch, {
      strategy: "squash",
      commitMessage: "feat: squash change",
    });
    assert.equal(merged.strategy, "squash");
    assert.ok(merged.mergeCommit);
    assert.equal(git(repo, "log", "-1", "--pretty=%s"), "feat: squash change");

    // The squashed branch is not a merge ancestor; forceDeleteBranch removes it.
    const cleaned = cleanupWorktree(repo, wt.worktreePath, wt.branch, {
      deleteBranch: true,
      forceDeleteBranch: true,
    });
    assert.equal(cleaned.removedWorktree, true);
    assert.equal(cleaned.deletedBranch, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeWorktreeBranch aborts on conflict and leaves the repo clean", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-conflict-"));
  const repo = path.join(root, "repo");
  const wtRoot = path.join(root, "_worktrees");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "f.txt"), "base\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const taskId = "20261207-wt-conflict-0001";
    const wt = createWorktree(repo, baseCommit, taskId, wtRoot);

    // Divergent changes on main and on the branch.
    fs.writeFileSync(path.join(repo, "f.txt"), "main-change\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "main change");

    fs.writeFileSync(path.join(wt.worktreePath, "f.txt"), "branch-change\n", "utf8");
    commitWorktreeChanges(wt.worktreePath, "branch change");

    assert.throws(() => mergeWorktreeBranch(repo, wt.branch, { strategy: "merge" }), /Merge failed/i);

    // The merge was aborted: main stays on its own commit with a clean tree.
    assert.equal(git(repo, "log", "-1", "--pretty=%s"), "main change");
    assert.equal(git(repo, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pushBranch pushes to a local bare remote without force", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-push-"));
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    fs.mkdirSync(remote, { recursive: true });
    git(remote, "init", "--bare");
    git(repo, "remote", "add", "origin", remote);

    pushBranch(repo, "origin", "main", true);
    assert.ok(git(remote, "rev-parse", "refs/heads/main"));
    assert.throws(() => pushBranch(repo, "bad remote", "main"), /remote name/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createGitHubPr validates inputs and invokes gh with argv arrays", () => {
  assert.throws(() => createGitHubPr("/tmp", { base: "", head: "main", title: "t", body: "b" }), /non-empty/i);
  assert.throws(() => createGitHubPr("/tmp", { base: "main", head: "main", title: "", body: "b" }), /title/i);
  assert.throws(() => createGitHubPr("/tmp", { base: "main", head: "main", title: "t", body: "" }), /body/i);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gh-"));
  const prevPath = process.env.PATH;
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const argvFile = path.join(root, "gh-args.txt");
    const ghScript = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("https://github.com/org/repo/pull/42\\n");
`;
    const ghPath = path.join(fakeBin, "gh");
    fs.writeFileSync(ghPath, ghScript, "utf8");
    fs.chmodSync(ghPath, 0o755);
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;

    const url = createGitHubPr(root, {
      base: "main",
      head: "agent-pilot/task",
      title: "feat: thing",
      body: "Summary body",
      draft: true,
    });
    assert.equal(url, "https://github.com/org/repo/pull/42");
    const args = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
    assert.deepEqual(args, [
      "pr", "create", "--base", "main", "--head", "agent-pilot/task",
      "--title", "feat: thing", "--body", "Summary body", "--draft",
    ]);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createGitHubPr rejects multi-line and non-http(s) gh output", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gh-bad-"));
  const prevPath = process.env.PATH;
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const ghPath = path.join(fakeBin, "gh");
    const writeGh = (payload: string): void => {
      fs.writeFileSync(
        ghPath,
        `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(payload)});\n`,
        "utf8",
      );
      fs.chmodSync(ghPath, 0o755);
    };
    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
    const opts = { base: "main", head: "agent-pilot/t", title: "t", body: "b" };

    writeGh("https://github.com/org/repo/pull/1\nhttps://evil.example/steal\n");
    assert.throws(() => createGitHubPr(root, opts), /more than one line/i);

    writeGh("javascript:alert(1)\n");
    assert.throws(() => createGitHubPr(root, opts), /non-HTTP\(S\) PR URL|invalid PR URL/i);

    writeGh("not a url\n");
    assert.throws(() => createGitHubPr(root, opts), /invalid PR URL/i);

    writeGh("file:///etc/passwd\n");
    assert.throws(() => createGitHubPr(root, opts), /non-HTTP\(S\) PR URL/i);

    writeGh("\n");
    assert.throws(() => createGitHubPr(root, opts), /produced no output/i);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("assertWorktreeOnTaskBranch fails closed on detached HEAD or a switched branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-branchguard-"));
  const repo = path.join(root, "repo");
  const wtRoot = path.join(root, "_worktrees");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const taskId = "20261207-wt-branchguard-0001";
    const wt = createWorktree(repo, baseCommit, taskId, wtRoot);

    assert.doesNotThrow(() => assertWorktreeOnTaskBranch(wt.worktreePath, wt.branch));
    assert.equal(getCheckedOutBranch(wt.worktreePath), wt.branch);

    // Detached HEAD must be rejected.
    git(wt.worktreePath, "checkout", "--detach");
    assert.equal(getCheckedOutBranch(wt.worktreePath), "HEAD");
    assert.throws(() => assertWorktreeOnTaskBranch(wt.worktreePath, wt.branch), /detached HEAD/i);

    // A different checked-out branch must be rejected.
    git(wt.worktreePath, "checkout", "-b", "some-other-branch");
    assert.throws(
      () => assertWorktreeOnTaskBranch(wt.worktreePath, wt.branch),
      /is on branch "some-other-branch" but the task branch is/,
    );

    // Restoring the task branch makes the guard pass again.
    git(wt.worktreePath, "checkout", wt.branch);
    assert.doesNotThrow(() => assertWorktreeOnTaskBranch(wt.worktreePath, wt.branch));

    // Missing expected branch is rejected rather than silently allowed.
    assert.throws(() => assertWorktreeOnTaskBranch(wt.worktreePath, undefined), /no expected branch/i);
    assert.throws(() => assertWorktreeOnTaskBranch(wt.worktreePath, ""), /no expected branch/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeDiff falls back cleanly to repoRoot history after worktree cleanup and fails closed when uncleaned", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-cleaned-diff-"));
  const repo = path.join(root, "repo");
  const wtRoot = path.join(root, "_worktrees");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    const taskId = "20261208-cleaned-diff-0001";
    const wt = createWorktree(repo, baseCommit, taskId, wtRoot);
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\nexport const b = 3;\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "extra.ts"), "export const x = true;\n", "utf8");
    const { commitSha } = commitWorktreeChanges(wt.worktreePath, "feat: add extra");
    const merged = mergeWorktreeBranch(repo, wt.branch, { strategy: "merge", commitMessage: "merge task" });
    cleanupWorktree(repo, wt.worktreePath, wt.branch, { deleteBranch: true });
    assert.equal(fs.existsSync(wt.worktreePath), false);

    const baseTask: TaskRecord = {
      taskId,
      title: "Cleaned diff test",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: repo,
      projectId: deriveProjectId(repo),
      projectName: "repo",
      projectRoot: repo,
      worktree: true,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseBranch: "main",
      repoRoot: repo,
      isGitRepo: true,
      baseCommit,
      engine: "pi",
      model: "example-provider/example-model",
      toolProfile: "code",
      tools: "read,write,edit,bash",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: path.join(root, "sessions"),
      taskKind: "feature",
      allowedFiles: [],
      forbiddenFiles: [],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [
        {
          round: 1,
          role: "PMQA",
          verdict: "PASS",
          reviewedCommit: commitSha,
          recordedAt: new Date().toISOString(),
          summary: "ok",
          findings: [],
          nonBlocking: [],
        },
      ],
    };

    // Without cleanedUpAt, a missing worktreePath must still fail closed with a clear error (not ENOENT).
    assert.throws(() => computeDiff(baseTask), /working directory no longer exists/i);

    // With cleanedUpAt set, computeDiff resolves baseCommit..reviewedCommit inside repoRoot.
    const cleanedTask: TaskRecord = {
      ...baseTask,
      cleanedUpAt: new Date().toISOString(),
      mergedAt: new Date().toISOString(),
      mergeCommit: merged.mergeCommit,
      mergeStrategy: "merge",
      mergedIntoBranch: "main",
    };
    const historicalDiff = computeDiff(cleanedTask, { includePatch: true });
    assert.equal(historicalDiff.workdir, repo);
    assert.equal(historicalDiff.headCommit, commitSha);
    assert.deepEqual(
      historicalDiff.files.map((f) => f.path).sort(),
      ["extra.ts", "index.ts"],
    );
    assert.ok((historicalDiff.patch ?? "").includes("export const x = true;"));

    // A cleaned-up abandoned task with no mergeCommit/reviewedCommit returns an empty summary cleanly.
    const abandonedDiff = computeDiff({
      ...baseTask,
      cleanedUpAt: new Date().toISOString(),
      reviews: [],
    });
    assert.equal(abandonedDiff.isGitRepo, true);
    assert.deepEqual(abandonedDiff.files, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeDiff falls back for read-only in-place tasks with removed cwd and fails closed for write/worktree tasks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-ro-cwd-"));
  const wtRoot = path.join(root, "_worktrees");
  try {
    const repo = makeRepo(root, "repo");
    const baseCommit = git(repo, "rev-parse", "HEAD");
    const wt = createWorktree(repo, baseCommit, "20261209-worker-0001", wtRoot);
    cleanupWorktree(repo, wt.worktreePath, wt.branch, { deleteBranch: true });
    assert.equal(fs.existsSync(wt.worktreePath), false);

    const makeTask = (overrides: Partial<TaskRecord>): TaskRecord => ({
      taskId: "20261209-ro-inplace-0001",
      title: "Reviewer task",
      status: "completed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: wt.worktreePath,
      projectId: deriveProjectId(repo),
      projectName: "repo",
      projectRoot: repo,
      worktree: false,
      worktreePath: undefined,
      repoRoot: repo,
      isGitRepo: true,
      baseCommit,
      engine: "pi",
      model: "example-provider/example-model",
      toolProfile: "read_only",
      tools: "read,grep,find,ls",
      isolateContext: true,
      keepProjectContext: false,
      sessionDir: path.join(root, "sessions"),
      taskKind: "research",
      allowedFiles: [],
      forbiddenFiles: [],
      overlapWarnings: [],
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      runs: [],
      reviews: [],
      ...overrides,
    });

    // 1. Read-only in-place task pointing at a removed worker worktree falls back cleanly.
    const roInPlaceTask = makeTask({});
    const roDiff = computeDiff(roInPlaceTask, { includePatch: true });
    assert.equal(roDiff.isGitRepo, true);
    assert.equal(roDiff.workdir, repo);
    assert.deepEqual(roDiff.files, []);
    assert.deepEqual(roDiff.forbiddenViolations, []);

    // 2. Write-capable non-worktree task without cleanedUpAt still fails closed.
    const writeInPlaceTask = makeTask({
      taskId: "20261209-write-inplace-0002",
      toolProfile: "code",
      tools: "read,write,edit,bash",
      taskKind: "bug",
    });
    assert.throws(() => computeDiff(writeInPlaceTask), /working directory no longer exists/i);

    // 3. Worktree-owning read-only task without cleanedUpAt still fails closed.
    const roWorktreeTask = makeTask({
      taskId: "20261209-ro-wt-0003",
      cwd: repo,
      worktree: true,
      worktreePath: wt.worktreePath,
      toolProfile: "read_only",
    });
    assert.throws(() => computeDiff(roWorktreeTask), /working directory no longer exists/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveMainWorktreeRoot and inspectRepo resolve the canonical main worktree root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-mainroot-"));
  try {
    const repo = makeRepo(root, "repo");
    const canonicalRepo = canonicalizeExistingPath(repo);
    const info = inspectRepo(repo);
    assert.equal(info.isGitRepo, true);
    assert.equal(resolveMainWorktreeRoot(repo), canonicalRepo);
    assert.equal(info.repoRoot, canonicalRepo);

    // A subdirectory resolves to the same main worktree root.
    const sub = path.join(repo, "src");
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(resolveMainWorktreeRoot(sub), canonicalRepo);
    assert.equal(inspectRepo(sub).repoRoot, canonicalRepo);

    // A linked worktree root resolves to the MAIN worktree while HEAD and
    // branch keep inspecting the linked worktree itself.
    const baseCommit = git(repo, "rev-parse", "HEAD");
    const wt = createWorktree(
      canonicalRepo,
      baseCommit,
      "20261208-mainroot-01",
      path.join(root, "_worktrees"),
    );
    assert.equal(resolveMainWorktreeRoot(wt.worktreePath), canonicalRepo);
    const wtInfo = inspectRepo(wt.worktreePath);
    assert.equal(wtInfo.repoRoot, canonicalRepo);
    assert.equal(wtInfo.branch, "agent-pilot/20261208-mainroot-01");
    assert.equal(wtInfo.headCommit, baseCommit);

    // A non-git directory has no main worktree root.
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    assert.equal(resolveMainWorktreeRoot(plain), undefined);
    assert.equal(inspectRepo(plain).isGitRepo, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveMainWorktreeRoot fails closed on spoofed .git files and symlinks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-git-spoof-"));
  try {
    const victim = makeRepo(root, "victim");
    const victimHead = git(victim, "rev-parse", "HEAD");
    const linked = createWorktree(
      victim,
      victimHead,
      "20261208-spoof-01",
      path.join(root, "_worktrees"),
    );
    const linkedAdminDir = path.join(victim, ".git", "worktrees", "20261208-spoof-01");
    const canonicalVictim = canonicalizeExistingPath(victim);

    const expectSpoofRefused = (name: string, setup: (dir: string) => void): void => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      setup(dir);
      // A spoofed .git file/symlink binding another repo's metadata must be
      // refused outright instead of adopting the victim's identity.
      assert.throws(
        () => resolveMainWorktreeRoot(dir),
        /not a registered worktree/,
        `${name} must fail closed`,
      );
      assert.throws(() => inspectRepo(dir), /not a registered worktree/, name);
    };

    expectSpoofRefused("spoof-file-main", (dir) => {
      fs.writeFileSync(
        path.join(dir, ".git"),
        `gitdir: ${path.join(victim, ".git")}\n`,
        "utf8",
      );
    });
    expectSpoofRefused("spoof-file-worktree", (dir) => {
      fs.writeFileSync(
        path.join(dir, ".git"),
        `gitdir: ${linkedAdminDir}\n`,
        "utf8",
      );
    });
    expectSpoofRefused("spoof-symlink", (dir) => {
      fs.symlinkSync(path.join(victim, ".git"), path.join(dir, ".git"));
    });

    // Genuine layouts keep resolving to the canonical main worktree root.
    assert.equal(resolveMainWorktreeRoot(victim), canonicalVictim);
    const sub = path.join(victim, "nested", "deep");
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(resolveMainWorktreeRoot(sub), canonicalVictim);
    assert.equal(resolveMainWorktreeRoot(linked.worktreePath), canonicalVictim);
    assert.equal(inspectRepo(linked.worktreePath).repoRoot, canonicalVictim);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
