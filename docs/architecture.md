[← Back to README](../README.md)

# Architecture, Storage & Console

## Process Orchestration

- Spawns each CLI engine (`pi`, `claude`, `codex`, `agy-cli`) via `argv` arrays (no shell interpolation).
- Isolates user-level extensions/context by default (`defaults.isolateContext: true`).
- Verifies true completion semantics per engine instead of trusting exit code `0`.

## Project Isolation & Storage

Every task is bound to exactly one **project** — the Git repository (or plain directory) containing the required `cwd`:

- **Main worktree resolution**: A project is identified by the canonical main worktree root — the first `worktree <path>` entry of `git worktree list --porcelain` (falling back to `git rev-parse --show-toplevel`), canonicalized with `fs.realpathSync`. Dispatching from a repository subdirectory or a **linked Git worktree** therefore lands in the same project as the main checkout, while `headCommit` / `branch` / `dirty` still accurately inspect the actual `cwd`.
- **Stable project id**: `projectId` is `<basename-slug>-<12-hex sha256 of the canonical project root>` (e.g. `agent-pilot-8ac1e04b2f19`), so identical roots always map to one project and sibling directories never collide.
- **Physical layout** under `${PLUGIN_DATA}`:

  ```
  <dataDir>/
  ├── projects/
  │   └── <projectId>/
  │       ├── project.json                 # { projectId, projectName, projectRoot, isGitRepo }
  │       ├── compares/<compareId>.json    # cross-engine bake-off comparisons & rubric state
  │       ├── tasks/<taskId>/              # task.json, brief.md, events.jsonl, stderr.log, sessions/
  │       └── worktrees/<taskId>/          # isolated agent-pilot/<taskId> Git worktrees
  ├── config.json
  └── tasks/                               # legacy flat layout (auto-migrated on boot)
  ```

- **Boot migration**: On server start, `migrateLegacyTasks()` runs **before** worktree reconciliation and idempotently moves any legacy `<dataDir>/tasks/<taskId>` directories into `projects/<projectId>/tasks/<taskId>` — rewriting `sessionDir` / `sessionFile` paths that lived under the legacy task directory, never moving existing Git worktrees (their backlinks stay intact), skipping symlinks and malformed entries safely, and never overwriting an already-migrated target. Boot never crashes on a single malformed legacy entry; errors are logged instead.
- **Strict tool scoping**: `pilot_status` / `pilot_diff` / `pilot_compare*` / review tools resolve `cwd` to the canonical project and reject tasks or comparisons from other projects (the error never names the other project). Compare records validate `compareId` path segments and refuse symlinked `compares/` directories or `<compareId>.json` files via `fs.lstatSync`. `pilot_console` and `app_list_tasks` return `projects[]` summaries (task counts, archived counts, running/blocked indicators, `projectRoot`) and filter tasks by the selected project or the `All Projects` view.

## Task Lifecycle (Active / Done / Archived & Guarded Delete)

Settled completed tasks (merged/cleaned worktrees, completed research tasks, or closed review gates) automatically move into a collapsible **Done** drawer in the console sidebar so blocked, running, failed, and pending-closeout tasks stay prioritized at the top. From the console you can:

- Switch between `Active`, `Done`, and `Archived` views (plus `Planning` filtering).
- Archive/unarchive individual tasks or batch-archive settled tasks (`app_archive_task` / `app_archive_completed`).
- Permanently delete non-running tasks whose worktrees have been cleaned up (`app_delete_task`, fail-closed behind explicit confirmation plus symlink/path-traversal checks).

## Desktop Console

The interactive MCP App opens in Antigravity's side pane (`aux_pane`) and left sidebar (`global`) with live auto-refresh:

- **Project Switcher & Lifecycle Sidebar**: `All Projects` view plus per-project task counts, running/blocked indicators, and project root path; prioritized **Active** list and collapsible **Done** drawer rendering settled tasks as compact muted rows; **Active / Done / Archived / Planning** filters.
- **Task Controls**: Engine badges, `Timeline / Diff / Brief / Plan / Review` tabs, clickable changed files, stop/resume controls (including tier escalation), worktree cleanup, compare membership/role badges with direct jump to Compare view, and one-click `Send to Chat` (including the required `cwd` in generated hints).
- **Compare View**: Top-level `Compare` tab with active comparison count badge, sorted comparison queue (`running` / `ready` / `selected` / `cancelled`), rubric & judge notes display, side-by-side candidate cards with expandable file stats and unified patch previews, `Select Winner` + `Graft Notes` promotion form (cleaning and archiving losing worktrees), sanitized `Send to Chat` button for native `agy` graft rework, and `Inspect in Tasks` / `Open Winner in Tasks` navigation.
- **Config View**: Detected-engine strip showing installed engines and per-stage routing controls.
- **Plan Tab**: Surfaces the Plan Gate banner, inline Intake Gate approval/revision form (with circuit-breaker override when hit), versioned `PlanSpec` viewer (`v1..vN`), and `CARD_REVIEW` rounds.
- **Review Tab**: Shows a slim gate banner (`Gate closed` / `Gate open`, `Required: ...`, per-role `status` / `rounds` / `fails/maxRounds`, overall `nextAction`, circuit-breaker warning) followed by a persistent `PMQA | Security` sub-tab switcher (`PMQA 1r · 0/3`, `Security 0r · 0/3`). Each panel renders its own gate card (status, policy, `required` / `advisory`, `Closed` / `Open`, `rounds`, `failCount` / `maxRounds`, per-role `nextAction`, and `N/A` reason), role-filtered unresolved items, and role-filtered rounds (`Round N · engine (model)`). The Security panel also shows `securityTriggered` / `securityTriggerReason`; the PMQA panel also shows the latest round's `securitySurface` metadata. Task list cards and the Review tab label (`Review (PMQA N · Sec M)`) display PMQA and Security counts separately.
