import * as fs from "node:fs";
import type { UsageSummary } from "../types.js";

export const MAX_ARGS_LEN = 220;
export const MAX_RESULT_LEN = 320;
export const MAX_MSG_LEN = 400;

/** Hard cap for read-only local config files (1 MiB). */
export const MAX_LOCAL_CONFIG_BYTES = 1024 * 1024;

/** Maximum length accepted for a discovered model id. */
export const MAX_MODEL_ID_LEN = 256;

/**
 * Reject model ids that could be confused with CLI flags or inject junk into
 * argv / UI: leading `-`, embedded whitespace or control chars, or absurdly
 * long values.
 */
export function isAcceptableModelId(id: string): boolean {
  if (!id || id.length > MAX_MODEL_ID_LEN) return false;
  if (id.startsWith("-")) return false;
  return !/[\s\x00-\x1f\x7f]/.test(id);
}

/**
 * Read a regular file as UTF-8 text with a hard size cap.
 *
 * Returns `null` for missing paths, non-regular files (FIFOs, character/block
 * devices such as `/dev/zero`, sockets, directories) and files larger than
 * `maxBytes`. The open fd is `fstatSync`-ed before reading, and the size is
 * bounded by that fstat result, so there is no TOCTOU window between a path
 * stat and the read. `O_NONBLOCK` keeps FIFOs from blocking the caller.
 */
export function readBoundedTextFile(
  filePath: string,
  maxBytes: number = MAX_LOCAL_CONFIG_BYTES,
): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);

    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) return null;
    if (stat.size === 0) return "";

    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    // Missing, unreadable, or non-blocking read failure: silently ignore.
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures on already-broken descriptors.
      }
    }
  }
}

export function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * Compact one-line rendering of tool arguments for the timeline.
 * Prefers path/command/pattern display for standard CLI tool shapes.
 */
export function summarizeArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === "string") return truncate(args, MAX_ARGS_LEN);
  if (typeof args === "object") {
    const obj = args as Record<string, unknown>;
    if (typeof obj.path === "string") {
      const offsetText =
        typeof obj.offset === "number" || typeof obj.offset === "string"
          ? String(obj.offset)
          : "1";
      const limitText =
        typeof obj.limit === "number" || typeof obj.limit === "string"
          ? String(obj.limit)
          : "end";
      const range =
        obj.offset !== undefined || obj.limit !== undefined
          ? ` (${offsetText}:${limitText})`
          : "";
      return truncate(`${obj.path}${range}`, MAX_ARGS_LEN);
    }
    if (typeof obj.command === "string") {
      return truncate(obj.command, MAX_ARGS_LEN);
    }
    if (typeof obj.pattern === "string") {
      const suffix = typeof obj.path === "string" ? ` in ${obj.path}` : "";
      return truncate(`${obj.pattern}${suffix}`, MAX_ARGS_LEN);
    }
  }
  try {
    return truncate(JSON.stringify(args), MAX_ARGS_LEN);
  } catch {
    return undefined;
  }
}

/**
 * Extract a short preview from a tool result payload. Handles plain strings,
 * pi's `{ content: [{ type: "text", text }] }`, and Claude's content blocks.
 */
export function extractResultPreview(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === "string") return truncate(result, MAX_RESULT_LEN);
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      const texts = obj.content
        .filter(
          (c): c is { type: string; text: string } =>
            Boolean(
              c &&
                typeof c === "object" &&
                (c as { type?: unknown }).type === "text" &&
                typeof (c as { text?: unknown }).text === "string",
            ),
        )
        .map((c) => c.text);
      if (texts.length > 0) return truncate(texts.join("\n"), MAX_RESULT_LEN);
    }
    if (typeof obj.text === "string") return truncate(obj.text, MAX_RESULT_LEN);
    if (typeof obj.stdout === "string") return truncate(obj.stdout, MAX_RESULT_LEN);
    if (typeof obj.message === "string") return truncate(obj.message, MAX_RESULT_LEN);
  }
  try {
    return truncate(JSON.stringify(result), MAX_RESULT_LEN);
  } catch {
    return undefined;
  }
}

export function emptyUsage(): UsageSummary {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costTotal: 0,
  };
}

/**
 * Monotonic usage merge shared by all adapters: usage events are cumulative
 * snapshots, so the max observed value wins.
 */
export function mergeUsage(current: UsageSummary, next: UsageSummary): UsageSummary {
  return {
    input: Math.max(current.input, next.input),
    output: Math.max(current.output, next.output),
    cacheRead: Math.max(current.cacheRead, next.cacheRead),
    cacheWrite: Math.max(current.cacheWrite, next.cacheWrite),
    totalTokens: Math.max(current.totalTokens, next.totalTokens),
    costTotal: Math.max(current.costTotal, next.costTotal),
  };
}

export function numOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Shared text-block extraction for assistant message content arrays. */
export function extractAssistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      parts.push((item as { text: string }).text);
    }
  }
  const joined = parts.join("\n").trim();
  return joined || undefined;
}
