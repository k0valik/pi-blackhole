import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRecall } from "../src/core/recall-service.js";
import { compile } from "../src/core/summarize.js";
import {
  renderCanonicalState,
  renderCheckpointCompactionSummary,
  renderCompactionIndicator,
} from "../src/om/checkpoint/render.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  emptyCheckpointDelta,
  emptyCheckpointState,
  normalizeCheckpointDelta,
  OM_CHECKPOINT_RECORDED,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function message(id: string, role: "user" | "assistant", content: string): Entry {
  return { type: "message", id, message: { role, content } };
}

function checkpointEntry(record: CheckpointRecord): Entry {
  return {
    type: "custom",
    id: `cp-${record.id}`,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  };
}

function sessionFile(entries: Entry[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-checkpoint-recall-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  return { dir, file };
}

function makeCheckpoint(entries: Entry[]): CheckpointRecord {
  return makeObserverCheckpoint({
    entries,
    coverage: {
      coversFromId: entries[0]!.id,
      coversUpToId: entries[entries.length - 1]!.id,
      sourceEntryIds: entries.map((entry) => entry.id),
    },
    state: {
      ...emptyCheckpointState(),
      objective: "Keep historical recall working",
      currentState: "Checkpoint output rendered",
      nextActions: ["verify recall anchors"],
      constraints: ["preserve recall parsing"],
    },
    delta: emptyCheckpointDelta(),
  });
}

describe("checkpoint compaction recall compatibility", () => {
  it("renders checkpoint source anchors that resolve through recall refs", async () => {
    const m0 = message("m0", "user", "historical oracle alpha");
    const m1 = message("m1", "assistant", "compat decision recall parsing beta");
    const record = makeCheckpoint([m0, m1]);
    const branch: Entry[] = [m0, m1, checkpointEntry(record)];
    const summary = renderCheckpointCompactionSummary({
      entries: branch,
      indexByEntryId: new Map([
        ["m0", 0],
        ["m1", 1],
      ]),
      lineageEntryIds: new Set(["m0", "m1"]),
    })!;
    expect(summary).toContain("@ #0-1");
    expect(summary).toContain("Compaction: #1 in session (first)");
    expect(renderCompactionIndicator(branch)).toContain("#1");

    const compaction: Entry = {
      type: "compaction",
      id: "c-new",
      timestamp: "2026-12-20T00:00:00.000Z",
      summary,
      firstKeptEntryId: "m1",
    };
    const sessionEntries = [...branch, compaction];
    const { dir, file } = sessionFile(sessionEntries);
    try {
      const ctx = {
        sessionFile: file,
        branchEntries: sessionEntries,
        lineageEntryIds: new Set(["m0", "m1"]),
        maxChars: 48_000,
      };
      const search = await runRecall({ query: "compat decision" }, ctx);
      expect(search).toContain("#1 [assistant] compat decision recall parsing beta");
      const refs = await runRecall({ refs: ["#0-1"] }, ctx);
      expect(refs).toContain("#0 [user] historical oracle alpha");
      expect(refs).toContain("#1 [assistant] compat decision recall parsing beta");
      expect(refs).not.toContain("Invalid refs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers collapsed and truncated checkpoint state by record id through recall", async () => {
    const m0 = message("m0", "user", "first task");
    const m1 = message("m1", "assistant", "first result");
    const first = makeObserverCheckpoint({
      entries: [m0, m1],
      coverage: { coversFromId: "m0", coversUpToId: "m1", sourceEntryIds: ["m0", "m1"] },
      state: {
        ...emptyCheckpointState(),
        objective: "RECOVER_OBJECTIVE_TAIL_TOKEN",
        currentState: "RECOVER_STATE_TOKEN",
        nextActions: ["RECOVER_NEXT_ACTION_TOKEN"],
        constraints: ["RECOVER_CONSTRAINT_TOKEN"],
      },
      delta: normalizeCheckpointDelta({
        decisions: ["RECOVER_DECISION_RATIONALE_TOKEN"],
        rejectedApproaches: ["RECOVER_REJECTED_APPROACH_TOKEN"],
        importantEvents: ["RECOVER_EVENT_TOKEN"],
        filesChanged: ["src/recovered.ts"],
        verification: {
          testsPassed: ["RECOVER_TESTS_PASSED_TOKEN"],
          testsFailed: [],
          testsNotRun: ["RECOVER_TESTS_NOT_RUN_TOKEN"],
        },
        openQuestions: ["RECOVER_OPEN_QUESTION_TOKEN"],
      }),
    });
    const m2 = message("m2", "user", "second task");
    const second = makeObserverCheckpoint({
      entries: [m0, m1, m2],
      coverage: { coversFromId: "m2", coversUpToId: "m2", sourceEntryIds: ["m2"] },
      state: {
        ...emptyCheckpointState(),
        objective:
          "LATEST_OBJECTIVE_PREFIX_TOKEN " + "z".repeat(800) + " LATEST_OBJECTIVE_TAIL_TOKEN",
      },
      delta: emptyCheckpointDelta(),
    });
    const branch: Entry[] = [m0, m1, checkpointEntry(first), m2, checkpointEntry(second)];
    const collapsed = renderCheckpointCompactionSummary({
      entries: branch,
      historyBudgetTokens: 1,
    })!;
    expect(collapsed).toContain(first.id);
    expect(collapsed).toContain("recall");
    const boundedState = renderCanonicalState([{ entry: branch[4]!, record: second, index: 4 }], {
      maxTokens: 120,
    });
    expect(boundedState).toContain(second.id);
    expect(boundedState).toContain("LATEST_OBJECTIVE_PREFIX_TOKEN");
    expect(boundedState).not.toContain("LATEST_OBJECTIVE_TAIL_TOKEN");

    const { dir, file } = sessionFile(branch);
    try {
      const ctx = {
        sessionFile: file,
        branchEntries: branch,
        lineageEntryIds: new Set(["m0", "m1", "m2"]),
        maxChars: 48_000,
      };
      const opened = await runRecall({ refs: [first.id] }, ctx);
      expect(opened).toContain(`[Checkpoint Record ${first.id}]`);
      expect(opened).toContain("RECOVER_OBJECTIVE_TAIL_TOKEN");
      expect(opened).toContain("RECOVER_DECISION_RATIONALE_TOKEN");
      expect(opened).toContain("RECOVER_REJECTED_APPROACH_TOKEN");
      expect(opened).toContain("RECOVER_EVENT_TOKEN");
      expect(opened).toContain("RECOVER_TESTS_PASSED_TOKEN");
      expect(opened).toContain("RECOVER_TESTS_NOT_RUN_TOKEN");
      expect(opened).toContain("RECOVER_OPEN_QUESTION_TOKEN");
      expect(opened).toContain("src/recovered.ts");
      expect(opened).not.toContain("Invalid refs");
      const latest = await runRecall({ refs: [second.id] }, ctx);
      expect(latest).toContain("LATEST_OBJECTIVE_TAIL_TOKEN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks oversized checkpoint records truncated instead of silently clipping them", async () => {
    const m0 = message("m0", "user", "large record source");
    const record = makeObserverCheckpoint({
      entries: [m0],
      coverage: { coversFromId: "m0", coversUpToId: "m0", sourceEntryIds: ["m0"] },
      state: {
        ...emptyCheckpointState(),
        objective: "LARGE_OBJECTIVE_" + "o".repeat(20_000),
      },
      delta: normalizeCheckpointDelta({
        decisions: ["LATE_DECISION_TOKEN_" + "d".repeat(4_000)],
      }),
    });
    const branch: Entry[] = [m0, checkpointEntry(record)];
    const { dir, file } = sessionFile(branch);
    try {
      const opened = await runRecall(
        { refs: [record.id] },
        {
          sessionFile: file,
          branchEntries: branch,
          lineageEntryIds: new Set(["m0"]),
          maxChars: 2_000,
        },
      );
      expect(opened).toContain(`[Checkpoint Record ${record.id}]`);
      expect(opened).toContain("checkpoint record truncated");
      expect(opened).toContain(record.id);
      expect(opened).toContain("recallResponseMaxChars");
      expect(opened.length).toBeLessThanOrEqual(2_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps legacy om.folded compaction details/aliases working alongside checkpoint output", async () => {
    const observation = {
      id: "a1b2c3d4e5f6",
      timestamp: "2026-01-01 12:00",
      relevance: "high" as const,
      content: "legacy sticky memory observation",
      sourceEntryIds: ["m0"],
      tokenCount: 4,
    };
    const legacyCompaction: Entry = {
      type: "compaction",
      id: "c-legacy",
      timestamp: "2026-01-01T12:01:00.000Z",
      summary:
        "[Session Goal]\n- legacy VCC summary\n\n[Files And Changes]\n- Modified (1):\n  src/legacy.ts",
      firstKeptEntryId: "m1",
      details: {
        type: "om.folded",
        version: 1,
        fullFold: false,
        reflections: [],
        observations: [observation],
      },
    };
    const m0 = message("m0", "user", "source for legacy observation");
    const m1 = message("m1", "user", "post-compaction work");
    const newRecord = makeCheckpoint([m1]);
    const branch: Entry[] = [
      {
        type: "custom",
        id: "om-legacy",
        customType: "om.observations.recorded",
        data: { observations: [observation], coversUpToId: "m0" },
      },
      m0,
      legacyCompaction,
      m1,
      checkpointEntry(newRecord),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const ctx = {
        sessionFile: file,
        branchEntries: branch,
        lineageEntryIds: new Set(["m0", "m1"]),
        maxChars: 48_000,
      };
      const legacyAlias = await runRecall({ refs: ["m1"] }, ctx);
      expect(legacyAlias).toContain(
        "[m1] 2026-01-01 12:00 [high] legacy sticky memory observation",
      );
      expect(legacyAlias).toContain("Sources:");
      expect(legacyAlias).toContain("source for legacy observation");
      const search = await runRecall({ query: "post-compaction" }, ctx);
      expect(search).toContain("#1 [user] post-compaction work");
      // The new checkpoint summary remains valid previousSummary input for VCC
      // compilation (historical header merge must not throw or drop messages).
      const merged = compile({
        messages: [{ role: "user", content: "new work", timestamp: Date.now() }],
        previousSummary: legacyCompaction.summary as string,
        cwd: dir,
      });
      expect(merged).toContain("[Session Goal]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
