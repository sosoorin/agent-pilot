---
version: alpha
name: Agent Pilot Console
description: Minimalist developer console design system for the Agent Pilot MCP App, engineered for high information density, crisp status legibility, and seamless adaptation to Antigravity Light and Dark host themes.
colors:
  primary: "#2563eb"
  on-primary: "#ffffff"
  secondary: "#475569"
  tertiary: "#0f766e"
  neutral: "#f1f5f9"
  surface: "#ffffff"
  surface-subtle: "#f8fafc"
  surface-elevated: "#f1f5f9"
  on-surface: "#0f172a"
  on-surface-muted: "#475569"
  border-subtle: "#e2e8f0"
  border-strong: "#cbd5e1"
  inverse-bg: "#0f172a"
  inverse-fg: "#ffffff"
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
  dark-surface: "#0d1016"
  dark-surface-subtle: "#131720"
  dark-surface-elevated: "#1b212e"
  dark-on-surface: "#f1f5f9"
  dark-on-surface-muted: "#94a3b8"
  dark-border-subtle: "#252c3b"
  dark-border-strong: "#343e52"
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
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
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
  task-card:
    backgroundColor: "{colors.surface-subtle}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.md}"
    padding: "{spacing.lg}"
  task-card-selected:
    backgroundColor: "{colors.surface}"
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
    rounded: "{rounded.md}"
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

Agent Pilot Console is an Antigravity MCP App designed as a high-density, minimalist developer control plane inspired by Linear and Raycast. It prioritizes rapid triage of concurrent coding agents (`pi`, `claude`, `codex`, and native `agy`), crisp lifecycle gate visibility (`Plan Gate`, `PMQA`, and `Security`), and distraction-free inspection of timelines, diffs, and execution contracts inside narrow side panes as well as full-width views.

## Colors

The palette pairs restrained cool-slate neutrals with high-contrast semantic status tones. Every foreground/background token pair meets or exceeds WCAG AA (4.5:1). At runtime, core surface, text, border, and focus ring tokens dynamically bind to Antigravity host CSS variables (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`), using the tokens below as authoritative fallbacks.

- **Primary (`#2563eb`) & On-Primary (`#ffffff`)**: Reserved for focus rings, active selection indicators, clickable file links, and running-stage accents.
- **Inverse Action (`#0f172a` / `#ffffff`)**: Used for primary CTA buttons (`Send to Chat`, `Save Configuration`, `Approve Plan`, `Resume`) and active filter pills so primary actions stay crisp in both themes.
- **Surface Hierarchy (`#ffffff` / `#f8fafc` / `#f1f5f9`)**: Subtle tonal separation distinguishes the primary canvas, toolbar/sidebar chrome, and nested code/metadata blocks without heavy drop shadows.
- **Semantic Lifecycle Tones**:
  - **Info / Running (`#1d4ed8` on `#eff6ff`, dark `#93c5fd`)**: Live execution and active stages.
  - **Planning (`#0f766e` on `#f0fdfa`, dark `#5eead4`)**: Pre-execution Plan Gate and plan revisions.
  - **Success / Completed (`#15803d` on `#f0fdf4`, dark `#86efac`)**: Passing reviews, closed gates, and clean git trees.
  - **Warning / Blocked (`#b45309` on `#fffbeb`, dark `#fcd34d`)**: Escalations requiring user input, pending gates, and circuit-breaker advisories.
  - **Danger / Failed (`#b91c1c` on `#fef2f2`, dark `#fca5a5`)**: Worker failures, forbidden file violations, and permanent deletion guards.
  - **AGY Host Accent (`#6d28d9` on `#f5f3ff`, dark `#c4b5fd`)**: Distinguishes native Antigravity subagent stages from external CLI workers.

## Typography

Typography relies exclusively on local system UI sans-serif and monospace stacks—never external font CDNs—to comply with the MCP App `default-src 'none'` CSP.

- **Headlines (`headline-md`, `headline-sm`)**: Compact `15px` and `13.5px` semi-bold headings keep task titles and settings section headers scannable without wasting vertical space.
- **Body (`body-md` 13px, `body-sm` 12px)**: Balanced line height (`1.45`) for dense timeline descriptions, review findings, and plan prose.
- **Labels (`label-md`, `label-sm`)**: `11px` uppercase tracked labels (`0.04em`) organize panel headers and metadata subsections.
- **Monospace (`mono-md`, `mono-sm`)**: Used for task IDs, git SHAs, file paths, token counts, costs, diffs, and tool arguments, always paired with `tabular-nums` for vertical alignment.

## Layout

The console operates inside a viewport-locked `.shell` (`100%` height, no outer page scroll) structured around predictable spatial zones:

- **Top Bar & Filter Strip**: A compact single-row header housing brand identity, segmented `Tasks` / `Config` navigation, and global `Refresh`, followed by a project switcher and status pill strip.
- **Master-Detail Split (`.workspace`)**: A two-column CSS Grid (`minmax(260px, 320px) 1fr`) separating the scrollable task queue from the active detail pane. Below `680px` (narrow side-pane widths), it stacks vertically with a bounded top queue (`minmax(140px, 36%)`).
- **Detail Tabs & Persistent Resume Dock**: The detail pane pins its title/actions header and 5-tab bar (`Timeline`, `Diff`, `Brief`, `Plan`, `Review`), scrolls only `.tab-body`, and anchors the `.resume-bar` composer at the bottom.
- **Settings View**: Centered single-column container (`max-width: 820px`) grouped into cohesive `settings-section` cards.

## Elevation & Depth

Hierarchy is established through **1px hairline borders and tonal surface stepping** rather than heavy drop shadows:

- Flat cards (`surface-subtle` with `1px solid border-subtle`) sit cleanly on `surface`.
- Selected task cards and run selectors elevate via `surface` background, a `1px` `--ap-ring` border ring, and a crisp `3px` left accent indicator.
- Micro-shadows (`0 1px 2px rgba(0, 0, 0, 0.08)`) are restricted solely to active segmented-tab pills (`primary-tab`, `review-role-tab`) to signal tactile switch state.

## Shapes

The console uses tight, architectural corner radii aligned to control scale:

- **`xs` (`4px`)**: Inline code chips, blocked affected-file pills, and compact metadata tags.
- **`sm` (`6px`)**: Standard buttons, form inputs, selects, file rows, run selector rows, and code blocks.
- **`md` (`8px`)**: Task cards, segmented control tracks, group toggles, review/plan cards, and settings sections.
- **`full` (`9999px`)**: Status badges, filter pills, run jump chips, and requirement pills.

## Components

- **Topbar & Segmented Navigation**: Compact header with `AP` monogram badge, live/blocked indicator pills, segmented `Tasks` / `Config` switcher, and `Refresh` trigger.
- **Task Cards (Active vs. Settled Done)**: Active cards display title, status pill, and a compact metadata cluster (engine badges, live stage, project tag, tier, model, run/tool counts, and gate/plan pills). Settled Done tasks collapse into low-opacity single-row `.task-card-compact` entries with outcome tag and relative timestamp.
- **Detail Header & Structured KV Strip**: Action buttons follow strict hierarchy (`Send to Chat` primary, `Cleanup Worktree` / `Archive` neutral, `Delete…` subtle danger with an inline two-step `DeleteConfirmCard` alertdialog).
- **Gate Banners & Review Cards**: `Plan Gate` and `Review Gate` banners use a `4px` left semantic border (`success` when closed/ready, `warning` when open) and structured role chips.
- **Inputs & Resume Dock**: Crisp `1px` bordered controls with visible `:focus-visible` outlines (`2px solid` ring), disabled cursor states, and Enter-to-submit keyboard flow.

## Do's and Don'ts

- **Do** derive all colors, typography, radii, and spacing from `DESIGN.md` tokens and Antigravity host CSS variables (`--color-*`).
- **Do** ensure every custom status tint (including `planning`, `blocked`, and `agy`) has explicit dark-mode token pairs meeting WCAG AA contrast.
- **Do** use `tabular-nums` on timestamps, token counts, round counters, and diff line stats.
- **Don't** reference external font or asset URLs (e.g. Google Fonts); MCP App CSP enforces `default-src 'none'`.
- **Don't** place ad-hoc inline `style={{ ... }}` attributes in React JSX when a semantic CSS class belongs in `ui/src/styles/`.
- **Don't** hide focus rings on keyboard navigation; always style `:focus-visible` with the primary ring token.
