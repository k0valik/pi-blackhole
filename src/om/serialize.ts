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
import type { Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { projectUserDecision } from "../extract/user-decisions.js";
import {
  contentTextWithImages,
  formatImageReference,
  isReadToolName,
  pathFromToolCallArguments,
} from "../core/image-reference.js";
import type { NormalizedBlock } from "../types.js";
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

export interface SerializeConversationOptions {
  /** Tool-call id -> path for attributing image tool results across chunks. */
  toolCallPaths?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

interface SerializeState {
  toolCallPaths: Map<string, string>;
}

function newSerializeState(options: SerializeConversationOptions = {}): SerializeState {
  const toolCallPaths = new Map<string, string>();
  const supplied = options.toolCallPaths;
  if (supplied instanceof Map) {
    for (const [id, path] of supplied) toolCallPaths.set(id, path);
  } else if (supplied && typeof supplied === "object") {
    for (const [id, path] of Object.entries(supplied)) {
      if (typeof path === "string") toolCallPaths.set(id, path);
    }
  }
  return { toolCallPaths };
}

function registerToolCallPaths(content: unknown, state: SerializeState): void {
  if (!Array.isArray(content)) return;
  for (const value of content) {
    if (typeof value !== "object" || value === null) continue;
    const block = value as Record<string, unknown>;
    if (block.type !== "toolCall" || !isReadToolName(block.name)) continue;
    const id = typeof block.id === "string" && block.id.length > 0 ? block.id : undefined;
    if (!id || state.toolCallPaths.has(id)) continue;
    const path = pathFromToolCallArguments(block.arguments);
    if (path) state.toolCallPaths.set(id, path);
  }
}

/** Collect read tool-call id -> path mappings from branch entries for cross-chunk attribution. */
export function collectToolCallPaths(entries: readonly RenderableEntry[]): Map<string, string> {
  const state = newSerializeState();
  for (const entry of entries) {
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    registerToolCallPaths((entry.message as { content?: unknown }).content, state);
  }
  return state.toolCallPaths;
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
      parts.push(formatImageReference(block, options.imagePathHint));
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

function serializeMessage(msg: Message, state: SerializeState): string | null {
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
  const imagePathHint =
    isReadToolName(name) && typeof toolResult.toolCallId === "string"
      ? state.toolCallPaths.get(toolResult.toolCallId)
      : undefined;
  const text = contentTextWithImages(msg.content, imagePathHint);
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
  return `[Tool result for ${name} @ ${time}]: ${[text, ...additions].filter(Boolean).join("\n")}`;
}

export function serializeConversation(
  messages: Message[],
  options: SerializeConversationOptions = {},
): string {
  const state = newSerializeState(options);
  return messages
    .map((msg) => serializeMessage(msg, state))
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

function serializeBranchEntriesInternal(entries: RenderableEntry[], state: SerializeState): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    if (entry.type === "message" && entry.message) {
      if (isSystemMessageEntry(entry)) continue;
      const part = serializeMessage(entry.message as Message, state);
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
  return serializeBranchEntriesInternal(entries, newSerializeState(options));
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
  state: SerializeState,
): string | undefined {
  if (!entry.id || !isSourceRenderableEntry(entry)) return undefined;
  const rendered = serializeBranchEntriesInternal([entry], state);
  return rendered.trim() ? rendered : undefined;
}

export function isDeliveredSourceEntry(
  entry: RenderableEntry,
): entry is RenderableEntry & { id: string } {
  return renderDeliveredSourceEntry(entry, newSerializeState()) !== undefined;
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
    const rendered = renderDeliveredSourceEntry(entry, state);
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
  const rendered = textAndPlaceholders(
    msg.content,
    imagePathHint !== undefined ? { imagePathHint } : undefined,
  );
  return `[Tool result: ${toolResult.toolName} @ ${time}]: ${rendered}`;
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

export function renderRecallSourceEntry(
  entry: RenderableEntry,
  options: SerializeConversationOptions = {},
): string | null {
  return renderRecallEntry(entry, newSerializeState(options));
}

export function renderRecallSourceEntries(
  entries: RenderableEntry[],
  options: SerializeConversationOptions = {},
): string {
  const state = newSerializeState(options);
  return entries
    .map((entry) => renderRecallEntry(entry, state))
    .filter((block): block is string => block !== null && block.trim().length > 0)
    .join("\n\n");
}
