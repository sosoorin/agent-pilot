import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  cleanupWorktree,
  computeDiff,
  createWorktree,
  evaluateReviewWhitelist,
  findOverlappingActiveTasks,
  inspectRepo,
} from "../src/git.js";
import type { ChangedFileStat, TaskRecord } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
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
  assert.match(manifest.securityReasons[0], /package\/dependency manifest/);

  const ci = evaluateReviewWhitelist([fileStat(".github/workflows/ci.yml", 3, 0)], "chore");
  assert.equal(ci.securitySuggested, true);
  assert.match(ci.securityReasons[0], /build\/CI\/config/);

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
