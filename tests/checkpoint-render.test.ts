import { describe, expect, it } from "vitest";
import { buildAppendOnlyDetails } from "../src/core/compaction-chain.js";
import { buildGlobalIndexById } from "../src/core/global-indices.js";
import {
  MAX_COLLAPSED_SKELETONS,
  MAX_TIMELINE_CHECKPOINTS,
  renderAppendCompactionParts,
  renderCheckpointCompactionSummary,
  renderCompactionIndicator,
  renderCanonicalState,
  renderObserverPreamble,
} from "../src/om/checkpoint/render.js";
import { estimateStringTokens } from "../src/om/tokens.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  OM_CHECKPOINT_RECORDED,
  normalizeCheckpointDelta,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, text = `text ${id}`): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function checkpointEntry(record: CheckpointRecord): Entry {
  return {
    type: "custom",
    id: `cp-${record.sequence}`,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  };
}

let renderToolCallCounter = 0;
function toolPair(name: string, path: string): Entry[] {
  const callId = `render-call-${++renderToolCallCounter}`;
  return [
    {
      type: "message",
      id: `${callId}-call`,
      timestamp: "2026-12-19T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name, arguments: { path } }],
      },
    } as Entry,
    {
      type: "message",
      id: `${callId}-result`,
      timestamp: "2026-12-19T10:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: name,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1,
      },
    } as Entry,
  ];
}

function makeRecord(entries: Entry[], seq: number, coversUpTo: string): CheckpointRecord {
  return makeObserverCheckpoint({
    entries,
    coverage: {
      coversFromId: entries[0]!.id,
      coversUpToId: coversUpTo,
      sourceEntryIds: entries.slice(0, seq).map((entry) => entry.id),
    },
    state: {
      objective: `ship feature ${seq}`,
      currentState: `step ${seq} complete`,
      completed: [`completed step ${seq}`],
      inProgress: [],
      blocked: seq === 1 ? ["waiting on review"] : [],
      nextActions: [`continue step ${seq + 1}`],
      constraints: ["preserve recall parsing"],
    },
    delta: normalizeCheckpointDelta({
      decisions: [`decision ${seq} with rationale`],
      rejectedApproaches: [`rejected approach ${seq}`],
      importantEvents: [],
      filesChanged: [`src/module-${seq}.ts`],
      verification: {
        testsPassed: [`test suite ${seq} passed`],
        testsFailed: [],
        testsNotRun: [],
      },
      openQuestions: seq === 1 ? ["should we keep legacy format?"] : [],
    }),
  });
}

const VCC = `[Session Goal]
- summarize

[Files And Changes]
- Modified (1):
  src/module-1.ts,

[Commits]
- abc1234 feat: deterministic section

---

The conversation before this point has been compacted.`;

function makeAppendFixture(): { branch: Entry[]; records: CheckpointRecord[] } {
  const branch: Entry[] = [];
  const records: CheckpointRecord[] = [];
  for (let i = 1; i <= 4; i++) {
    const msg = messageEntry(`m${i}`, `payload ${i}`);
    branch.push(msg);
    const record = makeRecord(branch, i, msg.id);
    records.push(record);
    branch.push(checkpointEntry(record));
    if (i <= 3) {
      const details = buildAppendOnlyDetails({
        branchEntries: branch as any[],
        manualRebase: false,
        freshSummary: `[Checkpoint Delta]\n### Checkpoint ${i}\n- Decisions:\n  - decision ${i}`,
        overlaySummary: "[Session State]\nSIM",
        trailingSummary: "TAIL",
        currentCoverage: {
          firstCoveredEntryId: msg.id,
          lastCoveredEntryId: msg.id,
          firstKeptEntryId: "tail",
          sourceMessageCount: 1,
        },
        checkpointThroughSequence: i,
        checkpointRecordIds: [record.id],
        tokensBefore: 100,
        sections: ["Checkpoint Delta"],
        previousSummaryUsed: i > 1,
      }).details;
      branch.push({
        type: "compaction",
        id: `c${i}`,
        timestamp: "2026-12-19T10:00:00.000Z",
        summary: `fallback ${i}`,
        tokensBefore: 100,
        firstKeptEntryId: "tail",
        details,
      } as Entry);
    }
  }
  return { branch, records };
}

describe("checkpoint summary rendering", () => {
  it("returns undefined when no checkpoint records exist so VCC fallback is used", () => {
    expect(
      renderCheckpointCompactionSummary({ entries: [messageEntry("a")], vccSummary: VCC }),
    ).toBeUndefined();
  });

  it("renders canonical latest state, bounded history, and deterministic sections", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const first = makeRecord([a], 1, "a");
    const entriesBeforeSecond: Entry[] = [a, checkpointEntry(first), b];
    const second = makeRecord(entriesBeforeSecond, 2, "b");
    const entries: Entry[] = [...entriesBeforeSecond, checkpointEntry(second)];
    const text = renderCheckpointCompactionSummary({
      entries,
      vccSummary: VCC,
      cwd: "/tmp/demo",
      gitSnapshot: "Branch: dev\nHEAD: abc1234\nWorking tree: clean",
    })!;
    expect(text).toContain("Compaction: #1 in session (first)");
    expect(text).not.toContain("[Checkpoint Timeline]");
    expect(text).toContain("[Session State]");
    expect(text).toContain("Objective: ship feature 2");
    expect(text).toContain("Current state: step 2 complete");
    expect(text).toContain("Handoff: Continue from Next actions");
    expect(text).toContain("use recall with the checkpoint record id");
    expect(text).toContain("Constraints:\n- preserve recall parsing");
    // latest state is canonical; older blocked state is not promoted
    expect(text).not.toContain("waiting on review");
    expect(text).toContain("[Checkpoint History]");
    expect(text).toContain("supersede conflicting older deltas");
    expect(text).toContain("Checkpoint 1 (observer)");
    expect(text).toContain("Checkpoint 2 (observer)");
    const history = text.slice(
      text.indexOf("[Checkpoint History]"),
      text.indexOf("[Deterministic State]"),
    );
    expect(history).not.toContain(`[record ${first.id}]`);
    expect(history).not.toContain(`[record ${second.id}]`);
    expect(text).toContain("Decisions");
    expect(text).toContain("decision 1 with rationale");
    // File pointers are owned by the deterministic appendix, not repeated in
    // historical checkpoint deltas.
    expect(text).not.toContain("Files changed:");
    expect(text).toContain("[Deterministic State]");
    expect(text).toContain("Working directory: /tmp/demo");
    expect(text).toContain("Branch: dev");
    expect(text).toContain("[Files And Changes]");
    expect(text).toContain("src/module-1.ts");
    expect(text).toContain("[Commits]");
    expect(text).toContain("abc1234");
    // recall note from VCC must not leak into the deterministic sections
    expect(text).not.toContain("The conversation before this point has been compacted");
  });

  it("renders the session compaction ordinal from prior compaction entries", () => {
    const a = messageEntry("a");
    const cp = makeRecord([a], 1, "a");
    const priorCompaction: Entry = {
      type: "compaction",
      id: "comp-old",
      timestamp: "2026-12-19T09:00:00.000Z",
      summary: "old",
      firstKeptEntryId: "a",
    };
    const entries: Entry[] = [priorCompaction, a, checkpointEntry(cp)];
    const text = renderCheckpointCompactionSummary({ entries })!;
    expect(text).toContain("Compaction: #2 in session (1 prior)");
    expect(renderCompactionIndicator(entries, 7)).toBe("Compaction: #7 in session (1 prior)");
  });

  it("renders forward-looking state fields before completed milestones", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const first = makeRecord([a], 1, "a");
    const entriesBeforeSecond: Entry[] = [a, checkpointEntry(first), b];
    const second = makeRecord(entriesBeforeSecond, 2, "b");
    const text = renderCheckpointCompactionSummary({
      entries: [...entriesBeforeSecond, checkpointEntry(second)],
    })!;
    expect(text.indexOf("Next actions:")).toBeLessThan(text.indexOf("Completed:"));
    expect(text.indexOf("Blocked:")).toBeLessThan(text.indexOf("Completed:"));
    expect(text.indexOf("Constraints:")).toBeLessThan(text.indexOf("Completed:"));
  });

  it("collapses older history deterministically to recall pointers under the token budget", () => {
    const records: CheckpointRecord[] = [];
    const branch: Entry[] = [];
    let lastId = "";
    for (let i = 1; i <= 8; i++) {
      const msg = messageEntry(`m${i}`, `payload ${i}`);
      branch.push(msg);
      lastId = `m${i}`;
      records.push(makeRecord([...branch], i, lastId));
      branch.push(checkpointEntry(records[records.length - 1]!));
    }
    const text = renderCheckpointCompactionSummary({
      entries: branch,
      historyBudgetTokens: 300,
    })!;
    expect(text).toContain("[Checkpoint History — collapsed]");
    expect(text).toContain("use `recall`");
    expect(text).toContain(records[0]!.id);
    expect(text).toContain("Checkpoint 8 (observer)");
    // old checkpoints are represented by collapsed skeletons, not full blocks
    expect(text).not.toContain("### Checkpoint 1 (observer)");
  });

  it("puts only non-expanded checkpoints in the top timeline", () => {
    const records: CheckpointRecord[] = [];
    const branch: Entry[] = [];
    for (let i = 1; i <= 12; i++) {
      const msg = messageEntry(`m${i}`, `payload ${i}`);
      branch.push(msg);
      records.push(makeRecord([...branch], i, msg.id));
      branch.push(checkpointEntry(records[records.length - 1]!));
    }
    const text = renderCheckpointCompactionSummary({ entries: branch, historyBudgetTokens: 300 })!;
    const timeline = text.slice(
      text.indexOf("[Checkpoint Timeline]"),
      text.indexOf("[Session State]"),
    );
    expect(timeline).toContain("Checkpoints #1–#3");
    expect(timeline).toContain(records[0]!.id);
    expect(timeline).toContain(records[2]!.id);
    expect(timeline).toContain("#11 observer");
    expect(timeline).toContain(`[record ${records[10]!.id}]`);
    // The newest expanded block is not duplicated in the timeline.
    expect(timeline).not.toContain(records[11]!.id);
    expect(timeline).not.toContain("#12 observer");
    const lines = timeline.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(9);
    expect(lines.length).toBeLessThanOrEqual(MAX_TIMELINE_CHECKPOINTS + 1);
  });

  it("omits the checkpoint timeline in the append overlay when all checkpoints are expanded", () => {
    const a = messageEntry("a");
    const first = makeRecord([a], 1, "a");
    const branch: Entry[] = [a, checkpointEntry(first)];
    const parts = renderAppendCompactionParts({ entries: branch, throughCheckpointSequence: 0 })!;
    expect(parts.overlaySummary).not.toContain("[Checkpoint Timeline]");
  });

  it("shows only collapsed earlier checkpoints in the append overlay timeline", () => {
    const { branch, records } = makeAppendFixture();
    const parts = renderAppendCompactionParts({
      entries: branch,
      throughCheckpointSequence: 3,
      maxOverlayTokens: 100_000,
    })!;
    const overlay = parts.overlaySummary;
    const timeline = overlay.slice(
      overlay.indexOf("[Checkpoint Timeline]"),
      overlay.indexOf("[Session State]"),
    );
    expect(timeline).toContain(`[record ${records[0]!.id}]`);
    expect(timeline).toContain(`[record ${records[1]!.id}]`);
    expect(timeline).not.toContain(records[2]!.id);
    expect(timeline).not.toContain(records[3]!.id);
    const lines = timeline.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(2);
  });

  it("shows all prior checkpoints in the append overlay timeline when rebased", () => {
    const { branch, records } = makeAppendFixture();
    const parts = renderAppendCompactionParts({
      entries: branch,
      throughCheckpointSequence: 3,
      maxOverlayTokens: 100_000,
      rebaseHint: true,
    })!;
    const overlay = parts.overlaySummary;
    const timeline = overlay.slice(
      overlay.indexOf("[Checkpoint Timeline]"),
      overlay.indexOf("[Session State]"),
    );
    expect(timeline).toContain(`[record ${records[0]!.id}]`);
    expect(timeline).toContain(`[record ${records[2]!.id}]`);
    expect(timeline).not.toContain(records[3]!.id);
  });

  it("renders deterministic hot/pinned files and skips VCC file duplication when branch tool entries exist", () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const toolEntries = [
      ...toolPair("read", "docs/plan.md"),
      ...toolPair("edit", "src/hot.ts"),
      ...toolPair("edit", "src/hot.ts"),
      ...toolPair("read", "src/pinned.ts"),
    ];
    const entriesWithTools: Entry[] = [a, b, ...toolEntries];
    const record = makeObserverCheckpoint({
      entries: entriesWithTools,
      coverage: {
        coversFromId: entriesWithTools[0]!.id,
        coversUpToId: entriesWithTools.at(-1)!.id,
        sourceEntryIds: entriesWithTools.map((entry) => entry.id),
      },
      state: {
        objective: "continue from src/pinned.ts",
        currentState: "hot work remains",
        completed: [],
        inProgress: [],
        blocked: [],
        nextActions: ["inspect src/pinned.ts"],
        constraints: [],
      },
      delta: normalizeCheckpointDelta({
        decisions: [],
        rejectedApproaches: [],
        importantEvents: [],
        filesChanged: ["src/hot.ts"],
        verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
        openQuestions: [],
      }),
    });
    const text = renderCheckpointCompactionSummary({
      entries: [...entriesWithTools, checkpointEntry(record)],
      vccSummary: VCC,
      cwd: "/repo",
      gitTags: new Map(),
      gitSnapshot: "Branch: dev\nHEAD: abc1234\nWorking tree: clean",
      fileIndex: undefined,
    })!;
    expect(text).toContain("[Files — ");
    expect(text).toContain("src/hot.ts");
    expect(text).toContain("src/pinned.ts [pinned]");
    expect(text).toContain("docs/plan.md [anchor]");
    expect(text).not.toContain("[Files And Changes]");
    expect(text).toContain("[Commits]");
  });

  it("renders file anchors using the session-global entry index", () => {
    const a = messageEntry("a");
    const toolEntries = toolPair("edit", "src/hot.ts");
    const entries: Entry[] = [a, ...toolEntries];
    const record = makeObserverCheckpoint({
      entries,
      coverage: {
        coversFromId: a.id,
        coversUpToId: toolEntries.at(-1)!.id,
        sourceEntryIds: entries.map((entry) => entry.id),
      },
      state: {
        objective: "edit src/hot.ts",
        currentState: "edit done",
        completed: [],
        inProgress: [],
        blocked: [],
        nextActions: ["verify edit"],
        constraints: [],
      },
      delta: normalizeCheckpointDelta({
        decisions: [],
        rejectedApproaches: [],
        importantEvents: [],
        filesChanged: ["src/hot.ts"],
        verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
        openQuestions: [],
      }),
    });
    const indexByEntryId = buildGlobalIndexById(entries);
    const text = renderCheckpointCompactionSummary({
      entries: [...entries, checkpointEntry(record)],
      indexByEntryId,
      cwd: "/repo",
      gitTags: new Map(),
    })!;
    expect(text).toContain("src/hot.ts [pinned] #1");
  });

  it("renders observer background state with all previous checkpoint deltas and clear separation", () => {
    const a = messageEntry("a");
    const first = makeRecord([a], 1, "a");
    const entries: Entry[] = [a, checkpointEntry(first)];
    const preamble = renderObserverPreamble(entries);
    expect(preamble).toContain("[Previous Checkpoints — Background Only]");
    expect(preamble).toContain("Do not copy, repeat, or re-summarize");
    expect(preamble).toContain("[Previous Canonical State — Authoritative Baseline]");
    expect(preamble).toContain("[Session State]");
    expect(preamble).toContain("Objective: ship feature 1");
    expect(preamble).toContain("[Previous Checkpoint Deltas — Background Only]");
    expect(preamble).toContain(`Past checkpoint 1 (observer, record ${first.id})`);
    expect(renderObserverPreamble([a])).toBe("");
  });

  it("includes every previous checkpoint delta when the budget allows", () => {
    const branch: Entry[] = [];
    const records: CheckpointRecord[] = [];
    for (let i = 1; i <= 4; i++) {
      const m = messageEntry(`m${i}`, `slice ${i}`);
      branch.push(m);
      const record = makeRecord([...branch], i, m.id);
      (record.delta as any).decisions = [`UNIQUE_PRIOR_DECISION_${i}`];
      records.push(record);
      branch.push(checkpointEntry(record));
    }
    const preamble = renderObserverPreamble(branch);
    for (let i = 1; i <= 4; i++) {
      expect(preamble).toContain(`Past checkpoint ${i} (observer, record ${records[i - 1]!.id})`);
      expect(preamble).toContain(`UNIQUE_PRIOR_DECISION_${i}`);
    }
  });

  it("bounds the observer background and drops oldest deltas with a recall marker under budget", () => {
    const branch: Entry[] = [];
    const records: CheckpointRecord[] = [];
    for (let i = 1; i <= 3; i++) {
      const m = messageEntry(`m${i}`, `slice ${i}`);
      branch.push(m);
      const record = makeRecord([...branch], i, m.id);
      (record.delta as any).decisions = [`PRIOR_DECISION_${i} ${"d".repeat(300)}`];
      records.push(record);
      branch.push(checkpointEntry(record));
    }
    const preamble = renderObserverPreamble(branch, { maxTokens: 400 });
    expect(estimateStringTokens(preamble)).toBeLessThanOrEqual(400);
    expect(preamble).toContain("PRIOR_DECISION_3");
    expect(preamble).not.toContain("PRIOR_DECISION_1");
    expect(preamble).toContain("omitted for token budget");
    expect(preamble).toContain(records[0]!.id);
    expect(preamble).toContain("recall");
  });

  it("bounds an oversized canonical baseline with a recall marker", () => {
    const a = messageEntry("a");
    const record = makeRecord([a], 1, "a");
    (record.state as any).objective = "O".repeat(20_000);
    (record.state as any).constraints = ["C".repeat(20_000)];
    const entries: Entry[] = [a, checkpointEntry(record)];
    const preamble = renderObserverPreamble(entries, { maxTokens: 120 });
    expect(estimateStringTokens(preamble)).toBeLessThanOrEqual(120);
    expect(preamble).toContain("truncated");
    expect(preamble).toContain("recall");
  });

  it("keeps a bounded slice of the newest delta when it alone exceeds the background budget", () => {
    const branch: Entry[] = [];
    const records: CheckpointRecord[] = [];
    for (let i = 1; i <= 2; i++) {
      const m = messageEntry(`newest-${i}`, `slice ${i}`);
      branch.push(m);
      const record = makeRecord([...branch], i, m.id);
      record.delta.decisions =
        i === 1 ? ["OLDER_DECISION_TOKEN"] : ["NEWEST_DELTA_TOKEN_" + "x".repeat(50_000)];
      records.push(record);
      branch.push(checkpointEntry(record));
    }
    const preamble = renderObserverPreamble(branch, { maxTokens: 500 });
    expect(estimateStringTokens(preamble)).toBeLessThanOrEqual(500);
    expect(preamble).toContain("NEWEST_DELTA_TOKEN_");
    expect(preamble).not.toContain("OLDER_DECISION_TOKEN");
    expect(preamble).toContain(records[0]!.id);
    expect(preamble).toContain(records[1]!.id);
    expect(preamble).toMatch(/truncated|omitted/);
  });

  it("renders an agent narrative once instead of duplicating it as an important event", () => {
    const a = messageEntry("narrative-a");
    const record = makeRecord([a], 1, "narrative-a");
    record.narrative = "UNIQUE_AGENT_NARRATIVE_TOKEN";
    record.delta.importantEvents = ["UNIQUE_AGENT_NARRATIVE_TOKEN", "SEPARATE_EVENT_TOKEN"];
    const branch: Entry[] = [a, checkpointEntry(record)];
    const summary = renderCheckpointCompactionSummary({ entries: branch })!;
    const occurrences = summary.split("UNIQUE_AGENT_NARRATIVE_TOKEN").length - 1;
    expect(occurrences).toBe(1);
    expect(summary).toContain("SEPARATE_EVENT_TOKEN");
  });
});

describe("checkpoint summary bounds", () => {
  it("caps collapsed skeletons and aggregates older checkpoints deterministically", () => {
    const records: CheckpointRecord[] = [];
    const branch: Entry[] = [];
    for (let i = 1; i <= MAX_COLLAPSED_SKELETONS + 5; i++) {
      const m = messageEntry(`m${i}`, `payload ${i}`);
      branch.push(m);
      const rec = makeRecord([...branch], i, m.id);
      records.push(rec);
      branch.push(checkpointEntry(rec));
    }
    const text = renderCheckpointCompactionSummary({ entries: branch, historyBudgetTokens: 1 })!;
    expect(text).toContain("[Checkpoint History — collapsed]");
    expect(text).toContain("older checkpoint");
    // newest skeleton remains, oldest detailed collapsed lines are aggregated
    expect(text).toContain(`Checkpoint ${records.length} (observer)`);
    const collapsedSection = text.slice(text.indexOf("[Checkpoint History — collapsed]"));
    const skeletonLines = collapsedSection
      .split("\n")
      .filter((line) => line.startsWith("- Checkpoint "));
    expect(skeletonLines.length).toBeLessThanOrEqual(MAX_COLLAPSED_SKELETONS);
  });

  it("bounds canonical state and total rendered summary by maxSummaryTokens", () => {
    const a = messageEntry("a");
    const manyCompleted = Array.from(
      { length: 80 },
      (_, i) => `completed milestone ${i} ${"z".repeat(80)}`,
    );
    const manyActions = Array.from({ length: 80 }, (_, i) => `next action ${i} ${"y".repeat(80)}`);
    const record = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: {
        objective: "ship release " + "x".repeat(1000),
        currentState: "state " + "w".repeat(1000),
        completed: manyCompleted,
        inProgress: [],
        blocked: [],
        nextActions: manyActions,
        constraints: ["keep recall parsing"],
      },
      delta: normalizeCheckpointDelta({
        decisions: Array.from({ length: 40 }, (_, i) => `decision ${i} ${"d".repeat(60)}`),
        rejectedApproaches: [],
        importantEvents: [],
        filesChanged: [],
        verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
        openQuestions: [],
      }),
    });
    const entries = [a, checkpointEntry(record)];
    const bounded = renderCanonicalState([{ entry: entries[1]!, record, index: 1 }], {
      maxTokens: 120,
    });
    expect(estimateStringTokens(bounded)).toBeLessThanOrEqual(140);
    expect(bounded).toContain("truncated");
    expect(bounded).toContain(record.id);
    const text = renderCheckpointCompactionSummary({
      entries,
      maxSummaryTokens: 400,
      vccSummary: VCC,
      gitSnapshot: "Branch: dev\nHEAD: abc1234\nWorking tree: clean",
    })!;
    expect(estimateStringTokens(text)).toBeLessThanOrEqual(400);
    expect(text).toContain("[Session State]");
    expect(text).toContain("truncated");
  });
});
