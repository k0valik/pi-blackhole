/**
 * Serialize branch entries and render source-addressed chunks.
 *
 * Upstream: https://github.com/elpapi42/pi-observational-memory (src/serialize.ts)
 * Amended: observer-side serialization (serializeBranchEntries /
 * serializeSourceAddressedBranchEntries / isDeliveredSourceEntry) no longer
 * renders `custom_message` entries — extension injections aimed at the main
 * session model must not enter observer chunks or coverage (see
 * SOURCE_ENTRY_TYPES in om/ledger/progress.ts). Recall rendering
 * (renderRecallSourceEntry) still surfaces them.
 *
 * Amended: observer-side serialization also omits `role:"system"` message
 * entries — Pi's persisted system prompt snapshots and patches are provider
 * context, not conversation (#222).
 */
import { createHash } from "node:crypto";
import type { Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateStringTokens } from "./tokens.js";
import { projectUserDecision } from "../extract/user-decisions.js";
import type { NormalizedBlock } from "../types.js";
import {
  formatImageReference,
  imageBlockPath,
  pathFromToolCallArguments,
} from "../core/image-reference.js";
import { isSystemMessageEntry } from "./ledger/progress.js";

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

function fmtLocal(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTimestamp(v: number | string | undefined): string {
  if (v === undefined) return "????-??-?? ??:??";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "????-??-?? ??:??" : fmtLocal(d);
}

function formatRecallTimestamp(...values: Array<number | string | undefined>): string {
  for (const v of values) {
    if (v === undefined) continue;
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return fmtLocal(d);
  }
  return "Unknown time";
}

function isReadToolName(name: unknown): name is string {
  return typeof name === "string" && name.trim().toLowerCase() === "read";
}

function textAndPlaceholders(
  content: unknown,
  options: {
    omitRedactedThinking?: boolean;
    includeThinking?: boolean;
    imagePathHint?: string;
  } = {},
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "[non-text content omitted]";

  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (!block || typeof block !== "object") {
      parts.push("[non-text content omitted]");
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
      continue;
    }
    if (block.type === "thinking") {
      if (options.omitRedactedThinking && block.redacted === true) continue;
      if (options.includeThinking && typeof block.thinking === "string") {
        parts.push(`[thinking: ${block.thinking}]`);
        continue;
      }
      parts.push("[non-text content omitted]");
      continue;
    }
    if (block.type === "toolCall" && typeof block.name === "string") {
      parts.push(`[${block.name}(${JSON.stringify(block.arguments ?? {})})]`);
      continue;
    }
    if (block.type === "image") {
      const withPath =
        options.imagePathHint && imageBlockPath(block) === undefined
          ? { ...block, path: options.imagePathHint }
          : block;
      parts.push(formatImageReference(withPath));
      continue;
    }
    parts.push("[non-text content omitted]");
  }
  return parts.join("\n");
}

function textOnly(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is TextContent => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function contentTextWithImages(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block?.type === "image") {
      parts.push(formatImageReference(block));
    }
  }
  return parts.join("\n");
}

function toolResultImageReferences(content: unknown, pathHint?: string): string[] {
  if (!Array.isArray(content)) return [];
  const lines: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block?.type !== "image") continue;
    const withPath =
      pathHint && imageBlockPath(block) === undefined ? { ...block, path: pathHint } : block;
    lines.push(formatImageReference(withPath));
  }
  return lines;
}

export const DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS = 10_000;
/** Keep this fraction from both the beginning and the end of oversized tool results. */
export const OBSERVER_TOOL_RESULT_EDGE_FRACTION = 0.2;
const MIN_REPEAT_COLLAPSE_CHARS = 256;

export interface SerializeConversationOptions {
  /** Threshold above which a tool result is shortened to its leading/trailing ~20% edges; <=0/undefined leaves full text. */
  toolResultMaxChars?: number;
  /** Collapse identical large tool results repeated within one serialized chunk. */
  collapseRepeatedToolResults?: boolean;
  /** Tool-call id -> path for attributing image tool results across chunks. */
  toolCallPaths?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

interface SerializeState {
  seenToolResults: Map<string, number>;
  toolCallPaths: Map<string, string>;
}

function newSerializeState(options?: SerializeConversationOptions): SerializeState {
  const toolCallPaths = new Map<string, string>();
  const supplied = options?.toolCallPaths;
  if (supplied instanceof Map) {
    for (const [id, path] of supplied) toolCallPaths.set(id, path);
  } else if (supplied && typeof supplied === "object") {
    for (const [id, path] of Object.entries(supplied)) {
      if (typeof path === "string") toolCallPaths.set(id, path);
    }
  }
  return { seenToolResults: new Map(), toolCallPaths };
}

function registerToolCallPaths(content: unknown, state: SerializeState): void {
  if (!Array.isArray(content)) return;
  for (const block of content as Array<Record<string, unknown>>) {
    if (block?.type !== "toolCall") continue;
    const name = block.name;
    if (!isReadToolName(name)) continue;
    const id = typeof block.id === "string" && block.id.length > 0 ? block.id : undefined;
    if (!id || state.toolCallPaths.has(id)) continue;
    const path = pathFromToolCallArguments(block.arguments);
    if (path) state.toolCallPaths.set(id, path);
  }
}

/** Collect tool-call id -> path mappings from branch entries for worker serialization. */
export function collectToolCallPaths(entries: RenderableEntry[]): Map<string, string> {
  const paths = new Map<string, string>();
  const state: SerializeState = { seenToolResults: new Map(), toolCallPaths: paths };
  for (const entry of entries) {
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    registerToolCallPaths((entry.message as { content?: unknown }).content, state);
  }
  return paths;
}

function truncateToolResultText(text: string, thresholdChars: number): string {
  if (!Number.isFinite(thresholdChars) || thresholdChars <= 0 || text.length <= thresholdChars) {
    return text;
  }
  const edgeChars = Math.max(1, Math.ceil(text.length * OBSERVER_TOOL_RESULT_EDGE_FRACTION));
  if (text.length <= edgeChars * 2) return text;
  const head = text.slice(0, edgeChars);
  const tail = text.slice(-edgeChars);
  const omitted = Math.max(0, text.length - head.length - tail.length);
  const omittedTokens = Math.max(
    0,
    estimateStringTokens(text) - estimateStringTokens(head) - estimateStringTokens(tail),
  );
  const marker = `\n… [tool output truncated: ${omitted} chars (~${omittedTokens} tokens) omitted; use recall for full entry] …\n`;
  return `${head}${marker}${tail}`;
}

function digestToolResultText(
  text: string,
  toolName: string | undefined,
  options: SerializeConversationOptions,
  state: SerializeState,
): string {
  const label = toolName?.trim() || "tool";
  if (options.collapseRepeatedToolResults === true && text.length >= MIN_REPEAT_COLLAPSE_CHARS) {
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 24);
    const key = `${label}:${text.length}:${digest}`;
    const seen = state.seenToolResults.get(key) ?? 0;
    if (seen > 0) {
      state.seenToolResults.set(key, seen + 1);
      return (
        `[repeated ${label} result omitted: identical to an earlier result in this chunk ` +
        `(occurrence ${seen + 1}, ${text.length} chars); use recall for raw entry]`
      );
    }
    state.seenToolResults.set(key, 1);
  }
  return typeof options.toolResultMaxChars === "number"
    ? truncateToolResultText(text, options.toolResultMaxChars)
    : text;
}

function serializeMessage(
  msg: Message,
  options: SerializeConversationOptions,
  state: SerializeState,
): string | null {
  const time = formatTimestamp(msg.timestamp);
  if (msg.role === "user") {
    const text = contentTextWithImages(msg.content);
    return `[User @ ${time}]: ${text}`;
  }
  if (msg.role === "assistant") {
    registerToolCallPaths(msg.content, state);
    const body = textAndPlaceholders(msg.content, {
      includeThinking: true,
      omitRedactedThinking: true,
    })
      .split("\n")
      .filter(Boolean)
      .join("\n");
    if (!body) return null;
    return `[Assistant @ ${time}]: ${body}`;
  }
  const rawText = textOnly(msg.content);
  const toolResult = msg as ToolResultMessage & { details?: unknown };
  const name = toolResult.toolName;
  const text = digestToolResultText(rawText, name, options, state);
  const imageRefs = toolResultImageReferences(
    msg.content,
    isReadToolName(name) && typeof toolResult.toolCallId === "string"
      ? state.toolCallPaths.get(toolResult.toolCallId)
      : undefined,
  );
  const projection: NormalizedBlock = {
    kind: "tool_result",
    name,
    text: rawText,
    isError: toolResult.isError,
    ...(toolResult.details !== undefined ? { details: toolResult.details } : {}),
  };
  const decision = projectUserDecision(projection);
  const additions = [
    ...decision.lines.map((line) => `[Recognized decision projection: ${line}]`),
    ...(decision.status ? [`[Decision capture: ${decision.status}]`] : []),
  ];
  return `[Tool result for ${name} @ ${time}]: ${[text, ...imageRefs, ...additions]
    .filter(Boolean)
    .join("\n")}`;
}

export function serializeConversation(
  messages: Message[],
  options: SerializeConversationOptions = {},
): string {
  const state = newSerializeState(options);
  return messages
    .map((msg) => serializeMessage(msg, options, state))
    .filter((line): line is string => line !== null)
    .join("\n\n");
}

export function nowTimestamp(): string {
  return fmtLocal(new Date());
}

export const MAX_RECORD_CONTENT_CHARS = 10_000;

export function truncateRecordContent(content: string): string {
  if (content.length <= MAX_RECORD_CONTENT_CHARS) return content;
  const head = content.slice(0, MAX_RECORD_CONTENT_CHARS);
  const dropped = content.length - MAX_RECORD_CONTENT_CHARS;
  return `${head} … [truncated ${dropped} chars]`;
}

export type RenderableEntry = {
  type: string;
  id?: string;
  timestamp?: string;
  message?: unknown;
  customType?: string;
  content?: unknown;
  summary?: unknown;
};

function renderRecallCustomMessage(entry: RenderableEntry): string {
  const time = formatRecallTimestamp(entry.timestamp);
  const text = textAndPlaceholders(entry.content);
  const origin = entry.customType ? `Custom message (${entry.customType})` : "Custom message";
  return `[${origin} @ ${time}]: ${text}`;
}

function serializeBranchEntriesInternal(
  entries: RenderableEntry[],
  options: SerializeConversationOptions,
  state: SerializeState,
): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    if (entry.type === "message" && entry.message) {
      if (isSystemMessageEntry(entry)) continue;
      const part = serializeMessage(entry.message as Message, options, state);
      if (part) blocks.push(part);
      continue;
    }
    // custom_message is deliberately not rendered here: observer input excludes
    // extension injections (see SOURCE_ENTRY_TYPES in om/ledger/progress.ts).
    // Recall rendering still surfaces them via renderRecallSourceEntry below.
    if (entry.type === "branch_summary" && typeof entry.summary === "string") {
      const time = formatTimestamp(entry.timestamp);
      blocks.push(`[Branch summary @ ${time}]: ${entry.summary}`);
    }
  }
  return blocks.join("\n\n");
}

export function serializeBranchEntries(
  entries: RenderableEntry[],
  options: SerializeConversationOptions = {},
): string {
  return serializeBranchEntriesInternal(entries, options, newSerializeState(options));
}

export type SourceAddressedSerialization = {
  text: string;
  sourceEntryIds: string[];
  /** Entry id -> local "YYYY-MM-DD HH:MM" display timestamp, matching the inline time
   *  rendered for that entry in `text`. Lets callers timestamp derived records
   *  programmatically instead of trusting LLM-reported times. */
  sourceEntryTimestamps: Record<string, string>;
};

function isSourceRenderableEntry(entry: RenderableEntry): boolean {
  if (entry.type !== "message" && entry.type !== "branch_summary") return false;
  return !isSystemMessageEntry(entry);
}

function sourceEntryTimestamp(entry: RenderableEntry): string {
  const msg = entry.message as Message | undefined;
  if (entry.type === "message" && msg && typeof msg === "object") {
    return formatTimestamp(msg.timestamp);
  }
  return formatTimestamp(entry.timestamp);
}

/** Rendered observer input for a source entry, or undefined when it is not delivered. */
function renderDeliveredSourceEntry(
  entry: RenderableEntry,
  options: SerializeConversationOptions,
  state: SerializeState,
): string | undefined {
  if (!entry.id || !isSourceRenderableEntry(entry)) return undefined;
  const rendered = serializeBranchEntriesInternal([entry], options, state);
  return rendered.trim() ? rendered : undefined;
}

export function isDeliveredSourceEntry(
  entry: RenderableEntry,
): entry is RenderableEntry & { id: string } {
  return renderDeliveredSourceEntry(entry, {}, newSerializeState()) !== undefined;
}

export function serializeSourceAddressedBranchEntries(
  entries: RenderableEntry[],
  options: SerializeConversationOptions = {},
): SourceAddressedSerialization {
  const blocks: string[] = [];
  const sourceEntryIds: string[] = [];
  const sourceEntryTimestamps: Record<string, string> = {};
  const state = newSerializeState(options);
  for (const entry of entries) {
    const rendered = renderDeliveredSourceEntry(entry, options, state);
    if (rendered === undefined || !entry.id) continue;
    sourceEntryIds.push(entry.id);
    sourceEntryTimestamps[entry.id] = sourceEntryTimestamp(entry);
    blocks.push(`[Source entry id: ${entry.id}]\n${rendered}`);
  }
  return { text: blocks.join("\n\n"), sourceEntryIds, sourceEntryTimestamps };
}

function renderRecallMessage(entry: RenderableEntry, state: SerializeState): string | null {
  if (!entry.message || typeof entry.message !== "object") return null;
  const msg = entry.message as Message;
  const time = formatRecallTimestamp(msg.timestamp, entry.timestamp);
  if (msg.role === "user") {
    return `[User @ ${time}]: ${textAndPlaceholders(msg.content)}`;
  }
  if (msg.role === "assistant") {
    registerToolCallPaths(msg.content, state);
    const body = textAndPlaceholders(msg.content, {
      includeThinking: true,
      omitRedactedThinking: true,
    })
      .split("\n")
      .filter(Boolean)
      .join("\n");
    if (!body) return null;
    return `[Assistant @ ${time}]: ${body}`;
  }
  const toolResult = msg as ToolResultMessage & { details?: unknown };
  const imagePathHint =
    isReadToolName(toolResult.toolName) && typeof toolResult.toolCallId === "string"
      ? state.toolCallPaths.get(toolResult.toolCallId)
      : undefined;
  if (imagePathHint) {
    return `[Tool result: ${toolResult.toolName} @ ${time}]: ${textAndPlaceholders(msg.content, { imagePathHint })}`;
  }
  return `[Tool result: ${toolResult.toolName} @ ${time}]: ${textAndPlaceholders(msg.content)}`;
}

function renderRecallEntry(entry: RenderableEntry, state: SerializeState): string | null {
  if (entry.type === "message") return renderRecallMessage(entry, state);
  if (entry.type === "custom_message") return renderRecallCustomMessage(entry);
  if (entry.type === "branch_summary" && typeof entry.summary === "string") {
    const time = formatRecallTimestamp(entry.timestamp);
    return `[Branch summary @ ${time}]: ${entry.summary}`;
  }
  return null;
}

export function renderRecallSourceEntry(entry: RenderableEntry): string | null {
  return renderRecallEntry(entry, newSerializeState());
}

export function renderRecallSourceEntries(entries: RenderableEntry[]): string {
  const state = newSerializeState();
  return entries
    .map((entry) => renderRecallEntry(entry, state))
    .filter((block): block is string => block !== null && block.trim().length > 0)
    .join("\n\n");
}
