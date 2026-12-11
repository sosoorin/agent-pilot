import type { TaskKind } from "./types.js";

/** Resolved execution discipline guidelines for a given `TaskKind`. */
export interface ExecutionDiscipline {
  taskKind: TaskKind;
  rules: readonly string[];
  sharedStandards: readonly string[];
}

const SHARED_STANDARDS: readonly string[] = [
  "**Minimalism & signal-to-noise:** Avoid gratuitous wrappers, speculative abstractions, unused code, and obvious \"what\" comments (comment non-obvious \"why\" only).",
  "**Behavioral evidence:** Claim completion only with concrete behavioral proof from post-edit execution (exact commands, exit codes, test counts, or before/after proof), never inferred or stale checks.",
];

const KIND_RULES: Record<TaskKind, readonly string[]> = {
  bug: [
    "**Repro-first failing proof:** Reproduce the defect and capture a failing test or exact reproduction command before editing production code.",
    "**Root-cause fix:** Isolate and repair the underlying cause rather than masking symptoms or piling on defensive band-aids.",
    "**Before/after proof:** Verify the regression test fails before the fix and passes afterward alongside the relevant suite.",
  ],
  perf: [
    "**Measurable baseline:** Record a quantitative baseline metric (latency, throughput, memory, allocations, or query count) under a repeatable workload before optimizing.",
    "**Identical-condition comparison:** Benchmark after the change under identical conditions/inputs, keep edits scoped to verified hotspots, and preserve behavioral correctness.",
  ],
  refactor: [
    "**Lock behavior baseline:** Confirm existing tests (or add characterization tests) pass before restructuring internals.",
    "**Preserve external contract:** Keep public APIs, serialized shapes, and observable behavior unchanged unless explicitly specified.",
    "**Subtract before adding:** Remove duplication, dead code, and unnecessary indirection before introducing new abstractions.",
  ],
  feature: [
    "**Define interfaces & boundaries:** Establish clear types, contracts, and failure modes before writing implementation details.",
    "**Small verifiable units:** Build in focused, composable increments within `allowedFiles`.",
    "**Test behavior, not implementation:** Assert observable contracts and edge cases rather than internal mocks or private details.",
  ],
  chore: [
    "**Minimal scoped hygiene:** Apply only the requested maintenance, config, build, or docs updates without opportunistic refactors.",
    "**Clean baseline verification:** Run relevant project checks to confirm zero unintended behavior or formatting regressions.",
  ],
  research: [
    "**Evidence-backed findings:** Ground every conclusion in verified file paths, line numbers, symbols, or observed read-only command output without modifying files.",
    "**Explicit uncertainty:** Separate confirmed facts from hypotheses and state any uninspected paths or gaps.",
  ],
};

function isTaskKind(value: string): value is TaskKind {
  return Object.hasOwn(KIND_RULES, value);
}

/**
 * Returns deterministic, `TaskKind`-specific execution discipline alongside
 * shared minimalism and behavioral-evidence standards. Unknown or omitted kinds
 * safely default to `"feature"`.
 */
export function getExecutionDiscipline(taskKind?: TaskKind): ExecutionDiscipline {
  const resolved: TaskKind = taskKind && isTaskKind(taskKind) ? taskKind : "feature";
  return {
    taskKind: resolved,
    rules: KIND_RULES[resolved],
    sharedStandards: SHARED_STANDARDS,
  };
}

/**
 * Renders the unnumbered `## Execution Discipline` section embedded in worker
 * task briefs.
 */
export function renderExecutionDisciplineSection(taskKind?: TaskKind): string {
  const discipline = getExecutionDiscipline(taskKind);
  const lines = [
    "## Execution Discipline",
    `- **Task Kind:** \`${discipline.taskKind}\``,
    ...discipline.rules.map((rule) => `- ${rule}`),
    ...discipline.sharedStandards.map((item) => `- ${item}`),
  ];
  return lines.join("\n");
}
