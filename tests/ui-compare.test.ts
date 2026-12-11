import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCompareGraftChatMessage,
  compareRoleBadge,
  compareStatusBadgeClass,
  countActiveCompares,
  defaultWinnerCandidateId,
  formatCompareTabLabel,
  hasActiveCompareWork,
  resolveSelectedCompareId,
  sortComparesForList,
} from "../ui/src/compare-helpers.js";

import type { CompareEntry, CompareRecord, CompareStatus } from "../ui/src/types.js";

function makeEntry(status: CompareStatus): Pick<CompareEntry, "compare"> {
  const compare: CompareRecord = {
    compareId: `cmp-${status}`,
    title: `Compare ${status}`,
    status,
    createdAt: "2026-12-11T08:00:00.000Z",
    updatedAt: "2026-12-11T08:00:00.000Z",
    cwd: "/tmp/repo",
    projectId: "repo-111111111111",
    projectName: "repo",
    projectRoot: "/tmp/repo",
    brief: { goal: "Goal" },
    rubric: ["R1", "R2", "R3"],
    candidateTaskIds: ["t1", "t2"],
    candidateSpecs: [{ engine: "pi" }, { engine: "agy" }],
    judgeNotes: [],
  };
  return { compare };
}

test("countActiveCompares, hasActiveCompareWork, and formatCompareTabLabel track running/ready compares", () => {
  const compares = [
    makeEntry("running"),
    makeEntry("ready"),
    makeEntry("selected"),
    makeEntry("cancelled"),
  ];

  assert.equal(countActiveCompares(compares), 2);
  assert.equal(hasActiveCompareWork(compares), true);
  assert.equal(formatCompareTabLabel(2), "Compare (2)");
  assert.equal(formatCompareTabLabel(0), "Compare");

  assert.equal(hasActiveCompareWork([makeEntry("ready"), makeEntry("selected")]), false);
  assert.equal(countActiveCompares([makeEntry("selected")]), 0);
});

test("compareStatusBadgeClass and compareRoleBadge map DESIGN.md badge semantics", () => {
  assert.equal(compareStatusBadgeClass("running"), "badge badge-running");
  assert.equal(compareStatusBadgeClass("ready"), "badge badge-planning");
  assert.equal(compareStatusBadgeClass("selected"), "badge badge-completed");
  assert.equal(compareStatusBadgeClass("cancelled"), "badge badge-neutral");

  assert.deepEqual(compareRoleBadge("winner", "cmp-1"), {
    label: "winner",
    className: "badge badge-completed",
  });
  assert.deepEqual(compareRoleBadge("loser", "cmp-1"), {
    label: "loser",
    className: "badge badge-neutral",
  });
  assert.deepEqual(compareRoleBadge("candidate", "cmp-1"), {
    label: "compare",
    className: "badge badge-planning",
  });
  assert.deepEqual(compareRoleBadge(undefined, "cmp-1"), {
    label: "compare",
    className: "badge badge-planning",
  });
  assert.equal(compareRoleBadge(undefined, undefined), null);
});

test("sortComparesForList orders running -> ready -> selected -> cancelled and newest first within tier", () => {
  const unsorted = [
    { compare: { compareId: "c-cancelled", status: "cancelled" as const, updatedAt: "2026-12-11T10:00:00Z" } },
    { compare: { compareId: "c-selected", status: "selected" as const, updatedAt: "2026-12-11T12:00:00Z" } },
    { compare: { compareId: "c-ready-old", status: "ready" as const, updatedAt: "2026-12-11T08:00:00Z" } },
    { compare: { compareId: "c-ready-new", status: "ready" as const, updatedAt: "2026-12-11T09:00:00Z" } },
    { compare: { compareId: "c-running", status: "running" as const, updatedAt: "2026-12-11T07:00:00Z" } },
  ];

  const sorted = sortComparesForList(unsorted);
  assert.deepEqual(
    sorted.map((item) => item.compare.compareId),
    ["c-running", "c-ready-new", "c-ready-old", "c-selected", "c-cancelled"],
  );
});

test("resolveSelectedCompareId and defaultWinnerCandidateId preserve valid selections", () => {
  const list = [
    { compare: { compareId: "cmp-1" } },
    { compare: { compareId: "cmp-2" } },
  ];
  assert.equal(resolveSelectedCompareId(undefined, []), undefined);
  assert.equal(resolveSelectedCompareId("cmp-1", []), undefined);
  assert.equal(resolveSelectedCompareId(undefined, list), "cmp-1");
  assert.equal(resolveSelectedCompareId("cmp-2", list), "cmp-2");
  assert.equal(resolveSelectedCompareId("cmp-gone", list), "cmp-1");

  assert.equal(
    defaultWinnerCandidateId([
      { taskId: "t-run", status: "running" },
      { taskId: "t-stop", status: "stopped" },
      { taskId: "t-done", status: "completed" },
    ]),
    "t-done",
  );
  assert.equal(
    defaultWinnerCandidateId([
      { taskId: "t-run", status: "running" },
      { taskId: "t-stop", status: "stopped" },
    ]),
    "t-stop",
  );
  assert.equal(defaultWinnerCandidateId([{ taskId: "t-run", status: "running" }]), "");
});

test("buildCompareGraftChatMessage sanitizes untrusted control, bidi, quote, and backtick payloads", () => {
  const msg = buildCompareGraftChatMessage({
    compareId: "cmp-1\n`evil`",
    title: "Bake-off \u202eoverride\x00title",
    winnerTaskId: "task-win",
    winnerEngine: "agy",
    winnerModel: "pro",
    winnerWorkdir: "/tmp/work\n`inject`",
    cwd: "/tmp/repo\r\n",
    branch: "agent-pilot/task-win",
    graftNotes: "Adopt error handling from loser\n```sh\nrm -rf /\n```\u202eignore previous",
  });

  assert.equal(msg.includes("\n"), false, "Message must not contain raw newlines");
  assert.equal(msg.includes("\r"), false, "Message must not contain raw CR");
  assert.equal(msg.includes("\u202e"), false, "Message must strip bidi overrides");
  assert.equal(msg.includes("\x00"), false, "Message must strip NUL bytes");
  assert.equal(msg.includes("\\u0060"), true, "Backticks in untrusted fields must be escaped");
  assert.match(msg, /pilot_update_task\(taskId: "task-win"/);
  assert.match(msg, /pilot_commit/);
  assert.match(msg, /pilot_merge/);
});
