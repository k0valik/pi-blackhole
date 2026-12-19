import { describe, expect, it } from "vitest";
import { renderCheckpointCompactionSummary } from "../src/om/checkpoint/render.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  OM_CHECKPOINT_RECORDED,
  applyStatePatch,
  emptyCheckpointState,
  normalizeCheckpointDelta,
  type CheckpointState,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function message(id: string, text: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: text },
  };
}

function checkpointEntry(id: string, record: unknown): Entry {
  return { type: "custom", id, customType: OM_CHECKPOINT_RECORDED, data: record };
}

function compaction(id: string, firstKeptEntryId: string): Entry {
  return {
    type: "compaction",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    summary: "compacted cycle",
    firstKeptEntryId,
  };
}

describe("multi-compaction checkpoint chain", () => {
  it("keeps early constraints, rationale, and the latest handoff actionable across five cycles", () => {
    const branch: Entry[] = [];
    let state: CheckpointState = emptyCheckpointState();
    const cycleDecisions: string[] = [];
    const cycleRejected: string[] = [];
    for (let cycle = 1; cycle <= 5; cycle++) {
      const from = message(`m${cycle}-a`, `work cycle ${cycle}`);
      const to = message(`m${cycle}-b`, `cycle ${cycle} checkpoint`);
      branch.push(from, to);
      state = applyStatePatch(state, {
        objective: `REWORK_GOAL_${cycle === 1 ? "ORIGINAL" : cycle}`,
        currentState: `cycle ${cycle} in progress`,
        completed: [`MILESTONE_${cycle}`],
        inProgress: [`IN_PROGRESS_${cycle}`],
        blocked: cycle === 2 ? ["BLOCKER_2"] : [],
        nextActions: [`NEXT_${cycle}`],
        constraints: cycle === 1 ? ["EARLY_CONSTRAINT_RECALL"] : [`CONSTRAINT_${cycle}`],
      });
      const decision = `DECISION_${cycle}_RATIONALE`;
      const rejected = `REJECTED_${cycle}_WHY`;
      cycleDecisions.push(decision);
      cycleRejected.push(rejected);
      const record = makeObserverCheckpoint({
        entries: branch,
        state,
        delta: normalizeCheckpointDelta({
          decisions: [decision],
          rejectedApproaches: [rejected],
          importantEvents: [],
          filesChanged: [`src/cycle-${cycle}.ts`],
          verification: {
            testsPassed: [`tests-${cycle}`],
            testsFailed: [],
            testsNotRun: [],
          },
          openQuestions: [],
        }),
        coverage: {
          coversFromId: from.id,
          coversUpToId: to.id,
          sourceEntryIds: [from.id, to.id],
        },
      });
      branch.push(checkpointEntry(`cp-entry-${cycle}`, record));
      branch.push(compaction(`compact-${cycle}`, to.id));
    }

    const text = renderCheckpointCompactionSummary({
      entries: branch,
      historyBudgetTokens: 100,
      vccSummary:
        "[Files And Changes]\n- Modified (1):\n  src/latest.ts\n[Commits]\n- deadbee feat: latest commit",
      gitSnapshot: "Branch: feat/checkpointed-compaction\nHEAD: deadbee\nWorking tree: clean",
    })!;

    // Canonical handoff state: latest actions/state plus all carried constraints
    // and completed milestones from earlier cycles.
    expect(text).toContain("Next actions:\n- NEXT_5");
    expect(text).toContain("Constraints:\n- EARLY_CONSTRAINT_RECALL");
    expect(text).toContain("- CONSTRAINT_5");
    expect(text).toContain("- MILESTONE_1");
    expect(text).toContain("- MILESTONE_5");
    // Collapsed history preserves rationale/rejected approaches and recall pointers.
    for (const decision of cycleDecisions) expect(text).toContain(decision);
    for (const rejected of cycleRejected) expect(text).toContain(rejected);
    expect(text).toContain("[Checkpoint History — collapsed]");
    expect(text).toContain("use `recall`");
    expect(text).toContain("entries m1-a..m1-b");
    // Deterministic repository facts stay in the appendix, separate from state.
    expect(text).toContain("[Commits]\n- deadbee feat: latest commit");
    expect(text).toContain("HEAD: deadbee");
    // Supersession note keeps older history from outweighing canonical state.
    expect(text).toContain("supersede conflicting older deltas");
  });
});
