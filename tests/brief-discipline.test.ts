import assert from "node:assert/strict";
import test from "node:test";
import {
  getExecutionDiscipline,
  renderExecutionDisciplineSection,
} from "../src/brief-discipline.js";
import { renderBriefMarkdown } from "../src/runner.js";
import type { TaskKind } from "../src/types.js";

test("getExecutionDiscipline defaults to feature and covers every TaskKind deterministically", () => {
  const defaulted = getExecutionDiscipline(undefined);
  assert.equal(defaulted.taskKind, "feature");
  assert.deepEqual(defaulted, getExecutionDiscipline("feature"));

  const legacyFallback = getExecutionDiscipline("legacy_unknown" as unknown as TaskKind);
  assert.equal(legacyFallback.taskKind, "feature");
  assert.deepEqual(legacyFallback, defaulted);

  const expectedMarkers: Record<TaskKind, RegExp> = {
    bug: /Repro-first.*Root-cause.*Before\/after/s,
    perf: /Measurable baseline.*Identical-condition/s,
    refactor: /Lock behavior baseline.*Preserve external contract.*Subtract before adding/s,
    feature: /Define interfaces.*Small verifiable units.*Test behavior, not implementation/s,
    chore: /Minimal scoped hygiene/i,
    research: /Evidence-backed findings/i,
  };

  for (const [kind, pattern] of Object.entries(expectedMarkers) as Array<[TaskKind, RegExp]>) {
    const discipline = getExecutionDiscipline(kind);
    assert.equal(discipline.taskKind, kind);
    assert.ok(discipline.rules.length >= 2, `${kind} must have concrete discipline rules`);
    assert.ok(discipline.sharedStandards.length >= 2, `${kind} must include shared standards`);

    const rendered = renderExecutionDisciplineSection(kind);
    assert.ok(rendered.startsWith("## Execution Discipline\n"));
    assert.ok(rendered.includes(`- **Task Kind:** \`${kind}\``));
    assert.match(rendered, pattern);
    assert.match(rendered, /Minimalism & signal-to-noise/i);
    assert.match(rendered, /Behavioral evidence/i);
  }
});

test("renderBriefMarkdown embeds Execution Discipline, behavioral reporting, and sanitized evidenceRequirement without shifting section numbers", () => {
  const featureBrief = renderBriefMarkdown(
    "Brief numbering check",
    {
      goal: "Add capability",
      evidenceRequirement: "Run\u001b[31m before/after\u202e\nVerify output",
      extraContext: "Context note",
    },
    {
      worktree: true,
      branch: "agent-pilot/20261211-test",
      baseBranch: "main",
    },
  );

  // Numbered headings 1..7 remain intact while Execution Discipline & Git Hygiene are unnumbered.
  assert.ok(featureBrief.includes("## 5. Verification Command & Reporting"));
  assert.ok(featureBrief.includes("1. Files created or modified;"));
  assert.match(featureBrief, /2\. Exact verification commands run, exit codes, and test counts.*behavioral evidence/i);
  assert.ok(featureBrief.includes("3. Any remaining assumptions or risks (or 'None')."));
  assert.ok(featureBrief.includes("## 6. Escalation & Uncertainty Protocol"));
  assert.ok(featureBrief.includes("## Execution Discipline\n- **Task Kind:** `feature`"));
  assert.ok(featureBrief.includes("## Git Hygiene & Branch Rules"));
  assert.ok(featureBrief.includes("## 7. Additional Context"));
  assert.ok(!featureBrief.includes("## 8."));

  // evidenceRequirement is sanitized (ANSI/bidi stripped, newlines preserved).
  assert.ok(featureBrief.includes("### Required Behavioral Evidence\nRun before/after\nVerify output"));

  // Explicit perf taskKind injects perf discipline.
  const perfBrief = renderBriefMarkdown("Optimize parser", {
    goal: "Reduce allocations",
    taskKind: "perf",
  });
  assert.ok(perfBrief.includes("## Execution Discipline\n- **Task Kind:** `perf`"));
  assert.match(perfBrief, /Measurable baseline/);
  assert.ok(!perfBrief.includes("### Required Behavioral Evidence"));

  // ANSI/bidi-only or whitespace-only evidenceRequirement must NOT emit an empty heading.
  for (const emptyLike of ["   \n  ", "\u001b[31m\u202e   \u001b[0m"]) {
    const rendered = renderBriefMarkdown("Empty evidence check", {
      goal: "Do work",
      evidenceRequirement: emptyLike,
    });
    assert.equal(rendered.includes("### Required Behavioral Evidence"), false);
  }
});
