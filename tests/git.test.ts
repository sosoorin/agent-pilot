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
  findOverlappingActiveTasks,
  inspectRepo,
} from "../src/git.js";
import type { TaskRecord } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("git helpers create worktree, compute diff + forbidden/whitelist checks, and clean up safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pilot-git-"));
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
      maxReviewRounds: 3,
      runs: [],
      reviews: [],
    };

    const diff = computeDiff(task, { includePatch: true });
    assert.deepEqual(diff.forbiddenViolations, ["package.json"]);
    assert.equal(diff.reviewWhitelist.required, true);
    assert.equal(diff.reviewWhitelist.codeFiles, 3);
    assert.ok((diff.patch ?? "").includes("export const v0"));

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
