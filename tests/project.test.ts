import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createWorktree, inspectRepo } from "../src/git.js";
import {
  assertSafeProjectId,
  canonicalizeExistingPath,
  deriveProjectForTask,
  deriveProjectId,
  resolveProject,
} from "../src/project.js";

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

test("assertSafeProjectId accepts only safe single-segment ids", () => {
  for (const ok of ["demo-abc123", "a", "repo.x_1-y", "x".repeat(64)]) {
    assert.doesNotThrow(() => assertSafeProjectId(ok), ok);
  }
  for (const bad of [
    "",
    ".",
    "..",
    "-lead",
    "Upper",
    "a/b",
    "a b",
    "a\nb",
    "a\0b",
    "x".repeat(65),
    "-".repeat(4),
  ]) {
    assert.throws(() => assertSafeProjectId(bad), JSON.stringify(bad));
  }
});

test("canonicalizeExistingPath canonicalizes real paths and falls back to resolve", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-project-"));
  try {
    const dir = path.join(root, "dir");
    fs.mkdirSync(dir);
    const expected = fs.realpathSync(dir);
    // macOS-style symlinked parents collapse to the realpath.
    assert.equal(canonicalizeExistingPath(dir), expected);
    assert.equal(canonicalizeExistingPath(path.join(dir, "missing")), path.resolve(dir, "missing"));
    assert.throws(() => canonicalizeExistingPath("a\0b"), /NUL/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deriveProjectId is a stable slug + 12-hex hash of the normalized root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-projid-"));
  try {
    const realRoot = fs.realpathSync(root);
    const id = deriveProjectId(realRoot);
    assert.match(id, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    assert.match(id, /-[0-9a-f]{12}$/);
    // Identical roots (even via different-but-equivalent paths) collide.
    assert.equal(deriveProjectId(realRoot + path.sep), id);
    // Different roots differ.
    assert.notEqual(deriveProjectId(path.join(realRoot, "other")), id);
    // Unfriendly basenames reduce to a safe slug with a fallback.
    const weird = path.join(realRoot, "My We!rd__Repo");
    assert.match(deriveProjectId(weird), /^my-we-rd-repo-[0-9a-f]{12}$/);
    assert.match(deriveProjectId(path.join(realRoot, "+++")), /^project-[0-9a-f]{12}$/);
    // Slugs longer than 32 chars are truncated.
    const longSlug = deriveProjectId(path.join(realRoot, "a".repeat(60)));
    assert.ok(longSlug.startsWith("a".repeat(32)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProject binds Git repositories to the canonical main worktree root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-resolve-"));
  try {
    const repo = makeRepo(root, "repo");
    const canonicalRepo = fs.realpathSync(repo);
    const mainIdentity = resolveProject(repo);
    assert.equal(mainIdentity.isGitRepo, true);
    assert.equal(mainIdentity.projectRoot, canonicalRepo);
    assert.equal(mainIdentity.projectName, "repo");
    assert.equal(mainIdentity.projectId, deriveProjectId(canonicalRepo));

    // A subdirectory resolves to the same project identity.
    const sub = path.join(repo, "src", "deep");
    fs.mkdirSync(sub, { recursive: true });
    const subIdentity = resolveProject(sub);
    assert.deepEqual(subIdentity, mainIdentity);

    // A linked Git worktree also resolves to the main worktree root.
    const wt = createWorktree(
      inspectRepo(repo).repoRoot!,
      inspectRepo(repo).headCommit!,
      "20261208-project-wt-01",
      path.join(root, "_worktrees"),
    );
    const wtIdentity = resolveProject(wt.worktreePath);
    assert.deepEqual(wtIdentity, mainIdentity);

    // A plain directory binds to itself and is not a Git project.
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    const plainIdentity = resolveProject(plain);
    assert.equal(plainIdentity.isGitRepo, false);
    assert.equal(plainIdentity.projectRoot, fs.realpathSync(plain));
    assert.equal(plainIdentity.projectName, "plain");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProject rejects missing directories and non-directory paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-resolve-bad-"));
  try {
    const filePath = path.join(root, "file.txt");
    fs.writeFileSync(filePath, "x", "utf8");
    assert.throws(() => resolveProject(path.join(root, "missing")), /does not exist/);
    assert.throws(() => resolveProject(filePath), /not a directory/);
    assert.throws(() => resolveProject(""), /non-empty/);
    assert.throws(() => resolveProject("   "), /non-empty/);
    assert.throws(() => resolveProject("a\0b"), /NUL/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deriveProjectForTask re-resolves existing stored directories and falls back safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-derive-"));
  try {
    const repo = makeRepo(root, "repo");
    const canonicalRepo = fs.realpathSync(repo);

    // Legacy record without project fields, cwd still on disk.
    const legacy = deriveProjectForTask({
      cwd: repo,
      repoRoot: undefined,
      isGitRepo: true,
      projectId: "",
      projectName: "",
      projectRoot: "",
    });
    assert.equal(legacy.projectRoot, canonicalRepo);
    assert.equal(legacy.projectName, "repo");
    assert.equal(legacy.isGitRepo, true);

    // Missing cwd falls back to the normalized stored projectRoot.
    const gone = deriveProjectForTask({
      cwd: path.join(root, "vanished"),
      repoRoot: undefined,
      isGitRepo: true,
      projectId: "",
      projectName: "",
      projectRoot: canonicalRepo,
    });
    assert.equal(gone.projectRoot, canonicalRepo);
    assert.equal(gone.projectId, deriveProjectId(canonicalRepo));

    // Falls back to repoRoot when projectRoot is missing too, keeping the
    // stored projectName instead of re-deriving it from an absent directory.
    const fromRepoRoot = deriveProjectForTask({
      cwd: path.join(root, "vanished"),
      repoRoot: repo,
      isGitRepo: true,
      projectId: "",
      projectName: "kept-name",
      projectRoot: "",
    });
    assert.equal(fromRepoRoot.projectRoot, canonicalRepo);
    assert.equal(fromRepoRoot.projectName, "kept-name");

    // Falls back to cwd last, marking the record non-Git when unverifiable.
    const fromCwd = deriveProjectForTask({
      cwd: repo,
      repoRoot: undefined,
      isGitRepo: false,
      projectId: "",
      projectName: "",
      projectRoot: "",
    });
    assert.equal(fromCwd.projectRoot, canonicalRepo);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProject fails closed on spoofed .git files and symlinks pointing at another repo", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-project-spoof-"));
  try {
    const victim = makeRepo(root, "victim");
    const victimHead = git(victim, "rev-parse", "HEAD");
    const linked = createWorktree(
      inspectRepo(victim).repoRoot!,
      victimHead,
      "20261208-project-spoof-01",
      path.join(root, "_worktrees"),
    );
    const linkedAdminDir = path.join(victim, ".git", "worktrees", "20261208-project-spoof-01");

    const cases: Array<[string, (dir: string) => void]> = [
      [
        "file-main",
        (dir) =>
          fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(victim, ".git")}\n`, "utf8"),
      ],
      [
        "file-worktree",
        (dir) => fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${linkedAdminDir}\n`, "utf8"),
      ],
      ["symlink", (dir) => fs.symlinkSync(path.join(victim, ".git"), path.join(dir, ".git"))],
    ];
    for (const [name, setup] of cases) {
      const dir = path.join(root, `spoof-${name}`);
      fs.mkdirSync(dir, { recursive: true });
      setup(dir);
      // The spoofed directory must never adopt the victim repo's projectId,
      // projectRoot, config overlay, or task storage.
      assert.throws(() => resolveProject(dir), /not a registered worktree/, name);
    }

    // The victim repo itself is unaffected by the refused spoofs.
    assert.equal(resolveProject(victim).projectRoot, fs.realpathSync(victim));
    assert.equal(
      resolveProject(linked.worktreePath).projectRoot,
      fs.realpathSync(victim),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveProject rejects relative paths so they cannot bind to the server cwd", () => {
  for (const relative of [".", "..", "relative/dir", "./here", "../up"]) {
    assert.throws(
      () => resolveProject(relative),
      /cwd must be an absolute path/,
      JSON.stringify(relative),
    );
  }
});
