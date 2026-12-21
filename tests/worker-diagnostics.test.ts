/**
 * Entry-level worker diagnostics (#200).
 *
 * Historical OM memory entries may record the model identity, thinking level
 * and aggregated provider usage that produced them. The metadata lives on the
 * entry `data` payload only: ledger folds and renderers read content fields,
 * and malformed diagnostics must never invalidate a record.
 */
import { describe, expect, it } from "vitest";

import {
  OM_OBSERVATIONS_RECORDED,
  buildObservationsDroppedData,
  buildObservationsRecordedData,
  buildObservationsUnanchoredData,
  buildReflectionsRecordedData,
  isObservationsDroppedData,
  isObservationsRecordedData,
  isObservationsRecordedEntry,
  isObservationsUnanchoredData,
  isReflectionsRecordedData,
  isWorkerUsage,
  type WorkerUsage,
} from "../src/om/ledger/index.js";
import { observation, reflection } from "./fixtures/session.js";

const usage: WorkerUsage = {
  calls: 2,
  failedCalls: 1,
  durationMs: 500,
  input: 30,
  output: 12,
  cacheRead: 4,
  cacheWrite: 2,
  modelsTried: ["diag-provider/diag-model"],
};

describe("ledger entry diagnostics", () => {
  it("records diagnostics on observations.recorded data", () => {
    const data = buildObservationsRecordedData([observation("aaaaaaaaaaaa")], "raw-1", "raw-0", {
      model: "diag-provider/diag-model",
      thinking: "high",
      usage,
    });
    if (!data) throw new Error("expected recorded data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("high");
    expect(data.usage).toEqual(usage);
    expect(isObservationsRecordedData(data)).toBe(true);
  });

  it("records diagnostics on reflections.recorded data", () => {
    const data = buildReflectionsRecordedData(
      [reflection("bbbbbbbbbbbb", ["aaaaaaaaaaaa"])],
      "raw-1",
      { model: "diag-provider/diag-model", thinking: "medium", usage },
    );
    if (!data) throw new Error("expected recorded data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("medium");
    expect(data.usage).toEqual(usage);
    expect(isReflectionsRecordedData(data)).toBe(true);
  });

  it("records diagnostics on observations.dropped data", () => {
    const data = buildObservationsDroppedData(["aaaaaaaaaaaa"], "raw-1", {
      model: "diag-provider/diag-model",
      thinking: "low",
      usage,
    });
    if (!data) throw new Error("expected dropped data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toEqual(usage);
    expect(isObservationsDroppedData(data)).toBe(true);
  });

  it("records diagnostics on observations.unanchored data", () => {
    const data = buildObservationsUnanchoredData([observation("aaaaaaaaaaaa")], {
      model: "diag-provider/diag-model",
      thinking: "low",
      usage,
    });
    if (!data) throw new Error("expected unanchored data");

    expect(data.model).toBe("diag-provider/diag-model");
    expect(data.thinking).toBe("low");
    expect(data.usage).toEqual(usage);
    expect(isObservationsUnanchoredData(data)).toBe(true);
  });

  it("keeps a valid record when its diagnostics are malformed", () => {
    const data = {
      observations: [observation("aaaaaaaaaaaa")],
      coversUpToId: "raw-1",
      model: 42,
      thinking: [],
      usage: { calls: "many" },
    };

    expect(isObservationsRecordedData(data)).toBe(true);
    expect(
      isObservationsRecordedEntry({
        type: "custom",
        id: "entry-1",
        customType: OM_OBSERVATIONS_RECORDED,
        data,
      }),
    ).toBe(true);
  });

  it("validates a complete usage snapshot", () => {
    expect(isWorkerUsage(usage)).toBe(true);
  });

  it.each([
    ["negative calls", { ...usage, calls: -1 }],
    ["non-finite duration", { ...usage, durationMs: Number.POSITIVE_INFINITY }],
    ["non-array modelsTried", { ...usage, modelsTried: "one" }],
    ["empty model name", { ...usage, modelsTried: [""] }],
  ])("rejects a usage snapshot with %s", (_label, candidate) => {
    expect(isWorkerUsage(candidate)).toBe(false);
  });
});
