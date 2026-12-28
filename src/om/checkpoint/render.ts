/**
 * Rendering of checkpointed compaction summaries.
 *
 * The output has the latest canonical state first, bounded historical deltas
 * second, and the deterministic runtime appendix last. Bounded history is
 * collapsed deterministically to recall-pointing skeletons — never re-summarized
 * by an LLM.
 */
import {
  collectActiveSegments,
  planAppendSegmentProjection,
  type ActiveSegment,
} from "../../core/compaction-chain.js";
import type { PiVccSegment } from "../../details.js";
import { formatSourceAnchors } from "../../core/source-anchors.js";
import { estimateStringTokens } from "../tokens.js";
import { fitTextToTokens } from "./budget.js";
import type { Entry } from "../ledger/types.js";
import { buildDeterministicAppendix } from "./deterministic.js";
import { parseSummaryFilePaths, type DeterministicFileIndex } from "./files.js";
import { collectCheckpoints, type StoredCheckpoint } from "./store.js";
import type { CheckpointRecord } from "./types.js";
import { renderRecentWorkingSetSection, RESTORE_RECENT_FILES_TOTAL_TOKENS } from "./working-set.js";

export const DEFAULT_HISTORY_BUDGET_TOKENS = 6_000;
export const MAX_COLLAPSED_SKELETONS = 8;
export const MAX_TIMELINE_CHECKPOINTS = 8;
const MAX_COLLAPSED_HIGHLIGHT_CHARS = 600;

export interface CheckpointRenderContext {
  indexByEntryId?: ReadonlyMap<string, number>;
  lineageEntryIds?: ReadonlySet<string>;
}

function anchorFor(record: CheckpointRecord, context?: CheckpointRenderContext): string {
  if (!context?.indexByEntryId || !context.lineageEntryIds) return "";
  return (
    formatSourceAnchors(record.sourceEntryIds, {
      indexByEntryId: context.indexByEntryId,
      lineageEntryIds: context.lineageEntryIds,
    }) ?? ""
  );
}

function bulletLines(label: string, values: readonly string[]): string[] {
  if (values.length === 0) return [];
  return [`- ${label}:`, ...values.map((value) => `  - ${value}`)];
}

function renderListField(label: string, values: readonly string[]): string[] {
  return values.length > 0 ? [`${label}:`, ...values.map((value) => `- ${value}`)] : [];
}

function renderCanonicalStateText(
  record: CheckpointRecord,
  options: { maxTokens?: number } = {},
): string {
  const state = record.state;
  const lines: string[] = ["[Session State]", `Checkpoint record: ${record.id}`];
  const body: string[] = [];
  const maxTokens = options.maxTokens;
  const scalarBudget = maxTokens ? Math.max(20, Math.floor(maxTokens * 0.25)) : undefined;
  const scalarFields: Array<{ label: string; text: string }> = [];
  if (state.objective)
    scalarFields.push({ label: "Objective", text: `Objective: ${state.objective}` });
  if (state.currentState) {
    scalarFields.push({ label: "Current state", text: `Current state: ${state.currentState}` });
  }
  const scalarCap =
    scalarBudget !== undefined && scalarFields.length > 0
      ? Math.max(12, Math.floor(scalarBudget / scalarFields.length))
      : undefined;
  const boundedScalar = (field: { label: string; text: string }): string =>
    scalarCap !== undefined
      ? fitTextToTokens(
          field.text,
          scalarCap,
          `[${field.label} truncated to state budget; recall ${record.id} for full state.]`,
        )
      : field.text;
  // Forward-looking handoff ordering: next actions/blockers/constraints lead;
  // completed milestones follow so discoverable implementation recaps do not
  // crowd out what the resuming assistant should do next. Scalar free text is
  // bounded under a token budget so it cannot consume the entire state budget
  // before these lists are rendered.
  body.push(...renderListField("Next actions", state.nextActions));
  body.push(...renderListField("Blocked", state.blocked));
  body.push(...renderListField("Constraints", state.constraints));
  body.push(...scalarFields.map(boundedScalar));
  body.push(...renderListField("In progress", state.inProgress));
  body.push(...renderListField("Completed", state.completed));
  if (body.length === 0) {
    lines.push("No state recorded yet.");
    const emptyText = lines.join("\n");
    return options.maxTokens
      ? fitTextToTokens(
          emptyText,
          options.maxTokens,
          `[Session state truncated to token budget; recall ${record.id} for full state.]`,
        )
      : emptyText;
  }
  lines.push(
    "Handoff: Continue from Next actions; use recall with the checkpoint record id for full persisted state/delta, or inspect code/git for details not repeated here.",
  );
  lines.push(...body);
  const text = lines.join("\n");
  return options.maxTokens
    ? fitTextToTokens(
        text,
        options.maxTokens,
        `[Session state truncated to token budget; recall ${record.id} for full state.]`,
      )
    : text;
}

export function renderCanonicalState(
  records: readonly StoredCheckpoint[],
  options: { maxTokens?: number } = {},
): string {
  const latest = records.at(-1);
  return latest ? renderCanonicalStateText(latest.record, options) : "";
}

function renderObserverDeltaBlock(item: StoredCheckpoint): string {
  const delta = renderDeltaLines(item.record);
  return [
    `Past checkpoint ${item.record.sequence} (${item.record.source}, record ${item.record.id})`,
    ...(delta.length > 0 ? delta : ["- (no delta recorded)"]),
  ].join("\n");
}

/**
 * Bounded background block for the checkpoint observer prompt. The latest
 * canonical state is the authoritative baseline; every earlier checkpoint
 * delta is included as background when it fits, preserving the newest deltas
 * under pressure with an explicit omission/recall pointer for dropped ones.
 */
export function renderObserverPreamble(
  entries: Entry[],
  options: { maxTokens?: number } = {},
): string {
  const records = collectCheckpoints(entries);
  if (records.length === 0) return "";
  const latest = records.at(-1)!;
  const stateText = renderCanonicalStateText(latest.record);
  const stateSection = [
    "[Previous Checkpoints — Background Only]",
    "Past checkpoints from earlier slices are background context only. Do not copy, repeat, or re-summarize their content in the new checkpoint or delta; process only the new conversation chunk.",
    "",
    "[Previous Canonical State — Authoritative Baseline]",
    stateText,
  ].join("\n");
  const deltaHeader = "[Previous Checkpoint Deltas — Background Only]";
  const blocks = records.map((item) => renderObserverDeltaBlock(item));
  const full = `${stateSection}\n\n${deltaHeader}\n${blocks.join("\n\n")}`;
  const max = options.maxTokens;
  if (max === undefined) return full;
  if (!Number.isFinite(max) || max <= 0) return "";
  if (estimateStringTokens(full) <= max) return full;

  const truncatedMarker = `[Observer background truncated to token budget; recall ${latest.record.id} or another checkpoint record id for full state/history.]`;
  if (estimateStringTokens(stateSection) >= max) {
    return fitTextToTokens(stateSection, Math.floor(max), truncatedMarker);
  }

  for (let count = blocks.length - 1; count >= 1; count--) {
    const omitted = records.slice(0, records.length - count);
    const included = blocks.slice(records.length - count);
    const parts = [stateSection, "", deltaHeader];
    if (omitted.length > 0) {
      const ids = listCheckpointRecordIds(omitted.map((item) => item.record.id));
      parts.push(
        `Older ${omitted.length} checkpoint delta${omitted.length === 1 ? "" : "s"} omitted for token budget; recall checkpoint record ids: ${ids} for full history.`,
      );
    }
    parts.push(...included);
    const candidate = parts.join("\n");
    if (estimateStringTokens(candidate) <= max) return candidate;
  }

  // Always keep a bounded slice of the newest delta rather than dropping every
  // delta when that single delta alone exceeds the remaining budget. Rationale,
  // rejected approaches, and questions may exist only in that newest delta.
  const newest = records.at(-1)!;
  const older = records.slice(0, -1);
  const prefixParts = [stateSection, "", deltaHeader];
  if (older.length > 0) {
    const ids = listCheckpointRecordIds(older.map((item) => item.record.id));
    prefixParts.push(
      `Older ${older.length} checkpoint delta${older.length === 1 ? "" : "s"} omitted for token budget; recall checkpoint record ids: ${ids} for full history.`,
    );
  }
  const prefix = `${prefixParts.join("\n")}\n`;
  const newestBlock = blocks.at(-1)!;
  const newestMarker = `[Newest checkpoint delta truncated to token budget; recall ${newest.record.id} for full delta.]`;
  let available = Math.floor(max) - estimateStringTokens(prefix);
  for (let attempt = 0; attempt < 4 && available > 0; attempt++) {
    const bounded = fitTextToTokens(newestBlock, available, newestMarker);
    const candidate = `${prefix}${bounded}`;
    const over = estimateStringTokens(candidate) - Math.floor(max);
    if (over <= 0) return candidate;
    available -= over + 1;
  }

  const allIds = listCheckpointRecordIds(records.map((item) => item.record.id));
  const fallback = `${stateSection}\n\nOlder ${records.length} checkpoint delta${records.length === 1 ? "" : "s"} omitted for token budget; recall checkpoint record ids: ${allIds} for full history.`;
  if (estimateStringTokens(fallback) <= max) return fallback;
  return fitTextToTokens(fallback, Math.floor(max), truncatedMarker);
}

function renderDeltaLines(record: CheckpointRecord): string[] {
  const delta = record.delta;
  const body: string[] = [];
  const narrative = record.narrative?.trim();
  if (narrative) body.push(`- Narrative: ${narrative}`);
  body.push(...bulletLines("Decisions", delta.decisions));
  body.push(...bulletLines("Rejected approaches", delta.rejectedApproaches));
  body.push(...bulletLines("Failures and fixes", delta.failuresAndFixes));
  const events = narrative
    ? delta.importantEvents.filter((event) => event.trim() !== narrative)
    : delta.importantEvents;
  body.push(...bulletLines("Important events", events));
  // File pointers live in the deterministic file index, not repeated in
  // every historical delta. The latest delta's filesChanged still feeds
  // pinned-file detection in checkpointPinnedText().
  const v = delta.verification;
  if (v.testsPassed.length > 0) body.push(`- Tests passed: ${v.testsPassed.join("; ")}`);
  if (v.testsFailed.length > 0) body.push(`- Tests failed: ${v.testsFailed.join("; ")}`);
  if (v.testsNotRun.length > 0) body.push(`- Tests not run: ${v.testsNotRun.join("; ")}`);
  body.push(...bulletLines("Open questions", delta.openQuestions));
  return body;
}

function renderHistoryBlock(
  item: StoredCheckpoint,
  context: CheckpointRenderContext | undefined,
): string {
  const anchor = anchorFor(item.record, context);
  const anchorSuffix = anchor ? ` @ ${anchor}` : "";
  const head = `### Checkpoint ${item.record.sequence} (${item.record.source})${anchorSuffix}`;
  const lines = renderDeltaLines(item.record);
  return [head, ...(lines.length > 0 ? lines : ["- (no delta recorded)"])].join("\n");
}

const MAX_COLLAPSED_RECALL_IDS = 24;

function listCheckpointRecordIds(ids: readonly string[]): string {
  if (ids.length <= MAX_COLLAPSED_RECALL_IDS) return ids.join(", ");
  const half = Math.floor(MAX_COLLAPSED_RECALL_IDS / 2);
  return [...ids.slice(0, half), "…", ...ids.slice(-half)].join(", ");
}

function timelineCoverage(record: CheckpointRecord, context?: CheckpointRenderContext): string {
  return anchorFor(record, context) || `${record.coversFromId}..${record.coversUpToId}`;
}

/** Compact top-of-summary checkpoint timeline for recall orientation. */
function renderCheckpointTimeline(
  records: readonly StoredCheckpoint[],
  context?: CheckpointRenderContext,
): string {
  if (records.length === 0) return "";
  const lines = ["[Checkpoint Timeline]"];
  const overflowCount = Math.max(0, records.length - MAX_TIMELINE_CHECKPOINTS);
  if (overflowCount > 0) {
    const older = records.slice(0, overflowCount);
    const first = older[0]!.record;
    const last = older[older.length - 1]!.record;
    const firstRange = anchorFor(first, context);
    const lastRange = anchorFor(last, context);
    const coverage =
      firstRange && lastRange
        ? `${firstRange} .. ${lastRange}`
        : `${first.coversFromId}..${last.coversUpToId}`;
    lines.push(
      `- Checkpoints #${first.sequence}–#${last.sequence} (${older.length} earlier) @ ${coverage}; ` +
        `records: ${listCheckpointRecordIds(older.map((item) => item.record.id))}`,
    );
  }
  for (const item of records.slice(overflowCount)) {
    const record = item.record;
    lines.push(
      `- #${record.sequence} ${record.source} @ ${timelineCoverage(record, context)} [record ${record.id}]`,
    );
  }
  return lines.join("\n");
}
function renderFullDeltaLines(record: CheckpointRecord): string[] {
  const delta = record.delta;
  const lines: string[] = [];
  const narrative = record.narrative?.trim();
  if (narrative) lines.push(`- Narrative: ${narrative}`);
  lines.push(...bulletLines("Decisions", delta.decisions));
  lines.push(...bulletLines("Rejected approaches", delta.rejectedApproaches));
  lines.push(...bulletLines("Failures and fixes", delta.failuresAndFixes));
  const events = narrative
    ? delta.importantEvents.filter((event) => event.trim() !== narrative)
    : delta.importantEvents;
  lines.push(...bulletLines("Important events", events));
  lines.push(...bulletLines("Files changed", delta.filesChanged));
  const v = delta.verification;
  lines.push(...bulletLines("Tests passed", v.testsPassed));
  lines.push(...bulletLines("Tests failed", v.testsFailed));
  lines.push(...bulletLines("Tests not run", v.testsNotRun));
  lines.push(...bulletLines("Open questions", delta.openQuestions));
  return lines;
}

/** Full persisted checkpoint record body for supported recall lookups. */
export function renderCheckpointRecord(
  record: CheckpointRecord,
  context?: CheckpointRenderContext,
): string {
  const anchor = anchorFor(record, context);
  return [
    `[Checkpoint Record ${record.id}]`,
    `Checkpoint ${record.sequence} (${record.source}), cycle ${record.cycle}, created ${record.createdAt}`,
    `Covers: ${record.coversFromId}..${record.coversUpToId}${anchor ? ` @ ${anchor}` : ""}`,
    `Source entries: ${record.sourceEntryIds.length}${anchor ? ` @ ${anchor}` : ""}`,
    "",
    renderCanonicalStateText(record),
    "",
    "[Checkpoint Delta]",
    ...renderFullDeltaLines(record),
  ].join("\n");
}

function renderCollapsedHistory(
  items: readonly StoredCheckpoint[],
  context: CheckpointRenderContext | undefined,
  maxSkeletons: number = MAX_COLLAPSED_SKELETONS,
): string {
  if (items.length === 0) return "";
  const lines = [
    "[Checkpoint History — collapsed]",
    "Older checkpoints were collapsed to deterministic skeletons; use `recall` with a checkpoint record id or the entry ids/anchors to inspect full history.",
  ];
  const retained = Math.max(1, Math.floor(maxSkeletons));
  const omittedCount = Math.max(0, items.length - retained);
  if (omittedCount > 0) {
    const older = items.slice(0, omittedCount);
    const first = older[0]!.record;
    const last = older[older.length - 1]!.record;
    const recordIds = listCheckpointRecordIds(older.map((item) => item.record.id));
    lines.push(
      `- ${omittedCount} older checkpoint${omittedCount === 1 ? "" : "s"} collapsed to recall pointers ` +
        `(${first.coversFromId}..${last.coversUpToId}; records: ${recordIds}).`,
    );
  }
  for (const item of items.slice(omittedCount)) {
    const record = item.record;
    const anchor = anchorFor(record, context);
    const refs = anchor
      ? ` @ ${anchor}`
      : ` (entries ${record.coversFromId}..${record.coversUpToId})`;
    // Collapse to handoff-relevant rationale rather than discoverable file
    // recaps: decisions and rejected approaches survive, raw history is a
    // recall pointer above.
    const highlights = [
      ...record.delta.decisions.slice(0, 3),
      ...record.delta.rejectedApproaches.slice(0, 2),
      ...record.delta.failuresAndFixes.slice(0, 2),
    ];
    let highlightText = highlights.join("; ");
    if (highlightText.length > MAX_COLLAPSED_HIGHLIGHT_CHARS) {
      highlightText = `${highlightText.slice(0, MAX_COLLAPSED_HIGHLIGHT_CHARS)}…`;
    }
    const suffix = highlightText.length > 0 ? ` — ${highlightText}` : "";
    lines.push(
      `- Checkpoint ${record.sequence} (${record.source}, ${record.coversFromId}..${record.coversUpToId})${refs} [record ${record.id}]${suffix}`,
    );
  }
  return lines.join("\n");
}

interface RenderedCheckpointHistory {
  text: string;
  collapsed: StoredCheckpoint[];
  expanded: StoredCheckpoint[];
}

function buildCheckpointHistory(
  records: readonly StoredCheckpoint[],
  context?: CheckpointRenderContext,
  historyBudgetTokens: number = DEFAULT_HISTORY_BUDGET_TOKENS,
): RenderedCheckpointHistory {
  if (records.length === 0) return { text: "", collapsed: [], expanded: [] };
  const canonicalNote =
    "Latest [Session State] is canonical; newer checkpoints supersede conflicting older deltas.";
  const blocks = records.map((item) => renderHistoryBlock(item, context));
  const collapsed: StoredCheckpoint[] = [];
  let text = ["[Checkpoint History]", canonicalNote, blocks.join("\n\n")].join("\n");
  while (
    blocks.length > 1 &&
    estimateStringTokens(text) > historyBudgetTokens &&
    collapsed.length < records.length - 1
  ) {
    const removedRecord = records[collapsed.length]!;
    collapsed.push(removedRecord);
    blocks.shift();
    text = [
      renderCollapsedHistory(collapsed, context),
      "",
      "[Checkpoint History]",
      canonicalNote,
      blocks.join("\n\n"),
    ].join("\n");
  }
  return { text, collapsed, expanded: records.slice(collapsed.length) };
}

/** Render the bounded checkpoint history with deterministic collapse. */
export function renderCheckpointHistory(
  records: readonly StoredCheckpoint[],
  context?: CheckpointRenderContext,
  historyBudgetTokens: number = DEFAULT_HISTORY_BUDGET_TOKENS,
): string {
  return buildCheckpointHistory(records, context, historyBudgetTokens).text;
}

export interface RenderCompactionSummaryInput {
  entries: Entry[];
  indexByEntryId?: ReadonlyMap<string, number>;
  lineageEntryIds?: ReadonlySet<string>;
  vccSummary?: string;
  cwd?: string;
  gitSnapshot?: string;
  gitTags?: ReadonlyMap<string, string>;
  fileIndex?: DeterministicFileIndex;
  files?: {
    mode?: "replace" | "append";
    previousVisiblePaths?: readonly string[];
    maxFiles?: number;
    maxPinned?: number;
    maxAnchors?: number;
  };
  historyBudgetTokens?: number;
  /** Total rendered summary cap; sections are budgeted deterministically. */
  maxSummaryTokens?: number;
  /** 1-based ordinal of the compaction being rendered; defaults to prior + 1. */
  compactionNumber?: number;
  /** Optional fresh agent summary from prefix-compaction replay. */
  agentSummary?: string;
  /** Dedicated cap for the agent summary section; defaults to 25% of maxSummaryTokens. */
  agentSummaryMaxTokens?: number;
  /** Opt-in cached excerpts of recent successful read results (never re-reads disk). */
  restoreRecentFiles?: boolean;
  /** Branch cut point; reads at/after it are excluded from cached working-set excerpts. */
  firstKeptEntryId?: string;
}

/**
 * Join model-authored sections with the deterministic appendix under a total
 * token cap. Preserve the appendix when it leaves meaningful room for the
 * handoff body so end-truncation cannot silently discard the most trustworthy
 * repository facts; degenerate budgets fall back to whole-text truncation.
 */
function joinBoundedSummarySections(
  bodySections: readonly string[],
  appendix: string,
  maxTokens: number | undefined,
  marker: string,
): string {
  const body = bodySections.filter((section) => section.trim().length > 0).join("\n\n");
  const full = body && appendix ? `${body}\n\n${appendix}` : appendix || body;
  if (!maxTokens || maxTokens <= 0 || estimateStringTokens(full) <= maxTokens) return full;
  if (appendix) {
    const tail = body ? `\n\n${appendix}` : appendix;
    const tailTokens = estimateStringTokens(tail);
    const minBodyTokens = Math.max(80, Math.floor(maxTokens * 0.25));
    if (tailTokens <= maxTokens - minBodyTokens) {
      const bodyLimit = Math.max(1, maxTokens - tailTokens - 1);
      return `${fitTextToTokens(body, bodyLimit, marker)}${tail}`;
    }
  }
  return fitTextToTokens(full, maxTokens, marker);
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content as Array<{ type?: unknown; text?: unknown }>) {
    if (!block || block.type !== "text" || typeof block.text !== "string") continue;
    const text = block.text.trim();
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function renderLatestUserRequestSection(entries: readonly Entry[], maxTokens = 1_000): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "message") continue;
    const message = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== "user") continue;
    const text = messageText(message.content);
    if (!text) continue;
    const body = fitTextToTokens(
      text,
      Math.max(80, Math.floor(maxTokens) - 8),
      "[Latest user request truncated to budget; use recall for the full message.]",
    );
    return `[Latest User Request]\n${body}`;
  }
  return "";
}

function renderVerificationSection(records: readonly StoredCheckpoint[]): string {
  if (records.length === 0) return "";
  const latestNonEmpty = (pick: (record: CheckpointRecord) => readonly string[]): string[] => {
    for (let i = records.length - 1; i >= 0; i--) {
      const values = pick(records[i]!.record);
      if (values.length > 0) return [...values];
    }
    return [];
  };
  const passed = latestNonEmpty((record) => record.delta.verification.testsPassed);
  const failed = latestNonEmpty((record) => record.delta.verification.testsFailed);
  const notRun = latestNonEmpty((record) => record.delta.verification.testsNotRun);
  const lines = [
    ...bulletLines("Tests passed", passed),
    ...bulletLines("Tests failed", failed),
    ...bulletLines("Tests not run", notRun),
  ];
  return lines.length > 0 ? `[Verification]\n${lines.join("\n")}` : "";
}

function renderWorkingSetSection(
  input: RenderCompactionSummaryInput,
  budgetTokens?: number,
): string {
  if (input.restoreRecentFiles !== true) return "";
  const totalTokens = budgetTokens
    ? Math.min(RESTORE_RECENT_FILES_TOTAL_TOKENS, Math.max(600, Math.floor(budgetTokens)))
    : RESTORE_RECENT_FILES_TOTAL_TOKENS;
  return renderRecentWorkingSetSection(input.entries, {
    enabled: true,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.firstKeptEntryId ? { firstKeptEntryId: input.firstKeptEntryId } : {}),
    totalTokens,
  });
}

function renderAgentSummarySection(
  agentSummary: string | undefined,
  maxTokens: number | undefined,
): string {
  const raw = agentSummary?.trim();
  if (!raw) return "";
  const body = raw.replace(/^\[Agent Summary\]\s*/i, "").trim();
  if (!body) return "";
  const text = `[Agent Summary]\n${body}`;
  return maxTokens && Number.isFinite(maxTokens) && maxTokens > 0
    ? fitTextToTokens(
        text,
        Math.floor(maxTokens),
        "[Agent summary truncated to token budget; use recall for full pre-compaction context.]",
      )
    : text;
}

function checkpointPinnedText(records: readonly StoredCheckpoint[]): string {
  const latest = records.at(-1);
  if (!latest) return "";
  const state = latest.record.state;
  const delta = latest.record.delta;
  return [
    state.objective,
    state.currentState,
    ...state.completed,
    ...state.inProgress,
    ...state.blocked,
    ...state.nextActions,
    ...state.constraints,
    ...delta.decisions,
    ...delta.rejectedApproaches,
    ...delta.failuresAndFixes,
    ...delta.importantEvents,
    ...delta.filesChanged,
    ...delta.openQuestions,
    latest.record.narrative ?? "",
  ].join("\n");
}

function previousVisiblePathsFromBranch(entries: Entry[]): string[] {
  const compactions = entries.filter((entry) => entry?.type === "compaction");
  if (compactions.length === 0) return [];
  const chain = collectActiveSegments(entries as any);
  const summaries: string[] = [];
  if (chain.ok) {
    for (const item of chain.segments) summaries.push(item.segment.summary);
  } else {
    const latest = compactions[compactions.length - 1];
    if (typeof latest?.summary === "string") summaries.push(latest.summary);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const summary of summaries) {
    for (const filePath of parseSummaryFilePaths(summary)) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      out.push(filePath);
    }
  }
  return out;
}

/**
 * Visible indicator telling the resuming assistant how many compactions this
 * session has been through. Derived from prior compaction entries unless the
 * caller supplies the current ordinal explicitly.
 */
export function renderCompactionIndicator(
  entries: readonly Entry[],
  explicitNumber?: number,
): string {
  const prior = entries.filter((entry) => entry?.type === "compaction").length;
  const current =
    explicitNumber !== undefined && Number.isFinite(explicitNumber) && explicitNumber > 0
      ? Math.floor(explicitNumber)
      : prior + 1;
  const priorText = prior === 0 ? "first" : `${prior} prior`;
  return `Compaction: #${current} in session (${priorText})`;
}

/**
 * Build the checkpointed replacement summary. Returns undefined when the
 * branch has no checkpoint records; the caller then uses the VCC fallback.
 */
export function renderCheckpointCompactionSummary(
  input: RenderCompactionSummaryInput,
): string | undefined {
  const records = collectCheckpoints(input.entries);
  if (records.length === 0) return undefined;
  const context: CheckpointRenderContext = {
    indexByEntryId: input.indexByEntryId,
    lineageEntryIds: input.lineageEntryIds,
  };
  const files = input.files ?? {};
  const previousFilePaths =
    files.previousVisiblePaths ?? previousVisiblePathsFromBranch(input.entries);
  const maxSummaryTokens =
    typeof input.maxSummaryTokens === "number" &&
    Number.isFinite(input.maxSummaryTokens) &&
    input.maxSummaryTokens > 0
      ? Math.floor(input.maxSummaryTokens)
      : undefined;
  const agentBudget =
    input.agentSummaryMaxTokens ??
    (maxSummaryTokens ? Math.max(200, Math.floor(maxSummaryTokens * 0.25)) : undefined);
  const agentSection = renderAgentSummarySection(input.agentSummary, agentBudget);
  const agentTokens = agentSection ? estimateStringTokens(agentSection) + 2 : 0;
  const historyBudget =
    input.historyBudgetTokens ??
    (maxSummaryTokens
      ? Math.max(250, Math.floor(maxSummaryTokens * 0.2) - agentTokens)
      : DEFAULT_HISTORY_BUDGET_TOKENS);
  const stateBudget = maxSummaryTokens
    ? Math.max(300, Math.floor(maxSummaryTokens * (agentSection ? 0.35 : 0.45)))
    : undefined;
  const history = buildCheckpointHistory(records, context, Math.max(120, historyBudget));
  const bodySections = [
    renderCompactionIndicator(input.entries, input.compactionNumber),
    renderCheckpointTimeline(history.collapsed, context),
    renderCanonicalState(records, stateBudget ? { maxTokens: stateBudget } : {}),
    renderLatestUserRequestSection(input.entries),
    renderVerificationSection(records),
    agentSection,
    history.text,
    renderWorkingSetSection(
      input,
      maxSummaryTokens ? Math.floor(maxSummaryTokens * 0.12) : undefined,
    ),
  ];
  const appendix = buildDeterministicAppendix({
    cwd: input.cwd,
    vccSummary: input.vccSummary,
    gitSnapshot: input.gitSnapshot,
    gitTags: input.gitTags,
    entries: input.entries,
    indexByEntryId: input.indexByEntryId,
    fileIndex: input.fileIndex,
    fileMode: files.mode,
    previousFilePaths,
    pinnedText: checkpointPinnedText(records),
    fileMax: files.maxFiles,
    fileMaxPinned: files.maxPinned,
    fileMaxAnchors: files.maxAnchors,
  });
  return joinBoundedSummarySections(
    bodySections,
    appendix,
    maxSummaryTokens,
    "[Summary truncated to token budget; inspect recall for full state, history, and repository facts.]",
  );
}

export interface RenderAppendCompactionInput extends RenderCompactionSummaryInput {
  /** Highest checkpoint sequence already represented by earlier immutable segments. */
  throughCheckpointSequence?: number;
  /** Cap for the delta-only immutable segment content. */
  maxSegmentTokens?: number;
  /** Cap for the mutable bottom overlay (canonical state + deterministic appendix). */
  maxOverlayTokens?: number;
  /** Manual/pressure rebase replaces the old chain, so all prior checkpoints are timeline-only. */
  rebaseHint?: boolean;
}

export interface RenderedAppendCompactionParts {
  segmentSummary: string;
  overlaySummary: string;
  throughCheckpointSequence: number;
  checkpointRecordIds: string[];
}

/**
 * Collapsed provenance for checkpoint records already represented by earlier
 * immutable segments. Used when a rebase starts a new chain so durable
 * decisions/rejected approaches from the replaced chain remain recallable from
 * provider context instead of disappearing silently.
 */
export function renderPriorCheckpointProvenance(
  entries: Entry[],
  throughCheckpointSequence: number,
  context?: CheckpointRenderContext,
  maxTokens?: number,
): string {
  if (!Number.isFinite(throughCheckpointSequence) || throughCheckpointSequence <= 0) return "";
  const prior = collectCheckpoints(entries).filter(
    (item) => item.record.sequence <= Math.floor(throughCheckpointSequence),
  );
  if (prior.length === 0) return "";
  const text = renderCollapsedHistory(prior, context, MAX_COLLAPSED_SKELETONS);
  return typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
    ? fitTextToTokens(
        text,
        Math.floor(maxTokens),
        `[Earlier checkpoint provenance truncated; recall checkpoint record ids: ${listCheckpointRecordIds(prior.map((item) => item.record.id))}.]`,
      )
    : text;
}

function renderAppendDeltaContent(
  newRecords: readonly StoredCheckpoint[],
  allRecords: readonly StoredCheckpoint[],
  throughCheckpointSequence: number,
  context: CheckpointRenderContext,
  maxTokens?: number,
): string {
  const header = "[Checkpoint Delta]";
  if (newRecords.length === 0) {
    const latest = allRecords.at(-1);
    return [
      header,
      `No new checkpoint delta was recorded for this compaction slice` +
        ` (checkpoint horizon #${throughCheckpointSequence}` +
        `${latest ? `; latest record ${latest.record.id} (#${latest.record.sequence})` : ""}).`,
    ].join("\n");
  }
  const blocks = newRecords.map((item) => renderHistoryBlock(item, context));
  const full = [header, ...blocks].join("\n\n");
  if (
    typeof maxTokens !== "number" ||
    !Number.isFinite(maxTokens) ||
    maxTokens <= 0 ||
    estimateStringTokens(full) <= maxTokens
  ) {
    return full;
  }
  const budget = Math.floor(maxTokens);
  const omittedLine = (omitted: readonly StoredCheckpoint[]): string =>
    `[Older new checkpoints omitted from this segment for token budget; recall checkpoint record ids: ${listCheckpointRecordIds(omitted.map((item) => item.record.id))} for full deltas.]`;
  // Keep the newest checkpoint blocks; older blocks collapse to a recall
  // pointer rather than letting an early oversized block prefix-truncate the
  // newest decisions/next state away.
  for (let start = blocks.length - 1; start >= 1; start--) {
    const candidate = [
      header,
      omittedLine(newRecords.slice(0, start)),
      ...blocks.slice(start),
    ].join("\n\n");
    if (estimateStringTokens(candidate) <= budget) return candidate;
  }
  const newest = newRecords[newRecords.length - 1]!;
  const newestBlock = blocks[blocks.length - 1]!;
  const omitted = newRecords.slice(0, -1);
  const prefixParts = [header];
  if (omitted.length > 0) prefixParts.push(omittedLine(omitted));
  const prefix = prefixParts.join("\n\n");
  const available = budget - estimateStringTokens(prefix) - 2;
  if (available > 8) {
    const boundedNewest = fitTextToTokens(
      newestBlock,
      available,
      `[Newest checkpoint delta truncated to segment budget; recall ${newest.record.id} for full delta.]`,
    );
    const candidate = `${prefix}\n\n${boundedNewest}`;
    if (estimateStringTokens(candidate) <= budget) return candidate;
  }
  const fallback = `${prefix}\n\n${newestBlock}`;
  return fitTextToTokens(
    fallback,
    budget,
    `[Append segment delta truncated to token budget; newest checkpoint record id: ${newest.record.id}; recall it for full delta.]`,
  );
}

function appendTimelineRecords(
  input: RenderAppendCompactionInput,
  records: readonly StoredCheckpoint[],
  newRecords: readonly StoredCheckpoint[],
  newSegmentSummary: string,
): readonly StoredCheckpoint[] {
  const newIds = new Set(newRecords.map((item) => item.record.id));
  if (input.rebaseHint) {
    return records.filter((item) => !newIds.has(item.record.id));
  }
  const chain = collectActiveSegments(input.entries as any);
  if (!chain.ok || chain.segments.length === 0) return [];
  const segment: PiVccSegment = {
    sequence: (chain.segments.at(-1)?.segment.sequence ?? 0) + 1,
    summary: newSegmentSummary,
    coverage: {
      firstCoveredEntryId: "simulated",
      lastCoveredEntryId: "simulated",
      firstKeptEntryId: "",
      sourceMessageCount: 1,
    },
    checkpointThroughSequence:
      (chain.segments.at(-1)?.segment.checkpointThroughSequence ?? 0) + newRecords.length,
    checkpointRecordIds: newRecords.map((item) => item.record.id),
    tokensBefore: 0,
  };
  const simulated: ActiveSegment = {
    entry: { id: "simulated" },
    details: {
      compactor: "blackhole",
      summaryMode: "append",
      chainStart: false,
      segment,
      overlaySummary: "simulated",
      trailingSummary: "",
      sections: [],
      sourceMessageCount: 1,
      previousSummaryUsed: false,
    },
    segment,
  };
  const plan = planAppendSegmentProjection([...chain.segments, simulated]);
  if (plan.collapsed.length === 0) return [];
  const collapsedHorizon =
    plan.collapsed[plan.collapsed.length - 1]!.segment.checkpointThroughSequence;
  return records.filter((item) => item.record.sequence <= collapsedHorizon);
}

function renderAppendOverlayContent(
  input: RenderAppendCompactionInput,
  records: readonly StoredCheckpoint[],
  maxOverlayTokens: number | undefined,
  timelineRecords: readonly StoredCheckpoint[],
): string {
  const context: CheckpointRenderContext = {
    indexByEntryId: input.indexByEntryId,
    lineageEntryIds: input.lineageEntryIds,
  };
  const latest = records.at(-1)!;
  const files = input.files ?? {};
  const agentBudget =
    input.agentSummaryMaxTokens ??
    (maxOverlayTokens ? Math.max(200, Math.floor(maxOverlayTokens * 0.3)) : undefined);
  const agentSection = renderAgentSummarySection(input.agentSummary, agentBudget);
  const stateBudget = maxOverlayTokens
    ? Math.max(300, Math.floor(maxOverlayTokens * (agentSection ? 0.4 : 0.55)))
    : undefined;
  const bodySections = [
    renderCompactionIndicator(input.entries, input.compactionNumber),
    renderCheckpointTimeline(timelineRecords, context),
    renderCanonicalState(records, stateBudget ? { maxTokens: stateBudget } : {}),
    renderLatestUserRequestSection(input.entries),
    renderVerificationSection(records),
    agentSection,
    renderWorkingSetSection(
      input,
      maxOverlayTokens ? Math.floor(maxOverlayTokens * 0.15) : undefined,
    ),
  ];
  const appendix = buildDeterministicAppendix({
    cwd: input.cwd,
    vccSummary: input.vccSummary,
    gitSnapshot: input.gitSnapshot,
    gitTags: input.gitTags,
    entries: input.entries,
    indexByEntryId: input.indexByEntryId,
    fileIndex: input.fileIndex,
    // The deterministic file index is rendered once in the bottom overlay,
    // never frozen into immutable segments or filtered as append increments.
    fileMode: "replace",
    previousFilePaths: [],
    pinnedText: checkpointPinnedText(records),
    fileMax: files.maxFiles,
    fileMaxPinned: files.maxPinned,
    fileMaxAnchors: files.maxAnchors,
  });
  return joinBoundedSummarySections(
    bodySections,
    appendix,
    maxOverlayTokens,
    `[Bottom overlay truncated to token budget; recall ${latest.record.id} for full canonical state and check git/recall for repository facts.]`,
  );
}

/**
 * Render append-mode parts: an immutable delta-only segment for checkpoints not
 * yet represented by earlier segments, plus the single mutable bottom overlay.
 */
export function renderAppendCompactionParts(
  input: RenderAppendCompactionInput,
): RenderedAppendCompactionParts | undefined {
  const records = collectCheckpoints(input.entries);
  if (records.length === 0) return undefined;
  const context: CheckpointRenderContext = {
    indexByEntryId: input.indexByEntryId,
    lineageEntryIds: input.lineageEntryIds,
  };
  const through = Math.max(
    0,
    Number.isFinite(input.throughCheckpointSequence)
      ? Math.floor(input.throughCheckpointSequence ?? 0)
      : 0,
  );
  const newRecords = records.filter((item) => item.record.sequence > through);
  const maxSegmentTokens =
    typeof input.maxSegmentTokens === "number" &&
    Number.isFinite(input.maxSegmentTokens) &&
    input.maxSegmentTokens > 0
      ? Math.floor(input.maxSegmentTokens)
      : undefined;
  const segmentBase = renderAppendDeltaContent(
    newRecords,
    records,
    through,
    context,
    maxSegmentTokens,
  );
  const markerIds = listCheckpointRecordIds(
    (newRecords.length > 0 ? newRecords : records.slice(-6)).map((item) => item.record.id),
  );
  const segmentSummary = maxSegmentTokens
    ? fitTextToTokens(
        segmentBase,
        maxSegmentTokens,
        `[Append segment delta truncated to token budget; recall checkpoint record ids: ${markerIds}.]`,
      )
    : segmentBase;
  const maxOverlayTokens =
    typeof input.maxOverlayTokens === "number" &&
    Number.isFinite(input.maxOverlayTokens) &&
    input.maxOverlayTokens > 0
      ? Math.floor(input.maxOverlayTokens)
      : undefined;
  const timelineRecords = appendTimelineRecords(input, records, newRecords, segmentBase);
  const overlaySummary = renderAppendOverlayContent(
    input,
    records,
    maxOverlayTokens,
    timelineRecords,
  );
  const throughCheckpointSequence =
    newRecords.length > 0 ? newRecords[newRecords.length - 1]!.record.sequence : through;
  return {
    segmentSummary,
    overlaySummary,
    throughCheckpointSequence,
    checkpointRecordIds: newRecords.map((item) => item.record.id),
  };
}
