import { describe, expect, it } from "vitest";
import {
  applyRetainedTailProjection,
  buildRetainedTailProjection,
  isRetainedTailProjection,
  tailRetentionBudgetTokens,
  type RetainedTailProjection,
} from "../src/core/tail-retention.js";
import { registerCompactionContextHook } from "../src/hooks/compaction-context.js";
import { estimateEntryTokens } from "../src/om/tokens.js";

function messageEntry(id: string, message: Record<string, unknown>) {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message,
  };
}

function userEntry(id: string, text: string) {
  return messageEntry(id, { role: "user", content: [{ type: "text", text }] });
}

function assistantEntry(id: string, content: unknown[]) {
  return messageEntry(id, { role: "assistant", content });
}

function totalTokens(entries: Array<{ type: string; message?: unknown }>): number {
  return entries.reduce((sum, entry) => sum + estimateEntryTokens(entry), 0);
}

describe("retained tail projection", () => {
  it("derives the tail budget as a quarter of the effective threshold", () => {
    expect(tailRetentionBudgetTokens(472_000)).toBe(118_000);
    expect(tailRetentionBudgetTokens(1_000)).toBe(250);
    expect(tailRetentionBudgetTokens(0)).toBe(0);
    expect(tailRetentionBudgetTokens(Number.NaN)).toBe(0);
  });

  it("returns no projection when the retained tail already fits", () => {
    const entries = [
      userEntry("u1", "small user prompt"),
      assistantEntry("a1", [{ type: "text", text: "small answer" }]),
    ];
    expect(
      buildRetainedTailProjection({
        entries,
        firstKeptEntryId: "u1",
        maxTokens: 1_000,
      }),
    ).toBeUndefined();
  });

  it("returns no projection when the first kept entry is missing or empty", () => {
    const entries = [userEntry("u1", "x".repeat(4_000))];
    expect(
      buildRetainedTailProjection({
        entries,
        firstKeptEntryId: "",
        maxTokens: 10,
      }),
    ).toBeUndefined();
    expect(
      buildRetainedTailProjection({
        entries,
        firstKeptEntryId: "missing",
        maxTokens: 10,
      }),
    ).toBeUndefined();
  });

  it("strips the newest assistant thinking block before touching user text or agent output", () => {
    const entries = [
      userEntry("u1", "USER_SENTINEL_" + "u".repeat(20_000) + "_USER_END"),
      assistantEntry("a1", [
        { type: "thinking", thinking: "THINK_HEAD_" + "t".repeat(120_000) + "_THINK_END" },
        { type: "text", text: "OUTPUT_SENTINEL_" + "o".repeat(40_000) + "_OUTPUT_END" },
      ]),
    ];
    const originalThinking = (entries[1]!.message as any).content[0].thinking;
    const projection = buildRetainedTailProjection({
      entries,
      firstKeptEntryId: "u1",
      maxTokens: 20_000,
      indexByEntryId: new Map([
        ["u1", 7],
        ["a1", 8],
      ]),
    });

    expect(projection).toBeDefined();
    expect(projection!.edits).toEqual([
      expect.objectContaining({
        entryId: "a1",
        blockIndex: 0,
        kind: "thinking",
      }),
    ]);
    expect(projection!.edits[0]!.marker).toContain("recall #8");
    expect(projection!.afterTokens).toBeLessThanOrEqual(20_000);

    const replay = applyRetainedTailProjection(
      [structuredClone(entries[0]!.message), structuredClone(entries[1]!.message)],
      entries,
      projection!,
    );
    const replayedUser = replay.messages[0] as any;
    const replayedAssistant = replay.messages[1] as any;
    expect(replayedUser.content[0].text).toBe((entries[0]!.message as any).content[0].text);
    expect(replayedAssistant.content[0]).toMatchObject({
      type: "text",
      text: projection!.edits[0]!.marker,
    });
    expect(replayedAssistant.content[1].text).toBe((entries[1]!.message as any).content[1].text);
    expect(JSON.stringify(replay.messages)).not.toContain("THINK_HEAD_");
    expect(replay.replacedIndices).toEqual(new Set([1]));
    // Persisted source entries remain intact.
    expect((entries[1]!.message as any).content[0].thinking).toBe(originalThinking);
  });

  it("truncates protected last-user and last-assistant text head+tail when still over budget", () => {
    const entries = [
      userEntry("u1", "USER_HEAD_" + "u".repeat(80_000) + "_USER_TAIL"),
      assistantEntry("a1", [
        { type: "text", text: "ASSIST_HEAD_" + "a".repeat(40_000) + "_ASSIST_TAIL" },
      ]),
    ];
    const projection = buildRetainedTailProjection({
      entries,
      firstKeptEntryId: "u1",
      maxTokens: 15_000,
      indexByEntryId: new Map([
        ["u1", 1],
        ["a1", 2],
      ]),
    });

    expect(projection).toBeDefined();
    expect(projection!.afterTokens).toBeLessThanOrEqual(15_000);
    expect(projection!.edits.length).toBeGreaterThan(0);
    const replay = applyRetainedTailProjection(
      [structuredClone(entries[0]!.message), structuredClone(entries[1]!.message)],
      entries,
      projection!,
    );
    const userText = (replay.messages[0] as any).content[0].text as string;
    const assistantText = (replay.messages[1] as any).content[0].text as string;
    expect(userText).toContain("USER_HEAD_");
    expect(userText).toContain("_USER_TAIL");
    expect(userText).toContain("retained-tail truncated");
    expect(userText).toContain("recall #1");
    expect(assistantText).toContain("ASSIST_HEAD_");
    expect(assistantText).toContain("_ASSIST_TAIL");
    expect(userText.length).toBeLessThan(80_015);
    expect(assistantText.length).toBeLessThanOrEqual(40_024);
    // Original messages are untouched.
    expect((entries[0]!.message as any).content[0].text).toHaveLength(80_020);
  });

  it("omits older non-protected text blocks before truncating protected messages", () => {
    const entries = [
      userEntry("u0", "OLD_USER_" + "x".repeat(4_000)),
      assistantEntry("a0", [{ type: "text", text: "OLD_ASSISTANT_" + "y".repeat(160_000) }]),
      userEntry("u1", "LAST_USER_" + "u".repeat(20_000)),
      assistantEntry("a1", [{ type: "text", text: "LAST_OUTPUT_" + "o".repeat(20_000) }]),
    ];
    const projection = buildRetainedTailProjection({
      entries,
      firstKeptEntryId: "u0",
      maxTokens: 12_000,
      indexByEntryId: new Map([
        ["u0", 1],
        ["a0", 2],
        ["u1", 3],
        ["a1", 4],
      ]),
    });

    expect(projection).toBeDefined();
    expect(projection!.afterTokens).toBeLessThanOrEqual(12_000);
    const replay = applyRetainedTailProjection(
      entries.map((entry) => structuredClone(entry.message)),
      entries,
      projection!,
    );
    expect((replay.messages[0] as any).content[0].text).toContain("recall #1");
    expect((replay.messages[1] as any).content[0].text).toContain("recall #2");
    expect((replay.messages[1] as any).content[0].text).not.toContain("OLD_ASSISTANT_");
    expect((replay.messages[2] as any).content[0].text).toBe(
      (entries[2]!.message as any).content[0].text,
    );
    expect((replay.messages[3] as any).content[0].text).toBe(
      (entries[3]!.message as any).content[0].text,
    );
  });

  it("preserves non-text blocks when a tool-result text block is omitted", () => {
    const image = { type: "image", data: "BASE64_IMAGE_BYTES", mimeType: "image/png" };
    const entries = [
      userEntry("u1", "LAST_USER"),
      assistantEntry("a1", [{ type: "text", text: "LAST_OUTPUT" }]),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "OLD_TOOL_TEXT_" + "z".repeat(80_000) }, image],
        isError: false,
      }),
    ];
    const projection = buildRetainedTailProjection({
      entries,
      firstKeptEntryId: "u1",
      maxTokens: 2_500,
      indexByEntryId: new Map([["t1", 3]]),
    });

    expect(projection).toBeDefined();
    const replay = applyRetainedTailProjection(
      entries.map((entry) => structuredClone(entry.message)),
      entries,
      projection!,
    );
    const content = (replay.messages[2] as any).content as any[];
    expect(content[0].text).toContain("recall #3");
    expect(content[0].text).not.toContain("OLD_TOOL_TEXT_");
    expect(content[1]).toEqual(image);
  });

  it("uses effective tool-output omissions as the prior token baseline", () => {
    const entries = [
      userEntry("u1", "LAST_USER_" + "u".repeat(8_000)),
      assistantEntry("a1", [{ type: "text", text: "LAST_OUTPUT" }]),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: "t".repeat(200_000),
        isError: false,
      }),
    ];
    expect(
      buildRetainedTailProjection({
        entries,
        firstKeptEntryId: "u1",
        maxTokens: 5_000,
        priorProjectionOmissions: [{ entryId: "t1", marker: "[omitted]" }],
      }),
    ).toBeUndefined();
    expect(totalTokens(entries)).toBeGreaterThan(5_000);
  });

  it("replays persisted projection through the context hook", () => {
    const entries = [
      userEntry("u1", "USER_SAFE"),
      assistantEntry("a1", [
        { type: "thinking", thinking: "THINK_" + "t".repeat(40_000) },
        { type: "text", text: "OUTPUT_SAFE" },
      ]),
    ];
    const projection = buildRetainedTailProjection({
      entries,
      firstKeptEntryId: "u1",
      maxTokens: 100,
      indexByEntryId: new Map([["a1", 2]]),
    })!;
    const details = {
      compactor: "blackhole",
      version: 1,
      sections: [],
      sourceMessageCount: 1,
      previousSummaryUsed: false,
      retainedTailProjection: projection,
    };
    const branch = [
      ...entries,
      {
        id: "c1",
        parentId: null,
        type: "compaction",
        timestamp: "2026-12-19T10:00:02.000Z",
        firstKeptEntryId: "u1",
        summary: "summary",
        details,
      },
    ];
    let handler: ((event: any, ctx: any) => any) | undefined;
    registerCompactionContextHook(
      {
        on: (name: string, callback: (event: any, ctx: any) => any) => {
          if (name === "context") handler = callback;
        },
      } as any,
      { config: { debugLog: false }, ensureConfig: () => {} } as any,
    );

    const result = handler!(
      {
        messages: [
          { role: "compactionSummary", summary: "summary" },
          ...entries.map((entry) => structuredClone(entry.message)),
        ],
      },
      { sessionManager: { getBranch: () => branch } },
    );
    expect(result.messages[2].content[0].text).toBe(projection.edits[0]!.marker);
    expect(result.messages[2].content[1].text).toBe("OUTPUT_SAFE");
  });

  it("validates persisted projections fail-closed", () => {
    const valid: RetainedTailProjection = {
      version: 1,
      budgetTokens: 10,
      beforeTokens: 20,
      afterTokens: 8,
      omittedTokens: 12,
      edits: [
        {
          entryId: "a1",
          blockIndex: 0,
          kind: "thinking",
          marker: "[omitted]",
        },
      ],
    };
    expect(isRetainedTailProjection(valid)).toBe(true);
    expect(isRetainedTailProjection({ ...valid, version: 2 })).toBe(false);
    expect(isRetainedTailProjection({ ...valid, edits: [{ entryId: "a1" }] })).toBe(false);
    expect(
      isRetainedTailProjection({
        ...valid,
        edits: [{ ...valid.edits[0], blockIndex: -1 }],
      }),
    ).toBe(false);
  });
});
