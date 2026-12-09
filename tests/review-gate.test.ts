import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, mergeConfigs, saveGlobalConfig } from "../src/config.js";
import { commitWorktreeChanges, createWorktree } from "../src/git.js";
import {
  evaluateReviewGate,
  latestIndexFor,
  maxRoundsFor,
  requiredForCompletion,
  validateReviewRecord,
} from "../src/review-gate.js";
import { resolveProject } from "../src/project.js";
import { AgentRunner, renderBriefMarkdown } from "../src/runner.js";
import { TaskStore } from "../src/store.js";
import type {
  AgentPilotConfig,
  ReviewPolicy,
  ReviewRound,
  ReviewWhitelistResult,
  TaskRecord,
} from "../src/types.js";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "20260101-gate-test-0001",
    title: "Gate test",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    cwd: "/tmp",
    projectId: "repo-000000000000",
    projectName: "repo",
    projectRoot: "/tmp/repo",
    worktree: false,
    isGitRepo: false,
    engine: "pi",
    model: "example-provider/example-model",
    modelTier: "small",
    toolProfile: "code",
    tools: "read,write,edit,bash,grep,find,ls",
    isolateContext: true,
    keepProjectContext: false,
    sessionDir: "/tmp/agent-pilot-gate-sessions",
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

type ReviewInput = Omit<ReviewRound, "round" | "recordedAt">;

function reviewInput(
  role: ReviewRound["role"],
  verdict: ReviewRound["verdict"],
  extra: Partial<ReviewInput> = {},
): ReviewInput {
  return {
    role,
    verdict,
    summary: `${role} ${verdict}`,
    findings: [],
    nonBlocking: [],
    ...extra,
  };
}

function rounds(...inputs: ReviewInput[]): ReviewRound[] {
  // Round numbers are per role: each role counts its own rounds 1..n.
  const perRole = new Map<ReviewRound["role"], number>();
  return inputs.map((input, index) => {
    const round = (perRole.get(input.role) ?? 0) + 1;
    perRole.set(input.role, round);
    return {
      ...input,
      round,
      recordedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    };
  });
}

function configWith(
  policies: { pmqa?: ReviewPolicy; security?: ReviewPolicy } = {},
  required: { pmqa?: boolean; security?: boolean } = {},
): AgentPilotConfig {
  const stage = (policy: ReviewPolicy | undefined, requiredForCompletion: boolean | undefined) => {
    if (policy === undefined && requiredForCompletion === undefined) return undefined;
    return {
      ...(policy === undefined ? {} : { policy }),
      ...(requiredForCompletion === undefined ? {} : { requiredForCompletion }),
    };
  };
  // Tests deliberately relax policies below the shipped defaults.
  return mergeConfigs(
    DEFAULT_CONFIG,
    {
      review: {
        pmqa: stage(policies.pmqa, required.pmqa),
        security: stage(policies.security, required.security),
      },
    },
    { allowReviewPolicyRelaxation: true },
  );
}

function whitelist(overrides: Partial<ReviewWhitelistResult> = {}): ReviewWhitelistResult {
  return {
    required: false,
    reasons: [],
    codeFiles: 0,
    codeLines: 0,
    securitySuggested: false,
    securityReasons: [],
    ...overrides,
  };
}

test("gate starts pending for both roles and asks for Stage 1", () => {
  const gate = evaluateReviewGate(makeTask(), configWith());

  assert.equal(gate.closed, false);
  assert.equal(gate.pmqa.role, "PMQA");
  assert.equal(gate.pmqa.policy, "required");
  assert.equal(gate.pmqa.status, "pending");
  assert.equal(gate.pmqa.failCount, 0);
  assert.equal(gate.pmqa.latestRound, undefined);
  assert.equal(gate.security.policy, "auto");
  assert.equal(gate.security.status, "pending");
  assert.equal(gate.securityTriggered, false);
  assert.equal(gate.securityTriggerReason, undefined);
  assert.equal(gate.circuitBreakerHit, false);
  assert.equal(gate.nextAction, "Run Stage 1 PMQA review");
  assert.deepEqual(gate.unresolvedItems, []);
});

test("PMQA pass without a security signal asks for Stage 2 or explicit N/A", () => {
  const task = makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) });
  const gate = evaluateReviewGate(task, configWith());

  assert.equal(gate.pmqa.status, "passed");
  assert.equal(gate.pmqa.latestRound, 1);
  assert.equal(gate.pmqa.lastVerdict, "PASS");
  assert.equal(gate.pmqa.reviewedCommit, undefined);
  assert.equal(gate.pmqa.summary, "PMQA PASS");
  assert.equal(gate.closed, false);
  assert.equal(gate.securityTriggered, false);
  assert.equal(
    gate.nextAction,
    "Run Stage 2 Security review or record explicit Security N/A with reason",
  );
});

test("PMQA securitySurface flag triggers Security with the PMQA reason", () => {
  const task = makeTask({
    reviews: rounds(
      reviewInput("PMQA", "PASS", {
        securitySurface: true,
        securitySurfaceReason: "touches auth token handling",
      }),
    ),
  });
  const gate = evaluateReviewGate(task, configWith());

  assert.equal(gate.securityTriggered, true);
  assert.equal(gate.securityTriggerReason, "touches auth token handling");
  assert.equal(gate.nextAction, "Run Stage 2 Security review (touches auth token handling)");

  // No reason recorded -> deterministic fallback reason.
  const noReason = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS", { securitySurface: true })) }),
    configWith(),
  );
  assert.equal(noReason.securityTriggerReason, "PMQA flagged security surface");
  assert.equal(noReason.nextAction, "Run Stage 2 Security review (PMQA flagged security surface)");
});

test("required security policy always triggers Stage 2", () => {
  const gate = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    configWith({ security: "required" }),
  );
  assert.equal(gate.security.policy, "required");
  assert.equal(gate.securityTriggered, true);
  assert.equal(gate.securityTriggerReason, "review.security.policy is required");
  assert.equal(
    gate.nextAction,
    "Run Stage 2 Security review (review.security.policy is required)",
  );
});

test("whitelist securitySuggested triggers Security and joins reasons", () => {
  const suggested = whitelist({
    required: true,
    reasons: ["touches sensitive path: security/auth/credentials (src/auth.ts)"],
    securitySuggested: true,
    securityReasons: [
      "touches sensitive path: security/auth/credentials (src/auth.ts)",
      "touches sensitive path: package/dependency manifest (package.json)",
    ],
  });
  const gate = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    configWith(),
    suggested,
  );

  assert.equal(gate.securityTriggered, true);
  assert.equal(
    gate.securityTriggerReason,
    "touches sensitive path: security/auth/credentials (src/auth.ts); touches sensitive path: package/dependency manifest (package.json)",
  );
  assert.equal(gate.nextAction, `Run Stage 2 Security review (${gate.securityTriggerReason})`);

  // securitySuggested without reasons falls back to a stable message.
  const noReasons = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    configWith(),
    whitelist({ securitySuggested: true, securityReasons: [] }),
  );
  assert.equal(noReasons.securityTriggerReason, "diff touches security-sensitive files");
});

test("skip policy keeps Security untriggered unless PMQA or the diff says otherwise", () => {
  const config = configWith({ security: "skip" });

  const untriggered = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    config,
  );
  assert.equal(untriggered.security.policy, "skip");
  assert.equal(untriggered.securityTriggered, false);

  const pmqaFlagged = evaluateReviewGate(
    makeTask({
      reviews: rounds(reviewInput("PMQA", "PASS", { securitySurface: true })),
    }),
    config,
  );
  assert.equal(pmqaFlagged.securityTriggered, true);

  const diffFlagged = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    config,
    whitelist({ securitySuggested: true, securityReasons: ["touches build/CI/config"] }),
  );
  assert.equal(diffFlagged.securityTriggered, true);
  assert.equal(diffFlagged.securityTriggerReason, "touches build/CI/config");
});

test("gate closes only when PMQA and Security are both accounted for", () => {
  const closed = evaluateReviewGate(
    makeTask({
      reviews: rounds(reviewInput("PMQA", "PASS"), reviewInput("Security", "PASS")),
    }),
    configWith(),
  );
  assert.equal(closed.pmqa.status, "passed");
  assert.equal(closed.security.status, "passed");
  assert.equal(closed.closed, true);
  assert.equal(closed.nextAction, "Review gate closed (PMQA + Security accounted for)");

  const securityPending = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    configWith(),
  );
  assert.equal(securityPending.closed, false);
});

test("explicit N/A rounds for both roles close the gate", () => {
  const config = configWith({ pmqa: "skip", security: "skip" });
  const pmqaNa = reviewInput("PMQA", "N/A", { summary: "Docs-only chore, no PMQA needed" });
  const securityNa = reviewInput("Security", "N/A", {
    summary: "No security-sensitive surface touched",
  });

  const task = makeTask({ taskKind: "chore" });
  validateReviewRecord(task, config, pmqaNa);
  const withPmqa = makeTask({ taskKind: "chore", reviews: rounds(pmqaNa) });
  validateReviewRecord(withPmqa, config, securityNa);

  const gate = evaluateReviewGate(
    makeTask({ taskKind: "chore", reviews: rounds(pmqaNa, securityNa) }),
    config,
  );
  assert.equal(gate.pmqa.status, "na");
  assert.equal(gate.pmqa.lastVerdict, "N/A");
  assert.equal(gate.security.status, "na");
  assert.equal(gate.closed, true);
  assert.equal(gate.nextAction, "Review gate closed (PMQA + Security accounted for)");
});

test("failed PMQA blocks the gate and asks for incremental re-review", () => {
  const gate = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "FAIL")) }),
    configWith(),
  );
  assert.equal(gate.pmqa.status, "failed");
  assert.equal(gate.closed, false);
  assert.equal(gate.nextAction, "Rework PMQA must-fix findings and run incremental PMQA re-review");
});

test("failed Security asks for dispositions or an incremental re-review", () => {
  const gate = evaluateReviewGate(
    makeTask({
      reviews: rounds(reviewInput("PMQA", "PASS"), reviewInput("Security", "FAIL")),
    }),
    configWith(),
  );
  assert.equal(gate.security.status, "failed");
  assert.equal(gate.closed, false);
  assert.equal(
    gate.nextAction,
    "Address Security findings and run incremental Security re-review (or record waived/rejected disposition)",
  );
});

test("PMQA skip policy suggests an explicit N/A instead of a mandatory review", () => {
  const gate = evaluateReviewGate(makeTask(), configWith({ pmqa: "skip" }));
  assert.equal(gate.pmqa.policy, "skip");
  assert.equal(gate.nextAction, "Run PMQA review or record explicit N/A with reason");
});

test("circuit breaker is tracked per role", () => {
  const task = makeTask({
    maxPmqaRounds: 3,
    maxSecurityRounds: 3,
    reviews: rounds(
      reviewInput("PMQA", "FAIL"),
      reviewInput("PMQA", "FAIL"),
      reviewInput("PMQA", "PASS"),
    ),
  });
  const notHit = evaluateReviewGate(task, configWith());
  assert.equal(notHit.pmqa.failCount, 2);
  assert.equal(notHit.pmqa.maxRounds, 3);
  assert.equal(notHit.pmqa.roundCount, 3);
  assert.equal(notHit.security.failCount, 0);
  assert.equal(notHit.security.maxRounds, 3);
  assert.equal(notHit.security.roundCount, 0);
  assert.equal(notHit.circuitBreakerHit, false);

  const hit = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      reviews: rounds(
        reviewInput("PMQA", "PASS"),
        reviewInput("Security", "FAIL"),
        reviewInput("PMQA", "FAIL"),
        reviewInput("PMQA", "FAIL"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
      ),
    }),
    configWith(),
  );
  assert.equal(hit.pmqa.failCount, 2);
  assert.equal(hit.security.failCount, 3);
  assert.equal(hit.circuitBreakerHit, true);
  assert.match(hit.nextAction, /circuit breaker/i);
  assert.match(hit.nextAction, /Security \(3\/3 failed round\(s\)\)/);
  assert.doesNotMatch(hit.nextAction, /PMQA \+|PMQA,/);
  assert.match(hit.nextAction, /escalate/i);
});

test("circuit breaker tracks independent per-role limits and names every hit role", () => {
  // PMQA trips at 2 while Security with limit 4 does not trip at 2 fails.
  const pmqaOnlyHit = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 2,
      maxSecurityRounds: 4,
      reviews: rounds(
        reviewInput("PMQA", "FAIL"),
        reviewInput("PMQA", "FAIL"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
      ),
    }),
    configWith(),
  );
  assert.equal(pmqaOnlyHit.pmqa.circuitBreakerHit, true);
  assert.equal(pmqaOnlyHit.pmqa.maxRounds, 2);
  assert.equal(pmqaOnlyHit.security.circuitBreakerHit, false);
  assert.equal(pmqaOnlyHit.security.maxRounds, 4);
  assert.equal(pmqaOnlyHit.circuitBreakerHit, true);
  assert.match(pmqaOnlyHit.nextAction, /Review circuit breaker hit for PMQA \(2\/2 failed round\(s\)\)/);

  // When Security reaches its own limit of 4, both hit roles and their limits are reported.
  const bothHit = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 2,
      maxSecurityRounds: 4,
      reviews: rounds(
        reviewInput("PMQA", "FAIL"),
        reviewInput("PMQA", "FAIL"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
      ),
    }),
    configWith(),
  );
  assert.equal(bothHit.circuitBreakerHit, true);
  assert.equal(bothHit.security.circuitBreakerHit, true);
  assert.match(
    bothHit.nextAction,
    /Review circuit breaker hit for PMQA \+ Security \(PMQA 2\/2, Security 4\/4\)/,
  );
});

test("nextAction advances after a breaker-latched role later passes", () => {
  const config = configWith();
  const failures = [
    reviewInput("PMQA", "FAIL"),
    reviewInput("PMQA", "FAIL"),
    reviewInput("PMQA", "FAIL"),
  ];

  const latched = evaluateReviewGate(
    makeTask({ maxPmqaRounds: 3, maxSecurityRounds: 3, reviews: rounds(...failures) }),
    config,
  );
  assert.equal(latched.pmqa.status, "failed");
  assert.equal(latched.circuitBreakerHit, true);
  assert.match(latched.nextAction, /circuit breaker/i);
  assert.match(latched.nextAction, /PMQA/);

  // Model escalation fixed the findings: the breaker stays latched but the
  // next action advances to Stage 2.
  const recovered = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      reviews: rounds(...failures, reviewInput("PMQA", "PASS")),
    }),
    config,
  );
  assert.equal(recovered.pmqa.status, "passed");
  assert.equal(recovered.pmqa.failCount, 3);
  assert.equal(recovered.circuitBreakerHit, true);
  assert.equal(
    recovered.nextAction,
    "Run Stage 2 Security review or record explicit Security N/A with reason",
  );

  const closed = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 3,
      maxSecurityRounds: 3,
      reviews: rounds(
        ...failures,
        reviewInput("PMQA", "PASS"),
        reviewInput("Security", "PASS"),
      ),
    }),
    config,
  );
  assert.equal(closed.circuitBreakerHit, true);
  assert.equal(closed.closed, true);
  assert.equal(closed.nextAction, "Review gate closed (PMQA + Security accounted for)");
});

test("unresolvedItems aggregates open findings, settled dispositions, and non-blocking notes", () => {
  const pmqaFail = reviewInput("PMQA", "FAIL", {
    findings: [
      {
        id: "P-1",
        severity: "blocking",
        location: "src/a.ts:10",
        description: "Missing guard",
      },
      {
        id: "P-2",
        severity: "high",
        location: "src/b.ts:22",
        description: "Coverage gap",
      },
      {
        id: "P-3",
        severity: "medium",
        location: "src/c.ts:5",
        description: "Needs docs",
      },
      {
        id: "P-4",
        severity: "low",
        location: "src/d.ts:7",
        description: "Naming nit",
      },
    ],
    nonBlocking: [
      {
        id: "P-N1",
        severity: "suggest",
        location: "src/a.ts:12",
        description: "Consider extracting helper",
      },
    ],
    dispositions: [
      { findingId: "P-1", status: "fixed", basis: "guard added in rework" },
      { findingId: "P-2", status: "rejected", basis: "covered by upstream validation" },
      { findingId: "P-3", status: "waived", basis: "accepted risk, docs follow-up ticket" },
      { findingId: "P-4", status: "deferred", basis: "nit, deferred to follow-up" },
    ],
  });
  const securityPass = reviewInput("Security", "PASS", {
    nonBlocking: [
      {
        id: "S-N1",
        severity: "low",
        location: ".github/workflows/ci.yml",
        description: "Pin action versions",
      },
    ],
  });

  const gate = evaluateReviewGate(
    makeTask({ reviews: rounds(pmqaFail, securityPass) }),
    configWith(),
  );

  assert.deepEqual(
    gate.unresolvedItems.map((item) => `${item.role}:${item.id}:${item.kind}`),
    [
      "PMQA:P-3:open_finding",
      "PMQA:P-4:open_finding",
      "PMQA:P-N1:non_blocking",
      "Security:S-N1:non_blocking",
    ],
  );
  // Waived/deferred risks stay visible instead of being silently dropped.
  assert.equal(gate.unresolvedItems[0].severity, "medium");
  assert.equal(gate.unresolvedItems[1].severity, "low");
  assert.equal(gate.closed, false);
});

test("a passing round reports only non-blocking notes as unresolved", () => {
  const gate = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("PMQA", "PASS", {
          nonBlocking: [
            {
              id: "P-N2",
              severity: "recommend",
              location: "src/e.ts:1",
              description: "Simplify branch",
            },
          ],
        }),
        reviewInput("Security", "PASS"),
      ),
    }),
    configWith(),
  );
  assert.equal(gate.closed, true);
  assert.deepEqual(
    gate.unresolvedItems.map((item) => `${item.role}:${item.id}:${item.kind}`),
    ["PMQA:P-N2:non_blocking"],
  );
});

test("validateReviewRecord rejects incomplete N/A records", () => {
  const task = makeTask();
  const config = configWith({ pmqa: "skip", security: "skip" });

  assert.throws(
    () => validateReviewRecord(task, config, reviewInput("PMQA", "N/A", { summary: "   " })),
    /non-empty summary/i,
  );
  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("PMQA", "N/A", {
          summary: "no code changed",
          findings: [
            {
              id: "P-9",
              severity: "blocking",
              location: "src/z.ts",
              description: "still broken",
            },
          ],
        }),
      ),
    /cannot include blocking findings/i,
  );

  // A valid PMQA N/A is allowed and stored with its reason.
  const pmqaNa = reviewInput("PMQA", "N/A", { summary: "research-only task, no diff" });
  assert.doesNotThrow(() => validateReviewRecord(task, config, pmqaNa));
});

test("validateReviewRecord hard-blocks Security N/A when Security is required", () => {
  const task = makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) });
  const required = configWith({ security: "required" });

  assert.throws(
    () => validateReviewRecord(task, required, reviewInput("Security", "N/A", { summary: "skip" })),
    /cannot be recorded as N\/A while its review policy is "required"/i,
  );
});

test("validateReviewRecord hard-blocks PMQA N/A when PMQA is required", () => {
  const required = configWith({ pmqa: "required" });

  assert.throws(
    () =>
      validateReviewRecord(
        makeTask(),
        required,
        reviewInput("PMQA", "N/A", { summary: "docs-only change" }),
      ),
    /PMQA review cannot be recorded as N\/A while its review policy is "required"/i,
  );

  // The same record is legal once PMQA is downgraded to auto/skip.
  for (const policy of ["auto", "skip"] as const) {
    assert.doesNotThrow(() =>
      validateReviewRecord(
        makeTask(),
        configWith({ pmqa: policy }),
        reviewInput("PMQA", "N/A", { summary: "docs-only change" }),
      ),
    );
  }
});

test("validateReviewRecord hard-blocks Security N/A when the diff is security-sensitive", () => {
  const config = configWith({ security: "auto" });
  const task = makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) });

  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("Security", "N/A", { summary: "no security impact" }),
        whitelist({
          required: true,
          securitySuggested: true,
          securityReasons: [
            "touches sensitive path: package/dependency manifest (package.json)",
          ],
        }),
      ),
    /diff touches a security-sensitive surface: touches sensitive path: package\/dependency manifest \(package\.json\)/i,
  );

  // securitySuggested without reasons still reports a deterministic message.
  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("Security", "N/A", { summary: "no security impact" }),
        whitelist({ securitySuggested: true, securityReasons: [] }),
      ),
    /diff touches security-sensitive files/i,
  );

  // Without a security signal the N/A stays legal.
  assert.doesNotThrow(() =>
    validateReviewRecord(
      task,
      config,
      reviewInput("Security", "N/A", { summary: "no security impact" }),
      whitelist(),
    ),
  );
});

test("Security N/A is rejected when PMQA flagged a surface without a reason", () => {
  const noReason = makeTask({
    reviews: rounds(reviewInput("PMQA", "PASS", { securitySurface: true })),
  });
  assert.throws(
    () =>
      validateReviewRecord(
        noReason,
        configWith({ security: "auto" }),
        reviewInput("Security", "N/A", { summary: "no security impact" }),
      ),
    /latest PMQA round flagged security surface/i,
  );

  const withReason = makeTask({
    reviews: rounds(
      reviewInput("PMQA", "PASS", {
        securitySurface: true,
        securitySurfaceReason: "new credential handling",
      }),
    ),
  });
  assert.throws(
    () =>
      validateReviewRecord(
        withReason,
        configWith({ security: "auto" }),
        reviewInput("Security", "N/A", { summary: "no security impact" }),
      ),
    /new credential handling/,
  );
});

test("validateReviewRecord leaves PASS/FAIL rounds untouched", () => {
  const config = configWith({ security: "required" });
  assert.doesNotThrow(() =>
    validateReviewRecord(makeTask(), config, reviewInput("Security", "PASS", { summary: "" })),
  );
});

function tempStore(label: string): { dir: string; store: TaskStore; runner: AgentRunner } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-pilot-${label}-`));
  const store = new TaskStore(dir);
  return { dir, store, runner: new AgentRunner(store) };
}

function persistTask(store: TaskStore, task: TaskRecord): void {
  store.createTask(
    { ...task, sessionDir: path.join(store.tasksRoot, task.taskId, "sessions") },
    "# brief\n",
  );
}

test("recordReview persists gate inputs and reports the evaluated gate", () => {
  const { dir, store, runner } = tempStore("gate-record");
  const taskId = "20260101-record-gate-0001";
  try {
    persistTask(store, makeTask({ taskId, maxPmqaRounds: 2, maxSecurityRounds: 2 }));

    // Stage 1 passes but flags a security surface.
    const pmqa = runner.recordReview(
      taskId,
      reviewInput("PMQA", "PASS", {
        securitySurface: true,
        securitySurfaceReason: "adds token refresh",
        nonBlocking: [],
      }),
    );
    assert.equal(pmqa.circuitBreakerHit, false);
    assert.equal(pmqa.reviewGate.pmqa.status, "passed");
    assert.equal(pmqa.reviewGate.security.status, "pending");
    assert.equal(pmqa.reviewGate.securityTriggered, true);
    assert.equal(pmqa.reviewGate.securityTriggerReason, "adds token refresh");
    assert.equal(
      pmqa.reviewGate.nextAction,
      "Run Stage 2 Security review (adds token refresh)",
    );

    const stored = store.getTask(taskId)!;
    assert.equal(stored.reviews[0].securitySurface, true);
    assert.equal(stored.reviews[0].securitySurfaceReason, "adds token refresh");

    // Security cannot be waived away while the surface is locked.
    assert.throws(
      () =>
        runner.recordReview(
          taskId,
          reviewInput("Security", "N/A", { summary: "no security impact" }),
        ),
      /adds token refresh/,
    );
    assert.equal(store.getTask(taskId)!.reviews.length, 1);

    // A real Security FAIL keeps the gate open and records dispositions.
    const securityFail = runner.recordReview(
      taskId,
      reviewInput("Security", "FAIL", {
        findings: [
          {
            id: "S-1",
            severity: "high",
            location: "src/auth.ts:30",
            description: "Token stored in plaintext",
          },
          {
            id: "S-2",
            severity: "medium",
            location: "src/auth.ts:44",
            description: "Missing rotation",
          },
        ],
      }),
    );
    assert.equal(securityFail.reviewGate.closed, false);
    assert.deepEqual(
      securityFail.reviewGate.unresolvedItems.map((item) => item.id),
      ["S-1", "S-2"],
    );

    const securityRerun = runner.recordReview(
      taskId,
      reviewInput("Security", "PASS", {
        dispositions: [
          { findingId: "S-1", status: "fixed", basis: "moved to secret store" },
          { findingId: "S-2", status: "deferred", basis: "follow-up ticket SEC-2" },
        ],
      }),
    );
    assert.equal(securityRerun.reviewGate.security.status, "passed");
    assert.equal(securityRerun.reviewGate.security.failCount, 1);
    // "fixed" retires S-1; the deferred rotation risk must stay visible.
    assert.deepEqual(
      securityRerun.reviewGate.unresolvedItems.map((item) => `${item.id}:${item.kind}`),
      ["S-2:open_finding"],
    );
    assert.equal(store.getTask(taskId)!.reviews[2].dispositions?.length, 2);

    // Only a later fixed/rejected disposition clears the deferred risk.
    const securityRerunTwo = runner.recordReview(
      taskId,
      reviewInput("Security", "PASS", {
        dispositions: [{ findingId: "S-2", status: "fixed", basis: "rotation added in 0.3" }],
      }),
    );
    assert.deepEqual(securityRerunTwo.reviewGate.unresolvedItems, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recordReview trips the circuit breaker per role", () => {
  const { dir, store, runner } = tempStore("gate-breaker");
  const taskId = "20260101-breaker-gate-0001";
  try {
    persistTask(store, makeTask({ taskId, maxPmqaRounds: 2, maxSecurityRounds: 2 }));

    const first = runner.recordReview(taskId, reviewInput("PMQA", "FAIL"));
    assert.equal(first.circuitBreakerHit, false);
    assert.equal(first.reviewGate.circuitBreakerHit, false);

    const second = runner.recordReview(taskId, reviewInput("PMQA", "FAIL"));
    assert.equal(second.circuitBreakerHit, true);
    assert.equal(second.reviewGate.circuitBreakerHit, true);
    assert.match(second.reviewGate.nextAction, /circuit breaker/i);

    // A passing round still keeps the breaker latched (failCount is cumulative).
    const third = runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    assert.equal(third.reviewGate.pmqa.failCount, 2);
    assert.equal(third.reviewGate.circuitBreakerHit, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupTask refuses to close a half-reviewed task without force", () => {
  const { dir, store, runner } = tempStore("gate-cleanup");
  const openTaskId = "20260101-cleanup-open-0001";
  const closedTaskId = "20260101-cleanup-closed-0001";
  try {
    persistTask(store, makeTask({ taskId: openTaskId }));
    runner.recordReview(openTaskId, reviewInput("PMQA", "PASS"));

    assert.throws(
      () => runner.cleanupTask(openTaskId),
      /while review gate is open: Run Stage 2 Security review or record explicit Security N\/A with reason/,
    );
    assert.throws(
      () => runner.cleanupTask(openTaskId),
      /Close the required review gate\(s\) \(PMQA \+ Security\) or pass force=true/,
    );

    // force=true bypasses the gate guard.
    const forced = runner.cleanupTask(openTaskId, { force: true });
    assert.ok(forced.task.cleanedUpAt);

    // A fully accounted for gate cleans up without force.
    persistTask(store, makeTask({ taskId: closedTaskId }));
    runner.recordReview(closedTaskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(
      closedTaskId,
      reviewInput("Security", "N/A", { summary: "no security-sensitive surface touched" }),
    );
    const closed = runner.cleanupTask(closedTaskId);
    assert.ok(closed.task.cleanedUpAt);

    // Tasks without any recorded review rounds are not gate-guarded.
    const unvisitedId = "20260101-cleanup-unvisited-0001";
    persistTask(store, makeTask({ taskId: unvisitedId }));
    const unvisited = runner.cleanupTask(unvisitedId);
    assert.ok(unvisited.task.cleanedUpAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getReviewGate evaluates whitelist-driven Security triggers from persisted tasks", () => {
  const { dir, store, runner } = tempStore("gate-whitelist");
  const taskId = "20260101-whitelist-gate-0001";
  try {
    persistTask(store, makeTask({ taskId }));
    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));

    const plain = runner.getReviewGate(store.getTask(taskId)!);
    assert.equal(plain.securityTriggered, false);

    const triggered = runner.getReviewGate(
      store.getTask(taskId)!,
      whitelist({
        required: true,
        securitySuggested: true,
        securityReasons: ["touches sensitive path: security/auth/credentials (src/auth.ts)"],
      }),
    );
    assert.equal(triggered.securityTriggered, true);
    assert.equal(
      triggered.nextAction,
      "Run Stage 2 Security review (touches sensitive path: security/auth/credentials (src/auth.ts))",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function seedGitTask(
  root: string,
  label: string,
  relPath: string,
  initial: string,
  updated: string,
): { taskId: string; expectedLabel: RegExp } {
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");

  fs.mkdirSync(path.join(repo, path.dirname(relPath)), { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, relPath), initial, "utf8");
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  const baseCommit = git(repo, "rev-parse", "HEAD");

  // Diverge from the frozen baseline so computeDiff() sees a real change.
  fs.writeFileSync(path.join(repo, relPath), updated, "utf8");

  const store = new TaskStore(dataDir);
  const runner = new AgentRunner(store);
  const taskId = `20260101-gate-git-${label}`;
  const task = makeTask({
    taskId,
    cwd: repo,
    repoRoot: repo,
    isGitRepo: true,
    baseCommit,
    taskKind: "chore",
    sessionDir: path.join(dataDir, "tasks", taskId, "sessions"),
  });
  store.createTask(task, "# brief\n");
  return { taskId, expectedLabel: new RegExp(label) };
}

test("recordReview derives the diff whitelist so security-sensitive diffs lock Security N/A", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-git-"));
  try {
    const manifest = seedGitTask(
      path.join(root, "manifest"),
      "manifest",
      "package.json",
      '{"name":"demo"}\n',
      '{"name":"demo","dependencies":{"left-pad":"1.3.0"}}\n',
    );
    const auth = seedGitTask(
      path.join(root, "auth"),
      "auth",
      "src/auth.ts",
      "export const tokenTtl = 60;\n",
      "export const tokenTtl = 3600;\nexport const secret = 'hardcoded';\n",
    );

    const cases = [
      { ...manifest, dataDir: path.join(root, "manifest", "data"), pattern: /package\/dependency manifest \(package\.json\)/ },
      { ...auth, dataDir: path.join(root, "auth", "data"), pattern: /security\/auth\/credentials \(src\/auth\.ts\)/ },
    ];

    for (const testCase of cases) {
      const store = new TaskStore(testCase.dataDir);
      const runner = new AgentRunner(store);

      // PMQA passes WITHOUT flagging a security surface...
      const pmqa = runner.recordReview(
        testCase.taskId,
        reviewInput("PMQA", "PASS", { summary: "Stage 1 clean apart from the changed file" }),
      );

      // ...but the diff whitelist alone triggers Stage 2.
      assert.equal(pmqa.reviewGate.pmqa.status, "passed");
      assert.equal(pmqa.reviewGate.securityTriggered, true);
      assert.match(pmqa.reviewGate.securityTriggerReason ?? "", testCase.pattern);
      assert.match(pmqa.reviewGate.nextAction, /Run Stage 2 Security review \(/);

      // ...and blocks a Security N/A written straight from the review flow.
      assert.throws(
        () =>
          runner.recordReview(
            testCase.taskId,
            reviewInput("Security", "N/A", { summary: "no security impact" }),
          ),
        testCase.pattern,
      );
      assert.equal(store.getTask(testCase.taskId)!.reviews.length, 1);

      // A real Security verdict closes the gate.
      const security = runner.recordReview(
        testCase.taskId,
        reviewInput("Security", "PASS", { summary: "reviewed dependency/token handling" }),
      );
      assert.equal(security.reviewGate.closed, true);
      assert.equal(security.reviewGate.securityTriggered, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Security N/A is rejected before Stage 1 PMQA is recorded", () => {
  const config = configWith({ pmqa: "skip", security: "skip" });

  assert.throws(
    () =>
      validateReviewRecord(
        makeTask(),
        config,
        reviewInput("Security", "N/A", { summary: "nothing to review" }),
      ),
    /before Stage 1 PMQA has been recorded/i,
  );

  // Recording PMQA first unblocks the N/A.
  assert.doesNotThrow(() =>
    validateReviewRecord(
      makeTask({ reviews: rounds(reviewInput("PMQA", "N/A", { summary: "docs only" })) }),
      config,
      reviewInput("Security", "N/A", { summary: "nothing to review" }),
    ),
  );
});

test("a required-policy N/A is invalidated instead of closing the gate", () => {
  const pmqaNa = reviewInput("PMQA", "N/A", { summary: "claimed not applicable" });
  const securityNa = reviewInput("Security", "N/A", { summary: "claimed no surface" });

  const pmqaInvalid = evaluateReviewGate(
    makeTask({ reviews: rounds(pmqaNa, securityNa) }),
    configWith({ pmqa: "required", security: "skip" }),
  );
  assert.equal(pmqaInvalid.pmqa.status, "pending");
  assert.equal(pmqaInvalid.pmqa.lastVerdict, "N/A");
  assert.equal(pmqaInvalid.closed, false);
  assert.equal(pmqaInvalid.nextAction, "Run Stage 1 PMQA review");

  const securityInvalid = evaluateReviewGate(
    makeTask({ reviews: rounds(pmqaNa, securityNa) }),
    configWith({ pmqa: "skip", security: "required" }),
  );
  assert.equal(securityInvalid.security.status, "pending");
  assert.equal(securityInvalid.closed, false);
  assert.match(securityInvalid.nextAction, /Run Stage 2 Security review/);
});

test("a Security N/A is invalidated when the security surface is triggered", () => {
  const gate = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("PMQA", "PASS", {
          securitySurface: true,
          securitySurfaceReason: "adds credential store",
        }),
        reviewInput("Security", "N/A", { summary: "reviewed nothing" }),
      ),
    }),
    configWith({ security: "auto" }),
  );
  assert.equal(gate.security.status, "pending");
  assert.equal(gate.closed, false);
  assert.equal(gate.securityTriggered, true);
  assert.equal(gate.nextAction, "Run Stage 2 Security review (adds credential store)");

  const whitelistGate = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("PMQA", "PASS"),
        reviewInput("Security", "N/A", { summary: "reviewed nothing" }),
      ),
    }),
    configWith({ security: "auto" }),
    whitelist({
      required: true,
      securitySuggested: true,
      securityReasons: ["touches sensitive path: security/auth/credentials (.env)"],
    }),
  );
  assert.equal(whitelistGate.security.status, "pending");
  assert.equal(whitelistGate.closed, false);
});

test("a stale Security N/A predating the latest PMQA round is invalidated", () => {
  const stale = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("Security", "N/A", { summary: "nothing yet" }),
        reviewInput("PMQA", "PASS", { securitySurface: false }),
      ),
    }),
    configWith({ pmqa: "skip", security: "skip" }),
  );
  assert.equal(stale.security.status, "pending");
  assert.equal(stale.security.latestRound, 1);
  assert.equal(stale.pmqa.latestRound, 1);
  assert.equal(stale.closed, false);
  assert.match(stale.nextAction, /Stage 2 Security review/);

  // Same order, but a valid N/A (both roles relaxed, same round) still closes.
  const fresh = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("PMQA", "N/A", { summary: "docs only" }),
        reviewInput("Security", "N/A", { summary: "no surface" }),
      ),
    }),
    configWith({ pmqa: "skip", security: "skip" }),
  );
  assert.equal(fresh.pmqa.status, "na");
  assert.equal(fresh.security.status, "na");
  assert.equal(fresh.closed, true);
});

test("waived and deferred risks survive a later PASS round until fixed/rejected", () => {
  const failing = reviewInput("PMQA", "FAIL", {
    findings: [
      { id: "W-1", severity: "high", location: "src/a.ts", description: "accepted risk" },
      { id: "W-2", severity: "medium", location: "src/b.ts", description: "postponed fix" },
      { id: "W-3", severity: "blocking", location: "src/c.ts", description: "reworked" },
    ],
    dispositions: [
      { findingId: "W-1", status: "waived", basis: "risk accepted by owner" },
      { findingId: "W-2", status: "deferred", basis: "follow-up ticket" },
    ],
  });

  const carried = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        failing,
        reviewInput("PMQA", "PASS", { summary: "findings reworked" }),
        reviewInput("Security", "PASS"),
      ),
    }),
    configWith(),
  );
  assert.equal(carried.pmqa.status, "passed");
  assert.equal(carried.closed, true);
  // The gate is closed but the accepted risk is still visible.
  assert.deepEqual(
    carried.unresolvedItems.map((item) => `${item.id}:${item.kind}`),
    ["W-1:open_finding", "W-2:open_finding"],
  );

  const settled = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        failing,
        reviewInput("PMQA", "PASS", {
          dispositions: [
            { findingId: "W-1", status: "rejected", basis: "not a real risk" },
            { findingId: "W-3", status: "fixed", basis: "reworked" },
          ],
        }),
        reviewInput("Security", "PASS"),
      ),
    }),
    configWith(),
  );
  assert.deepEqual(settled.unresolvedItems.map((item) => item.id), ["W-2"]);
});

test("validateReviewRecord enforces severity and verdict/finding coherence", () => {
  const config = configWith({ pmqa: "skip", security: "skip" });
  const task = makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) });

  for (const severity of ["blocking", "high", "medium"] as const) {
    assert.throws(
      () =>
        validateReviewRecord(
          task,
          config,
          reviewInput("PMQA", "PASS", {
            nonBlocking: [
              { id: "N-1", severity, location: "src/a.ts", description: "should not hide here" },
            ],
          }),
        ),
      /nonBlocking items must use severity/,
    );
  }

  assert.doesNotThrow(() =>
    validateReviewRecord(
      task,
      config,
      reviewInput("PMQA", "PASS", {
        nonBlocking: [
          { id: "N-1", severity: "low", location: "src/a.ts", description: "nit" },
          { id: "N-2", severity: "recommend", location: "src/a.ts", description: "nit" },
          { id: "N-3", severity: "suggest", location: "src/a.ts", description: "nit" },
        ],
      }),
    ),
  );

  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("PMQA", "PASS", {
          findings: [
            { id: "F-1", severity: "blocking", location: "src/a.ts", description: "broken" },
          ],
        }),
      ),
    /cannot be recorded as PASS while/,
  );

  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("PMQA", "N/A", {
          summary: "nothing to do",
          nonBlocking: [
            { id: "N-9", severity: "low", location: "src/a.ts", description: "nit" },
          ],
        }),
      ),
    /N\/A cannot include nonBlocking findings/,
  );

  assert.throws(
    () =>
      validateReviewRecord(
        task,
        config,
        reviewInput("Security", "FAIL", {
          nonBlocking: [
            { id: "N-8", severity: "high", location: "src/a.ts", description: "must fix" },
          ],
        }),
      ),
    /nonBlocking items must use severity/,
  );
});

test("cleanupTask re-evaluates the gate against the current diff whitelist", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-cleanup-wl-"));
  try {
    const repo = path.join(root, "repo");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");
    // Review-time diff is docs only -> Security N/A is legitimate.
    fs.writeFileSync(path.join(repo, "NOTES.md"), "notes\n", "utf8");

    const store = new TaskStore(dataDir);
    const runner = new AgentRunner(store);
    const taskId = "20260101-gate-cleanup-wl-0001";
    store.createTask(
      makeTask({
        taskId,
        cwd: repo,
        repoRoot: repo,
        isGitRepo: true,
        baseCommit,
        taskKind: "chore",
        sessionDir: path.join(dataDir, "tasks", taskId, "sessions"),
      }),
      "# brief\n",
    );

    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(
      taskId,
      reviewInput("Security", "N/A", { summary: "docs-only diff at review time" }),
    );

    // Gate closes and cleanup is allowed at this point.
    assert.equal(runner.getReviewGate(store.getTask(taskId)!).closed, true);

    // Post-review tampering with a security-sensitive file re-opens the gate.
    fs.writeFileSync(
      path.join(repo, "package.json"),
      '{"name":"demo","dependencies":{"left-pad":"1.3.0"}}\n',
      "utf8",
    );
    assert.throws(
      () => runner.cleanupTask(taskId),
      /review gate is open: Run Stage 2 Security review \(touches sensitive path: package\/dependency manifest/,
    );

    // force=true still allows an explicit override.
    const forced = runner.cleanupTask(taskId, { force: true });
    assert.ok(forced.task.cleanedUpAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("latestIndexFor reports the last array index for a role", () => {
  const task = makeTask({
    reviews: rounds(
      reviewInput("Security", "N/A", { summary: "nothing yet" }),
      reviewInput("PMQA", "PASS"),
      reviewInput("Security", "PASS"),
    ),
  });
  assert.equal(latestIndexFor(task, "PMQA"), 1);
  assert.equal(latestIndexFor(task, "Security"), 2);
  assert.equal(latestIndexFor(makeTask(), "PMQA"), -1);
});

test("per-role gate state exposes closed, requiredForCompletion, circuitBreakerHit, nextAction", () => {
  const pending = evaluateReviewGate(makeTask(), configWith());
  assert.equal(pending.pmqa.closed, false);
  assert.equal(pending.pmqa.requiredForCompletion, true);
  assert.equal(pending.pmqa.circuitBreakerHit, false);
  assert.equal(pending.pmqa.nextAction, "Run Stage 1 PMQA review");
  assert.equal(pending.security.closed, false);
  assert.equal(pending.security.requiredForCompletion, true);
  assert.equal(pending.security.circuitBreakerHit, false);
  assert.equal(
    pending.security.nextAction,
    "Run Stage 2 Security review or record explicit Security N/A with reason",
  );
  assert.deepEqual(pending.requiredRoles, ["PMQA", "Security"]);

  // A skip-policy PMQA advertises the explicit-N/A escape hatch.
  const skipped = evaluateReviewGate(makeTask(), configWith({ pmqa: "skip" }));
  assert.equal(skipped.pmqa.nextAction, "Run PMQA review or record explicit N/A with reason");

  const closed = evaluateReviewGate(
    makeTask({
      reviews: rounds(reviewInput("PMQA", "PASS"), reviewInput("Security", "PASS")),
    }),
    configWith(),
  );
  assert.equal(closed.pmqa.closed, true);
  assert.equal(closed.pmqa.nextAction, "PMQA closed (passed)");
  assert.equal(closed.security.closed, true);
  assert.equal(closed.security.nextAction, "Security closed (passed)");

  const naClosed = evaluateReviewGate(
    makeTask({
      reviews: rounds(
        reviewInput("PMQA", "N/A", { summary: "docs only" }),
        reviewInput("Security", "N/A", { summary: "no surface" }),
      ),
    }),
    configWith({ pmqa: "skip", security: "skip" }),
  );
  assert.equal(naClosed.pmqa.nextAction, "PMQA closed (N/A)");
  assert.equal(naClosed.security.nextAction, "Security closed (N/A)");

  // Per-role breakers fire independently of the overall gate message.
  const pmqaHit = evaluateReviewGate(
    makeTask({ maxPmqaRounds: 1, maxSecurityRounds: 3, reviews: rounds(reviewInput("PMQA", "FAIL")) }),
    configWith(),
  );
  assert.equal(pmqaHit.pmqa.circuitBreakerHit, true);
  assert.equal(
    pmqaHit.pmqa.nextAction,
    "PMQA circuit breaker hit (1/1 failed round(s)): escalate model tier, accept the risk explicitly, or take over manually",
  );
  assert.equal(pmqaHit.security.circuitBreakerHit, false);
  assert.match(pmqaHit.nextAction, /Review circuit breaker hit for PMQA/);
});

test("advisory Security never blocks a closed gate", () => {
  const config = configWith({}, { security: false });
  assert.equal(requiredForCompletion(config, "PMQA"), true);
  assert.equal(requiredForCompletion(config, "Security"), false);

  const pmqaOnly = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    config,
  );
  assert.deepEqual(pmqaOnly.requiredRoles, ["PMQA"]);
  assert.equal(pmqaOnly.pmqa.requiredForCompletion, true);
  assert.equal(pmqaOnly.security.requiredForCompletion, false);
  assert.equal(pmqaOnly.closed, true);
  assert.equal(pmqaOnly.security.closed, false);
  assert.equal(
    pmqaOnly.nextAction,
    "Review gate closed (required: PMQA); advisory Security is pending: Run Stage 2 Security review or record explicit Security N/A with reason",
  );

  // A failed advisory Security is surfaced but does not re-open the gate.
  const advisoryFailed = evaluateReviewGate(
    makeTask({
      reviews: rounds(reviewInput("PMQA", "PASS"), reviewInput("Security", "FAIL")),
    }),
    config,
  );
  assert.equal(advisoryFailed.closed, true);
  assert.match(advisoryFailed.nextAction, /advisory Security is failed/);
  assert.match(advisoryFailed.nextAction, /Address Security findings/);

  // Even a latched advisory circuit breaker leaves only an advisory message.
  const advisoryBreaker = evaluateReviewGate(
    makeTask({
      maxPmqaRounds: 3,
      maxSecurityRounds: 2,
      reviews: rounds(
        reviewInput("PMQA", "PASS"),
        reviewInput("Security", "FAIL"),
        reviewInput("Security", "FAIL"),
      ),
    }),
    config,
  );
  assert.equal(advisoryBreaker.security.circuitBreakerHit, true);
  // Overall breaker flag is an OR over both roles, required or not.
  assert.equal(advisoryBreaker.circuitBreakerHit, true);
  assert.equal(advisoryBreaker.closed, true);
  assert.match(advisoryBreaker.nextAction, /^Review gate closed \(required: PMQA\)/);
});

test("Security N/A needs no prior PMQA round when PMQA is advisory but Security is required", () => {
  for (const policy of ["auto", "skip"] as const) {
    const config = configWith({ security: policy }, { pmqa: false });
    assert.equal(requiredForCompletion(config, "PMQA"), false);
    assert.equal(requiredForCompletion(config, "Security"), true);

    // Nothing triggers Security, so the N/A is legal without a PMQA round.
    assert.doesNotThrow(() =>
      validateReviewRecord(
        makeTask(),
        config,
        reviewInput("Security", "N/A", { summary: "no security surface at all" }),
        whitelist(),
      ),
    );

    const gate = evaluateReviewGate(
      makeTask({
        reviews: rounds(reviewInput("Security", "N/A", { summary: "no security surface" })),
      }),
      config,
    );
    assert.deepEqual(gate.requiredRoles, ["Security"]);
    assert.equal(gate.security.status, "na");
    assert.equal(gate.closed, true);
    assert.match(gate.nextAction, /^Review gate closed \(required: Security\)/);
  }

  // A triggered Security still refuses the N/A path.
  const triggered = configWith({ security: "required" }, { pmqa: false });
  assert.throws(
    () =>
      validateReviewRecord(
        makeTask(),
        triggered,
        reviewInput("Security", "N/A", { summary: "no security surface" }),
      ),
    /review policy is "required"/i,
  );
});

test("a config marking both roles advisory fails closed and requires both", () => {
  const bothAdvisory: AgentPilotConfig = {
    ...DEFAULT_CONFIG,
    review: {
      pmqa: { ...DEFAULT_CONFIG.review.pmqa, requiredForCompletion: false },
      security: { ...DEFAULT_CONFIG.review.security, requiredForCompletion: false },
    },
  };

  assert.equal(requiredForCompletion(bothAdvisory, "PMQA"), true);
  assert.equal(requiredForCompletion(bothAdvisory, "Security"), true);

  const gate = evaluateReviewGate(
    makeTask({ reviews: rounds(reviewInput("PMQA", "PASS")) }),
    bothAdvisory,
  );
  assert.deepEqual(gate.requiredRoles, ["PMQA", "Security"]);
  assert.equal(gate.pmqa.requiredForCompletion, true);
  assert.equal(gate.security.requiredForCompletion, true);
  assert.equal(gate.closed, false);
  assert.equal(
    gate.nextAction,
    "Run Stage 2 Security review or record explicit Security N/A with reason",
  );

  // The PMQA-before-Security-N/A ordering guard stays armed too.
  assert.throws(
    () =>
      validateReviewRecord(
        makeTask(),
        bothAdvisory,
        reviewInput("Security", "N/A", { summary: "no security surface" }),
      ),
    /before Stage 1 PMQA has been recorded/i,
  );
});

test("recordReview assigns per-role round ordinals", () => {
  const { dir, store, runner } = tempStore("gate-per-role-rounds");
  const taskId = "20260101-per-role-rounds-0001";
  try {
    persistTask(store, makeTask({ taskId }));

    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(taskId, reviewInput("Security", "PASS"));
    runner.recordReview(taskId, reviewInput("PMQA", "PASS", { summary: "incremental PMQA re-review" }));

    const stored = store.getTask(taskId)!;
    assert.deepEqual(
      stored.reviews.map((round) => `${round.role}:${round.round}`),
      ["PMQA:1", "Security:1", "PMQA:2"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupTask ignores an open advisory role when the required role is closed", () => {
  const { dir, store, runner } = tempStore("gate-cleanup-advisory");
  const pendingAdvisoryId = "20260101-cleanup-advisory-pending";
  const failedAdvisoryId = "20260101-cleanup-advisory-failed";
  try {
    saveGlobalConfig(dir, { review: { security: { requiredForCompletion: false } } });

    persistTask(store, makeTask({ taskId: pendingAdvisoryId }));
    runner.recordReview(pendingAdvisoryId, reviewInput("PMQA", "PASS"));
    const gate = runner.getReviewGate(store.getTask(pendingAdvisoryId)!);
    assert.deepEqual(gate.requiredRoles, ["PMQA"]);
    assert.equal(gate.closed, true);
    const cleaned = runner.cleanupTask(pendingAdvisoryId);
    assert.ok(cleaned.task.cleanedUpAt);

    persistTask(store, makeTask({ taskId: failedAdvisoryId }));
    runner.recordReview(failedAdvisoryId, reviewInput("PMQA", "PASS"));
    runner.recordReview(failedAdvisoryId, reviewInput("Security", "FAIL"));
    const failedGate = runner.getReviewGate(store.getTask(failedAdvisoryId)!);
    assert.equal(failedGate.closed, true);
    const cleanedWithFailure = runner.cleanupTask(failedAdvisoryId);
    assert.ok(cleanedWithFailure.task.cleanedUpAt);

    // PMQA, being required, still blocks cleanup while it is open.
    const openPmqaId = "20260101-cleanup-advisory-pmqa-open";
    persistTask(store, makeTask({ taskId: openPmqaId }));
    runner.recordReview(openPmqaId, reviewInput("PMQA", "FAIL"));
    assert.throws(
      () => runner.cleanupTask(openPmqaId),
      /Close the required review gate\(s\) \(PMQA\) or pass force=true/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("maxRoundsFor resolves task per-role limits, legacy maxReviewRounds, and config fallback", () => {
  const cfg = mergeConfigs(DEFAULT_CONFIG, {
    review: { pmqa: { maxRounds: 5 }, security: { maxRounds: 4 } },
  });

  const taskExplicit = makeTask({ maxPmqaRounds: 2, maxSecurityRounds: 1, maxReviewRounds: 3 });
  assert.equal(maxRoundsFor(taskExplicit, cfg, "PMQA"), 2);
  assert.equal(maxRoundsFor(taskExplicit, cfg, "Security"), 1);

  const taskLegacy = { ...makeTask({ maxReviewRounds: 2 }) } as Record<string, unknown>;
  delete taskLegacy.maxPmqaRounds;
  delete taskLegacy.maxSecurityRounds;
  assert.equal(maxRoundsFor(taskLegacy as unknown as TaskRecord, cfg, "PMQA"), 2);
  assert.equal(maxRoundsFor(taskLegacy as unknown as TaskRecord, cfg, "Security"), 2);

  const taskMissing = { ...makeTask() } as Record<string, unknown>;
  delete taskMissing.maxPmqaRounds;
  delete taskMissing.maxSecurityRounds;
  delete taskMissing.maxReviewRounds;
  assert.equal(maxRoundsFor(taskMissing as unknown as TaskRecord, cfg, "PMQA"), 5);
  assert.equal(maxRoundsFor(taskMissing as unknown as TaskRecord, cfg, "Security"), 4);
});

function seedWorktreeTask(
  root: string,
  label: string,
  files: Array<{ path: string; content: string }>,
  opts: { forbiddenFiles?: string[]; mutateForbidden?: boolean } = {},
): {
  repo: string;
  dataDir: string;
  taskId: string;
  store: TaskStore;
  runner: AgentRunner;
  wt: { worktreePath: string; branch: string };
  baseCommit: string;
} {
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  const wtRoot = path.join(root, "_worktrees");

  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@example.com");
  for (const file of files) {
    fs.mkdirSync(path.join(repo, path.dirname(file.path)), { recursive: true });
    fs.writeFileSync(path.join(repo, file.path), file.content, "utf8");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  const baseCommit = git(repo, "rev-parse", "HEAD");

  const taskId = `20260101-wt-${label}`;
  const wt = createWorktree(repo, baseCommit, taskId, wtRoot);

  const store = new TaskStore(dataDir);
  const runner = new AgentRunner(store);
  const task = makeTask({
    taskId,
    cwd: repo,
    repoRoot: repo,
    isGitRepo: true,
    worktree: true,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    baseCommit,
    forbiddenFiles: opts.forbiddenFiles ?? [],
    taskKind: "feature",
  });
  store.createTask(task, "# brief\n");
  return { repo, dataDir, taskId, store, runner, wt, baseCommit };
}

test("recordReview blocks PASS/FAIL on a dirty worktree and auto-populates reviewedCommit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-record-"));
  try {
    const { repo, taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "record",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");

    assert.throws(
      () => runner.recordReview(taskId, reviewInput("PMQA", "PASS")),
      /uncommitted changes.*pilot_commit/i,
    );
    assert.equal(store.getTask(taskId)!.reviews.length, 0);

    const { commitSha } = commitWorktreeChanges(wt.worktreePath, "feat: bump value");

    const res = runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    const stored = store.getTask(taskId)!;
    assert.equal(stored.reviews.length, 1);
    assert.equal(stored.reviews[0].reviewedCommit, commitSha);
    assert.equal(res.reviewGate.pmqa.reviewedCommit, commitSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("commitTask refuses forbidden files and commits clean worktree changes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-commit-"));
  try {
    const { repo, taskId, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "commit",
      [
        { path: "index.ts", content: "export const a = 1;\n" },
        { path: "package.json", content: '{"name":"demo"}\n' },
      ],
      { forbiddenFiles: ["package.json"] },
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "package.json"), '{"name":"tampered"}\n', "utf8");

    assert.throws(
      () => runner.commitTask(taskId, { message: "feat: bump" }),
      /forbidden files modified: package\.json/i,
    );

    // Revert the forbidden file and commit only the allowed change.
    fs.writeFileSync(path.join(wt.worktreePath, "package.json"), '{"name":"demo"}\n', "utf8");
    const res = runner.commitTask(taskId, { message: "feat: bump" });
    assert.ok(res.commitSha);
    assert.equal(res.branch, `agent-pilot/${taskId}`);
    assert.equal(res.gitState.dirty, false);
    assert.equal(res.gitState.aheadCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeTask enforces a closed review gate and performs a local merge + cleanup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-merge-"));
  try {
    const { repo, taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "merge",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: bump value" });

    // Open gate: refuse to merge without force.
    assert.throws(() => runner.mergeTask(taskId, {}), /review gate is open/i);

    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(taskId, reviewInput("Security", "PASS"));
    assert.equal(runner.getReviewGate(store.getTask(taskId)!).closed, true);

    const res = runner.mergeTask(taskId, { strategy: "merge" });
    assert.equal(res.mode, "merge");
    assert.equal(res.targetBranch, "main");
    assert.equal(res.strategy, "merge");
    assert.ok(res.mergeCommit);
    assert.equal(res.removedWorktree, true);
    assert.equal(res.deletedBranch, true);
    const stored = store.getTask(taskId)!;
    assert.ok(stored.mergedAt);
    assert.equal(stored.mergedIntoBranch, "main");
    assert.equal(stored.mergeStrategy, "merge");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeTask rejects worktree HEAD newer than the latest passed review", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-fresh-"));
  try {
    const { taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "fresh",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: bump value" });

    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(taskId, reviewInput("Security", "PASS"));
    assert.equal(runner.getReviewGate(store.getTask(taskId)!).closed, true);

    // A newer commit after both reviews makes the latest review stale.
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 3;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: bump again" });

    assert.throws(
      () => runner.mergeTask(taskId, {}),
      /newer than the latest passed review/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeTask supports ff-only and squash strategies with auto cleanup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-ff-"));
  try {
    const { repo, taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "ff",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: bump value" });
    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(taskId, reviewInput("Security", "PASS"));

    const res = runner.mergeTask(taskId, { strategy: "ff-only" });
    assert.equal(res.mode, "merge");
    assert.equal(res.strategy, "ff-only");
    assert.equal(res.removedWorktree, true);
    assert.equal(res.deletedBranch, true);
    assert.equal(git(repo, "log", "-1", "--pretty=%s"), "feat: bump value");

    const stored = store.getTask(taskId)!;
    assert.equal(stored.mergeStrategy, "ff-only");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renderBriefMarkdown adds Git Hygiene & Branch Rules for worktree tasks", () => {
  const md = renderBriefMarkdown("T", { goal: "g" }, {
    worktree: true,
    branch: "agent-pilot/20260101-x",
    baseBranch: "main",
  });
  assert.ok(md.includes("## Git Hygiene & Branch Rules"));
  assert.ok(md.includes("agent-pilot/20260101-x"));
  assert.ok(md.includes("main"));

  const plain = renderBriefMarkdown("T", { goal: "g" });
  assert.ok(!plain.includes("## Git Hygiene & Branch Rules"));
});

test("dispatch enforces mandatory worktree isolation for write-capable tasks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-dispatch-mandatory-"));
  try {
    const store = new TaskStore(path.join(root, "data"));
    const runner = new AgentRunner(store);
    const nonGit = path.join(root, "plain");
    fs.mkdirSync(nonGit, { recursive: true });

    await assert.rejects(
      () =>
        runner.dispatch({
          title: "t",
          cwd: nonGit,
          tier: "small",
          worktree: false,
          toolProfile: "code",
          wait: false,
          brief: { goal: "g" },
        }),
      /Worktree isolation is mandatory/i,
    );

    await assert.rejects(
      () =>
        runner.dispatch({
          title: "t",
          cwd: nonGit,
          tier: "small",
          toolProfile: "custom",
          customTools: "bash",
          wait: false,
          brief: { goal: "g" },
        }),
      /Git repository with at least one commit/i,
    );

    await assert.rejects(
      () =>
        runner.dispatch({
          title: "t",
          cwd: nonGit,
          worktree: true,
          toolProfile: "read_only",
          wait: false,
          brief: { goal: "g" },
        }),
      /worktree=true requires a Git repository/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recordReview rejects a caller-supplied reviewedCommit that is not worktree HEAD", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-wt-revcommit-"));
  try {
    const { taskId, store, runner, wt, baseCommit } = seedWorktreeTask(
      path.join(root, "case"),
      "revcommit",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    const { commitSha } = commitWorktreeChanges(wt.worktreePath, "feat: bump value");
    const gitState = runner.getGitState(taskId);
    assert.equal(gitState.headCommit, commitSha);

    // A stale baseline commit must be rejected.
    assert.throws(
      () =>
        runner.recordReview(
          taskId,
          reviewInput("PMQA", "PASS", { reviewedCommit: baseCommit }),
        ),
      /does not match current worktree HEAD/,
    );

    // Symbolic refs must not be accepted as an audited commit either.
    assert.throws(
      () => runner.recordReview(taskId, reviewInput("PMQA", "PASS", { reviewedCommit: "HEAD" })),
      /does not match current worktree HEAD/,
    );

    assert.equal(store.getTask(taskId)!.reviews.length, 0);

    // The exact HEAD is accepted and the round is always bound to it.
    const ok = runner.recordReview(
      taskId,
      reviewInput("Security", "PASS", { reviewedCommit: commitSha }),
    );
    const stored = store.getTask(taskId)!;
    assert.equal(stored.reviews.length, 1);
    assert.equal(stored.reviews[0].reviewedCommit, commitSha);
    assert.equal(ok.reviewGate.security.reviewedCommit, commitSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeTask rejects Chain A: a newer PMQA pass cannot smuggle an un-reviewed triggered Security surface", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-chain-a-"));
  try {
    const { taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "chain-a",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    // C1: PMQA fails, Security passes at C1.
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: c1" });

    runner.recordReview(taskId, reviewInput("PMQA", "FAIL"));
    const securityPass = runner.recordReview(taskId, reviewInput("Security", "PASS"));
    assert.equal(securityPass.reviewGate.security.status, "passed");

    // C2: rework commit, then PMQA passes at C2 while flagging a security surface.
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 3;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: c2" });
    const headC2 = runner.getGitState(taskId).headCommit;
    assert.ok(headC2);

    const pmqaPass = runner.recordReview(
      taskId,
      reviewInput("PMQA", "PASS", { securitySurface: true, securitySurfaceReason: "new sink" }),
    );
    const gate = pmqaPass.reviewGate;
    // The gate looks closed: PMQA (C2) passed, Security (C1) passed.
    assert.equal(gate.closed, true);
    assert.equal(gate.securityTriggered, true);
    assert.equal(gate.pmqa.reviewedCommit, headC2);
    assert.notEqual(gate.security.reviewedCommit, headC2);

    // ...but Chain A must be blocked: Security never audited C2.
    assert.throws(
      () => runner.mergeTask(taskId, {}),
      /has commits newer than the latest Security review\. Run an incremental Security re-review before merging\./,
    );

    // A fresh incremental Security review at C2 unblocks the merge.
    runner.recordReview(taskId, reviewInput("Security", "PASS", { summary: "re-reviewed C2" }));
    assert.equal(runner.getGitState(taskId).headCommit, headC2);
    const merged = runner.mergeTask(taskId, { strategy: "merge" });
    assert.equal(merged.mode, "merge");
    assert.ok(store.getTask(taskId)!.mergedAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeTask still allows legitimate Security-only rework", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-sec-rework-"));
  try {
    const { taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "sec-rework",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    // C1: PMQA passes (flagging a security surface), Security fails.
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: c1" });
    const headC1 = runner.getGitState(taskId).headCommit;
    assert.ok(headC1);

    runner.recordReview(
      taskId,
      reviewInput("PMQA", "PASS", {
        securitySurface: true,
        securitySurfaceReason: "adds token handling",
      }),
    );
    runner.recordReview(
      taskId,
      reviewInput("Security", "FAIL", {
        findings: [
          {
            id: "Security-1",
            severity: "high",
            location: "src/token.ts:10",
            description: "token logged in plaintext",
          },
        ],
      }),
    );

    // C2: security-only rework, then an incremental Security re-review at C2.
    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 3;\n", "utf8");
    runner.commitTask(taskId, { message: "fix: stop logging token" });
    const headC2 = runner.getGitState(taskId).headCommit;
    assert.ok(headC2);
    assert.notEqual(headC2, headC1);

    runner.recordReview(
      taskId,
      reviewInput("Security", "PASS", {
        summary: "re-reviewed C2",
        dispositions: [{ findingId: "Security-1", status: "fixed", basis: "token redacted" }],
      }),
    );

    const gate = runner.getReviewGate(store.getTask(taskId)!);
    assert.equal(gate.closed, true);
    // PMQA's C1 pass is an ancestor of C2 and stays valid.
    assert.equal(gate.pmqa.status, "passed");
    assert.equal(gate.pmqa.reviewedCommit, headC1);
    assert.equal(gate.security.reviewedCommit, headC2);

    const merged = runner.mergeTask(taskId, { strategy: "merge" });
    assert.equal(merged.mode, "merge");
    assert.ok(store.getTask(taskId)!.mergedAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("commitTask, recordReview, and mergeTask fail closed when the worktree leaves the task branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-gate-branch-guard-"));
  try {
    const { taskId, store, runner, wt } = seedWorktreeTask(
      path.join(root, "case"),
      "branch-guard",
      [{ path: "index.ts", content: "export const a = 1;\n" }],
    );

    fs.writeFileSync(path.join(wt.worktreePath, "index.ts"), "export const a = 2;\n", "utf8");
    runner.commitTask(taskId, { message: "feat: c1" });
    runner.recordReview(taskId, reviewInput("PMQA", "PASS"));
    runner.recordReview(taskId, reviewInput("Security", "PASS"));
    assert.equal(runner.getReviewGate(store.getTask(taskId)!).closed, true);

    // Someone detaches the worktree HEAD.
    git(wt.worktreePath, "checkout", "--detach");
    assert.throws(
      () => runner.commitTask(taskId, { message: "feat: should not land" }),
      /detached HEAD/i,
    );
    assert.throws(
      () => runner.recordReview(taskId, reviewInput("PMQA", "PASS")),
      /detached HEAD/i,
    );
    assert.throws(() => runner.mergeTask(taskId, {}), /detached HEAD/i);

    // Read-only inspection still works while the branch is off.
    assert.doesNotThrow(() => runner.getGitState(taskId));

    // Switched to an unrelated branch: still fail closed.
    git(wt.worktreePath, "checkout", "-b", "not-the-task-branch");
    assert.throws(() => runner.mergeTask(taskId, {}), /but the task branch is/i);

    // Back on the task branch the merge proceeds.
    git(wt.worktreePath, "checkout", wt.branch);
    const merged = runner.mergeTask(taskId, { strategy: "merge" });
    assert.equal(merged.mode, "merge");
    assert.ok(store.getTask(taskId)!.mergedAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dispatch places tasks and worktrees under projects/<projectId> and overlap checks stay project-scoped", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-pilot-dispatch-project-"));
  // Fake engine binary that stays alive until stopped: keeps the tasks
  // `running` long enough to exercise overlap detection without launching
  // any real model.
  const fakeBin = path.join(root, "bin", "claude");
  fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
  fs.writeFileSync(
    fakeBin,
    "#!/usr/bin/env node\nsetTimeout(() => process.exit(0), 30000);\n",
    "utf8",
  );
  fs.chmodSync(fakeBin, 0o755);

  const makeRepo = (name: string): string => {
    const repo = path.join(root, name);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    return repo;
  };

  const store = new TaskStore(path.join(root, "data"));
  const runner = new AgentRunner(store);
  const prevClaudeBin = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = fakeBin;

  const dispatched: string[] = [];
  try {
    const repoA = makeRepo("repo-a");
    const repoB = makeRepo("repo-b");
    const identityA = resolveProject(repoA);
    const identityB = resolveProject(repoB);
    assert.notEqual(identityA.projectId, identityB.projectId);

    const t1 = await runner.dispatch({
      title: "project a task one",
      cwd: repoA,
      engine: "claude",
      tier: "small",
      model: "fake-model",
      toolProfile: "code",
      wait: false,
      brief: { goal: "g", allowedFiles: ["src/**"] },
    });
    dispatched.push(t1.taskId);

    // Physical placement lives under projects/<projectId>/, never the legacy
    // flat layout.
    assert.equal(t1.projectId, identityA.projectId);
    assert.equal(t1.projectRoot, identityA.projectRoot);
    assert.equal(
      t1.worktreePath,
      path.join(store.projectWorktreesRoot(identityA.projectId), t1.taskId),
    );
    assert.equal(fs.existsSync(t1.worktreePath!), true);
    assert.equal(
      fs.existsSync(path.join(store.taskDir(t1.taskId, identityA.projectId), "task.json")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(store.tasksRoot, t1.taskId)),
      false,
      "task data must not use the legacy flat layout",
    );
    assert.equal(fs.existsSync(path.join(store.worktreesRoot, t1.taskId)), false);
    assert.equal(fs.existsSync(store.projectMetaPath(identityA.projectId)), true);

    // Overlapping allowed files INSIDE the same project warn while t1 runs.
    const t2 = await runner.dispatch({
      title: "project a task two",
      cwd: repoA,
      engine: "claude",
      tier: "small",
      model: "fake-model",
      toolProfile: "code",
      wait: false,
      brief: { goal: "g", allowedFiles: ["src/overlapping.ts"] },
    });
    dispatched.push(t2.taskId);
    assert.equal(t2.projectId, identityA.projectId);
    assert.ok(
      t2.overlapWarnings.some((warning) => warning.includes(t1.taskId)),
      `expected an overlap warning against ${t1.taskId}, got: ${t2.overlapWarnings.join("; ")}`,
    );

    // The identical overlap in ANOTHER project must not warn: overlap checks
    // are scoped to the owning project only.
    const t3 = await runner.dispatch({
      title: "project b task",
      cwd: repoB,
      engine: "claude",
      tier: "small",
      model: "fake-model",
      toolProfile: "code",
      wait: false,
      brief: { goal: "g", allowedFiles: ["src/**"] },
    });
    dispatched.push(t3.taskId);
    assert.equal(t3.projectId, identityB.projectId);
    assert.deepEqual(t3.overlapWarnings, []);
    assert.equal(
      t3.worktreePath,
      path.join(store.projectWorktreesRoot(identityB.projectId), t3.taskId),
    );

    // Settle the fake workers so no child process outlives the temp directory.
    for (const taskId of dispatched) {
      await runner.stopTask(taskId);
    }
  } finally {
    if (prevClaudeBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prevClaudeBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
