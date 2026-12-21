import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildAppendOnlyDetails, projectAppendOnlyContext } from "../src/core/compaction-chain.js";

const coverage = (from: string, to: string, firstKept: string) => ({
  firstCoveredEntryId: from,
  lastCoveredEntryId: to,
  firstKeptEntryId: firstKept,
  sourceMessageCount: 2,
});

const build = (
  overrides: Record<string, unknown> = {},
  options: { previousSummaryUsed?: boolean } = {},
) =>
  buildAppendOnlyDetails({
    branchEntries: [],
    manualRebase: false,
    freshSummary: "[Checkpoint Delta]\nDELTA_ONE",
    overlaySummary: "[Session State]\nOVERLAY_ONE",
    trailingSummary: "RECALL_ONE\n\nOM_ONE",
    currentCoverage: coverage("m1", "m2", "m3"),
    checkpointThroughSequence: 1,
    checkpointRecordIds: ["record000001"],
    tokensBefore: 1000,
    sections: ["Checkpoint Delta"],
    previousSummaryUsed: options.previousSummaryUsed ?? false,
    ...overrides,
  } as any).details;

const entry = (id: string, summary: string, details: unknown, timestamp: number) => ({
  id,
  type: "compaction",
  summary,
  details,
  tokensBefore: 1000,
  firstKeptEntryId: "tail",
  timestamp,
});

describe("append delta segments and bottom overlay", () => {
  it("stores delta-only immutable segments, one overlay, and a mutable trailing suffix", () => {
    const details = build() as any;

    expect(details.summaryMode).toBe("append");
    expect("version" in details).toBe(false);
    expect(details.segment.summary).toContain("DELTA_ONE");
    expect(details.segment.summary).not.toContain("OVERLAY_ONE");
    expect(details.segment.summary).not.toContain("RECALL_ONE");
    expect(details.segment.checkpointThroughSequence).toBe(1);
    expect(details.segment.checkpointRecordIds).toEqual(["record000001"]);
    expect(details.overlaySummary).toContain("OVERLAY_ONE");
    expect(details.trailingSummary).toContain("RECALL_ONE");

    const c1 = entry("c1", "fallback 1", details, 10);
    const rawTail = { role: "user", content: "raw tail", timestamp: 20 };
    const projected = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: "fallback 1",
          tokensBefore: 1000,
          timestamp: 10,
        },
        rawTail,
      ],
      [c1],
    ) as any[];

    expect(projected.map((message) => message.role)).toEqual([
      "compactionSummary",
      "custom",
      "custom",
      "user",
    ]);
    expect(projected[0].summary).toBe(details.segment.summary);
    expect(projected[1]).toMatchObject({
      customType: "blackhole-compaction-overlay",
      content: details.overlaySummary,
    });
    expect(projected[2]).toMatchObject({
      customType: "blackhole-compaction-tail",
      content: details.trailingSummary,
    });
    expect(projected[3]).toBe(rawTail);

    const providerText = JSON.stringify(convertToLlm(projected));
    expect(providerText.split("DELTA_ONE").length - 1).toBe(1);
    expect(providerText.split("OVERLAY_ONE").length - 1).toBe(1);
    expect(providerText.split("RECALL_ONE").length - 1).toBe(1);
  });

  it("appends only the new slice delta while the single bottom overlay updates", () => {
    const first = build() as any;
    const c1 = entry("c1", "fallback 1", first, 10);
    const second = build(
      {
        branchEntries: [c1],
        freshSummary: "[Checkpoint Delta]\nDELTA_TWO",
        overlaySummary: "[Session State]\nOVERLAY_TWO",
        trailingSummary: "RECALL_TWO\n\nOM_TWO",
        currentCoverage: coverage("m3", "m4", "m5"),
        checkpointThroughSequence: 2,
        checkpointRecordIds: ["record000002"],
      },
      { previousSummaryUsed: true },
    ) as any;
    const c2 = entry("c2", "fallback 2", second, 20);

    const oldFirstBytes = first.segment.summary;
    expect(second.segment.summary).not.toBe(oldFirstBytes);

    const projected = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: "fallback 2",
          tokensBefore: 2000,
          timestamp: 20,
        },
      ],
      [c1, c2],
    ) as any[];
    const summaries = projected
      .filter((message) => message.role === "compactionSummary")
      .map((message) => message.summary);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toBe(oldFirstBytes);
    expect(summaries[1]).toContain("DELTA_TWO");
    expect(summaries[1]).not.toContain("OVERLAY_ONE");
    expect(summaries[1]).not.toContain("OVERLAY_TWO");
    expect(summaries[1]).not.toContain("DELTA_ONE");

    const overlays = projected.filter(
      (message) => message.customType === "blackhole-compaction-overlay",
    );
    expect(overlays).toHaveLength(1);
    expect(overlays[0].content).toContain("OVERLAY_TWO");
    expect(overlays[0].content).not.toContain("OVERLAY_ONE");
    const tails = projected.filter((message) => message.customType === "blackhole-compaction-tail");
    expect(tails).toHaveLength(1);
    expect(tails[0].content).toBe("RECALL_TWO\n\nOM_TWO");
  });

  it("collapses oldest delta segments to deterministic provenance stubs in batches", () => {
    let branchEntries: any[] = [];
    let latest: any;
    for (let sequence = 1; sequence <= 8; sequence++) {
      const details = build(
        {
          branchEntries,
          freshSummary: `[Checkpoint Delta]\nSEGMENT_DELTA_${sequence}`,
          overlaySummary: `[Session State]\nLATEST_OVERLAY`,
          trailingSummary: "CURRENT_TAIL",
          currentCoverage: coverage(`m${sequence}`, `m${sequence + 1}`, `keep${sequence}`),
          checkpointThroughSequence: sequence,
          checkpointRecordIds: [`record00000${sequence}`],
        },
        { previousSummaryUsed: branchEntries.length > 0 },
      ) as any;
      const compaction = entry(`c${sequence}`, `fallback ${sequence}`, details, sequence * 10);
      branchEntries = [...branchEntries, compaction];
      latest = compaction;
    }

    const projected = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: `fallback 8`,
          tokensBefore: 8000,
          timestamp: 80,
        },
      ],
      branchEntries,
    ) as any[];

    const summaries = projected.filter((message) => message.role === "compactionSummary");
    expect(summaries.length).toBeLessThan(8);
    const stub = summaries[0].summary;
    expect(stub).toContain("Earlier Compactions");
    expect(stub).toContain("Collapsed");
    expect(stub).toContain("record000001");
    expect(stub).toContain("record000006");
    expect(stub).toContain("sourceMessages=2");
    expect(stub).not.toContain("SEGMENT_DELTA_1");
    expect(stub).not.toContain("SEGMENT_DELTA_6");
    const remaining = summaries
      .slice(1)
      .map((message) => message.summary)
      .join("\n");
    expect(remaining).toContain("SEGMENT_DELTA_7");
    expect(remaining).toContain("SEGMENT_DELTA_8");
    expect(remaining).not.toContain("SEGMENT_DELTA_6");
    expect(remaining).not.toContain("LATEST_OVERLAY");
    expect(projected.filter((m) => m.customType === "blackhole-compaction-overlay")).toHaveLength(
      1,
    );
    expect(latest.details.segment.summary).toContain("SEGMENT_DELTA_8");

    const projectedAgain = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: `fallback 8`,
          tokensBefore: 8000,
          timestamp: 80,
        },
      ],
      branchEntries,
    );
    expect(JSON.stringify(projectedAgain)).toBe(JSON.stringify(projected));

    const nextDetails = build(
      {
        branchEntries,
        freshSummary: "[Checkpoint Delta]\nSEGMENT_DELTA_9",
        overlaySummary: "[Session State]\nLATEST_OVERLAY",
        trailingSummary: "CURRENT_TAIL",
        currentCoverage: coverage("m9", "m10", "keep9"),
        checkpointThroughSequence: 9,
        checkpointRecordIds: ["record000009"],
      },
      { previousSummaryUsed: true },
    ) as any;
    const nextBranch = [...branchEntries, entry("c9", "fallback 9", nextDetails, 90)];
    const projectedNext = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: "fallback 9",
          tokensBefore: 9000,
          timestamp: 90,
        },
      ],
      nextBranch,
    ) as any[];
    const nextSummaries = projectedNext.filter((message) => message.role === "compactionSummary");
    expect(nextSummaries.slice(0, summaries.length).map((message) => message.summary)).toEqual(
      summaries.map((message) => message.summary),
    );
    expect(projectedNext[summaries.length].summary).toContain("SEGMENT_DELTA_9");
  });
});

describe("checkpoint delta rendering for append parts", () => {
  it("emits only checkpoint deltas in segments and renders canonical state plus appendix once in the overlay", async () => {
    const { renderAppendCompactionParts } = await import("../src/om/checkpoint/render.js");
    const { makeObserverCheckpoint } = await import("../src/om/checkpoint/store.js");
    const { OM_CHECKPOINT_RECORDED, normalizeCheckpointDelta } =
      await import("../src/om/checkpoint/types.js");
    const message = (id: string, text: string) => ({
      type: "message",
      id,
      timestamp: "2026-12-21T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    });
    const m1 = message("m1", "one");
    const m2 = message("m2", "two");
    const firstRecord = makeObserverCheckpoint({
      entries: [] as any[],
      coverage: { coversFromId: "m1", coversUpToId: "m2", sourceEntryIds: ["m1", "m2"] },
      state: {
        objective: "OBJECTIVE_ONE_TOKEN",
        currentState: "STATE_ONE_TOKEN",
        completed: [],
        inProgress: [],
        blocked: [],
        nextActions: ["NEXT_ONE_TOKEN"],
        constraints: ["CONSTRAINT_ONE_TOKEN"],
      },
      delta: normalizeCheckpointDelta({
        decisions: ["DECISION_ONE_RATIONALE"],
        rejectedApproaches: [],
        importantEvents: [],
        filesChanged: ["src/ignored-in-immutable-segment.ts"],
        verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
        openQuestions: ["QUESTION_ONE_TOKEN"],
      }),
    });
    const cp1 = {
      type: "custom",
      id: "cp1",
      customType: OM_CHECKPOINT_RECORDED,
      data: firstRecord,
    };
    const m3 = message("m3", "three");
    const m4 = message("m4", "four");
    const secondRecord = makeObserverCheckpoint({
      entries: [cp1] as any[],
      coverage: { coversFromId: "m3", coversUpToId: "m4", sourceEntryIds: ["m3", "m4"] },
      state: {
        objective: "OBJECTIVE_TWO_TOKEN",
        currentState: "STATE_TWO_TOKEN",
        completed: ["DONE_TWO_TOKEN"],
        inProgress: [],
        blocked: [],
        nextActions: ["NEXT_TWO_TOKEN"],
        constraints: ["CONSTRAINT_TWO_TOKEN"],
      },
      delta: normalizeCheckpointDelta({
        decisions: ["DECISION_TWO_RATIONALE"],
        rejectedApproaches: ["REJECTED_TWO_RATIONALE"],
        importantEvents: ["EVENT_TWO_TOKEN"],
        filesChanged: [],
        verification: {
          testsPassed: ["TEST_TWO_PASSED"],
          testsFailed: [],
          testsNotRun: [],
        },
        openQuestions: [],
      }),
    });
    const cp2 = {
      type: "custom",
      id: "cp2",
      customType: OM_CHECKPOINT_RECORDED,
      data: secondRecord,
    };
    const branch = [m1, m2, cp1, m3, m4, cp2] as any[];

    const first = renderAppendCompactionParts({
      entries: branch.slice(0, 3),
      throughCheckpointSequence: 0,
      maxSegmentTokens: 400,
      maxOverlayTokens: 500,
    })!;
    expect(first.segmentSummary).toContain("DECISION_ONE_RATIONALE");
    expect(first.segmentSummary).toContain("QUESTION_ONE_TOKEN");
    expect(first.segmentSummary).not.toContain("OBJECTIVE_ONE_TOKEN");
    expect(first.segmentSummary).not.toContain("STATE_ONE_TOKEN");
    expect(first.segmentSummary).not.toContain("[Deterministic State]");
    expect(first.segmentSummary).not.toContain("src/ignored-in-immutable-segment.ts");
    expect(first.overlaySummary).toContain("OBJECTIVE_ONE_TOKEN");
    expect(first.overlaySummary).toContain("STATE_ONE_TOKEN");
    expect(first.overlaySummary).toContain("[Deterministic State]");
    expect(first.throughCheckpointSequence).toBe(1);
    expect(first.checkpointRecordIds).toEqual([firstRecord.id]);

    const second = renderAppendCompactionParts({
      entries: branch,
      throughCheckpointSequence: first.throughCheckpointSequence,
      maxSegmentTokens: 400,
      maxOverlayTokens: 500,
    })!;
    expect(second.segmentSummary).toContain("DECISION_TWO_RATIONALE");
    expect(second.segmentSummary).toContain("REJECTED_TWO_RATIONALE");
    expect(second.segmentSummary).toContain("TEST_TWO_PASSED");
    expect(second.segmentSummary).not.toContain("DECISION_ONE_RATIONALE");
    expect(second.segmentSummary).not.toContain("QUESTION_ONE_TOKEN");
    expect(second.segmentSummary).not.toContain("OBJECTIVE_TWO_TOKEN");
    expect(second.overlaySummary).toContain("OBJECTIVE_TWO_TOKEN");
    expect(second.overlaySummary).toContain("NEXT_TWO_TOKEN");
    expect(second.overlaySummary).not.toContain("OBJECTIVE_ONE_TOKEN");
    expect(second.throughCheckpointSequence).toBe(2);
    expect(second.checkpointRecordIds).toEqual([secondRecord.id]);
  });

  it("bounds append segment and overlay independently with recall markers", async () => {
    const { renderAppendCompactionParts } = await import("../src/om/checkpoint/render.js");
    const { makeObserverCheckpoint } = await import("../src/om/checkpoint/store.js");
    const { OM_CHECKPOINT_RECORDED, normalizeCheckpointDelta } =
      await import("../src/om/checkpoint/types.js");
    const { estimateStringTokens } = await import("../src/om/tokens.js");
    const m1 = {
      type: "message",
      id: "m1",
      message: { role: "user", content: "task" },
    };
    const record = makeObserverCheckpoint({
      entries: [] as any[],
      coverage: { coversFromId: "m1", coversUpToId: "m1", sourceEntryIds: ["m1"] },
      state: {
        objective: "OBJECTIVE_" + "o".repeat(4_000),
        currentState: "STATE_" + "s".repeat(4_000),
        completed: [],
        inProgress: [],
        blocked: [],
        nextActions: ["NEXT"],
        constraints: [],
      },
      delta: normalizeCheckpointDelta({
        decisions: ["DECISION_" + "d".repeat(4_000)],
      }),
    });
    const branch = [
      m1,
      { type: "custom", id: "cp", customType: OM_CHECKPOINT_RECORDED, data: record },
    ] as any[];
    const parts = renderAppendCompactionParts({
      entries: branch,
      throughCheckpointSequence: 0,
      maxSegmentTokens: 80,
      maxOverlayTokens: 100,
    })!;
    expect(estimateStringTokens(parts.segmentSummary)).toBeLessThanOrEqual(80);
    expect(parts.segmentSummary).toContain("truncated");
    expect(parts.segmentSummary).toContain(record.id);
    expect(estimateStringTokens(parts.overlaySummary)).toBeLessThanOrEqual(100);
    expect(parts.overlaySummary).toContain("overlay truncated");
    expect(parts.overlaySummary).toContain(record.id);
  });
});

describe("append segment projection limits", () => {
  it("collapses by token budget in batches while retaining at least two current segments", async () => {
    const { planAppendSegmentProjection } = await import("../src/core/compaction-chain.js");
    const fake = (sequence: number) => ({
      entry: { id: `c${sequence}`, type: "compaction", timestamp: sequence * 10 },
      details: {} as any,
      segment: {
        sequence,
        summary: `SEGMENT_${sequence} ` + "x".repeat(400),
        coverage: {
          firstCoveredEntryId: `m${sequence}`,
          lastCoveredEntryId: `m${sequence + 1}`,
          firstKeptEntryId: `keep${sequence}`,
          sourceMessageCount: 2,
        },
        checkpointThroughSequence: sequence,
        checkpointRecordIds: [`record${sequence}`],
        tokensBefore: 100,
      },
    });
    const plan = planAppendSegmentProjection(
      Array.from({ length: 5 }, (_, index) => fake(index + 1)),
      {
        maxFullSegments: 10,
        minFullSegments: 2,
        batchSegments: 2,
        segmentBudgetTokens: 500,
        targetSegmentTokens: 320,
      },
    );
    expect(plan.collapsed.map((item) => item.segment.sequence)).toEqual([1, 2]);
    expect(plan.full.map((item) => item.segment.sequence)).toEqual([3, 4, 5]);
  });

  it("aggregates large collapsed sets into a bounded deterministic stub", async () => {
    const { projectAppendOnlyContext, APPEND_STUB_MAX_TOKENS } =
      await import("../src/core/compaction-chain.js");
    const { estimateStringTokens } = await import("../src/om/tokens.js");
    let branchEntries: any[] = [];
    for (let sequence = 1; sequence <= 16; sequence++) {
      const details = build(
        {
          branchEntries,
          freshSummary: `[Checkpoint Delta]\nSMALL_DELTA_${sequence}`,
          overlaySummary: "[Session State]\nONE_OVERLAY",
          trailingSummary: "ONE_TAIL",
          currentCoverage: coverage(`m${sequence}`, `m${sequence + 1}`, `keep${sequence}`),
          checkpointThroughSequence: sequence,
          checkpointRecordIds: [`record${String(sequence).padStart(12, "0")}`],
        },
        { previousSummaryUsed: branchEntries.length > 0 },
      ) as any;
      branchEntries = [
        ...branchEntries,
        entry(`c${sequence}`, `fallback ${sequence}`, details, sequence * 10),
      ];
    }
    const projected = projectAppendOnlyContext(
      [
        {
          role: "compactionSummary",
          summary: "fallback 16",
          tokensBefore: 16_000,
          timestamp: 160,
        },
      ],
      branchEntries,
    ) as any[];
    const summaries = projected.filter((message) => message.role === "compactionSummary");
    expect(summaries).toHaveLength(3);
    const stub = summaries[0].summary as string;
    expect(stub).toContain("Segments 1–5 aggregated");
    expect(stub).toContain("checkpoints through #5");
    expect(stub).toContain("record000000000001");
    expect(stub).toContain("Segment 14:");
    expect(estimateStringTokens(stub)).toBeLessThanOrEqual(APPEND_STUB_MAX_TOKENS);
  });
});
