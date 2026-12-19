import { describe, expect, it, vi } from "vitest";
import {
  PI_VCC_COMPACT_INSTRUCTION,
  registerBeforeCompactHook,
} from "../src/hooks/before-compact.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import { OM_CHECKPOINT_RECORDED, normalizeCheckpointDelta } from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function msg(id: string, role: "user" | "assistant", content: string): Entry {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role, content },
  };
}

function checkpointFor(entries: Entry[], coversUpToId: string): Entry {
  const sourceEntryIds = entries.map((entry) => entry.id);
  const record = makeObserverCheckpoint({
    entries: [],
    coverage: {
      coversFromId: sourceEntryIds[0]!,
      coversUpToId,
      sourceEntryIds,
    },
    state: {
      objective: "CHECKPOINT_OBJECTIVE_TOKEN",
      currentState: "CHECKPOINT_STATE_TOKEN",
      completed: ["CHECKPOINT_DONE_TOKEN"],
      inProgress: [],
      blocked: [],
      nextActions: [],
      constraints: ["CHECKPOINT_CONSTRAINT_TOKEN"],
    },
    delta: normalizeCheckpointDelta({
      decisions: ["CHECKPOINT_DECISION_TOKEN"],
      rejectedApproaches: [],
      importantEvents: [],
      filesChanged: [],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    }),
  });
  return {
    id: `custom-${record.id}`,
    type: "custom",
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  };
}

function createHarness(configOverrides: Record<string, unknown> = {}) {
  let handler: ((event: any, ctx: any) => any) | undefined;
  const config = {
    compaction: "auto",
    compactionEngine: "blackhole",
    compactionSummaryMode: "default",
    tailBehavior: "minimal",
    midRunCompaction: "off",
    skipForProviders: [],
    memory: true,
    debug: false,
    debugLog: false,
    observationsPoolMaxTokens: 20_000,
    reflectionsPoolMaxTokens: 8_000,
    fullFoldAlways: true,
    reflectionTimestamps: true,
    reflectionSupersedes: false,
    retainedToolOutputMaxTokens: 20_000,
    ...configOverrides,
  };
  const runtime = {
    ensureConfig: vi.fn(),
    config,
    compactWasPiVcc: false,
    compactionStats: null,
    appendFallbackNotified: false,
    isMemoryEnabled: () => config.memory !== false,
    noteSubagentMemorySkip: vi.fn(),
  };
  const pi = {
    on: (event: string, callback: (event: any, ctx: any) => any) => {
      if (event === "session_before_compact") handler = callback;
    },
  } as any;
  registerBeforeCompactHook(pi, runtime as any);
  const ui = { notify: vi.fn() };
  return {
    invoke: (branchEntries: Entry[], customInstructions = PI_VCC_COMPACT_INSTRUCTION) =>
      handler!(
        {
          type: "session_before_compact",
          reason: "threshold",
          customInstructions,
          branchEntries,
          preparation: {
            previousSummary: undefined,
            fileOps: { read: [], written: [], edited: [] },
            tokensBefore: 1000,
            settings: { reserveTokens: 2000 },
          },
          signal: new AbortController().signal,
        },
        {
          cwd: process.cwd(),
          model: { provider: "anthropic", api: "messages", id: "test" },
          sessionManager: { getEntries: () => branchEntries },
          ui,
        },
      ),
    ui,
  };
}

describe("checkpoint summary integration in before-compact", () => {
  const fourMessages = () => {
    const m1 = msg("m1", "user", "work on parser");
    const m2 = msg("m2", "assistant", "implemented parser");
    const m3 = msg("m3", "user", "continue with tests");
    const m4 = msg("m4", "assistant", "wrote tests");
    return { m1, m2, m3, m4 };
  };

  it("uses the checkpoint summary as primary output when checkpoints exist", () => {
    const { invoke } = createHarness();
    const { m1, m2, m3, m4 } = fourMessages();
    const cp = checkpointFor([m1, m2, m3, m4], "m4");
    const result = invoke([m1, m2, cp, m3, m4]);
    expect(result.compaction).toBeDefined();
    const summary: string = result.compaction.summary;
    expect(summary).toContain("[Session State]");
    expect(summary).toContain("CHECKPOINT_OBJECTIVE_TOKEN");
    expect(summary).toContain("CHECKPOINT_CONSTRAINT_TOKEN");
    expect(summary).toContain("[Checkpoint History]");
    expect(summary).toContain("[Deterministic State]");
  });

  it("keeps VCC compile() as fallback when no checkpoints exist", () => {
    const { invoke } = createHarness();
    const { m1, m2, m3, m4 } = fourMessages();
    const result = invoke([m1, m2, m3, m4]);
    expect(result.compaction).toBeDefined();
    const summary: string = result.compaction.summary;
    expect(summary).not.toContain("[Session State]");
    expect(summary).toContain("The conversation before this point has been compacted");
  });

  it("appends the VCC fallback when checkpoints do not cover the tail", () => {
    const { invoke } = createHarness();
    const { m1, m2, m3, m4 } = fourMessages();
    // Checkpoint only covers m1/m2; m3/m4 are uncovered in the cycle.
    const cp = checkpointFor([m1, m2], "m2");
    const result = invoke([m1, m2, cp, m3, m4]);
    expect(result.compaction).toBeDefined();
    const summary: string = result.compaction.summary;
    expect(summary).toContain("[Session State]");
    expect(summary).toContain("CHECKPOINT_OBJECTIVE_TOKEN");
    expect(summary).toContain("[Fallback Summary]");
    expect(summary).toContain("[Session Goal]");
  });

  it("does not include checkpoint content when memory is disabled", () => {
    const { invoke } = createHarness({ memory: false });
    const { m1, m2, m3, m4 } = fourMessages();
    const cp = checkpointFor([m1, m2, m3, m4], "m4");
    const result = invoke([m1, m2, cp, m3, m4]);
    expect(result.compaction).toBeDefined();
    const summary: string = result.compaction.summary;
    expect(summary).not.toContain("[Session State]");
    expect(summary).not.toContain("CHECKPOINT_OBJECTIVE_TOKEN");
  });
});
