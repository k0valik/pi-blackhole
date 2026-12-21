/**
 * Blackhole compaction details persisted in Pi session entries.
 *
 * Rewrite details (version 1) store one complete replacement summary. Append
 * details store one immutable delta-only segment per compaction plus a mutable
 * bottom overlay, the current recall/OM trailing suffix, and retained-tail
 * projection metadata.
 */
import type { RetainedToolOutputProjection } from "./core/tool-output-budget.js";
import type { RetainedTailProjection } from "./core/tail-retention.js";

export interface PiVccCompactionDetailsV1 {
  compactor: "blackhole";
  version: 1;
  sections: string[];
  sourceMessageCount: number;
  previousSummaryUsed: boolean;
  retainedToolOutputProjection?: RetainedToolOutputProjection;
  retainedTailProjection?: RetainedTailProjection;
}

export interface PiVccSegmentCoverage {
  /** First source message entry summarized by this segment. */
  firstCoveredEntryId: string;
  /** Last source message entry summarized by this segment. */
  lastCoveredEntryId: string;
  /** Pi entry kept immediately after the covered range. Empty means compact-all. */
  firstKeptEntryId: string;
  /** Number of source messages represented by this segment. */
  sourceMessageCount: number;
  /** Optional global provider-visible indices for compact provenance stubs. */
  firstCoveredGlobalIndex?: number;
  lastCoveredGlobalIndex?: number;
  /** True when a legacy aggregate summary was folded into this chain start. */
  includesLegacySummary?: boolean;
  /** Real session compaction entry whose legacy summary was folded in. */
  rebasedFromCompactionId?: string;
}

export interface PiVccSegment {
  /** One-based position inside the current append chain. */
  sequence: number;
  /** Immutable delta-only provider-visible segment content. */
  summary: string;
  coverage: PiVccSegmentCoverage;
  /** Highest checkpoint record sequence whose delta this segment represents. */
  checkpointThroughSequence: number;
  /** Checkpoint record ids represented by this segment's delta (for recall stubs). */
  checkpointRecordIds: string[];
  /** Token count recorded when this segment was created. */
  tokensBefore: number;
}

export interface PiVccAppendCompactionDetails {
  compactor: "blackhole";
  summaryMode: "append";
  /** True when this compaction replaces the active chain with one clean segment. */
  chainStart: boolean;
  segment: PiVccSegment;
  /**
   * Mutable bottom overlay rendered once from the latest canonical state and
   * deterministic runtime appendix. Replaced on every compaction; never part
   * of immutable segments.
   */
  overlaySummary: string;
  /** Current recall note plus current observational-memory projection. */
  trailingSummary: string;
  sections: string[];
  sourceMessageCount: number;
  previousSummaryUsed: boolean;
  retainedToolOutputProjection?: RetainedToolOutputProjection;
  retainedTailProjection?: RetainedTailProjection;
}

export type PiVccCompactionDetails = PiVccCompactionDetailsV1 | PiVccAppendCompactionDetails;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Fail-closed validator for persisted append details. */
export function isPiVccAppendDetails(value: unknown): value is PiVccAppendCompactionDetails {
  if (!isRecord(value)) return false;
  if (
    value.compactor !== "blackhole" ||
    value.summaryMode !== "append" ||
    typeof value.chainStart !== "boolean" ||
    typeof value.overlaySummary !== "string" ||
    value.overlaySummary.trim().length === 0 ||
    typeof value.trailingSummary !== "string" ||
    !isStringArray(value.sections) ||
    !Number.isInteger(value.sourceMessageCount) ||
    (value.sourceMessageCount as number) < 1 ||
    typeof value.previousSummaryUsed !== "boolean"
  ) {
    return false;
  }

  if (!isRecord(value.segment)) return false;
  const segment = value.segment;
  if (
    !Number.isInteger(segment.sequence) ||
    (segment.sequence as number) < 1 ||
    typeof segment.summary !== "string" ||
    segment.summary.trim().length === 0 ||
    !Number.isInteger(segment.checkpointThroughSequence) ||
    (segment.checkpointThroughSequence as number) < 0 ||
    !isStringArray(segment.checkpointRecordIds) ||
    !Number.isFinite(segment.tokensBefore) ||
    (segment.tokensBefore as number) < 0 ||
    !isRecord(segment.coverage)
  ) {
    return false;
  }

  const sequence = segment.sequence as number;
  if ((value.chainStart && sequence !== 1) || (!value.chainStart && sequence === 1)) {
    return false;
  }

  const coverage = segment.coverage;
  if (
    typeof coverage.firstCoveredEntryId !== "string" ||
    coverage.firstCoveredEntryId.length === 0 ||
    typeof coverage.lastCoveredEntryId !== "string" ||
    coverage.lastCoveredEntryId.length === 0 ||
    typeof coverage.firstKeptEntryId !== "string" ||
    !Number.isInteger(coverage.sourceMessageCount) ||
    (coverage.sourceMessageCount as number) < 1
  ) {
    return false;
  }
  if (
    (coverage.firstCoveredGlobalIndex !== undefined &&
      (!Number.isInteger(coverage.firstCoveredGlobalIndex) ||
        (coverage.firstCoveredGlobalIndex as number) < 0)) ||
    (coverage.lastCoveredGlobalIndex !== undefined &&
      (!Number.isInteger(coverage.lastCoveredGlobalIndex) ||
        (coverage.lastCoveredGlobalIndex as number) < 0))
  ) {
    return false;
  }
  if (
    coverage.includesLegacySummary !== undefined &&
    typeof coverage.includesLegacySummary !== "boolean"
  ) {
    return false;
  }
  if (
    coverage.rebasedFromCompactionId !== undefined &&
    (typeof coverage.rebasedFromCompactionId !== "string" ||
      coverage.rebasedFromCompactionId.length === 0)
  ) {
    return false;
  }

  return true;
}
