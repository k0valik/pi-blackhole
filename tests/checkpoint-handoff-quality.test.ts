import { describe, expect, it } from "vitest";
import {
  renderAppendCompactionParts,
  renderCheckpointCompactionSummary,
} from "../src/om/checkpoint/render.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  applyDeltaPatch,
  emptyCheckpointState,
  normalizeCheckpointDelta,
  OM_CHECKPOINT_RECORDED,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, role: "user" | "assistant", text: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: {
      role,
      content: [{ type: "text", text }],
    },
  } as Entry;
}

function checkpointRecord(
  seq: number,
  overrides: {
    verification?: { testsPassed?: string[]; testsFailed?: string[]; testsNotRun?: string[] };
    failuresAndFixes?: string[];
  } = {},
): CheckpointRecord {
  const record = makeObserverCheckpoint({
    entries: [],
    coverage: {
      coversFromId: `m${seq}`,
      coversUpToId: `m${seq}`,
      sourceEntryIds: [`m${seq}`],
    },
    state: {
      ...emptyCheckpointState(),
      objective: `objective ${seq}`,
      currentState: `state ${seq}`,
      nextActions: [`next ${seq}`],
      constraints: [`constraint ${seq}`],
    },
    delta: normalizeCheckpointDelta({
      decisions: [`decision ${seq}`],
      rejectedApproaches: [],
      importantEvents: [],
      filesChanged: [],
      verification: {
        testsPassed: overrides.verification?.testsPassed ?? [],
        testsFailed: overrides.verification?.testsFailed ?? [],
        testsNotRun: overrides.verification?.testsNotRun ?? [],
      },
      openQuestions: [],
      ...(overrides.failuresAndFixes ? { failuresAndFixes: overrides.failuresAndFixes } : {}),
    }),
  });
  return { ...record, sequence: seq };
}

function cpEntry(record: CheckpointRecord): Entry {
  return {
    type: "custom",
    id: `cp-${record.sequence}`,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  } as Entry;
}

describe("checkpoint handoff quality additions", () => {
  it("renders the latest user request and latest non-empty verification canonically", () => {
    const entries = [
      messageEntry("u1", "user", "FIRST_USER_REQUEST_TOKEN"),
      messageEntry("a1", "assistant", "ok"),
      messageEntry("u2", "user", "LATEST_USER_REQUEST_TOKEN"),
      cpEntry(
        checkpointRecord(1, {
          verification: { testsPassed: ["EARLY_TEST_TOKEN"], testsNotRun: ["EARLY_NOT_RUN"] },
        }),
      ),
      cpEntry(
        checkpointRecord(2, {
          verification: { testsNotRun: ["LATEST_NOT_RUN_TOKEN"] },
        }),
      ),
    ];
    const summary = renderCheckpointCompactionSummary({
      entries,
      indexByEntryId: new Map(entries.map((entry, index) => [entry.id, index])),
      lineageEntryIds: new Set(entries.map((entry) => entry.id)),
      maxSummaryTokens: 3_000,
    })!;
    expect(summary).toContain("[Latest User Request]");
    expect(summary).toContain("LATEST_USER_REQUEST_TOKEN");
    expect(summary).not.toContain("FIRST_USER_REQUEST_TOKEN");
    expect(summary).toContain("[Verification]");
    expect(summary).toContain("EARLY_TEST_TOKEN");
    expect(summary).toContain("LATEST_NOT_RUN_TOKEN");
  });

  it("omits empty latest-user-request and verification sections", () => {
    const entries = [cpEntry(checkpointRecord(1))];
    const summary = renderCheckpointCompactionSummary({ entries, maxSummaryTokens: 1_500 })!;
    expect(summary).not.toContain("[Latest User Request]");
    expect(summary).not.toContain("[Verification]");
  });

  it("normalizes and renders durable failures and fixes", () => {
    const delta = applyDeltaPatch({
      failuresAndFixes: [
        "ERR_NATIVE_ABORT fixed by using non-aborting inline adapter",
        "err_native_abort fixed by using non-aborting inline adapter.",
      ],
    });
    expect(delta.failuresAndFixes).toEqual([
      "ERR_NATIVE_ABORT fixed by using non-aborting inline adapter",
    ]);
    const normalized = normalizeCheckpointDelta(delta);
    expect(normalized.failuresAndFixes).toHaveLength(1);
    const record = checkpointRecord(1, {
      failuresAndFixes: ["ERROR_FIX_TOKEN fixed by TEST_FIX_TOKEN"],
    });
    const summary = renderCheckpointCompactionSummary({ entries: [cpEntry(record)] })!;
    expect(summary).toContain("Failures and fixes");
    expect(summary).toContain("ERROR_FIX_TOKEN");
  });

  it("adds opt-in recent-file excerpts to replacement and overlay summaries", () => {
    const entries = [
      messageEntry("u1", "user", "read the file"),
      {
        type: "message",
        id: "a1",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-1",
              name: "read",
              arguments: { path: "src/alpha.ts" },
            },
          ],
        },
      } as Entry,
      {
        type: "message",
        id: "r1",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "export const CACHED_ALPHA_TOKEN = 1;" }],
        },
      } as Entry,
      cpEntry(checkpointRecord(1)),
    ];
    const disabled = renderCheckpointCompactionSummary({
      entries: [cpEntry(checkpointRecord(1))],
    })!;
    expect(disabled).not.toContain("[Recent Working Set]");
    const summary = renderCheckpointCompactionSummary({
      entries,
      restoreRecentFiles: true,
      maxSummaryTokens: 3_000,
    })!;
    expect(summary).toContain("[Recent Working Set]");
    expect(summary).toContain("src/alpha.ts");
    expect(summary).toContain("CACHED_ALPHA_TOKEN");
    const parts = renderAppendCompactionParts({
      entries,
      restoreRecentFiles: true,
      throughCheckpointSequence: 0,
      maxOverlayTokens: 1_500,
    })!;
    expect(parts.overlaySummary).toContain("CACHED_ALPHA_TOKEN");
    expect(parts.segmentSummary).not.toContain("CACHED_ALPHA_TOKEN");
  });
});
