/**
 * Opt-in cached recent-file excerpts for checkpoint compaction output.
 *
 * Excerpts come exclusively from previously returned, successful `read` tool
 * results on the branch. No filesystem access is performed, failed/refused
 * reads fence off earlier evidence for the same path, and paths at or after
 * the kept cut point are excluded so verbatim tail content is not duplicated.
 */
import path from "node:path";
import type { Entry } from "../ledger/types.js";
import { estimateStringTokens } from "../tokens.js";
import { fitTextToTokens } from "./budget.js";

export const RESTORE_RECENT_FILES_MAX_FILES = 3;
export const RESTORE_RECENT_FILE_MAX_TOKENS = 1_200;
export const RESTORE_RECENT_FILES_TOTAL_TOKENS = 3_600;

interface ReadCall {
  order: number;
  callId: string;
  path: string;
  displayPath: string;
  args: Record<string, unknown>;
  status: "pending" | "ok" | "error";
  text?: string;
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") {
    const text = content.trim();
    return text && !text.includes("\0") ? text : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter(
      (block): block is { type: string; text: string } =>
        !!block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text && !text.includes("\0") ? text : undefined;
}

function readArguments(args: unknown): Record<string, unknown> | undefined {
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined;
}

function safeReadArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["path", "offset", "limit"] as const) {
    const value = args[key];
    if (key === "path" && typeof value === "string") out.path = value;
    if (
      (key === "offset" || key === "limit") &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      out[key] = value;
    }
  }
  return out;
}

function collectLatestReads(
  entries: readonly Entry[],
  options: { cwd?: string; firstKeptEntryId?: string },
): ReadCall[] {
  const callsById = new Map<string, ReadCall>();
  const latestByPath = new Map<string, ReadCall>();
  let order = 0;
  for (const entry of entries) {
    if (options.firstKeptEntryId && entry.id === options.firstKeptEntryId) break;
    if (entry?.type !== "message") continue;
    const message = entry.message as
      | {
          role?: unknown;
          content?: unknown;
          toolCallId?: unknown;
          toolName?: unknown;
          isError?: unknown;
        }
      | undefined;
    if (!message || typeof message !== "object") continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content as Array<{
        type?: unknown;
        id?: unknown;
        name?: unknown;
        arguments?: unknown;
      }>) {
        if (!block || block.type !== "toolCall" || block.name !== "read") continue;
        if (typeof block.id !== "string" || !block.id) continue;
        const args = readArguments(block.arguments);
        const rawPath = args?.path;
        if (!args || typeof rawPath !== "string" || !rawPath.trim()) continue;
        const resolved = path.resolve(options.cwd ?? process.cwd(), rawPath);
        const call: ReadCall = {
          order: order++,
          callId: block.id,
          path: resolved,
          displayPath: rawPath,
          args: safeReadArgs(args),
          status: "pending",
        };
        callsById.set(call.callId, call);
        latestByPath.set(resolved, call);
      }
      continue;
    }
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const call = callsById.get(message.toolCallId);
    if (!call || message.toolName !== "read") continue;
    if (message.isError === true) {
      call.status = "error";
      continue;
    }
    const text = contentText(message.content);
    if (!text) {
      call.status = "error";
      continue;
    }
    call.status = "ok";
    call.text = text;
  }
  return [...latestByPath.values()]
    .filter((call) => call.status === "ok" && call.text)
    .sort((a, b) => b.order - a.order);
}

export interface RecentWorkingSetOptions {
  enabled: boolean;
  cwd?: string;
  firstKeptEntryId?: string;
  maxFiles?: number;
  fileTokens?: number;
  totalTokens?: number;
}

export function renderRecentWorkingSetSection(
  entries: readonly Entry[],
  options: RecentWorkingSetOptions,
): string {
  if (!options.enabled) return "";
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? RESTORE_RECENT_FILES_MAX_FILES));
  const fileTokens = Math.max(
    100,
    Math.floor(options.fileTokens ?? RESTORE_RECENT_FILE_MAX_TOKENS),
  );
  const totalTokens = Math.max(
    fileTokens,
    Math.floor(options.totalTokens ?? RESTORE_RECENT_FILES_TOTAL_TOKENS),
  );
  const reads = collectLatestReads(entries, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.firstKeptEntryId ? { firstKeptEntryId: options.firstKeptEntryId } : {}),
  }).slice(0, maxFiles);
  if (reads.length === 0) return "";

  const header = [
    "[Recent Working Set]",
    "Historical excerpts from successful read results before compaction; files may have changed. Use the read tool for current contents.",
  ];
  const blocks: string[] = [];
  let used = estimateStringTokens(header.join("\n"));
  for (const read of reads) {
    const remaining = totalTokens - used;
    if (remaining <= 32) break;
    const available = Math.min(fileTokens, remaining);
    const excerpt = fitTextToTokens(
      read.text!.trim(),
      Math.max(16, available - 24),
      `[Excerpt truncated; use read on ${read.displayPath} for current contents.]`,
    );
    const args = safeReadArgs(read.args);
    const meta =
      `### ${read.displayPath}` +
      (typeof args.offset === "number" || typeof args.limit === "number"
        ? ` (offset=${String(args.offset ?? 0)}, limit=${String(args.limit ?? "unset")})`
        : "");
    const block = `${meta}\n${excerpt}`;
    const blockTokens = estimateStringTokens(block) + 2;
    if (used + blockTokens > totalTokens) break;
    blocks.push(block);
    used += blockTokens;
  }
  if (blocks.length === 0) return "";
  return `${header.join("\n")}\n\n${blocks.join("\n\n")}`;
}
