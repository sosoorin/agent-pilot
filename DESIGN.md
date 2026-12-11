---
version: alpha
name: Agent Pilot Console
description: Restrained Google Labs Atmospheric Glass design system for the Agent Pilot MCP App, balancing layered frosted depth, high-legibility Light Frost and Dark Midnight palettes, crisp gate semantics, and strict default-src 'none' CSP compliance.
colors:
  primary: "#2563eb"
  on-primary: "#ffffff"
  secondary: "#475569"
  tertiary: "#0f766e"
  neutral: "#e6edf9"
  surface: "#edf2fb"
  surface-subtle: "#f7faff"
  surface-elevated: "#e2eaf7"
  on-surface: "#0f172a"
  on-surface-muted: "#475569"
  border-subtle: "#d3deef"
  border-strong: "#b6c7e2"
  inverse-bg: "#0f172a"
  inverse-fg: "#f8fafc"
  info: "#1d4ed8"
  info-bg: "#eff6ff"
  planning: "#0f766e"
  planning-bg: "#f0fdfa"
  success: "#15803d"
  success-bg: "#f0fdf4"
  warning: "#b45309"
  warning-bg: "#fffbeb"
  danger: "#b91c1c"
  danger-bg: "#fef2f2"
  error: "#b91c1c"
  accent-agy: "#6d28d9"
  accent-agy-bg: "#f5f3ff"
  dark-surface: "#0b1326"
  dark-surface-subtle: "#131c31"
  dark-surface-elevated: "#171f33"
  dark-on-surface: "#e8eefc"
  dark-on-surface-muted: "#9eb2d4"
  dark-border-subtle: "#263452"
  dark-border-strong: "#36496e"
  dark-info: "#93c5fd"
  dark-planning: "#5eead4"
  dark-success: "#86efac"
  dark-warning: "#fcd34d"
  dark-danger: "#fca5a5"
  dark-accent-agy: "#c4b5fd"
typography:
  headline-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.01em
  headline-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 13.5px
    fontWeight: 600
    lineHeight: 1.35
  body-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.45
  body-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.45
  label-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1.25
  label-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif
    fontSize: 11px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: 0.04em
  mono-md:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
  mono-sm:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.4
rounded:
  none: 0px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 10px
  xl: 12px
  full: 9999px
spacing:
  xxs: 2px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  xl: 16px
  xxl: 24px
components:
  button-primary:
    backgroundColor: "{colors.inverse-bg}"
    textColor: "{colors.inverse-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-secondary:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-accent:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  badge-neutral:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-running:
    backgroundColor: "{colors.info-bg}"
    textColor: "{colors.info}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-planning:
    backgroundColor: "{colors.planning-bg}"
    textColor: "{colors.planning}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-completed:
    backgroundColor: "{colors.success-bg}"
    textColor: "{colors.success}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-blocked:
    backgroundColor: "{colors.warning-bg}"
    textColor: "{colors.warning}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-failed:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  badge-agy:
    backgroundColor: "{colors.accent-agy-bg}"
    textColor: "{colors.accent-agy}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
  glass-panel:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.xl}"
    padding: "{spacing.lg}"
  glass-chrome:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.lg}"
    padding: "{spacing.md}"
  task-card:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.lg}"
  task-card-selected:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.lg}"
  surface-elevated:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.on-surface-muted}"
    rounded: "{rounded.sm}"
    padding: "{spacing.md}"
  border-subtle:
    backgroundColor: "{colors.border-subtle}"
  border-strong:
    backgroundColor: "{colors.border-strong}"
  surface-dark:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-on-surface}"
    rounded: "{rounded.xl}"
  surface-dark-subtle:
    backgroundColor: "{colors.dark-surface-subtle}"
    textColor: "{colors.dark-on-surface-muted}"
    rounded: "{rounded.md}"
  surface-dark-elevated:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-on-surface}"
    rounded: "{rounded.sm}"
  border-dark-subtle:
    backgroundColor: "{colors.dark-border-subtle}"
  border-dark-strong:
    backgroundColor: "{colors.dark-border-strong}"
  badge-dark-info:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-info}"
    rounded: "{rounded.full}"
  badge-dark-planning:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-planning}"
    rounded: "{rounded.full}"
  badge-dark-success:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-success}"
    rounded: "{rounded.full}"
  badge-dark-warning:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-warning}"
    rounded: "{rounded.full}"
  badge-dark-danger:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-danger}"
    rounded: "{rounded.full}"
  badge-dark-agy:
    backgroundColor: "{colors.dark-surface-elevated}"
    textColor: "{colors.dark-accent-agy}"
    rounded: "{rounded.full}"
---

# Agent Pilot Console Design System

## Overview

Agent Pilot Console is an Antigravity MCP App designed around a restrained, developer-focused **Google Labs Atmospheric Glass** language. Built for high-density orchestration of concurrent CLI workers (`pi`, `claude`, `codex`) and native Antigravity subagents (`agy`), it pairs luminous mist-blue and deep-midnight atmospheric canvases with floating frosted panes, hairline inner edge highlights, and high-legibility reading surfaces across both narrow side-panes and wide desktop windows.

## Colors

The dual-theme palette pairs **Light Frost Glass** and **Dark Midnight Glass** atmospheric foundations with WCAG AA (>= 4.5:1) semantic status tones. Core tokens bridge seamlessly to Antigravity host CSS variables (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`) while keeping `.shell::before` radial ambient gradients and glass layer tokens legible under both host-provided and fallback themes.

- **Light Frost Glass (`#edf2fb` / `#f7faff` / `#e2eaf7`)**: Cool atmospheric mist canvas (`surface`) behind translucent frosted panels (`surface-subtle` with specular edge highlights) and quiet slate controls (`surface-elevated`, `neutral: #e6edf9`). Primary ink (`#0f172a`) and muted slate (`#475569`) sit behind hairline frost borders (`#d3deef`, `#b6c7e2`).
- **Dark Midnight Glass (`#0b1326` / `#131c31` / `#171f33`)**: Deep midnight navy canvas (`#0b1326`) supporting layered midnight panels (`#131c31`, `#171f33`), crisp sky-tinted text (`#e8eefc`, `#9eb2d4`), and subtle indigo-slate hairlines (`#263452`, `#36496e`).
- **Primary (`#2563eb`) & Inverse Action (`#0f172a` / `#f8fafc`)**: Cobalt blue drives `:focus-visible` outlines, active task selection accents, clickable file links, and running lifecycle stages; inverse ink drives primary CTA buttons and active filter pills.
- **Semantic Lifecycle Tones**:
  - **Info / Running (`#1d4ed8` on `#eff6ff`, dark `#93c5fd`)**: Active execution, live stage badges, and tool progress.
  - **Planning (`#0f766e` on `#f0fdfa`, dark `#5eead4`)**: Pre-execution Plan Gate, planner rounds, and revision states.
  - **Success / Completed (`#15803d` on `#f0fdf4`, dark `#86efac`)**: Passing PMQA/Security checks, closed gates, clean git trees, and diff additions.
  - **Warning / Blocked (`#b45309` on `#fffbeb`, dark `#fcd34d`)**: Blocked escalations requiring user decisions, pending gates, and circuit-breaker advisories.
  - **Danger / Failed (`#b91c1c` on `#fef2f2`, dark `#fca5a5`)**: Worker failures, forbidden file violations, diff deletions, and permanent deletion dialogs.
  - **AGY Host Accent (`#6d28d9` on `#f5f3ff`, dark `#c4b5fd`)**: Distinguishes native Antigravity subagent execution from external CLI workers.

## Typography

Typography uses local system UI sans-serif and monospace stacks exclusively—zero external font URLs or CDN links—to guarantee strict MCP App `default-src 'none'` CSP compliance.

- **Disciplined Body Hierarchy**: `headline-md` (`15px` / `600`) for task titles and section heads, `headline-sm` (`13.5px` / `600`) for brand/settings headings, `body-md` (`13px` / `400`) and `body-sm` (`12px` / `400`) at balanced `1.45` line height for timeline descriptions and prose.
- **Labels (`label-md` 12px, `label-sm` 11px)**: Compact semi-bold labels for buttons, filter pills, stage rail pills, and uppercase `0.04em`-tracked panel subheadings.
- **Monospace (`mono-md` 12px, `mono-sm` 11px)**: Applied to task IDs, SHAs, file paths, token counts, costs, diff line numbers/stats, and code/patch blocks with `font-variant-numeric: tabular-nums`.

## Layout

The console renders inside a viewport-locked `.shell` (`height: 100%`, `position: relative`, `isolation: isolate`) layered over a non-interactive `.shell::before` radial atmospheric backdrop:

- **Unified Top Chrome (`.topbar`)**: Single frosted glass header housing the luminous `AP` monogram mark, brand title, `Live` / `Needs Input` pills, inline Project Switcher (`<select id="project-switcher">`), segmented `Tasks` / `Config` nav, and `Refresh`.
- **Floating Glass Master-Detail Split (`.workspace`, `>= 720px`)**: A padded (`10px` gap/inset) two-column grid (`minmax(280px, 340px) 1fr`) pairing the floating `.task-queue-pane` (search input, lifecycle switcher, compact status sub-pills, and scrollable `.task-list`) with the floating `.detail-pane`.
- **Narrow / Mobile Single-Pane Switch (`< 720px`)**: Switches `.workspace` to single-column (`1fr`) showing either `.task-queue-pane` (`mobile-show-list`) or `.detail-pane` (`mobile-show-detail`, hiding the inactive pane with `display: none` for clean keyboard Tab reachability) with an inline `← Tasks` back button.
- **Detail Anatomy & Settings**: Pinned `.detail-header` (title, actions, clickable 5-stage Lifecycle Progress Rail, telemetry strip, collapsible Technical Details), accessible `role="tablist"` tabs, scrollable `.tab-body`, and frosted `.resume-bar` dock; `.settings-pane` centers configuration cards with a sticky frosted `.settings-actions-dock`.

## Elevation & Depth

Atmospheric Glass depth separates structural chrome from scrolling density without GPU overdraw:

- **Ambient Backdrop (`.shell::before`)**: Pure CSS multi-point radial mist gradients at `z-index: 0` (`pointer-events: none`) create atmospheric separation behind floating panels.
- **Structural Glass Chrome (`backdrop-filter: blur(14px)`)**: Applied strictly to `.topbar`, `.task-queue-pane`, `.detail-pane`, `.resume-bar`, `.settings-actions-dock`, and confirmation/escalation overlays—paired with `1px` `--ap-glass-border` edges and `1px` inset top specular `--ap-glass-highlight` lines.
- **Translucent List Cards (No Per-Card Blur)**: Repeating `.task-card`, `.task-card-compact`, and `.timeline-item` rows never apply `backdrop-filter`; they rely on lightweight translucent `--ap-glass-card` tints, `1px` borders, and a `3px` left semantic status rail (`[data-status]`).
- **Reading Glass Surfaces**: High-opacity `--ap-glass-reading` surfaces back `.code-block`, `.review-card`, `.review-gate-banner`, `.role-gate-card`, and `.diff-patch-view` for razor-sharp code and diff contrast.

## Shapes

Architectural corner radii scale cleanly across glass layers:

- **`xs` (`4px`)**: Inline code chips, technical metadata tags, and diff proportion micro-bars.
- **`sm` (`6px`)**: Buttons, inputs, selects, file rows, run selector rows, and code blocks.
- **`md` (`8px`)**: Task cards, segmented tracks, review/gate banners, escalation/delete cards, and lifecycle rail buttons.
- **`lg` (`10px`) / `xl` (`12px`)**: Floating `.task-queue-pane`, `.detail-pane`, and `.settings-section` glass containers (`12px`).
- **`full` (`9999px`)**: Status badges, filter pills, run jump chips, and gate status pills.

## Components

- **TopBar**: Frosted chrome bar with `AP` luminous badge, live/blocked status indicators, inline project switcher `<select>`, segmented `Tasks`/`Config` switch, and `Refresh`.
- **Task Queue Pane (`FilterBar` + `TaskList`)**: Sticky frosted search & lifecycle controls (`Active`, `Done`, `Archived` + compact status pills) over structured 3-row task cards (`data-status` accent rail, clamped title + status pill, engine/model/stage row, gate/plan badge + tabular metrics) and compact Done cards.
- **Task Detail Header & 5-Stage Lifecycle Rail**: Action hierarchy (`Send to Chat` primary, worktree/archive secondary, two-step `alertdialog` delete guard), interactive 5-stage progress rail (`Plan -> Implement -> PMQA -> Security -> Merge`) jumping directly to relevant tabs/roles, compact telemetry strip, and collapsible Technical Details disclosure.
- **Diff, Plan, Review & Timeline Tabs**: Reading-glass cards, file rows with add/del micro-proportion bars, line-classified unified patch viewer (`meta`, `hunk`, `add`, `del`, `context`), Plan intake gate controls, and `role="tablist"` PMQA/Security review cards.
- **Resume Bar & Settings Dock**: Sticky frosted bottom input dock and configuration cards with auto-fit Engine Discovery grid and grouped Stage Routing controls.

## Do's and Don'ts

- **Do** preserve strict `default-src 'none'` MCP App CSP compliance (no external font URLs, no CDN links, no external images, no `dangerouslySetInnerHTML`).
- **Do** restrict `backdrop-filter` to structural chrome, floating panes, sticky docks, and dialogs—never on repeating scrolling cards or timeline items.
- **Do** honor `@media (prefers-reduced-transparency: reduce)` (opaque solid fallbacks) and `@media (prefers-reduced-motion: reduce)`, keep `:focus-visible` rings crisp, and avoid `transition: all`.
- **Don't** render `task.prUrl` or any server-provided link without `isSafeHttpUrl` validation.
- **Don't** hide inactive mobile panes with CSS visual transforms alone—use `display: none` so keyboard Tab navigation stays trapped inside the visible pane.
