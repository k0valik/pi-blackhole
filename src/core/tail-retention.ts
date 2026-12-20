/**
 * Retained-tail content projection for provider context.
 *
 * Automatic compaction already chooses a raw tail cut, but a single large
 * message (a pasted user prompt, an assistant thinking block, or a huge tool
 * result) can dominate the tail and make each compaction free little context.
 * This projection deterministically bounds the retained tail while preserving
 * the last user message and the last assistant output. Thinking blocks go
 * first, then tool results (middle-truncated), then older non-protected text
 * blocks, then oversized tool-call arguments (>2k tokens, middle-truncated),
 * and only then the protected last-user/last-output text.
 *
 * Edits are persisted on the compaction details and replayed in the context
 * hook, so session entries and recall remain full fidelity. The projection
 * never drops a message: tool-call/result pairing stays structurally intact.
 */
import type { Entry } from "../om/ledger/types.js";
import { estimateEntryTokens, estimateStringTokens } from "../om/tokens.js";
import { omitToolOutputText } from "./tool-output-budget.js";

export const TAIL_RETENTION_BUDGET_FRACTION = 0.25;
/** Tool-call arguments are only trimmed when their JSON exceeds this size. */
export const TOOL_CALL_ARGUMENT_TRIM_THRESHOLD_TOKENS = 2_000;

export function tailRetentionBudgetTokens(threshold: number): number {
  if (!Number.isFinite(threshold) || threshold <= 0) return 0;
  return Math.floor(threshold * TAIL_RETENTION_BUDGET_FRACTION);
}

export interface RetainedTailArgumentStringEdit {
  /** JSON path from toolCall.arguments to the edited string leaf. */
  path: Array<string | number>;
  headChars: number;
  tailChars: number;
  marker: string;
}

export interface RetainedTailEdit {
  entryId: string;
  /** null means the retained message content was a plain string. */
  blockIndex: number | null;
  kind: "thinking" | "text" | "toolCall";
  /** Replacement/insertion marker (already includes the recall pointer). */
  marker: string;
  /** For text edits that keep head/tail chars around the marker. */
  headChars?: number;
  tailChars?: number;
  /** bashExecution carries its output on `output` rather than `content`. */
  field?: "output";
  /**
   * For toolCall edits: per-string middle-truncation operations. When omitted,
   * the whole arguments object is replaced with a compact recall marker.
   */
  argumentEdits?: RetainedTailArgumentStringEdit[];
}

export interface RetainedTailProjection {
  version: 1;
  budgetTokens: number;
  beforeTokens: number;
  afterTokens: number;
  omittedTokens: number;
  edits: RetainedTailEdit[];
}

export interface PriorTailOmission {
  entryId: string;
  marker: string;
}

export interface BuildRetainedTailProjectionInput {
  entries: Entry[];
  firstKeptEntryId: string;
  maxTokens: number;
  indexByEntryId?: ReadonlyMap<string, number>;
  /** Entries already shortened by the tool-output projection before this pass. */
  priorProjectionOmissions?: readonly PriorTailOmission[];
}

export interface RetainedTailReplay {
  messages: any[];
  /** Message indices whose content changed when replaying the projection. */
  replacedIndices: Set<number>;
}

/** Structural branch entry shape accepted by replay helpers. */
export interface TailBranchEntry {
  id?: string;
  type?: string;
  message?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function isArgumentStringEdit(value: unknown): value is RetainedTailArgumentStringEdit {
  if (!isRecord(value)) return false;
  if (
    !Array.isArray(value.path) ||
    value.path.length === 0 ||
    !value.path.every(
      (segment) =>
        typeof segment === "string" ||
        (typeof segment === "number" && Number.isInteger(segment) && segment >= 0),
    )
  )
    return false;
  if (!isNonNegativeInt(value.headChars) || !isNonNegativeInt(value.tailChars)) return false;
  return typeof value.marker === "string" && value.marker.length > 0;
}

function isRetainedTailEdit(value: unknown): value is RetainedTailEdit {
  if (!isRecord(value)) return false;
  if (typeof value.entryId !== "string" || value.entryId.length === 0) return false;
  if (value.blockIndex !== null && !isNonNegativeInt(value.blockIndex)) return false;
  if (value.kind !== "thinking" && value.kind !== "text" && value.kind !== "toolCall") return false;
  if (typeof value.marker !== "string" || value.marker.length === 0) return false;
  if (
    (value.headChars !== undefined || value.tailChars !== undefined) &&
    (!isNonNegativeInt(value.headChars) || !isNonNegativeInt(value.tailChars))
  )
    return false;
  if (value.kind === "thinking" && value.blockIndex === null) return false;
  if (value.kind === "toolCall" && value.blockIndex === null) return false;
  if (
    value.field !== undefined &&
    (value.field !== "output" || value.kind !== "text" || value.blockIndex !== null)
  )
    return false;
  if (value.argumentEdits !== undefined) {
    if (
      value.kind !== "toolCall" ||
      !Array.isArray(value.argumentEdits) ||
      value.argumentEdits.length === 0 ||
      !value.argumentEdits.every(isArgumentStringEdit)
    )
      return false;
  }
  return true;
}

export function isRetainedTailProjection(value: unknown): value is RetainedTailProjection {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (
    !isNonNegativeInt(value.budgetTokens) ||
    !isNonNegativeInt(value.beforeTokens) ||
    !isNonNegativeInt(value.afterTokens) ||
    !isNonNegativeInt(value.omittedTokens)
  )
    return false;
  if (!Array.isArray(value.edits) || !value.edits.every(isRetainedTailEdit)) return false;
  return true;
}

function cloneMessageForWorking(message: any): any {
  if (!isRecord(message)) return message;
  const copy: Record<string, unknown> = { ...message };
  if (Array.isArray(message.content)) {
    copy.content = message.content.map((block: unknown) =>
      isRecord(block) ? { ...block } : block,
    );
  }
  return copy;
}

interface WorkingEntry {
  entryId: string;
  entryIndex: number;
  message: any;
  tokens: number;
  skipped: boolean;
}

type TextCategory = "thinking" | "text" | "toolResult";

interface TextBlockRef {
  working: WorkingEntry;
  blockIndex: number | null;
  kind: "thinking" | "text";
  category: TextCategory;
  field?: "output";
  text: string;
  protectedBlock: boolean;
  done: boolean;
}

interface ToolCallBlockRef {
  working: WorkingEntry;
  blockIndex: number;
  args: Record<string, unknown>;
  done: boolean;
}

interface StringLeaf {
  path: Array<string | number>;
  text: string;
  tokens: number;
}

function recallPointer(entryId: string, indexByEntryId?: ReadonlyMap<string, number>): string {
  const index = indexByEntryId?.get(entryId);
  return typeof index === "number" ? `recall #${index}` : "recall";
}

function buildEditedText(
  text: string,
  keepChars: number,
  entryId: string,
  indexByEntryId: ReadonlyMap<string, number> | undefined,
  label: string,
): { headChars: number; tailChars: number; marker: string; candidate: string } {
  const boundedKeep = Math.max(0, Math.min(text.length, Math.floor(keepChars)));
  const headChars = Math.ceil(boundedKeep / 2);
  const tailChars = boundedKeep - headChars;
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
  const omittedChars = Math.max(0, text.length - headChars - tailChars);
  const omittedTokens = Math.max(
    0,
    estimateStringTokens(text) - estimateStringTokens(head) - estimateStringTokens(tail),
  );
  const pointer = recallPointer(entryId, indexByEntryId);
  const marker =
    `\n… [${label}: ${omittedChars} chars (~${omittedTokens} tokens) omitted; ` +
    `use ${pointer} for full entry] …\n`;
  return {
    headChars,
    tailChars,
    marker,
    candidate: `${head}${marker}${tail}`,
  };
}

function fitTextEditToTokens(
  text: string,
  targetTokens: number,
  entryId: string,
  indexByEntryId: ReadonlyMap<string, number> | undefined,
  label = "retained-tail truncated",
): { headChars: number; tailChars: number; marker: string; candidate: string } | undefined {
  const fullTokens = estimateStringTokens(text);
  if (fullTokens <= targetTokens) return undefined;
  const empty = buildEditedText(text, 0, entryId, indexByEntryId, label);
  // A marker-only replacement that costs as much as the original is not useful.
  if (estimateStringTokens(empty.candidate) >= fullTokens) return undefined;
  if (estimateStringTokens(empty.candidate) > targetTokens) return empty;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = buildEditedText(text, mid, entryId, indexByEntryId, label).candidate;
    if (estimateStringTokens(candidate) <= targetTokens) lo = mid;
    else hi = mid - 1;
  }
  return buildEditedText(text, lo, entryId, indexByEntryId, label);
}

function safeJsonStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? json : "";
  } catch {
    return "";
  }
}

function toolCallArgumentsTokens(args: unknown): number {
  return estimateStringTokens(safeJsonStringify(args));
}

function renderTextEdit(
  text: string,
  edit: Pick<RetainedTailEdit, "headChars" | "tailChars" | "marker">,
): string {
  if (edit.headChars === undefined || edit.tailChars === undefined) return edit.marker;
  const head = text.slice(0, edit.headChars);
  const tail = edit.tailChars > 0 ? text.slice(text.length - edit.tailChars) : "";
  return `${head}${edit.marker}${tail}`;
}

function replaceStringAtPath(
  value: unknown,
  path: readonly (string | number)[],
  transform: (text: string) => string,
  depth = 0,
): { ok: boolean; value: unknown } {
  if (depth === path.length) {
    return typeof value === "string" ? { ok: true, value: transform(value) } : { ok: false, value };
  }
  const segment = path[depth]!;
  if (Array.isArray(value) && typeof segment === "number") {
    if (!Number.isInteger(segment) || segment < 0 || segment >= value.length) {
      return { ok: false, value };
    }
    const child = replaceStringAtPath(value[segment], path, transform, depth + 1);
    if (!child.ok) return { ok: false, value };
    const copy = [...value];
    copy[segment] = child.value;
    return { ok: true, value: copy };
  }
  if (
    isRecord(value) &&
    typeof segment === "string" &&
    Object.prototype.hasOwnProperty.call(value, segment)
  ) {
    const child = replaceStringAtPath(value[segment], path, transform, depth + 1);
    if (!child.ok) return { ok: false, value };
    return { ok: true, value: { ...value, [segment]: child.value } };
  }
  return { ok: false, value };
}

function applyArgumentStringEdits(
  args: unknown,
  edits: readonly RetainedTailArgumentStringEdit[],
): { ok: boolean; value: unknown } {
  let current: unknown = args;
  for (const edit of edits) {
    const next = replaceStringAtPath(current, edit.path, (text) => renderTextEdit(text, edit));
    if (!next.ok) return { ok: false, value: args };
    current = next.value;
  }
  return { ok: true, value: current };
}

function collectStringLeaves(
  value: unknown,
  path: Array<string | number>,
  output: StringLeaf[],
): void {
  if (typeof value === "string") {
    if (path.length > 0) {
      output.push({ path: [...path], text: value, tokens: estimateStringTokens(value) });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      collectStringLeaves(value[index], [...path, index], output);
    }
    return;
  }
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    collectStringLeaves(value[key], [...path, key], output);
  }
}

/**
 * Build a deterministic retained-tail projection when the existing cut exceeds
 * `maxTokens`. Returns undefined when the tail already fits or nothing can be
 * safely shortened.
 */
export function buildRetainedTailProjection(
  input: BuildRetainedTailProjectionInput,
): RetainedTailProjection | undefined {
  const { entries, firstKeptEntryId, maxTokens } = input;
  if (!firstKeptEntryId || !Number.isFinite(maxTokens) || maxTokens <= 0) return undefined;
  const startIndex = entries.findIndex((entry) => entry.id === firstKeptEntryId);
  if (startIndex < 0) return undefined;
  const tailEntries = entries.slice(startIndex);
  if (tailEntries.length === 0) return undefined;

  const priorMarkers = new Map(
    (input.priorProjectionOmissions ?? []).map((item) => [item.entryId, item.marker]),
  );
  const working: WorkingEntry[] = [];
  let beforeTokens = 0;

  for (let entryIndex = 0; entryIndex < tailEntries.length; entryIndex++) {
    const entry = tailEntries[entryIndex]!;
    const entryId = typeof entry.id === "string" ? entry.id : "";
    if (entry.type === "message" && entry.message && entryId) {
      const priorMarker = priorMarkers.get(entryId);
      const message =
        priorMarker !== undefined
          ? omitToolOutputText(entry.message, priorMarker)
          : cloneMessageForWorking(entry.message);
      const tokens = estimateEntryTokens({ type: "message", message });
      working.push({
        entryId,
        entryIndex,
        message,
        tokens,
        skipped: priorMarker !== undefined,
      });
      beforeTokens += tokens;
      continue;
    }
    beforeTokens += estimateEntryTokens(entry);
  }

  if (beforeTokens <= maxTokens) return undefined;
  let currentTokens = beforeTokens;

  const blocks: TextBlockRef[] = [];
  const toolCalls: ToolCallBlockRef[] = [];
  for (const item of working) {
    if (item.skipped || !isRecord(item.message)) continue;
    const role = item.message.role;
    if (role === "bashExecution" && typeof item.message.output === "string") {
      if (item.message.output.length > 0) {
        blocks.push({
          working: item,
          blockIndex: null,
          kind: "text",
          category: "toolResult",
          field: "output",
          text: item.message.output,
          protectedBlock: false,
          done: false,
        });
      }
      continue;
    }
    const content = item.message.content;
    if (typeof content === "string" && content.length > 0) {
      blocks.push({
        working: item,
        blockIndex: null,
        kind: "text",
        category: role === "toolResult" ? "toolResult" : "text",
        text: content,
        protectedBlock: false,
        done: false,
      });
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex];
      if (!isRecord(block)) continue;
      if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking.length > 0
      ) {
        blocks.push({
          working: item,
          blockIndex,
          kind: "thinking",
          category: "thinking",
          text: block.thinking,
          protectedBlock: false,
          done: false,
        });
      } else if (
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.length > 0 &&
        role !== undefined
      ) {
        blocks.push({
          working: item,
          blockIndex,
          kind: "text",
          category: role === "toolResult" ? "toolResult" : "text",
          text: block.text,
          protectedBlock: false,
          done: false,
        });
      } else if (block.type === "toolCall" && isRecord(block.arguments)) {
        toolCalls.push({
          working: item,
          blockIndex,
          args: block.arguments,
          done: false,
        });
      }
    }
  }

  const roleOf = (item: WorkingEntry): unknown => item.message?.role;

  // Protect the last user message's text and the last assistant output message's
  // text from full omission; they may only be head/tail truncated as a last resort.
  const lastUserBlock = [...blocks]
    .reverse()
    .find(
      (block) =>
        block.kind === "text" && block.category === "text" && roleOf(block.working) === "user",
    );
  if (lastUserBlock) {
    for (const block of blocks) {
      if (block.kind === "text" && block.working === lastUserBlock.working) {
        block.protectedBlock = true;
      }
    }
  }
  const lastAssistantBlock = [...blocks]
    .reverse()
    .find(
      (block) =>
        block.kind === "text" && block.category === "text" && roleOf(block.working) === "assistant",
    );
  if (lastAssistantBlock) {
    for (const block of blocks) {
      if (block.kind === "text" && block.working === lastAssistantBlock.working) {
        block.protectedBlock = true;
      }
    }
  }

  const edits: RetainedTailEdit[] = [];
  const updateWorkingTokens = (item: WorkingEntry) => {
    const next = estimateEntryTokens({ type: "message", message: item.message });
    currentTokens += next - item.tokens;
    item.tokens = next;
  };
  const markerFor = (entryId: string, kind: "thinking" | "text"): string => {
    const pointer = recallPointer(entryId, input.indexByEntryId);
    return kind === "thinking"
      ? `[thinking omitted from retained tail; use ${pointer} for full entry]`
      : `[content omitted from retained tail; use ${pointer} for full entry]`;
  };

  const applyThinkingOmission = (block: TextBlockRef) => {
    if (block.done || block.kind !== "thinking" || block.blockIndex === null) return;
    const item = block.working;
    const content = item.message.content;
    if (!Array.isArray(content) || !isRecord(content[block.blockIndex])) return;
    const marker = markerFor(item.entryId, "thinking");
    const nextContent = [...content];
    nextContent[block.blockIndex] = { type: "text", text: marker };
    item.message.content = nextContent;
    block.text = marker;
    block.done = true;
    edits.push({
      entryId: item.entryId,
      blockIndex: block.blockIndex,
      kind: "thinking",
      marker,
    });
    updateWorkingTokens(item);
  };

  const applyTextOmission = (block: TextBlockRef) => {
    if (block.done || block.kind !== "text") return;
    const item = block.working;
    const marker = markerFor(item.entryId, "text");
    if (block.field === "output") {
      if (typeof item.message.output !== "string") return;
      item.message.output = marker;
    } else if (block.blockIndex === null) {
      if (typeof item.message.content !== "string") return;
      item.message.content = marker;
    } else {
      const content = item.message.content;
      if (!Array.isArray(content) || !isRecord(content[block.blockIndex])) return;
      const nextBlock = { ...content[block.blockIndex], text: marker };
      const nextContent = [...content];
      nextContent[block.blockIndex] = nextBlock;
      item.message.content = nextContent;
    }
    block.text = marker;
    block.done = true;
    edits.push({
      entryId: item.entryId,
      blockIndex: block.blockIndex,
      kind: "text",
      marker,
      ...(block.field ? { field: block.field } : {}),
    });
    updateWorkingTokens(item);
  };

  const applyTextTruncation = (
    block: TextBlockRef,
    fitted: { headChars: number; tailChars: number; marker: string; candidate: string },
  ) => {
    if (block.done || block.kind !== "text") return;
    const item = block.working;
    if (block.field === "output") {
      if (typeof item.message.output !== "string") return;
      item.message.output = fitted.candidate;
    } else if (block.blockIndex === null) {
      if (typeof item.message.content !== "string") return;
      item.message.content = fitted.candidate;
    } else {
      const content = item.message.content;
      if (!Array.isArray(content) || !isRecord(content[block.blockIndex])) return;
      const nextBlock = { ...content[block.blockIndex], text: fitted.candidate };
      const nextContent = [...content];
      nextContent[block.blockIndex] = nextBlock;
      item.message.content = nextContent;
    }
    block.text = fitted.candidate;
    block.done = true;
    edits.push({
      entryId: item.entryId,
      blockIndex: block.blockIndex,
      kind: "text",
      marker: fitted.marker,
      headChars: fitted.headChars,
      tailChars: fitted.tailChars,
      ...(block.field ? { field: block.field } : {}),
    });
    updateWorkingTokens(item);
  };

  const replaceToolCallArgs = (
    working: WorkingEntry,
    blockIndex: number,
    nextArgs: Record<string, unknown>,
  ): boolean => {
    const content = working.message.content;
    if (!Array.isArray(content) || !isRecord(content[blockIndex])) return false;
    const nextContent = [...content];
    nextContent[blockIndex] = { ...content[blockIndex], arguments: nextArgs };
    working.message.content = nextContent;
    updateWorkingTokens(working);
    return true;
  };

  // 1. Strip thinking blocks newest-first.
  const thinkingBlocks = blocks
    .filter((block) => block.kind === "thinking")
    .sort(
      (a, b) =>
        b.working.entryIndex - a.working.entryIndex || (b.blockIndex ?? -1) - (a.blockIndex ?? -1),
    );
  for (const block of thinkingBlocks) {
    if (currentTokens <= maxTokens) break;
    applyThinkingOmission(block);
  }

  // 2. Middle-truncate tool results oldest-first, keeping leading/trailing edges.
  const toolResultBlocks = blocks
    .filter((block) => block.category === "toolResult" && block.kind === "text")
    .sort(
      (a, b) =>
        a.working.entryIndex - b.working.entryIndex || (a.blockIndex ?? -1) - (b.blockIndex ?? -1),
    );
  for (const block of toolResultBlocks) {
    if (currentTokens <= maxTokens) break;
    if (block.done) continue;
    const blockTokens = estimateStringTokens(block.text);
    const deficit = currentTokens - maxTokens;
    const targetTokens = Math.max(1, blockTokens - deficit);
    const fitted = fitTextEditToTokens(
      block.text,
      targetTokens,
      block.working.entryId,
      input.indexByEntryId,
      "tool output truncated",
    );
    if (!fitted) {
      block.done = true;
      continue;
    }
    applyTextTruncation(block, fitted);
  }

  // 3. Omit older non-protected text blocks oldest-first.
  const ordinaryText = blocks
    .filter((block) => block.kind === "text" && block.category === "text" && !block.protectedBlock)
    .sort(
      (a, b) =>
        a.working.entryIndex - b.working.entryIndex || (a.blockIndex ?? -1) - (b.blockIndex ?? -1),
    );
  for (const block of ordinaryText) {
    if (currentTokens <= maxTokens) break;
    applyTextOmission(block);
  }

  // 4. Middle-truncate oversized tool-call arguments (>2k tokens), oldest-first.
  const oversizedToolCalls = toolCalls
    .filter(
      (toolCall) =>
        toolCallArgumentsTokens(toolCall.args) > TOOL_CALL_ARGUMENT_TRIM_THRESHOLD_TOKENS,
    )
    .sort((a, b) => a.working.entryIndex - b.working.entryIndex || a.blockIndex - b.blockIndex);
  for (const toolCall of oversizedToolCalls) {
    if (currentTokens <= maxTokens) break;
    if (toolCall.done) continue;
    const originalArgsTokens = toolCallArgumentsTokens(toolCall.args);
    const originalLeaves: StringLeaf[] = [];
    collectStringLeaves(toolCall.args, [], originalLeaves);
    const originalByPath = new Map(
      originalLeaves.map((leaf) => [safeJsonStringify(leaf.path), leaf.text]),
    );
    const argumentEdits: RetainedTailArgumentStringEdit[] = [];
    const editIndexByPath = new Map<string, number>();
    for (let pass = 0; pass < 4 && currentTokens > maxTokens; pass++) {
      const leaves: StringLeaf[] = [];
      collectStringLeaves(toolCall.args, [], leaves);
      leaves.sort(
        (a, b) =>
          b.tokens - a.tokens || safeJsonStringify(a.path).localeCompare(safeJsonStringify(b.path)),
      );
      let changedThisPass = false;
      for (const leaf of leaves) {
        if (currentTokens <= maxTokens) break;
        const pathKey = safeJsonStringify(leaf.path);
        const originalText = originalByPath.get(pathKey) ?? leaf.text;
        const leafTokens = estimateStringTokens(leaf.text);
        const deficit = currentTokens - maxTokens;
        const targetTokens = Math.max(1, leafTokens - deficit);
        const fitted = fitTextEditToTokens(
          originalText,
          targetTokens,
          toolCall.working.entryId,
          input.indexByEntryId,
          "tool-call arguments truncated",
        );
        if (!fitted || fitted.candidate === leaf.text) continue;
        const next = replaceStringAtPath(toolCall.args, leaf.path, () => fitted.candidate);
        if (!next.ok || !isRecord(next.value)) continue;
        toolCall.args = next.value;
        replaceToolCallArgs(toolCall.working, toolCall.blockIndex, toolCall.args);
        const existingIndex = editIndexByPath.get(pathKey);
        const nextEdit: RetainedTailArgumentStringEdit = {
          path: leaf.path,
          headChars: fitted.headChars,
          tailChars: fitted.tailChars,
          marker: fitted.marker,
        };
        if (existingIndex === undefined) {
          editIndexByPath.set(pathKey, argumentEdits.length);
          argumentEdits.push(nextEdit);
        } else {
          argumentEdits[existingIndex] = nextEdit;
        }
        changedThisPass = true;
      }
      if (!changedThisPass) break;
    }
    let wholeArgumentsMarker: string | undefined;
    if (currentTokens > maxTokens && argumentEdits.length === 0) {
      const pointer = recallPointer(toolCall.working.entryId, input.indexByEntryId);
      const remainingArgsTokens = toolCallArgumentsTokens(toolCall.args);
      const marker =
        `[tool-call arguments omitted from retained tail (~${Math.max(1, originalArgsTokens - 1)} tokens); ` +
        `use ${pointer} for full entry]`;
      const replacement = { __pi_blackhole_arguments_truncated: marker };
      const replacementTokens = toolCallArgumentsTokens(replacement);
      if (replacementTokens < remainingArgsTokens) {
        toolCall.args = replacement;
        replaceToolCallArgs(toolCall.working, toolCall.blockIndex, toolCall.args);
        argumentEdits.length = 0;
        wholeArgumentsMarker = marker;
      }
    }
    if (wholeArgumentsMarker !== undefined) {
      edits.push({
        entryId: toolCall.working.entryId,
        blockIndex: toolCall.blockIndex,
        kind: "toolCall",
        marker: wholeArgumentsMarker,
      });
      toolCall.done = true;
    } else if (argumentEdits.length > 0) {
      edits.push({
        entryId: toolCall.working.entryId,
        blockIndex: toolCall.blockIndex,
        kind: "toolCall",
        marker: argumentEdits[0]!.marker,
        argumentEdits,
      });
      toolCall.done = true;
    }
  }

  // 5. Truncate protected last-user / last-assistant text head+tail, largest first.
  while (currentTokens > maxTokens) {
    const candidates = blocks
      .filter(
        (block) =>
          block.kind === "text" && block.category === "text" && block.protectedBlock && !block.done,
      )
      .sort(
        (a, b) =>
          estimateStringTokens(b.text) - estimateStringTokens(a.text) ||
          b.working.entryIndex - a.working.entryIndex ||
          (b.blockIndex ?? -1) - (a.blockIndex ?? -1),
      );
    const block = candidates[0];
    if (!block) break;
    const blockTokens = estimateStringTokens(block.text);
    const deficit = currentTokens - maxTokens;
    const targetTokens = Math.max(1, blockTokens - deficit);
    const fitted = fitTextEditToTokens(
      block.text,
      targetTokens,
      block.working.entryId,
      input.indexByEntryId,
    );
    if (!fitted) {
      block.done = true;
      continue;
    }
    applyTextTruncation(block, fitted);
  }

  if (edits.length === 0) return undefined;
  const afterTokens = Math.max(0, Math.round(currentTokens));
  return {
    version: 1,
    budgetTokens: Math.floor(maxTokens),
    beforeTokens: Math.max(0, Math.round(beforeTokens)),
    afterTokens,
    omittedTokens: Math.max(0, Math.round(beforeTokens - afterTokens)),
    edits,
  };
}

function messageMatchesEntry(message: unknown, entryMessage: unknown): boolean {
  if (message === entryMessage) return true;
  try {
    return JSON.stringify(message) === JSON.stringify(entryMessage);
  } catch {
    return false;
  }
}

function locateRetainedMessage(
  messages: any[],
  entryId: string,
  branchEntries: readonly TailBranchEntry[],
): number {
  const entry = branchEntries.find(
    (candidate) =>
      candidate?.type === "message" && candidate.id === entryId && candidate.message !== undefined,
  );
  if (!entry) return -1;
  const direct = messages.indexOf(entry.message);
  if (direct >= 0) return direct;
  const matches: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messageMatchesEntry(messages[index], entry.message)) matches.push(index);
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) return -1;
  // Fallback for messages already cloned/replaced by another projection: tool
  // results remain uniquely identifiable by their toolCallId.
  const original = entry.message as { role?: unknown; toolCallId?: unknown };
  if (original.role === "toolResult" && typeof original.toolCallId === "string") {
    const byCallId: number[] = [];
    for (let index = 0; index < messages.length; index++) {
      const msg = messages[index] as { role?: unknown; toolCallId?: unknown };
      if (msg?.role === "toolResult" && msg.toolCallId === original.toolCallId) {
        byCallId.push(index);
      }
    }
    if (byCallId.length === 1) return byCallId[0]!;
  }
  return -1;
}

/** Replay persisted retained-tail edits without modifying source entries. */
export function applyRetainedTailProjection(
  messages: any[],
  branchEntries: readonly TailBranchEntry[],
  projection: RetainedTailProjection,
): RetainedTailReplay {
  let output = messages;
  const replacedIndices = new Set<number>();
  const indexByEntryId = new Map<string, number>();
  const resolveIndex = (entryId: string): number => {
    const cached = indexByEntryId.get(entryId);
    if (cached !== undefined) return cached;
    const found = locateRetainedMessage(messages, entryId, branchEntries);
    indexByEntryId.set(entryId, found);
    return found;
  };
  for (const edit of projection.edits) {
    if (!isRetainedTailEdit(edit)) continue;
    const index = resolveIndex(edit.entryId);
    if (index < 0) continue;
    const current = output[index];
    if (!isRecord(current)) continue;
    if (edit.kind === "toolCall") {
      if (edit.blockIndex === null) continue;
      const content = current.content;
      if (!Array.isArray(content) || edit.blockIndex >= content.length) continue;
      const block = content[edit.blockIndex];
      if (!isRecord(block) || block.type !== "toolCall") continue;
      let nextArgs: unknown;
      if (Array.isArray(edit.argumentEdits) && edit.argumentEdits.length > 0) {
        const applied = applyArgumentStringEdits(block.arguments, edit.argumentEdits);
        if (!applied.ok) continue;
        nextArgs = applied.value;
      } else {
        nextArgs = { __pi_blackhole_arguments_truncated: edit.marker };
      }
      if (output === messages) output = [...messages];
      const nextContent = [...content];
      nextContent[edit.blockIndex] = { ...block, arguments: nextArgs };
      output[index] = { ...current, content: nextContent };
      replacedIndices.add(index);
      continue;
    }
    if (edit.kind === "thinking") {
      const content = current.content;
      if (
        edit.blockIndex === null ||
        !Array.isArray(content) ||
        edit.blockIndex >= content.length
      ) {
        continue;
      }
      if (output === messages) output = [...messages];
      const nextContent = [...content];
      nextContent[edit.blockIndex] = { type: "text", text: edit.marker };
      output[index] = { ...current, content: nextContent };
      replacedIndices.add(index);
      continue;
    }
    if (edit.field === "output") {
      if (typeof current.output !== "string") continue;
      if (output === messages) output = [...messages];
      output[index] = { ...current, output: renderTextEdit(current.output, edit) };
      replacedIndices.add(index);
      continue;
    }
    const content = current.content;
    if (edit.blockIndex === null) {
      if (typeof content !== "string") continue;
      if (output === messages) output = [...messages];
      output[index] = { ...current, content: renderTextEdit(content, edit) };
      replacedIndices.add(index);
      continue;
    }
    if (!Array.isArray(content) || edit.blockIndex >= content.length) continue;
    const block = content[edit.blockIndex];
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    if (output === messages) output = [...messages];
    const nextContent = [...content];
    nextContent[edit.blockIndex] = {
      ...block,
      text: renderTextEdit(block.text, edit),
    };
    output[index] = { ...current, content: nextContent };
    replacedIndices.add(index);
  }
  return { messages: output, replacedIndices };
}
