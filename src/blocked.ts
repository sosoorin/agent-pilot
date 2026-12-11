import type { BlockedInfo, BlockedReasonKind } from "./types.js";

/**
 * Sentinel a CLI worker prints at the end of its final response when it cannot
 * continue without a controller/user decision. Parsing is deliberately strict:
 * the block must be the last thing in the response so a worker that mentions
 * the sentinel mid-answer (or keeps working after printing it) is not marked
 * as blocked.
 */
export const BLOCKED_SENTINEL = "AGENT_PILOT_BLOCKED";

const MAX_QUESTION_LEN = 2000;
const MAX_OPTIONS = 10;
const MAX_OPTION_LEN = 500;
const MAX_AFFECTED_FILES = 50;
const MAX_AFFECTED_FILE_LEN = 512;

const PLACEHOLDER_QUESTION = /^<[^>]+>$/;

type BlockedKey = "reason" | "question" | "options" | "affected_files";

// A Map (not a plain object) so prototype names such as `toString` or
// `constructor` are rejected instead of resolving to inherited functions.
const KNOWN_KEYS = new Map<string, BlockedKey>([
  ["reason", "reason"],
  ["question", "question"],
  ["options", "options"],
  ["affected_files", "affected_files"],
]);

/** Advance past a CSI sequence's parameter/intermediate bytes to its final byte. */
function skipCsi(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) return i;
    if (code < 0x20 || code > 0x3f) return i - 1;
    i += 1;
  }
  return input.length - 1;
}

/** Advance past an OSC sequence body to its BEL or ESC \\ terminator. */
function skipOsc(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 0x07) return i;
    if (code === 0x1b && input.charCodeAt(i + 1) === 0x5c) return i + 1;
    i += 1;
  }
  return input.length - 1;
}

/**
 * Strip ANSI CSI/OSC escapes, ASCII C0/C1 controls (keeping `\n` only when the
 * field allows multi-line text), and Unicode Bidi overrides/isolates from
 * untrusted worker text. Manual O(n) scan: no backtracking regexes.
 */
export function sanitizeWorkerText(input: string, allowNewline: boolean): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);

    if (code === 0x1b) {
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) {
        i = skipCsi(input, i + 2);
        continue;
      }
      if (next === 0x5d) {
        i = skipOsc(input, i + 2);
        continue;
      }
      i += 1; // Drop ESC plus the following byte.
      continue;
    }
    if (code === 0x9b) {
      i = skipCsi(input, i + 1);
      continue;
    }
    if (code === 0x9d) {
      i = skipOsc(input, i + 1);
      continue;
    }

    if (code < 0x20) {
      if (allowNewline && code === 0x0a) out += "\n";
      continue;
    }
    if (code === 0x7f) continue; // DEL
    if (code >= 0x80 && code <= 0x9f) continue; // C1 controls

    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c
    ) {
      continue;
    }

    out += input[i];
  }
  return out;
}

function isSentinelLine(line: string): boolean {
  let text = line.trim();
  // Tolerate markdown emphasis and a trailing colon around the sentinel:
  // `AGENT_PILOT_BLOCKED`, `**AGENT_PILOT_BLOCKED**`, `AGENT_PILOT_BLOCKED:`.
  if (text.endsWith(":")) text = text.slice(0, -1).trim();
  if (text.length >= 4 && text.startsWith("**") && text.endsWith("**")) {
    text = text.slice(2, -2).trim();
  }
  if (text.endsWith(":")) text = text.slice(0, -1).trim();
  return text === BLOCKED_SENTINEL;
}

function parseKeyLine(line: string): { key: BlockedKey; value: string } | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const rawKey = line
    .slice(0, colon)
    .replace(/\*/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const key = KNOWN_KEYS.get(rawKey);
  if (!key) return null;
  return { key, value: line.slice(colon + 1).trim() };
}

/** Parse `- item`, `* item`, `1. item`, or `1) item` (O(line) regexes). */
function parseListItem(line: string): string | null {
  let rest: string | null = null;
  if (line.startsWith("- ") || line.startsWith("* ")) {
    rest = line.slice(2);
  } else {
    const match = /^(\d{1,9})[.)]\s+(.*)$/.exec(line);
    if (match && match[2] !== undefined) rest = match[2];
  }
  if (rest === null) return null;
  const item = rest.trim();
  return item.length > 0 ? item : null;
}

function normalizeReason(raw: string | null): BlockedReasonKind {
  if (!raw) return "other";
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (normalized) {
    case "forbidden_file":
    case "forbidden_files":
    case "forbidden":
      return "forbidden_file";
    case "ambiguous_requirement":
    case "ambiguous_requirements":
    case "ambiguous":
    case "ambiguity":
      return "ambiguous_requirement";
    case "missing_prerequisite":
    case "missing_prerequisites":
    case "missing_prereq":
    case "missing_dependency":
      return "missing_prerequisite";
    default:
      return "other";
  }
}

function clamp(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * Extract a structured blocked payload from a worker's final response.
 *
 * Uses a single linear pass over the response lines (no backtracking-prone
 * regexes) to keep parsing O(n) and ReDoS-safe on untrusted model output.
 */
export function parseBlockedResponse(
  finalResponse: string | undefined,
  detectedAt?: string,
): BlockedInfo | null {
  if (!finalResponse || !finalResponse.trim()) return null;

  const lines = finalResponse.split(/\r?\n/);

  // The *last* sentinel in the response wins; anything after its block must be
  // blank lines and at most one closing markdown fence.
  let sentinelIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined && isSentinelLine(line)) sentinelIndex = i;
  }
  if (sentinelIndex === -1) return null;

  let reasonRaw: string | null = null;
  const questionParts: string[] = [];
  const options: string[] = [];
  const affectedFiles: string[] = [];
  let currentField: BlockedKey | null = null;
  let sawClosingFence = false;

  const addOption = (value: string) => {
    if (options.length >= MAX_OPTIONS) return;
    options.push(clamp(sanitizeWorkerText(value, false), MAX_OPTION_LEN));
  };
  const addAffectedFile = (value: string) => {
    if (affectedFiles.length >= MAX_AFFECTED_FILES) return;
    affectedFiles.push(clamp(sanitizeWorkerText(value, false), MAX_AFFECTED_FILE_LEN));
  };
  const addAffectedList = (value: string) => {
    const clean = sanitizeWorkerText(value, false);
    let start = 0;
    for (let i = 0; i <= clean.length; i += 1) {
      // Break before splitting/allocating more items than the cap allows.
      if (affectedFiles.length >= MAX_AFFECTED_FILES) return;
      if (i === clean.length || clean[i] === ",") {
        const item = clean.slice(start, i).trim();
        if (item) addAffectedFile(item);
        start = i + 1;
      }
    }
  };

  for (let i = sentinelIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();

    if (sawClosingFence) {
      // Only blank lines may follow the closing fence.
      if (trimmed !== "") return null;
      continue;
    }

    if (trimmed === "") {
      // A blank line closes a multi-line question but is otherwise harmless.
      if (currentField === "question") currentField = null;
      continue;
    }

    if (trimmed.startsWith("```")) {
      sawClosingFence = true;
      currentField = null;
      continue;
    }

    const keyed = parseKeyLine(trimmed);
    if (keyed) {
      currentField = keyed.key;
      switch (keyed.key) {
        case "reason":
          reasonRaw = keyed.value;
          break;
        case "question":
          if (keyed.value) questionParts.push(keyed.value);
          break;
        case "options":
          if (keyed.value) addOption(keyed.value);
          break;
        case "affected_files":
          if (keyed.value) addAffectedList(keyed.value);
          break;
      }
      continue;
    }

    if (currentField === "question") {
      questionParts.push(trimmed);
      continue;
    }

    if (currentField === "options" || currentField === "affected_files") {
      const item = parseListItem(trimmed);
      if (item === null) return null;
      if (currentField === "options") addOption(item);
      else addAffectedFile(item);
      continue;
    }

    // Non-blank prose after the block's fields -> the sentinel was mid-response.
    return null;
  }

  const question = clamp(
    sanitizeWorkerText(questionParts.join("\n"), true).trim(),
    MAX_QUESTION_LEN,
  );
  if (!question || PLACEHOLDER_QUESTION.test(question)) return null;

  const info: BlockedInfo = {
    reason: normalizeReason(reasonRaw),
    question,
    options,
    detectedAt: detectedAt ?? new Date().toISOString(),
  };
  if (affectedFiles.length > 0) info.affectedFiles = affectedFiles;
  return info;
}
