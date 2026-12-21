import { describe, expect, it, vi } from "vitest";
import {
  PI_VCC_COMPACT_INSTRUCTION,
  registerBeforeCompactHook,
} from "../src/hooks/before-compact.js";
import { isPiVccAppendDetails } from "../src/details.js";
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

let toolCallCounter = 0;
function toolPair(name: string, path: string): Entry[] {
  const callId = `call-${++toolCallCounter}`;
  return [
    {
      id: `${callId}-call`,
      type: "message",
      timestamp: "2026-12-19T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name, arguments: { path } }],
      },
    } as Entry,
    {
      id: `${callId}-result`,
      type: "message",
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
    invoke: (
      branchEntries: Entry[],
      options?: { customInstructions?: string; previousSummary?: string },
    ) => {
      const customInstructions =
        options && "customInstructions" in options
          ? options.customInstructions
          : PI_VCC_COMPACT_INSTRUCTION;
      return handler!(
        {
          type: "session_before_compact",
          reason: "threshold",
          customInstructions,
          branchEntries,
          preparation: {
            previousSummary: options?.previousSummary,
            fileOps: { read: [], written: [], edited: [] },
            tokensBefore: 1000,
            settings: { reserveTokens: 2000 },
          },
          signal: new AbortController().signal,
        },
        {
          cwd: "/tmp/checkpoint-before-compact-fixture",
          model: { provider: "anthropic", api: "messages", id: "test" },
          sessionManager: { getEntries: () => branchEntries },
          ui,
        },
      );
    },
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

  it("reserves budget so the uncovered-tail fallback survives a near-cap checkpoint", () => {
    const { invoke } = createHarness({
      checkpointSummaryMaxTokens: 300,
      compactAfterTokens: 1_000_000,
    });
    const m1 = msg("m1", "user", "work on parser");
    const cp = checkpointFor([m1], "m1");
    (cp.data as any).state.currentState = "x".repeat(1_500);
    const m2 = msg("m2", "user", "continue with tests");
    const m3 = msg("m3", "assistant", "working on fallback sentinel");
    const result = invoke([m1, cp, m2, m3], {
      previousSummary: "[Session Goal]\n- UNIQUE_FALLBACK_SENTINEL_7f3a",
    });
    expect(result.compaction).toBeDefined();
    const summary: string = result.compaction.summary;
    expect(summary).toContain("[Fallback Summary]");
    expect(summary).toContain("UNIQUE_FALLBACK_SENTINEL_7f3a");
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

  it("renders the full file index once in the bottom overlay, never in delta segments, while keeping the full replacement fallback", () => {
    const { invoke } = createHarness({ compactionSummaryMode: "append" });
    const m1 = msg("m1", "user", "work on files");
    const tools = [...toolPair("edit", "src/a.ts"), ...toolPair("edit", "src/b.ts")];
    const branch = [m1, ...tools];
    const cp = checkpointFor(branch, branch.at(-1)!.id);
    const first = invoke([...branch, cp], { customInstructions: undefined });
    expect(isPiVccAppendDetails(first.compaction.details)).toBe(true);
    const firstDetails = first.compaction.details as any;
    expect(firstDetails.segment.summary).not.toContain("[Files — ");
    expect(firstDetails.segment.summary).not.toContain("src/a.ts");
    expect(firstDetails.overlaySummary).toContain("[Files — ");
    expect(firstDetails.overlaySummary).toContain("src/a.ts");
    expect(firstDetails.overlaySummary).toContain("src/b.ts");
    expect(first.compaction.summary).toContain("src/a.ts");

    const c1 = {
      id: "c1",
      type: "compaction",
      timestamp: "2026-12-19T10:01:00.000Z",
      ...first.compaction,
    };
    const newEntries = [
      msg("m2", "user", "more work"),
      ...toolPair("edit", "src/c.ts"),
      ...toolPair("edit", "src/d.ts"),
    ];
    const cp2 = checkpointFor(newEntries, newEntries.at(-1)!.id);
    const second = invoke([...branch, cp, c1, ...newEntries, cp2], {
      customInstructions: undefined,
      previousSummary: first.compaction.summary,
    });
    expect(isPiVccAppendDetails(second.compaction.details)).toBe(true);
    const secondDetails = second.compaction.details as any;
    expect(secondDetails.segment.summary).not.toContain("[Files — ");
    expect(secondDetails.segment.summary).not.toContain("already shown in prior segments");
    expect(secondDetails.overlaySummary).toContain("[Files — ");
    expect(secondDetails.overlaySummary).toContain("src/a.ts");
    expect(secondDetails.overlaySummary).toContain("src/c.ts");
    expect(secondDetails.overlaySummary).toContain("src/d.ts");
    expect(second.compaction.summary).toContain("src/a.ts");
  });

  it("places the uncovered fallback summary in the append delta segment, not the bottom overlay", () => {
    const { invoke } = createHarness({
      compactionSummaryMode: "append",
      checkpointSummaryMaxTokens: 4_000,
    });
    const { m1, m2, m3, m4 } = fourMessages();
    const cp = checkpointFor([m1, m2], "m2");
    (cp.data as any).delta.decisions = ["ONLY_CHECKPOINT_DELTA_TOKEN"];
    const result = invoke([m1, m2, cp, m3, m4], {
      customInstructions: undefined,
      previousSummary: "[Session Goal]\n- UNCOVERED_FALLBACK_SENTINEL",
    });
    expect(isPiVccAppendDetails(result.compaction.details)).toBe(true);
    const details = result.compaction.details as any;
    expect(details.segment.summary).toContain("ONLY_CHECKPOINT_DELTA_TOKEN");
    expect(details.segment.summary).toContain("[Fallback Summary]");
    expect(details.segment.summary).toContain("UNCOVERED_FALLBACK_SENTINEL");
    expect(details.segment.summary).not.toContain("[Session State]");
    expect(details.overlaySummary).toContain("[Session State]");
    expect(details.overlaySummary).toContain("CHECKPOINT_OBJECTIVE_TOKEN");
    expect(details.overlaySummary).not.toContain("UNCOVERED_FALLBACK_SENTINEL");
    expect(details.overlaySummary).not.toContain("[Fallback Summary]");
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
