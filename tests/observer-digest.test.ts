import { describe, expect, it } from "vitest";
import {
  DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS,
  serializeSourceAddressedBranchEntries,
} from "../src/om/serialize.js";
import type { Entry } from "../src/om/ledger/types.js";

function toolResultEntry(id: string, toolName: string, text: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: {
      role: "toolResult",
      toolCallId: `call-${id}`,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 1,
    },
  };
}

describe("observer tool-result digest", () => {
  it("truncates large tool results with head/tail and an omitted-char/token pointer", () => {
    const body = `HEAD_SENTINEL_${"a".repeat(2000)}_TAIL_SENTINEL`;
    const entry = toolResultEntry("result-1", "read", body);
    const serialized = serializeSourceAddressedBranchEntries([entry], {
      toolResultMaxChars: 500,
      collapseRepeatedToolResults: true,
    });
    expect(serialized.sourceEntryIds).toEqual(["result-1"]);
    expect(serialized.text).toContain("HEAD_SENTINEL_");
    expect(serialized.text).toContain("_TAIL_SENTINEL");
    expect(serialized.text).toContain("tool output truncated");
    expect(serialized.text).toContain("chars");
    expect(serialized.text).toContain("tokens");
    expect(serialized.text).toContain("use recall");
    // The rendered tool body is bounded by the configured cap plus framing.
    expect(serialized.text.length).toBeLessThan(body.length / 2);
  });

  it("preserves exact output when no cap is configured", () => {
    const entry = toolResultEntry("result-small", "read", "EXACT_OUTPUT_TOKEN");
    const serialized = serializeSourceAddressedBranchEntries([entry]);
    expect(serialized.text).toContain("EXACT_OUTPUT_TOKEN");
    expect(serialized.text).not.toContain("tool output truncated");
  });

  it("keeps only the beginning and ending ~20% of oversized tool results", () => {
    const body =
      `BEGIN_SENTINEL_${"a".repeat(6000)}` +
      "_EARLY_SENTINEL_" +
      `${"b".repeat(6000)}_MIDDLE_SENTINEL_${"c".repeat(6000)}_LATE_SENTINEL_` +
      `${"d".repeat(6000)}_END_SENTINEL`;
    const entry = toolResultEntry("result-large", "read", body);
    const serialized = serializeSourceAddressedBranchEntries([entry], {
      toolResultMaxChars: DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS,
      collapseRepeatedToolResults: true,
    });
    expect(serialized.text).toContain("BEGIN_SENTINEL_");
    expect(serialized.text).toContain("_END_SENTINEL");
    expect(serialized.text).not.toContain("_EARLY_SENTINEL_");
    expect(serialized.text).not.toContain("_MIDDLE_SENTINEL_");
    expect(serialized.text).not.toContain("_LATE_SENTINEL_");
    expect(serialized.text).toContain("tool output truncated");
    expect(serialized.text).toContain("use recall");
    // Both retained edges are roughly 20% each, so the middle ~60% is omitted.
    const retainedBody = serialized.text.replace(/^\[Source entry id:[\s\S]*?\]: /, "");
    expect(retainedBody.length).toBeGreaterThan(body.length * 0.36);
    expect(retainedBody.length).toBeLessThan(body.length * 0.45);
  });

  it("leaves results at or below the 10k default threshold intact", () => {
    expect(DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS).toBe(10_000);
    const body = `AT_THRESHOLD_${"x".repeat(DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS - 13)}`;
    expect(body).toHaveLength(DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS);
    const entry = toolResultEntry("result-boundary", "read", body);
    const serialized = serializeSourceAddressedBranchEntries([entry], {
      toolResultMaxChars: DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS,
    });
    expect(serialized.text).toContain("AT_THRESHOLD_");
    expect(serialized.text).not.toContain("tool output truncated");
  });

  it("collapses repeated large read results within one observer chunk", () => {
    const body = `REPEATED_READ_BODY_${"z".repeat(1500)}`;
    const entries = [
      toolResultEntry("repeat-1", "read", body),
      toolResultEntry("repeat-2", "read", body),
    ];
    const serialized = serializeSourceAddressedBranchEntries(entries, {
      toolResultMaxChars: 500,
      collapseRepeatedToolResults: true,
    });
    expect(serialized.sourceEntryIds).toEqual(["repeat-1", "repeat-2"]);
    expect(serialized.text).toContain("REPEATED_READ_BODY_");
    expect(serialized.text).toContain("repeated read result omitted");
    expect(serialized.text).toContain("use recall");
    // The repeated body is not sent twice.
    expect(serialized.text.split("REPEATED_READ_BODY_").length - 1).toBe(1);
  });

  it("does not collapse repeated small or disabled-collapse results", () => {
    const small = toolResultEntry("small-1", "read", "ok");
    const small2 = toolResultEntry("small-2", "read", "ok");
    const smallSerialized = serializeSourceAddressedBranchEntries([small, small2], {
      toolResultMaxChars: 500,
      collapseRepeatedToolResults: true,
    });
    expect(smallSerialized.text).not.toContain("repeated read result omitted");
    expect(smallSerialized.text.split("ok").length - 1).toBeGreaterThanOrEqual(2);

    const body = `REPEATED_DISABLED_${"q".repeat(1000)}`;
    const entries = [
      toolResultEntry("disabled-1", "read", body),
      toolResultEntry("disabled-2", "read", body),
    ];
    const serialized = serializeSourceAddressedBranchEntries(entries, {
      toolResultMaxChars: 500,
      collapseRepeatedToolResults: false,
    });
    expect(serialized.text).not.toContain("repeated read result omitted");
    expect(serialized.text.split("REPEATED_DISABLED_").length - 1).toBe(2);
  });
});
