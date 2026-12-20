import { describe, expect, it } from "vitest";
import {
  buildAgentCheckpoint,
  buildCoverageRange,
  canonicalCheckpointState,
  collectCheckpoints,
  latestCheckpoint,
  makeObserverCheckpoint,
  nextCheckpointDue,
  uncoveredSourceEntries,
  CHECKPOINT_FRACTIONS,
  resolveCheckpointFractions,
} from "../src/om/checkpoint/store.js";
import {
  OM_CHECKPOINT_RECORDED,
  CHECKPOINT_STRING_LIMITS,
  applyStatePatch,
  isCheckpointRecord,
  normalizeCheckpointDelta,
  normalizeCheckpointState,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, text = `message ${id}`): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function compactionEntry(id: string, firstKeptEntryId?: string): Entry {
  return {
    type: "compaction",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    summary: "compacted",
    firstKeptEntryId,
  };
}

function checkpointEntry(record: CheckpointRecord): Entry {
  return {
    type: "custom",
    id: `entry-${record.id}`,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  };
}

function observerRecord(entries: Entry[], coversUpToId: string, seq: number): CheckpointRecord {
  return makeObserverCheckpoint({
    entries,
    coverage: {
      coversFromId: entries[0]?.id ?? "entry-a",
      coversUpToId,
      sourceEntryIds: entries.map((entry) => entry.id),
    },
    state: {
      objective: `objective ${seq}`,
      currentState: `state ${seq}`,
      completed: [`done ${seq}`],
      inProgress: [],
      blocked: [],
      nextActions: [`next ${seq}`],
      constraints: ["keep tests green"],
    },
    delta: normalizeCheckpointDelta({
      decisions: [`decision ${seq}`],
      rejectedApproaches: [],
      importantEvents: [],
      filesChanged: [`src/file-${seq}.ts`],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    }),
    model: "test/observer",
  });
}

describe("checkpoint store", () => {
  it("collects only valid checkpoint custom entries in branch order", () => {
    const a = messageEntry("a");
    const record = observerRecord([a], "a", 1);
    const entries: Entry[] = [
      a,
      checkpointEntry(record),
      { type: "custom", id: "bad", customType: OM_CHECKPOINT_RECORDED, data: { version: 2 } },
    ];
    const collected = collectCheckpoints(entries);
    expect(collected).toHaveLength(1);
    expect(collected[0]!.record.id).toBe(record.id);
    expect(latestCheckpoint(entries)?.record.id).toBe(record.id);
  });

  it("keeps the latest checkpoint state as canonical", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const first = observerRecord([a], "a", 1);
    const second = observerRecord([a, b], "b", 2);
    const entries: Entry[] = [a, checkpointEntry(first), b, checkpointEntry(second)];
    expect(canonicalCheckpointState(entries).objective).toBe("objective 2");
    expect(canonicalCheckpointState(entries).completed).toEqual(["done 2"]);
  });

  it("computes uncovered source entries only after the latest checkpoint in the cycle", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const c = messageEntry("c");
    const customMessage: Entry = {
      type: "custom_message",
      id: "injected",
      content: "ignore me",
      customType: "extension",
    };
    const record = observerRecord([a], "a", 1);
    const entries: Entry[] = [a, b, c, customMessage, checkpointEntry(record)];
    expect(uncoveredSourceEntries(entries).map((entry) => entry.id)).toEqual(["b", "c"]);
  });

  it("resets the coverage window after a compaction entry", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const record = observerRecord([a], "a", 1);
    const entries: Entry[] = [a, checkpointEntry(record), compactionEntry("comp-1", "b"), b];
    expect(uncoveredSourceEntries(entries).map((entry) => entry.id)).toEqual(["b"]);
  });

  it("advances through CHECKPOINT_FRACTIONS only while due", () => {
    const a = messageEntry("a");
    const entries: Entry[] = [a];
    const config = {
      compactAfterTokens: 100_000,
      compactAfterPreset: "default",
    };
    const model = { provider: "test", id: "m", contextWindow: 100_000 };
    expect(CHECKPOINT_FRACTIONS[0]).toBe(0.35);
    expect(CHECKPOINT_FRACTIONS[1]).toBe(0.55);
    expect(nextCheckpointDue(entries, config, model).due).toBe(false);
    // Build a synthetic branch whose raw text is large enough to cross 30k.
    const bigText = "x".repeat(120_000);
    const big = [messageEntry("big", bigText)];
    expect(nextCheckpointDue(big, config, model).due).toBe(true);
    const due = nextCheckpointDue(big, config, model);
    expect(due.fraction).toBe(0.35);
  });

  it("honors configured checkpoint fractions and normalizes invalid values", () => {
    expect(resolveCheckpointFractions()).toEqual([0.35, 0.55]);
    expect(resolveCheckpointFractions({ checkpointFractions: [0.7, 0.4, 0.4] })).toEqual([
      0.4, 0.7,
    ]);
    expect(resolveCheckpointFractions({ checkpointFractions: [0, -1, 2] })).toEqual([0.35, 0.55]);
    const entries = [messageEntry("a", "x".repeat(4000))];
    const config = {
      compactAfterTokens: 1000,
      compactAfterPreset: "default",
      checkpointFractions: [0.7],
    };
    const model = { provider: "test", id: "m", contextWindow: 100_000 };
    const due = nextCheckpointDue(entries, config, model);
    expect(due).toMatchObject({ due: true, fraction: 0.7, reason: "fraction" });
  });

  it("derives checkpoint fractions from the capped effective threshold, not the raw window", () => {
    const config = {
      compactAfterTokens: 472_000,
      compactAfterRatio: 1,
      compactAfterPreset: "default",
      checkpointFractions: [0.35, 0.55],
    };
    const model = { provider: "test", id: "m", contextWindow: 1_000_000 };
    const first = nextCheckpointDue([messageEntry("big", "x".repeat(680_000))], config, model);
    expect(first.threshold).toBe(472_000);
    expect(first.tokens).toBeLessThan(350_000);
    expect(first).toMatchObject({ due: true, fraction: 0.35, reason: "fraction" });

    const a = messageEntry("a", "small");
    const firstCheckpoint = observerRecord([a], "a", 1);
    const b = messageEntry("b", "x".repeat(1_080_000));
    const second = nextCheckpointDue([a, checkpointEntry(firstCheckpoint), b], config, model);
    expect(second.threshold).toBe(472_000);
    expect(second.tokens).toBeGreaterThanOrEqual(259_600);
    expect(second.tokens).toBeLessThan(550_000);
    expect(second).toMatchObject({ due: true, fraction: 0.55, reason: "fraction" });
  });

  it("triggers on observer chunk spacing before the percentage threshold", () => {
    const entries = [messageEntry("a", "x".repeat(4000))];
    const config = { compactAfterTokens: 100_000, compactAfterPreset: "default" };
    const model = { provider: "test", id: "m", contextWindow: 1_000_000 };
    const due = nextCheckpointDue(entries, config, model, { observerSpacingTokens: 1000 });
    expect(due.tokens).toBeLessThan(Math.floor(due.threshold * 0.35));
    expect(due.uncoveredTokens).toBeGreaterThanOrEqual(1000);
    expect(due).toMatchObject({
      due: true,
      reason: "observer_budget",
      fraction: 0.35,
      observerSpacingTokens: 1000,
    });
  });

  it("does not trigger on spacing when uncovered content is below the chunk budget", () => {
    const entries = [messageEntry("a", "small")];
    const config = { compactAfterTokens: 100_000, compactAfterPreset: "default" };
    const model = { provider: "test", id: "m", contextWindow: 1_000_000 };
    const due = nextCheckpointDue(entries, config, model, { observerSpacingTokens: 1000 });
    expect(due.due).toBe(false);
    expect(due.reason).toBeUndefined();
  });

  it("continues observer-budget checkpoints after the fraction slots are exhausted", () => {
    const a = messageEntry("a", "small");
    const first = observerRecord([a], "a", 1);
    const b = messageEntry("b", "small");
    const second = observerRecord([a, b], "b", 2);
    const c = messageEntry("c", "x".repeat(4000));
    const entries: Entry[] = [a, checkpointEntry(first), b, checkpointEntry(second), c];
    const config = { compactAfterTokens: 1_000_000, compactAfterPreset: "default" };
    const model = { provider: "test", id: "m", contextWindow: 100_000 };
    const due = nextCheckpointDue(entries, config, model, { observerSpacingTokens: 1000 });
    expect(due).toMatchObject({ due: true, reason: "observer_budget", fraction: 1 });
  });

  it("builds a head-anchored coverage range from delivered entries", () => {
    const entries = [messageEntry("a"), messageEntry("b"), messageEntry("c")];
    const full = buildCoverageRange(entries, ["a", "b", "c"], { fullChunk: true });
    expect(full).toMatchObject({
      coversFromId: "a",
      coversUpToId: "c",
      sourceEntryIds: ["a", "b", "c"],
    });
    const partial = buildCoverageRange(entries, ["a", "b", "c"], {
      fullChunk: false,
      citedIds: ["a", "c"],
    });
    expect(partial?.coversUpToId).toBe("a");
    expect(partial?.sourceEntryIds).toEqual(["a"]);
  });

  it("fails closed for an incomplete chunk without a cited head prefix", () => {
    const entries = [messageEntry("a"), messageEntry("b"), messageEntry("c")];
    expect(
      buildCoverageRange(entries, ["a", "b", "c"], {
        fullChunk: false,
        citedIds: ["b"],
      }),
    ).toBeUndefined();
    expect(
      buildCoverageRange(entries, ["a", "b"], {
        fullChunk: false,
        citedIds: [],
      }),
    ).toBeUndefined();
  });

  it("merges agent state patches without erasing completed work or constraints", () => {
    const base = normalizeCheckpointState({
      objective: "old",
      currentState: "old state",
      completed: ["task 1"],
      inProgress: ["task 2"],
      blocked: [],
      nextActions: ["finish task 2"],
      constraints: ["no network"],
    });
    const merged = applyStatePatch(base, {
      objective: "new goal",
      completed: ["task 3", "task 1"],
      nextActions: ["ship"],
      constraints: ["deterministic only"],
    });
    expect(merged.objective).toBe("new goal");
    expect(merged.currentState).toBe("old state");
    expect(merged.completed).toEqual(["task 1", "task 3"]);
    expect(merged.nextActions).toEqual(["ship"]);
    expect(merged.constraints).toEqual(["no network", "deterministic only"]);
  });

  it("explicitly supersedes constraints without silently dropping carried ones", () => {
    const base = normalizeCheckpointState({
      objective: "goal",
      currentState: "state",
      completed: [],
      inProgress: [],
      blocked: [],
      nextActions: [],
      constraints: ["no network", "use pnpm"],
    });
    const revoked = applyStatePatch(base, {
      constraints: ["use pnpm"],
      supersededConstraints: ["no network"],
    });
    expect(revoked.constraints).toEqual(["use pnpm"]);
    const replaced = applyStatePatch(revoked, {
      constraints: ["deterministic only"],
      supersededConstraints: ["use pnpm"],
    });
    expect(replaced.constraints).toEqual(["deterministic only"]);
    // Superseding an unknown constraint is harmless.
    expect(applyStatePatch(replaced, { supersededConstraints: ["missing"] }).constraints).toEqual([
      "deterministic only",
    ]);
  });

  it("removes a superseded constraint even if incoming constraints repeat it", () => {
    const base = normalizeCheckpointState({
      objective: "goal",
      currentState: "state",
      completed: [],
      inProgress: [],
      blocked: [],
      nextActions: [],
      constraints: ["no network", "use pnpm"],
    });
    expect(
      applyStatePatch(base, {
        constraints: ["no network", "use pnpm"],
        supersededConstraints: ["no network"],
      }).constraints,
    ).toEqual(["use pnpm"]);
  });

  it("bounds canonical lists deterministically while keeping the newest entries", () => {
    const base = normalizeCheckpointState({
      objective: "goal",
      currentState: "state",
      completed: [],
      inProgress: [],
      blocked: [],
      nextActions: [],
      constraints: [],
    });
    const manyCompleted = Array.from({ length: 50 }, (_, i) => `done-${i}`);
    const manyConstraints = Array.from({ length: 50 }, (_, i) => `constraint-${i}`);
    const merged = applyStatePatch(base, {
      completed: manyCompleted,
      constraints: manyConstraints,
      nextActions: Array.from({ length: 40 }, (_, i) => `next-${i}`),
    });
    expect(merged.completed.length).toBeLessThanOrEqual(20);
    expect(merged.completed.at(-1)).toBe("done-49");
    expect(merged.constraints.length).toBeLessThanOrEqual(24);
    expect(merged.constraints.at(-1)).toBe("constraint-49");
    expect(merged.nextActions.length).toBeLessThanOrEqual(12);
    expect(merged.nextActions[0]).toBe("next-0");
  });

  it("caps checkpoint scalar, list-item, and narrative strings deterministically", () => {
    const a = messageEntry("a");
    const oversized = (tag: string, chars: number) => `${tag} ${"q".repeat(chars)}`;
    const record = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: {
        objective: oversized("OBJ", 5_000),
        currentState: oversized("STATE", 5_000),
        completed: [oversized("DONE", 1_500)],
        inProgress: [oversized("PROG", 1_500)],
        blocked: [oversized("BLOCK", 1_500)],
        nextActions: [oversized("NEXT", 1_500)],
        constraints: [oversized("CONSTRAINT", 1_500)],
      },
      delta: normalizeCheckpointDelta({
        decisions: [oversized("DECISION", 1_500)],
        rejectedApproaches: [oversized("REJECT", 1_500)],
        importantEvents: [oversized("EVENT", 1_500)],
        filesChanged: [oversized("FILE", 1_500)],
        verification: {
          testsPassed: [oversized("PASS", 1_500)],
          testsFailed: [oversized("FAIL", 1_500)],
          testsNotRun: [oversized("SKIP", 1_500)],
        },
        openQuestions: [oversized("QUESTION", 1_500)],
      }),
    });
    expect(record.state.objective.length).toBeLessThanOrEqual(CHECKPOINT_STRING_LIMITS.objective);
    expect(record.state.currentState.length).toBeLessThanOrEqual(
      CHECKPOINT_STRING_LIMITS.currentState,
    );
    expect(record.state.objective).toContain("[truncated]");
    for (const value of [
      ...record.state.completed,
      ...record.state.inProgress,
      ...record.state.blocked,
      ...record.state.nextActions,
      ...record.state.constraints,
      ...record.delta.decisions,
      ...record.delta.rejectedApproaches,
      ...record.delta.importantEvents,
      ...record.delta.filesChanged,
      ...record.delta.verification.testsPassed,
      ...record.delta.verification.testsFailed,
      ...record.delta.verification.testsNotRun,
      ...record.delta.openQuestions,
    ]) {
      expect(value.length).toBeLessThanOrEqual(CHECKPOINT_STRING_LIMITS.item);
    }
    const b = messageEntry("b");
    const agent = buildAgentCheckpoint([a, checkpointEntry(record), b], {
      id: "sc-oversized",
      sessionId: "s",
      createdAt: Date.now(),
      summary: oversized("NARRATIVE", 8_000),
      state: { objective: oversized("AGENT_OBJ", 5_000) },
      delta: { decisions: [oversized("AGENT_DECISION", 1_500)] },
    });
    expect(agent?.narrative?.length).toBeLessThanOrEqual(CHECKPOINT_STRING_LIMITS.narrative);
    expect(agent?.narrative).toContain("[truncated]");
    expect(agent?.state.objective.length).toBeLessThanOrEqual(CHECKPOINT_STRING_LIMITS.objective);
    expect(agent?.delta.decisions[0]?.length).toBeLessThanOrEqual(CHECKPOINT_STRING_LIMITS.item);
  });

  it("bounds agent delta lists and narrative events deterministically", () => {
    const a = messageEntry("a");
    const entries: Entry[] = [a];
    const range = (prefix: string, count: number): string[] =>
      Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
    const record = buildAgentCheckpoint(entries, {
      id: "sc-big",
      sessionId: "s",
      createdAt: Date.now(),
      summary: "handoff narrative",
      delta: {
        decisions: range("decision", 30),
        rejectedApproaches: range("rejected", 30),
        importantEvents: range("event", 30),
        filesChanged: range("file", 40),
        openQuestions: range("question", 30),
        verification: {
          testsPassed: range("passed", 30),
          testsFailed: range("failed", 30),
          testsNotRun: range("not-run", 30),
        },
      },
    });
    expect(record?.delta.decisions).toHaveLength(12);
    expect(record?.delta.rejectedApproaches).toHaveLength(8);
    expect(record?.delta.importantEvents).toHaveLength(12);
    expect(record?.delta.importantEvents.at(-1)).toBe("handoff narrative");
    expect(record?.delta.filesChanged).toHaveLength(24);
    expect(record?.delta.openQuestions).toHaveLength(8);
    expect(record?.delta.verification.testsPassed).toHaveLength(8);
    expect(record?.delta.verification.testsFailed).toHaveLength(8);
    expect(record?.delta.verification.testsNotRun).toHaveLength(8);
  });

  it("builds a persisted agent checkpoint from pending self_compact", () => {
    const a = messageEntry("a");
    const prior = observerRecord([a], "a", 1);
    const b = messageEntry("b");
    const entries: Entry[] = [a, checkpointEntry(prior), b];
    const record = buildAgentCheckpoint(entries, {
      id: "sc-1",
      sessionId: "s",
      createdAt: Date.now(),
      summary: "finished the parser work",
      state: { currentState: "parser tests passing", completed: ["parser fix"] },
      delta: { decisions: ["keep oracle deterministic"] },
    });
    expect(record).toBeDefined();
    expect(record?.source).toBe("agent");
    expect(record?.coversFromId).toBe("b");
    expect(record?.coversUpToId).toBe("b");
    expect(record?.state.currentState).toBe("parser tests passing");
    expect(record?.state.completed).toEqual(["done 1", "parser fix"]);
    expect(record?.delta.decisions).toEqual(["keep oracle deterministic"]);
    expect(record?.delta.importantEvents).toContain("finished the parser work");
    expect(isCheckpointRecord(record)).toBe(true);
  });

  it("rejects malformed checkpoint records fail-closed", () => {
    const valid = observerRecord([messageEntry("a")], "a", 1);
    expect(isCheckpointRecord(valid)).toBe(true);
    expect(isCheckpointRecord({ ...valid, version: 2 })).toBe(false);
    expect(isCheckpointRecord({ ...valid, source: "other" })).toBe(false);
    expect(isCheckpointRecord({ ...valid, coversUpToId: "" })).toBe(false);
    expect(isCheckpointRecord({ ...valid, state: { ...valid.state, completed: "nope" } })).toBe(
      false,
    );
    expect(isCheckpointRecord({ ...valid, delta: { ...valid.delta, decisions: [1] } })).toBe(false);
    expect(isCheckpointRecord(null)).toBe(false);
  });
});
