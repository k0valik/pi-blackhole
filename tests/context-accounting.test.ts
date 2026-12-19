import { describe, expect, it } from "vitest";
import {
  contextAccountingDebug,
  estimateContextTokens,
  measureContextUsage,
  SELF_COMPACT_ELIGIBLE_FRACTION,
} from "../src/om/context-accounting.js";
import { estimateEntryTokens, estimateStringTokens } from "../src/om/tokens.js";
import type { Entry } from "../src/om/ledger/types.js";

const baseConfig = {
  compactAfterPreset: "default",
};

function userMessage(id: string, chars = 40): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: "x".repeat(chars), timestamp: 1 },
  };
}

function assistantWithUsage(
  id: string,
  totalTokens: number,
  extra: { provider?: string; model?: string } = {},
): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: {
      role: "assistant",
      content: [],
      stopReason: "stop",
      usage: { totalTokens },
      ...extra,
      timestamp: 1,
    },
  };
}

function compactionEntry(id: string, summary: string, firstKeptEntryId?: string): Entry {
  return {
    type: "compaction",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    summary,
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
  };
}

describe("measureContextUsage", () => {
  it("uses trusted provider usage plus trailing transcript estimate", () => {
    const first = userMessage("u1", 20);
    const assistant = assistantWithUsage("a1", 5000, { provider: "test", model: "m1" });
    const trailing = userMessage("u2", 400);
    const model = { provider: "test", id: "m1", contextWindow: 100_000 };
    const measured = measureContextUsage([first, assistant, trailing], baseConfig, model as any);
    expect(measured.source).toBe("provider-usage");
    expect(measured.providerUsageTokens).toBe(5000);
    expect(measured.tokens).toBe(5000 + estimateEntryTokens(trailing));
    expect(measured.tokens).toBeGreaterThan(measured.estimatedTokens);
  });

  it("falls back to the transcript estimator when no provider usage exists", () => {
    const entries = [userMessage("u1", 400), userMessage("u2", 800)];
    const model = { provider: "test", id: "m1", contextWindow: 100_000 };
    const measured = measureContextUsage(entries, baseConfig, model as any);
    expect(measured.source).toBe("estimator");
    expect(measured.providerUsageTokens).toBeUndefined();
    expect(measured.tokens).toBe(
      estimateEntryTokens(entries[0]!) + estimateEntryTokens(entries[1]!),
    );
  });

  it("ignores usage from before the latest compaction", () => {
    const oldAssistant = assistantWithUsage("a0", 90_000, { provider: "test", model: "m1" });
    const compaction = compactionEntry("c1", "old summary", "kept");
    const kept = userMessage("kept", 120);
    const model = { provider: "test", id: "m1", contextWindow: 100_000 };
    const entries = [oldAssistant, compaction, kept];
    const measured = measureContextUsage(entries, baseConfig, model as any);
    expect(measured.source).toBe("estimator");
    expect(measured.providerUsageTokens).toBeUndefined();
    expect(measured.tokens).toBe(estimateStringTokens("old summary") + estimateEntryTokens(kept));
  });

  it("rejects a usage baseline from another model and re-derives the threshold for the new window", () => {
    const assistant = assistantWithUsage("a1", 5000, { provider: "test", model: "m1" });
    const entries = [userMessage("u1", 40), assistant];
    const oldModel = { provider: "test", id: "m1", contextWindow: 100_000 };
    const newModel = { provider: "test", id: "m2", contextWindow: 200_000 };
    const oldMeasured = measureContextUsage(entries, baseConfig, oldModel as any);
    const newMeasured = measureContextUsage(entries, baseConfig, newModel as any);
    expect(oldMeasured.source).toBe("provider-usage");
    expect(newMeasured.source).toBe("estimator");
    expect(newMeasured.window).toBe(200_000);
    expect(newMeasured.threshold).not.toBe(oldMeasured.threshold);
  });

  it("rejects legacy usage when a later model_change switches to another model", () => {
    const assistant = assistantWithUsage("a1", 5000);
    const modelChange: Entry = {
      type: "model_change",
      id: "mc1",
      provider: "test",
      modelId: "m2",
    } as unknown as Entry;
    const entries = [userMessage("u1", 40), assistant, modelChange];
    const model = { provider: "test", id: "m1", contextWindow: 100_000 };
    const measured = measureContextUsage(entries, baseConfig, model as any);
    expect(measured.source).toBe("estimator");
  });

  it("computes self-compact eligibility at 50% of the composed threshold", () => {
    const config = { compactAfterTokens: 1000, compactAfterPreset: "default" };
    const model = { provider: "test", id: "m1", contextWindow: 200_000 };
    const below = measureContextUsage([assistantWithUsage("a1", 499)], config, model as any);
    const at = measureContextUsage([assistantWithUsage("a2", 500)], config, model as any);
    expect(SELF_COMPACT_ELIGIBLE_FRACTION).toBe(0.5);
    expect(below.threshold).toBe(1000);
    expect(below.selfCompactEligibleAt).toBe(500);
    expect(below.selfCompactEligible).toBe(false);
    expect(at.selfCompactEligible).toBe(true);
  });

  it("exposes threshold composition and usage diagnostics", () => {
    const model = { provider: "test", id: "m1", contextWindow: 200_000 };
    const measured = measureContextUsage(
      [assistantWithUsage("a1", 60_000)],
      { compactAfterTokens: 100_000, compactAfterRatio: 0.8, compactReserveTokens: 40_000 },
      model as any,
    );
    expect(measured.window).toBe(200_000);
    expect(measured.thresholdInfo).toMatchObject({
      ratio: 0.8,
      ratioSource: "compactAfterRatio",
      candidates: { cap: 100_000, ratio: 160_000, reserve: 160_000 },
      threshold: 100_000,
    });
    expect(contextAccountingDebug(measured)).toMatchObject({
      tokens: 60_000,
      source: "provider-usage",
      window: 200_000,
      threshold: 100_000,
      selfCompactEligible: true,
    });
  });

  it("estimates the retained tail plus compaction summary without a usable firstKeptEntryId", () => {
    const entries = [compactionEntry("c1", "summary"), userMessage("u2", 400)];
    expect(estimateContextTokens(entries)).toBe(
      estimateStringTokens("summary") + estimateEntryTokens(entries[1]!),
    );
  });
});
