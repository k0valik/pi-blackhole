import { describe, expect, it } from "vitest";
import {
  renderRecentWorkingSetSection,
  RESTORE_RECENT_FILES_TOTAL_TOKENS,
} from "../src/om/checkpoint/working-set.js";
import { estimateStringTokens } from "../src/om/tokens.js";
import type { Entry } from "../src/om/ledger/types.js";

function toolEntries(
  callId: string,
  name: string,
  path: string,
  text: string,
  failed = false,
): Entry[] {
  return [
    {
      type: "message",
      id: `call-${callId}`,
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: callId,
            name,
            arguments: name === "read" ? { path, offset: 2, limit: 4 } : { path, content: text },
          },
        ],
      },
    } as Entry,
    {
      type: "message",
      id: `result-${callId}`,
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName: name,
        isError: failed,
        content: [{ type: "text", text }],
      },
    } as Entry,
  ];
}

function userEntry(id: string): Entry {
  return {
    type: "message",
    id,
    message: { role: "user", content: [{ type: "text", text: "task" }] },
  } as Entry;
}

describe("recent working set excerpts", () => {
  it("is disabled by default and renders only when enabled", () => {
    const entries = toolEntries("c1", "read", "src/a.ts", "CACHED_A_TOKEN");
    expect(renderRecentWorkingSetSection(entries, { enabled: false })).toBe("");
    const text = renderRecentWorkingSetSection(entries, { enabled: true });
    expect(text).toContain("[Recent Working Set]");
    expect(text).toContain("src/a.ts");
    expect(text).toContain("CACHED_A_TOKEN");
    expect(text).toContain("offset");
  });

  it("prefers the latest successful read and fences off a later failed read", () => {
    const entries = [
      ...toolEntries("c1", "read", "src/a.ts", "OLD_A_TOKEN"),
      ...toolEntries("c2", "read", "src/a.ts", "LATEST_A_TOKEN"),
      ...toolEntries("c3", "read", "src/b.ts", "APPROVED_B_TOKEN"),
      ...toolEntries("c4", "read", "src/b.ts", "Permission denied", true),
      ...toolEntries("c5", "edit", "src/c.ts", "NOT_A_READ_RESULT"),
    ];
    const text = renderRecentWorkingSetSection(entries, { enabled: true });
    expect(text).toContain("LATEST_A_TOKEN");
    expect(text).not.toContain("OLD_A_TOKEN");
    expect(text).not.toContain("APPROVED_B_TOKEN");
    expect(text).not.toContain("src/b.ts");
    expect(text).not.toContain("NOT_A_READ_RESULT");
  });

  it("excludes reads at or after the kept cut point", () => {
    const entries = [
      ...toolEntries("c1", "read", "src/old.ts", "BEFORE_CUT_TOKEN"),
      userEntry("keep-here"),
      ...toolEntries("c2", "read", "src/kept.ts", "KEPT_TAIL_TOKEN"),
    ];
    const text = renderRecentWorkingSetSection(entries, {
      enabled: true,
      firstKeptEntryId: "keep-here",
    });
    expect(text).toContain("BEFORE_CUT_TOKEN");
    expect(text).not.toContain("KEPT_TAIL_TOKEN");
  });

  it("bounds total excerpt tokens", () => {
    const entries = [
      ...toolEntries("c1", "read", "src/a.ts", "A".repeat(20_000)),
      ...toolEntries("c2", "read", "src/b.ts", "B".repeat(20_000)),
      ...toolEntries("c3", "read", "src/c.ts", "C".repeat(20_000)),
      ...toolEntries("c4", "read", "src/d.ts", "D".repeat(20_000)),
    ];
    const text = renderRecentWorkingSetSection(entries, { enabled: true });
    expect(estimateStringTokens(text)).toBeLessThanOrEqual(RESTORE_RECENT_FILES_TOTAL_TOKENS);
    expect(text).toContain("truncated");
  });
});
