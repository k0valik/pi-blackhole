import { describe, expect, it } from "vitest";
import { capSourceEntriesToTokens, trimSerializedPrefix } from "../src/om/source-chunking.js";
import type { Entry } from "../src/om/ledger/types.js";

function message(id: string, text: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

describe("source chunking helpers", () => {
  it("caps to the oldest contiguous prefix and keeps an oversized first entry", () => {
    const a = message("a", "x".repeat(100));
    const b = message("b", "x".repeat(100));
    const c = message("c", "x".repeat(100));
    expect(capSourceEntriesToTokens([a, b, c], 10)).toEqual([a]);
    expect(capSourceEntriesToTokens([a, b], 1)).toEqual([a]);
  });

  it("trims the tail until the serialized source-addressed chunk fits", () => {
    const entries = Array.from({ length: 8 }, (_, i) => message(`m${i}`, "x".repeat(200)));
    const trimmed = trimSerializedPrefix(entries, 300);
    expect(trimmed.length).toBeGreaterThan(0);
    expect(trimmed.length).toBeLessThan(entries.length);
    expect(trimmed.map((entry) => entry.id)).toEqual(
      entries.slice(0, trimmed.length).map((entry) => entry.id),
    );
    expect(trimSerializedPrefix([], 100)).toEqual([]);
  });
});
