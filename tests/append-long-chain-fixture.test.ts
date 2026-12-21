import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectActiveSegments, projectAppendOnlyContext } from "../src/core/compaction-chain.js";
import { isPiVccAppendDetails } from "../src/details.js";
import { OM_CHECKPOINT_RECORDED } from "../src/om/checkpoint/types.js";

const fixtureDir = join(process.cwd(), "tests/fixtures/append-long-chain");
const entries = readFileSync(join(fixtureDir, "session.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as any);
const analysis = JSON.parse(readFileSync(join(fixtureDir, "analysis.json"), "utf8")) as any;

const fallbackMessage = (compaction: any) => ({
  role: "compactionSummary",
  summary: compaction.summary,
  tokensBefore: compaction.tokensBefore,
  timestamp: Date.parse(compaction.timestamp),
});

const projectedFor = (index: number) =>
  projectAppendOnlyContext([fallbackMessage(entries[index])], entries.slice(0, index + 1)) as any[];

describe("long append-compaction fixture", () => {
  it("contains 8 compactions with 2–3 observer checkpoints plus an agent self_compact handoff each", () => {
    const compactions = entries.filter((entry) => entry.type === "compaction");
    expect(compactions).toHaveLength(8);
    const checkpoints = entries.filter(
      (entry) => entry.type === "custom" && entry.customType === OM_CHECKPOINT_RECORDED,
    );
    expect(checkpoints).toHaveLength(28);
    expect(checkpoints.filter((entry) => entry.data.source === "observer")).toHaveLength(20);
    expect(checkpoints.filter((entry) => entry.data.source === "agent")).toHaveLength(8);
    const observerCounts = [];
    const agentCounts = [];
    let currentObserver = 0;
    let currentAgent = 0;
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === OM_CHECKPOINT_RECORDED) {
        if (entry.data.source === "agent") currentAgent++;
        else currentObserver++;
      }
      if (entry.type === "compaction") {
        observerCounts.push(currentObserver);
        agentCounts.push(currentAgent);
        currentObserver = 0;
        currentAgent = 0;
      }
    }
    expect(observerCounts).toEqual([3, 2, 3, 2, 3, 2, 3, 2]);
    expect(agentCounts).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);

    expect(analysis.totals).toMatchObject({
      checkpoints: 28,
      observerCheckpoints: 20,
      agentCheckpoints: 8,
      compactions: 8,
      collapseEvents: 2,
      manualRebaseEvents: 1,
    });
    const metrics = analysis.compactions;
    expect(metrics.map((metric: any) => metric.manualRebase)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(metrics.map((metric: any) => metric.collapsedStubPresent)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
    for (const metric of metrics) {
      expect(metric.observerCheckpointsInCycle).toBeGreaterThanOrEqual(2);
      expect(metric.observerCheckpointsInCycle).toBeLessThanOrEqual(3);
      expect(metric.agentCheckpointsInCycle).toBe(1);
      expect(metric.checkpointsInCycle).toBe(metric.observerCheckpointsInCycle + 1);
      expect(metric.agentCheckpointRecordId).toBeTruthy();
      expect(metric.segmentHasFallbackSummary).toBe(false);
      expect(metric.projectionHasFallbackSummary).toBe(false);
      expect(metric.overlayMessageCount).toBe(1);
      expect(metric.trailingMessageCount).toBe(1);
      expect(metric.overlayObjectiveOccurrences).toBe(1);
      expect(metric.projectionHasSessionState).toBe(true);
      expect(metric.projectionHasDeterministicState).toBe(true);
      expect(metric.segmentHasSessionState).toBe(false);
      expect(metric.segmentHasDeterministicState).toBe(false);
    }
  });

  it("replays delta-only segments, collapses old ones to stubs, and resets projection on rebase", () => {
    const compactionIndexes = entries
      .map((entry, index) => (entry.type === "compaction" ? index : -1))
      .filter((index) => index >= 0);
    const projections = compactionIndexes.map((index) => projectedFor(index));

    const summaryCounts = projections.map(
      (messages) => messages.filter((message) => message.role === "compactionSummary").length,
    );
    expect(summaryCounts).toEqual([1, 2, 3, 1, 2, 3, 3, 4]);

    for (const messages of projections) {
      const summaries = messages
        .filter((message) => message.role === "compactionSummary")
        .map((message) => message.summary as string);
      expect(summaries.some((summary) => summary.includes("[Session State]"))).toBe(false);
      expect(summaries.some((summary) => summary.includes("[Deterministic State]"))).toBe(false);
      expect(summaries.some((summary) => summary.includes("[Files —"))).toBe(false);
      const overlays = messages.filter(
        (message) => message.customType === "blackhole-compaction-overlay",
      );
      const tails = messages.filter(
        (message) => message.customType === "blackhole-compaction-tail",
      );
      expect(overlays).toHaveLength(1);
      expect(tails).toHaveLength(1);
      expect((overlays[0]!.content as string).split("[Session State]").length - 1).toBe(1);
      expect((overlays[0]!.content as string).split("[Deterministic State]").length - 1).toBe(1);
      expect((overlays[0]!.content as string).split("[Files —").length - 1).toBe(1);
      const overlayText = overlays[0]!.content as string;
      expect(overlayText).not.toContain(`- ${analysis.options.workspace}\n`);
      expect((overlayText.match(/\[pinned\]/g) ?? []).length).toBeLessThanOrEqual(4);
      expect(overlayText).not.toMatch(/(?:^|\n)\[Fallback Summary\]\n/);
    }

    // Manual rebase at compaction 4 drops the earlier active chain from the
    // provider projection while keeping the fresh segment + overlay.
    const rebased = projections[3]!;
    expect(rebased.filter((message) => message.role === "compactionSummary")).toHaveLength(1);
    expect(rebased[0].summary).toContain("[Blackhole Append Segment 1]");
    expect(rebased[0].summary).toContain("### Checkpoint 12");
    expect(rebased[0].summary).toContain("### Checkpoint 13");
    expect(rebased[0].summary).toContain("### Checkpoint 14");
    expect(rebased[0].summary).not.toContain("### Checkpoint 1 (");
    expect(rebased[0].summary).not.toContain("[Earlier Compactions — Collapsed]");

    // Collapse starts at compaction 7: two older segments become one stub and
    // the newest two stay full; compaction 8 appends one more full segment
    // without rewriting the retained prefix.
    const c7Summaries = projections[6]!
      .filter((message) => message.role === "compactionSummary")
      .map((message) => message.summary as string);
    expect(c7Summaries[0]).toContain("[Earlier Compactions — Collapsed]");
    expect(c7Summaries[0]).toContain("records:");
    expect(c7Summaries[0]).not.toContain("[Checkpoint Delta]");
    expect(
      c7Summaries.slice(1).every((summary) => summary.includes("[Blackhole Append Segment")),
    ).toBe(true);
    const c8Summaries = projections[7]!
      .filter((message) => message.role === "compactionSummary")
      .map((message) => message.summary as string);
    expect(c8Summaries.slice(0, c7Summaries.length)).toEqual(c7Summaries);
    expect(c8Summaries[c7Summaries.length]).toContain("[Blackhole Append Segment 5]");
  });

  it("persists valid append details with one bottom overlay and checkpoint horizons", () => {
    const compactions = entries.filter((entry) => entry.type === "compaction");
    for (const compaction of compactions) {
      expect(isPiVccAppendDetails(compaction.details)).toBe(true);
      expect(compaction.details.overlaySummary).toContain("[Session State]");
      expect(compaction.details.overlaySummary).toContain("[Deterministic State]");
      expect(compaction.summary).toContain("[Checkpoint History]");
    }
    const c1 = compactions[0].details;
    const c3 = compactions[2].details;
    const c4 = compactions[3].details;
    const c8 = compactions[7].details;
    expect(c1.chainStart).toBe(true);
    expect(c1.segment.sequence).toBe(1);
    expect(c3.segment.sequence).toBe(3);
    expect(c3.segment.checkpointThroughSequence).toBe(11);
    expect(c4.chainStart).toBe(true);
    expect(c4.segment.sequence).toBe(1);
    expect(c8.segment.sequence).toBe(5);
    expect(c8.segment.checkpointThroughSequence).toBe(28);
    expect(c8.segment.checkpointRecordIds).toHaveLength(3);
    const chain = collectActiveSegments(entries);
    expect(chain.ok).toBe(true);
    if (chain.ok) expect(chain.segments).toHaveLength(5);
  });
});
