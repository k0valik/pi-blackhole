import { describe, expect, it } from "vitest";
import { buildAppendOnlyDetails } from "../src/core/compaction-chain.js";
import {
  renderAppendCompactionParts,
  renderCanonicalState,
  renderCheckpointCompactionSummary,
  renderPriorCheckpointProvenance,
} from "../src/om/checkpoint/render.js";
import { makeObserverCheckpoint, type StoredCheckpoint } from "../src/om/checkpoint/store.js";
import {
  applyStatePatch,
  emptyCheckpointDelta,
  emptyCheckpointState,
  normalizeCheckpointDelta,
  normalizeCheckpointState,
  OM_CHECKPOINT_RECORDED,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import { estimateStringTokens } from "../src/om/tokens.js";
import type { Entry } from "../src/om/ledger/types.js";

function checkpointRecord(
  seq: number,
  overrides: {
    objective?: string;
    currentState?: string;
    nextActions?: string[];
    constraints?: string[];
    decisions?: string[];
    rejected?: string[];
    narrative?: string;
  } = {},
): CheckpointRecord {
  const record = makeObserverCheckpoint({
    entries: [],
    coverage: {
      coversFromId: `m${seq}`,
      coversUpToId: `m${seq}`,
      sourceEntryIds: [`m${seq}`],
    },
    state: {
      ...emptyCheckpointState(),
      objective: overrides.objective ?? `objective ${seq}`,
      currentState: overrides.currentState ?? `state ${seq}`,
      nextActions: overrides.nextActions ?? [`next ${seq}`],
      constraints: overrides.constraints ?? [`constraint ${seq}`],
    },
    delta: normalizeCheckpointDelta({
      ...emptyCheckpointDelta(),
      decisions: overrides.decisions ?? [`decision ${seq}`],
      rejectedApproaches: overrides.rejected ?? [`rejected ${seq}`],
    }),
    ...(overrides.narrative ? { narrative: overrides.narrative } : {}),
  });
  return { ...record, sequence: seq };
}

function cpEntry(record: CheckpointRecord): Entry {
  return {
    type: "custom",
    id: `cp-${record.sequence}`,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  } as Entry;
}

const coverage = (seq: number) => ({
  firstCoveredEntryId: `m${seq}`,
  lastCoveredEntryId: `m${seq + 1}`,
  firstKeptEntryId: `keep${seq}`,
  sourceMessageCount: 2,
});

function compactionEntry(id: string, summary: string, details: any, timestamp = 1): any {
  return { type: "compaction", id, timestamp, summary, firstKeptEntryId: `keep${id}`, details };
}

describe("review-fix regressions", () => {
  it("renders prior checkpoint provenance with record ids and durable highlights", () => {
    const r1 = checkpointRecord(1, {
      decisions: ["NEVER_USE_X_WITH_RATIONALE"],
      rejected: ["REJECTED_APPROACH_TOKEN"],
    });
    const r2 = checkpointRecord(2);
    const provenance = renderPriorCheckpointProvenance(
      [cpEntry(r1), cpEntry(r2)],
      1,
      undefined,
      500,
    );
    expect(provenance).toContain(r1.id);
    expect(provenance).toContain("NEVER_USE_X_WITH_RATIONALE");
    expect(provenance).not.toContain(r2.id);
  });

  it("carries prior checkpoint provenance only on a rebase, not on a normal append", () => {
    const first = buildAppendOnlyDetails({
      branchEntries: [],
      manualRebase: true,
      freshSummary: "[Checkpoint Delta]\nFIRST",
      overlaySummary: "[Session State]\nOVERLAY",
      trailingSummary: "TAIL",
      currentCoverage: coverage(1),
      checkpointThroughSequence: 1,
      checkpointRecordIds: ["record000001"],
      tokensBefore: 1000,
      sections: ["Checkpoint Delta"],
      previousSummaryUsed: false,
    });
    expect(first.decision.rebase).toBe(true);
    expect(first.details.segment.summary).toContain("FIRST");
    expect(first.details.segment.summary).not.toContain("PRIOR_CARRY_TOKEN");

    const branch = [compactionEntry("c1", "fallback 1", first.details, 1)];
    const rebased = buildAppendOnlyDetails({
      branchEntries: branch,
      manualRebase: true,
      freshSummary: "[Checkpoint Delta]\nSECOND",
      rebaseCarrySummary: "PRIOR_CARRY_TOKEN",
      overlaySummary: "[Session State]\nOVERLAY2",
      trailingSummary: "TAIL2",
      currentCoverage: coverage(2),
      checkpointThroughSequence: 2,
      checkpointRecordIds: ["record000002"],
      tokensBefore: 2000,
      sections: ["Checkpoint Delta"],
      previousSummaryUsed: true,
    });
    expect(rebased.decision.rebase).toBe(true);
    expect(rebased.details.segment.summary).toContain("PRIOR_CARRY_TOKEN");
    expect(rebased.details.segment.summary).toContain("SECOND");

    const appended = buildAppendOnlyDetails({
      branchEntries: branch,
      manualRebase: false,
      freshSummary: "[Checkpoint Delta]\nSECOND",
      rebaseCarrySummary: "PRIOR_CARRY_TOKEN",
      overlaySummary: "[Session State]\nOVERLAY2",
      trailingSummary: "TAIL2",
      currentCoverage: coverage(2),
      checkpointThroughSequence: 2,
      checkpointRecordIds: ["record000002"],
      tokensBefore: 2000,
      sections: ["Checkpoint Delta"],
      previousSummaryUsed: true,
    });
    if (!appended.decision.rebase) {
      expect(appended.details.segment.summary).not.toContain("PRIOR_CARRY_TOKEN");
    }
  });

  it("keeps the newest checkpoint delta when an older block exceeds the segment budget", () => {
    const older = checkpointRecord(1, {
      decisions: ["OLDER_DECISION_" + "x".repeat(4000)],
      narrative: "OLD_NARRATIVE_" + "y".repeat(4000),
    });
    const newest = checkpointRecord(2, {
      decisions: ["NEWEST_DECISION_TOKEN"],
      nextActions: ["NEWEST_NEXT_ACTION"],
    });
    const parts = renderAppendCompactionParts({
      entries: [cpEntry(older), cpEntry(newest)],
      throughCheckpointSequence: 0,
      maxSegmentTokens: 120,
      maxOverlayTokens: 300,
    })!;
    expect(estimateStringTokens(parts.segmentSummary)).toBeLessThanOrEqual(120);
    expect(parts.segmentSummary).toContain("NEWEST_DECISION_TOKEN");
    expect(parts.segmentSummary).toContain("### Checkpoint 2 (observer)");
    expect(parts.segmentSummary).not.toContain("OLDER_DECISION_");
  });

  it("preserves the deterministic appendix when the overlay must trim oversized state", () => {
    const record = checkpointRecord(1, {
      currentState: "STATE_BLOB " + "s".repeat(4000),
      nextActions: ["KEEP_NEXT_ACTION_TOKEN"],
    });
    const gitSnapshot = [
      "Branch: dev",
      "HEAD: abc1234",
      "Working tree: clean",
      ...Array.from({ length: 6 }, (_, i) => `status line ${i} ${"z".repeat(40)}`),
    ].join("\n");
    const parts = renderAppendCompactionParts({
      entries: [cpEntry(record)],
      throughCheckpointSequence: 0,
      maxSegmentTokens: 120,
      maxOverlayTokens: 400,
      gitSnapshot,
    })!;
    expect(estimateStringTokens(parts.overlaySummary)).toBeLessThanOrEqual(400);
    expect(parts.overlaySummary).toContain("[Deterministic State]");
    expect(parts.overlaySummary).toContain("Branch: dev");
    expect(parts.overlaySummary).toContain("KEEP_NEXT_ACTION_TOKEN");
    expect(parts.overlaySummary).toContain(record.id);
  });

  it("preserves the deterministic appendix when the replacement summary is capped", () => {
    const record = checkpointRecord(1, {
      objective: "OBJECTIVE_BLOB " + "o".repeat(4000),
      currentState: "STATE_BLOB " + "s".repeat(4000),
      nextActions: ["KEEP_NEXT_ACTION_TOKEN"],
      decisions: ["DECISION_BLOB " + "d".repeat(2000)],
    });
    const gitSnapshot = [
      "Branch: dev",
      "HEAD: abc1234",
      "Working tree: clean",
      ...Array.from({ length: 6 }, (_, i) => `status line ${i} ${"z".repeat(40)}`),
    ].join("\n");
    const text = renderCheckpointCompactionSummary({
      entries: [cpEntry(record)],
      maxSummaryTokens: 400,
      gitSnapshot,
    })!;
    expect(estimateStringTokens(text)).toBeLessThanOrEqual(400);
    expect(text).toContain("[Deterministic State]");
    expect(text).toContain("Branch: dev");
    expect(text).toContain(record.id);
  });

  it("collapses case/whitespace-only duplicate state list entries", () => {
    const base = {
      ...emptyCheckpointState(),
      constraints: ["Keep recall parsing."],
    };
    const merged = applyStatePatch(base, {
      constraints: ["keep   RECALL parsing"],
    });
    expect(merged.constraints).toEqual(["Keep recall parsing."]);
    const normalized = normalizeCheckpointState({
      ...base,
      completed: ["Read file.", "read file", "READ   FILE"],
    });
    expect(normalized.completed).toEqual(["Read file."]);
  });

  it("keeps forward-looking state lists when objective/current-state text is oversized", () => {
    const record = checkpointRecord(1, {
      objective: "OBJECTIVE_BLOB " + "o".repeat(6000),
      currentState: "CURRENT_STATE_BLOB " + "s".repeat(6000),
      nextActions: ["KEEP_NEXT_ACTION_TOKEN"],
      constraints: ["KEEP_CONSTRAINT_TOKEN"],
    });
    const stored: StoredCheckpoint = { entry: cpEntry(record), record, index: 0 };
    const state = renderCanonicalState([stored], { maxTokens: 160 });
    expect(estimateStringTokens(state)).toBeLessThanOrEqual(160);
    expect(state).toContain("KEEP_NEXT_ACTION_TOKEN");
    expect(state).toContain("KEEP_CONSTRAINT_TOKEN");
  });
});
