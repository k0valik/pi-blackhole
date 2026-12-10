/**
 * Observer-side exclusion of `role:"system"` message entries (#222).
 *
 * Pi persists the whole rendered system prompt (preamble, tool sections, project
 * context files, skills) as a leading `{type:"message", message:{role:"system"}}`
 * branch entry. Blackhole's source-entry accounting is role-blind, so
 * `rawTokensSinceObservationCoverage` starts at the system-prompt size on a fresh
 * session: the observer fires on the first prompt of every session, consuming the
 * `observeAfterTokens` threshold before any conversation exists. The entry also
 * reaches observer chunks, where `serializeConversation` renders it as a garbage
 * tool-result block (the stored message has empty `content`; the prompt lives in
 * `sections`).
 *
 * The fix lives at the same source-entry predicates as the `custom_message`
 * exclusion (see observer-custom-message-exclusion.test.ts), so every consumer —
 * trigger accounting, chunk selection, coverage validation — sees it for free.
 * Pi's own context math already skips `role === "system"` the same way
 * (`estimateProjectedContextTokens`, `getMessagesFromProjectedEntryForCompaction`).
 *
 * Deliberately NOT changed:
 * - estimateEntryTokens pricing of system entries (real provider context)
 * - recall rendering (history search surfaces raw messages as-is)
 */
import { describe, expect, test } from "vitest";

import {
  isDeliveredSourceEntry,
  serializeSourceAddressedBranchEntries,
} from "../src/om/serialize.js";
import {
  isSourceEntry,
  rawTokensAfterIndex,
  rawTokensSinceObservationCoverage,
} from "../src/om/ledger/progress.js";
import { estimateEntryTokens } from "../src/om/tokens.js";
import type { Entry } from "../src/om/ledger/types.js";
import {
  branchSummary,
  observation,
  observationsRecordedEntry,
  rawMessage,
} from "./fixtures/session.js";

// The exact shape pi 1.8.0 stores: empty `content`, the prompt in `sections`.
// 800 + 800 section chars price at 400 tokens under pi's estimateTokens.
const systemPromptEntry = (id = "sys-1") => ({
  type: "message",
  id,
  timestamp: "2026-05-02T10:00:00.000Z",
  message: {
    role: "system",
    content: "",
    sections: { preamble: "p".repeat(800), tools: "t".repeat(800) },
  },
});

describe("system prompt entry (observer input membership)", () => {
  test("a role:system message entry is not an observer source entry", () => {
    expect(isSourceEntry(systemPromptEntry() as never)).toBe(false);
  });

  test("user and assistant conversation entries remain source entries", () => {
    expect(isSourceEntry(rawMessage("m-1", "conversation"))).toBe(true);
    expect(
      isSourceEntry(
        rawMessage("a-1", "", {
          message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
        }),
      ),
    ).toBe(true);
    expect(isSourceEntry(branchSummary("bs-1", "summary text"))).toBe(true);
  });
});

describe("observer delivery", () => {
  test("isDeliveredSourceEntry rejects the system prompt entry", () => {
    expect(isDeliveredSourceEntry(systemPromptEntry() as never)).toBe(false);
  });

  test("the system prompt entry is absent from the source-addressed chunk", () => {
    const result = serializeSourceAddressedBranchEntries([
      systemPromptEntry("sys-1"),
      rawMessage("m-1", "first turn"),
      branchSummary("bs-1", "summary"),
    ] as never);
    expect(result.text).toContain("first turn");
    expect(result.text).not.toContain("preamble");
    expect(result.sourceEntryIds).toEqual(["m-1", "bs-1"]);
  });
});

describe("trigger accounting on a fresh session", () => {
  test("the system prompt entry no longer consumes the observe threshold", () => {
    // 400 tokens of system prompt + 100 tokens of real conversation.
    const entries = [
      systemPromptEntry("sys-1"),
      rawMessage("m-1", "x".repeat(400)),
    ] as never as Entry[];
    // The estimator itself still prices the entry — only observer accounting cuts it.
    expect(estimateEntryTokens(entries[0])).toBe(400);
    // Fresh session: no coverage marker, so this is the raw trigger gauge.
    expect(rawTokensAfterIndex(entries, -1)).toBe(100);
    expect(rawTokensSinceObservationCoverage(entries)).toBe(100);
  });

  test("coverage anchored at a real message is unaffected", () => {
    const entries = [
      systemPromptEntry("sys-1"),
      rawMessage("m-1", "covered turn"),
      observationsRecordedEntry("om-1", {
        observations: [observation("aaaaaaaaaaaa")],
        coversUpToId: "m-1",
      }),
      rawMessage("m-2", "y".repeat(400)),
    ] as never as Entry[];
    expect(rawTokensSinceObservationCoverage(entries)).toBe(100);
  });
});
