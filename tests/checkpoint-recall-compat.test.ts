import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRecall } from "../src/core/recall-service.js";
import { compile } from "../src/core/summarize.js";
import {
  renderCheckpointCompactionSummary,
  renderCompactionIndicator,
} from "../src/om/checkpoint/render.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  emptyCheckpointDelta,
  emptyCheckpointState,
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
