/**
 * Observation supersession: a newer observation explicitly retires the stale
 * observation it replaces, so "unresolved X" never sits beside "resolved: X".
 */
import { describe, expect, it } from "vitest";

import {
  buildCompactionProjection,
  foldLedger,
  fullProjection,
  isObservation,
  livePoolObservations,
  renderSummary,
  type Entry,
} from "../src/om/ledger/index.js";
import {
  observation,
  observationsRecordedEntry,
  textCustomMessage,
  type TestEntry,
} from "./fixtures/session.js";

const STALE = "aaaaaaaaaaaa";
const FRESH = "bbbbbbbbbbbb";
const asEntries = (entries: TestEntry[]): Entry[] => entries as unknown as Entry[];

function branch(
  freshExtra: Record<string, unknown> = {},
  freshSourceEntryIds: string[] = ["raw-1"],
): TestEntry[] {
  return [
    textCustomMessage("raw-1", "unresolved"),
    observationsRecordedEntry("om-1", {
      observations: [observation(STALE, { content: "unresolved: build fails" })],
      coversUpToId: "raw-1",
    }),
    textCustomMessage("raw-2", "fixed"),
    observationsRecordedEntry("om-2", {
      observations: [
        {
          ...observation(FRESH, {
            content: "resolved: build fails",
            sourceEntryIds: freshSourceEntryIds,
          }),
          ...freshExtra,
        },
      ],
      coversUpToId: "raw-2",
    }),
  ];
}

const projectionConfig = { observationsPoolMaxTokens: 100_000 };

describe("observation supersession in the ledger", () => {
  it("(a) baseline: a reworded resolution leaves the stale line without supersedes", () => {
    const ids = fullProjection(asEntries(branch())).observations.map((o) => o.id);
    expect(ids).toEqual([STALE, FRESH]);
  });

  it("retires the superseded observation from fold, projection and compaction", () => {
    const entries = asEntries(branch({ supersedes: [STALE] }));
    expect(foldLedger(entries).activeObservations.map((o) => o.id)).toEqual([FRESH]);
    expect(fullProjection(entries).observations.map((o) => o.id)).toEqual([FRESH]);
    const compacted = buildCompactionProjection(entries, "", projectionConfig);
    expect(compacted.observations.map((o) => o.id)).toEqual([FRESH]);
    const summary = renderSummary([], compacted.observations);
    expect(summary).toContain("resolved: build fails");
    expect(summary).not.toContain("unresolved: build fails");
  });

  it("keeps the stale line when the superseder is outside the projection boundary", () => {
    const entries = asEntries(branch({ supersedes: [STALE] }, ["raw-2"]));
    const projection = buildCompactionProjection(entries, "raw-1", projectionConfig);
    expect(projection.observations.map((o) => o.id)).toEqual([STALE]);
  });

  it("(c) ignores unknown, self and malformed supersedes ids", () => {
    const entries = asEntries(
      branch({ supersedes: ["cccccccccccc", FRESH, "not-an-id", 7, STALE.toUpperCase()] }),
    );
    expect(fullProjection(entries).observations.map((o) => o.id)).toEqual([STALE, FRESH]);
    expect(foldLedger(entries).activeObservations.map((o) => o.id)).toEqual([STALE, FRESH]);
  });

  it("(d) legacy observations without supersedes still validate and load", () => {
    expect(isObservation(observation(STALE))).toBe(true);
    expect(isObservation({ ...observation(STALE), supersedes: "garbage" })).toBe(true);
    const entries = asEntries(branch());
    expect(foldLedger(entries).activeObservations).toHaveLength(2);
  });

  it("keeps a superseded fact retired when it is re-emitted later", () => {
    const entries = asEntries([
      ...branch({ supersedes: [STALE] }),
      textCustomMessage("raw-3", "again"),
      observationsRecordedEntry("om-3", {
        observations: [observation(STALE, { content: "unresolved: build fails" })],
        coversUpToId: "raw-3",
      }),
    ]);
    expect(fullProjection(entries).observations.map((o) => o.id)).toEqual([FRESH]);
  });

  it("removes superseded observations from the live pool incl. manual pending batches", () => {
    const entries = asEntries([
      textCustomMessage("raw-1", "x"),
      observationsRecordedEntry("om-1", {
        observations: [observation(STALE)],
        coversUpToId: "raw-1",
      }),
    ]);
    const pending = {
      observationBatches: [
        {
          coversUpToId: "raw-1",
          data: { observations: [{ ...observation(FRESH), supersedes: [STALE] }] },
        },
      ],
    } as any;
    expect(livePoolObservations(entries, pending).map((o) => o.id)).toEqual([FRESH]);
  });
});
