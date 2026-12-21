import { describe, expect, it, vi } from "vitest";
import { isRetainedTailProjection } from "../src/core/tail-retention.js";
import {
  PI_VCC_COMPACT_INSTRUCTION,
  registerBeforeCompactHook,
} from "../src/hooks/before-compact.js";
import type { Entry } from "../src/om/ledger/types.js";

function createHarness(overrides: Record<string, unknown> = {}) {
  let handler: ((event: any, ctx: any) => any) | undefined;
  const config = {
    compaction: "auto",
    compactionEngine: "blackhole",
    compactionSummaryMode: "default",
    tailBehavior: "minimal",
    midRunCompaction: "off",
    skipForProviders: [],
    memory: false,
    debug: false,
    debugLog: false,
    observationsPoolMaxTokens: 20_000,
    reflectionsPoolMaxTokens: 8_000,
    fullFoldAlways: true,
    reflectionTimestamps: true,
    reflectionSupersedes: false,
    retainedToolOutputMaxTokens: 20_000,
    compactAfterTokens: 160_000,
    ...overrides,
  };
  const runtime = {
    ensureConfig: vi.fn(),
    config,
    compactWasPiVcc: false,
    lastCompactCancelled: false,
    appendFallbackNotified: false,
    isMemoryEnabled: () => false,
    noteSubagentMemorySkip: vi.fn(),
  };
  const pi = {
    on: (event: string, callback: (event: any, ctx: any) => any) => {
      if (event === "session_before_compact") handler = callback;
    },
  } as any;
  registerBeforeCompactHook(pi, runtime as any);
  const invoke = (branchEntries: Entry[]) =>
    handler!(
      {
        type: "session_before_compact",
        reason: "threshold",
        customInstructions: PI_VCC_COMPACT_INSTRUCTION,
        branchEntries,
        preparation: {
          fileOps: { read: [], written: [], edited: [] },
          tokensBefore: 200_000,
          settings: { reserveTokens: 2_000 },
        },
        signal: new AbortController().signal,
      },
      {
        cwd: "/tmp/tail-retention-before-compact-fixture",
        model: { provider: "anthropic", api: "messages", id: "test", contextWindow: 512_000 },
        sessionManager: { getEntries: () => branchEntries },
        ui: { notify: vi.fn() },
      },
    );
  return { invoke };
}

function oversizedTail(): Entry[] {
  return [
    {
      id: "m1",
      type: "message",
      timestamp: "2026-12-19T10:00:00.000Z",
      message: { role: "user", content: "earlier request" },
    } as Entry,
    {
      id: "m2",
      type: "message",
      timestamp: "2026-12-19T10:00:01.000Z",
      message: { role: "assistant", content: "earlier answer" },
    } as Entry,
    {
      id: "m3",
      type: "message",
      timestamp: "2026-12-19T10:00:02.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "LAST_USER_" + "u".repeat(80_000) }],
      },
    } as Entry,
    {
      id: "m4",
      type: "message",
      timestamp: "2026-12-19T10:00:03.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "LAST_THINKING_" + "t".repeat(40_000) },
          { type: "text", text: "LAST_OUTPUT_" + "o".repeat(40_000) },
        ],
      },
    } as Entry,
  ];
}

describe("before-compact retained tail projection", () => {
  it("persists the tail projection in replacement-compaction details", () => {
    const branch = oversizedTail();
    const { invoke } = createHarness();
    const result = invoke(branch);
    const projection = result.compaction.details.retainedTailProjection;
    expect(isRetainedTailProjection(projection)).toBe(true);
    expect(projection.budgetTokens).toBe(40_000);
    expect(projection.edits).toHaveLength(1);
    expect(projection.edits[0]).toMatchObject({
      entryId: "m4",
      blockIndex: 0,
      kind: "thinking",
    });
    expect(projection.afterTokens).toBeLessThanOrEqual(40_000);
    // Source entries stay intact for recall/export.
    expect((branch[3]!.message as any).content[0].thinking).toContain("LAST_THINKING_");
  });

  it("persists the tail projection in append-mode segment details", () => {
    const branch = oversizedTail();
    const { invoke } = createHarness({ compactionSummaryMode: "append" });
    const result = invoke(branch);
    expect(result.compaction.details.summaryMode).toBe("append");
    expect(isRetainedTailProjection(result.compaction.details.retainedTailProjection)).toBe(true);
    expect(result.compaction.details.retainedTailProjection.edits).toHaveLength(1);
  });
});
