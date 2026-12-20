/**
 * Checkpoint branch storage, folding, and coverage helpers.
 */
import { findLastCompactionIndex, isSourceEntry } from "../ledger/progress.js";
import type { Entry } from "../ledger/types.js";
import { rawTokensSinceLastCompaction } from "../ledger/progress.js";
import { estimateEntryTokens } from "../tokens.js";
import { measureContextUsage, type ContextUsageMeasurement } from "../context-accounting.js";
import type { CompactThresholdConfig, SessionWindowConfig } from "../model-budget.js";
import { hashId } from "../ids.js";
import {
  CHECKPOINT_STRING_LIMITS,
  OM_CHECKPOINT_RECORDED,
  applyDeltaPatch,
  applyStatePatch,
  capCheckpointString,
  emptyCheckpointState,
  isCheckpointRecord,
  normalizeCheckpointDelta,
  normalizeCheckpointState,
  type CheckpointRecord,
  type PendingSelfCompact,
} from "./types.js";

export interface StoredCheckpoint {
  entry: Entry;
  record: CheckpointRecord;
  index: number;
}

/** Default scheduling fractions of the effective compaction threshold. */
export const CHECKPOINT_FRACTIONS = [0.35, 0.55] as const;

export function resolveCheckpointFractions(config?: {
  checkpointFractions?: readonly number[];
}): readonly number[] {
  const configured = config?.checkpointFractions;
  if (!Array.isArray(configured)) return CHECKPOINT_FRACTIONS;
  const valid = configured.filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1,
  );
  return valid.length > 0 ? [...new Set(valid)].sort((a, b) => a - b) : CHECKPOINT_FRACTIONS;
}
/** Preparation notice fraction of the effective compaction threshold. */
export const COMPACTION_NOTICE_FRACTION = 0.68;
/** `self_compact` eligibility fraction of the effective compaction threshold. */
export const SELF_COMPACT_ELIGIBLE_FRACTION = 0.5;

function isCustomEntry(entry: Entry, customType: string): boolean {
  return entry.type === "custom" && entry.customType === customType;
}

export function collectCheckpoints(entries: Entry[]): StoredCheckpoint[] {
  const result: StoredCheckpoint[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || !isCustomEntry(entry, OM_CHECKPOINT_RECORDED)) continue;
    if (!isCheckpointRecord(entry.data)) continue;
    result.push({ entry, record: entry.data, index });
  }
  return result;
}

export function latestCheckpoint(entries: Entry[]): StoredCheckpoint | undefined {
  const all = collectCheckpoints(entries);
  return all.length > 0 ? all[all.length - 1] : undefined;
}

export function findCheckpointById(entries: Entry[], id: string): StoredCheckpoint | undefined {
  const wanted = id.trim().toLowerCase();
  if (!wanted) return undefined;
  return collectCheckpoints(entries).find((item) => item.record.id.toLowerCase() === wanted);
}

export function checkpointsSinceLastCompaction(entries: Entry[]): StoredCheckpoint[] {
  const compactionIndex = findLastCompactionIndex(entries);
  return collectCheckpoints(entries).filter((item) => item.index > compactionIndex);
}

export function canonicalCheckpointState(
  entries: Entry[],
): ReturnType<typeof emptyCheckpointState> {
  return latestCheckpoint(entries)?.record.state ?? emptyCheckpointState();
}

export function compactionCycleNumber(entries: Entry[]): number {
  let count = 0;
  for (const entry of entries) if (entry?.type === "compaction") count++;
  return count;
}

/**
 * Source entries not yet covered by a checkpoint in the current compaction
 * cycle. The first cycle starts at the branch root; later cycles start after
 * the latest compaction entry. Within a cycle the lower bound advances past
 * the latest checkpoint's `coversUpToId`.
 */
export function uncoveredSourceEntries(entries: Entry[]): Entry[] {
  const compactionIndex = findLastCompactionIndex(entries);
  let start = compactionIndex + 1;
  const checkpoints = collectCheckpoints(entries).filter((item) => item.index > compactionIndex);
  const latest = checkpoints.at(-1);
  if (latest) {
    const coveredIndex = entries.findIndex((entry) => entry.id === latest.record.coversUpToId);
    if (coveredIndex >= start) start = coveredIndex + 1;
  }
  return entries.slice(start).filter((entry) => isSourceEntry(entry));
}

export function cycleProgressTokens(entries: Entry[]): number {
  return rawTokensSinceLastCompaction(entries);
}

function sourceTokens(entries: Entry[]): number {
  return entries.reduce((sum, entry) => sum + estimateEntryTokens(entry), 0);
}

export interface CheckpointDueResult {
  due: boolean;
  fraction: number;
  tokens: number;
  threshold: number;
  reason?: "fraction" | "observer_budget";
  uncoveredTokens: number;
  measurement: ContextUsageMeasurement;
  observerSpacingTokens?: number;
}

export function nextCheckpointDue(
  entries: Entry[],
  config: CompactThresholdConfig &
    SessionWindowConfig & { checkpointFractions?: readonly number[] },
  model: unknown,
  options: { observerSpacingTokens?: number } = {},
): CheckpointDueResult {
  const measurement = measureContextUsage(entries, config, model as any);
  const { tokens, threshold } = measurement;
  const inCycle = checkpointsSinceLastCompaction(entries).length;
  const fraction = resolveCheckpointFractions(config)[inCycle];
  const fractionDue = fraction !== undefined && tokens >= Math.floor(threshold * fraction);
  const uncovered = uncoveredSourceEntries(entries);
  const uncoveredTokens = sourceTokens(uncovered);
  const spacing = options.observerSpacingTokens;
  const spacingDue =
    spacing !== undefined && spacing > 0 && uncovered.length > 0 && uncoveredTokens >= spacing;
  const reason = fractionDue ? "fraction" : spacingDue ? "observer_budget" : undefined;
  return {
    due: fractionDue || spacingDue,
    fraction: fraction ?? 1,
    tokens,
    threshold,
    ...(reason ? { reason } : {}),
    uncoveredTokens,
    measurement,
    ...(spacing !== undefined ? { observerSpacingTokens: spacing } : {}),
  };
}

export interface CoverageRange {
  coversFromId: string;
  coversUpToId: string;
  sourceEntryIds: string[];
}

/**
 * Compute the coverage range for a checkpoint over the currently uncovered
 * source entries. `deliveredSampleIds` is the ordered sample actually sent to
 * the worker; the advance point never exceeds what the worker saw.
 */
export function buildCoverageRange(
  uncovered: Entry[],
  deliveredSourceEntryIds: string[],
  options: { fullChunk?: boolean; citedIds?: string[] } = {},
): CoverageRange | undefined {
  if (uncovered.length === 0 || deliveredSourceEntryIds.length === 0) return undefined;
  const uncoveredById = new Map(uncovered.map((entry) => [entry.id, entry]));
  const delivered = deliveredSourceEntryIds.filter((id) => uncoveredById.has(id));
  if (delivered.length === 0) return undefined;

  let endId: string | undefined;
  if (options.fullChunk !== false) {
    endId = delivered[delivered.length - 1];
  } else {
    const cited = new Set((options.citedIds ?? []).filter((id) => uncoveredById.has(id)));
    for (const id of delivered) {
      if (!cited.has(id)) break;
      endId = id;
    }
    // Fail closed: an incomplete chunk must cite a contiguous prefix from the
    // head of what was delivered. Never fabricate coverage for an unseen head.
    if (!endId) return undefined;
  }
  if (!endId) return undefined;
  const startId = delivered[0];
  const startIndex = delivered.indexOf(startId);
  const endIndex = delivered.indexOf(endId);
  const sourceEntryIds = delivered.slice(startIndex, endIndex + 1);
  return { coversFromId: startId, coversUpToId: endId, sourceEntryIds };
}

/** Create the persisted agent checkpoint from a pending `self_compact` call. */
export function buildAgentCheckpoint(
  entries: Entry[],
  pending: PendingSelfCompact,
): CheckpointRecord | undefined {
  const previous = latestCheckpoint(entries);
  const uncovered = uncoveredSourceEntries(entries);
  // If a grace-completed observer already covered everything while self_compact
  // was queued, still preserve the agent's handoff by rebasing onto that
  // checkpoint's coverage without advancing it.
  const sourceEntryIds =
    uncovered.length > 0
      ? uncovered.map((entry) => entry.id)
      : previous
        ? [...previous.record.sourceEntryIds]
        : [];
  if (sourceEntryIds.length === 0) return undefined;
  const coversFromId = uncovered.length > 0 ? sourceEntryIds[0]! : previous!.record.coversFromId;
  const coversUpToId =
    uncovered.length > 0
      ? sourceEntryIds[sourceEntryIds.length - 1]!
      : previous!.record.coversUpToId;
  const state = normalizeCheckpointState(
    applyStatePatch(previous?.record.state ?? emptyCheckpointState(), pending.state),
  );
  const narrative = pending.summary
    ? capCheckpointString(pending.summary, CHECKPOINT_STRING_LIMITS.narrative)
    : undefined;
  const delta = applyDeltaPatch(pending.delta, narrative);
  const createdAt = new Date().toISOString();
  const base = {
    version: 1 as const,
    source: "agent" as const,
    createdAt,
    sequence: (previous?.record.sequence ?? 0) + 1,
    cycle: compactionCycleNumber(entries),
    coversFromId,
    coversUpToId,
    sourceEntryIds,
    state,
    delta,
    ...(narrative ? { narrative } : {}),
  };
  const id = hashId(JSON.stringify({ ...base, id: pending.id }));
  return { ...base, id };
}

export function makeObserverCheckpoint(args: {
  entries: Entry[];
  state: ReturnType<typeof emptyCheckpointState>;
  delta: ReturnType<typeof applyDeltaPatch>;
  coverage: CoverageRange;
  model?: string;
  thinking?: CheckpointRecord["thinking"];
  usage?: CheckpointRecord["usage"];
}): CheckpointRecord {
  const previous = latestCheckpoint(args.entries);
  const createdAt = new Date().toISOString();
  const base = {
    version: 1 as const,
    source: "observer" as const,
    createdAt,
    sequence: (previous?.record.sequence ?? 0) + 1,
    cycle: compactionCycleNumber(args.entries),
    coversFromId: args.coverage.coversFromId,
    coversUpToId: args.coverage.coversUpToId,
    sourceEntryIds: args.coverage.sourceEntryIds,
    state: normalizeCheckpointState(args.state),
    delta: normalizeCheckpointDelta(args.delta),
    ...(args.model ? { model: args.model } : {}),
    ...(args.thinking ? { thinking: args.thinking } : {}),
  };
  return {
    ...base,
    id: hashId(JSON.stringify(base)),
    ...(args.usage ? { usage: args.usage } : {}),
  };
}
