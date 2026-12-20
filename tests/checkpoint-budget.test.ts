import { describe, expect, it } from "vitest";
import {
  checkpointObserverBudget,
  checkpointSummaryBudgetTokens,
  fitTextToTokens,
  observerInputBudget,
  observerOutputAllowance,
  observerPreambleBudgetTokens,
  observerSpacingTokens,
} from "../src/om/checkpoint/budget.js";
import { CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS } from "../src/om/checkpoint/observer.js";
import { workerStaticPromptTokens } from "../src/om/prompt-budget.js";

const largeModel = { maxTokens: 32_000 } as any;

describe("checkpoint observer budget", () => {
  it("caps output allowance at a quarter of the window", () => {
    expect(observerOutputAllowance(100_000, largeModel)).toBe(25_000);
    expect(observerOutputAllowance(200_000, largeModel)).toBe(32_000);
  });

  it("floors output allowance for tiny windows while respecting a smaller model reserve", () => {
    expect(observerOutputAllowance(4_000, largeModel)).toBe(1024);
    expect(observerOutputAllowance(2_000, { maxTokens: 500 } as any)).toBe(500);
  });

  it("prices the checkpoint observer prompt through the shared prompt-budget helper", () => {
    expect(CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS).toBeGreaterThan(0);
    expect(workerStaticPromptTokens("checkpoint")).toBe(CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS);
  });

  it("subtracts output allowance and safety margin from the input budget", () => {
    expect(observerInputBudget(100_000, largeModel)).toBe(100_000 - 25_000 - 1024);
  });

  it("substitutes static prompt, turn headroom, and prior state from usable chunk tokens", () => {
    const budget = checkpointObserverBudget({
      window: 100_000,
      model: largeModel,
      staticPromptTokens: 2000,
      priorStateText: "x".repeat(4000),
    });
    expect(budget.priorStateTokens).toBe(1000);
    expect(budget.usableChunkTokens).toBe(100_000 - 25_000 - 1024 - 2000 - 2048 - 1000);
    expect(observerSpacingTokens(budget)).toBe(budget.usableChunkTokens);
  });

  it("reports zero usable chunk tokens when static overhead exceeds a tiny window", () => {
    const budget = checkpointObserverBudget({
      window: 1000,
      model: largeModel,
      staticPromptTokens: 2000,
    });
    expect(budget.usableChunkTokens).toBe(0);
    expect(observerSpacingTokens(budget)).toBeUndefined();
  });
});

describe("observer background preamble budget", () => {
  it("scales with the observer window instead of hard-capping at 8k tokens", () => {
    expect(observerPreambleBudgetTokens(200_000)).toBe(150_000);
    expect(observerPreambleBudgetTokens(200_000)).toBeGreaterThan(8_000);
    expect(observerPreambleBudgetTokens(4_000)).toBe(3_000);
    expect(observerPreambleBudgetTokens(400)).toBe(200);
    expect(observerPreambleBudgetTokens(0)).toBe(0);
  });
});

describe("threshold-relative checkpoint summary budget", () => {
  it("derives 12% of the effective threshold with clamps and honors an explicit cap", () => {
    expect(checkpointSummaryBudgetTokens({ threshold: 128_000 })).toBe(15_360);
    expect(checkpointSummaryBudgetTokens({ threshold: 256_000 })).toBe(30_720);
    expect(checkpointSummaryBudgetTokens({ threshold: 512_000 })).toBe(40_000);
    expect(checkpointSummaryBudgetTokens({ threshold: 1_000 })).toBe(1_500);
    expect(checkpointSummaryBudgetTokens({ threshold: 256_000, configured: 9_000 })).toBe(9_000);
    expect(checkpointSummaryBudgetTokens({})).toBe(6_000);
  });

  it("caps observer output allowance by the summary budget when supplied", () => {
    const capped = checkpointObserverBudget({
      window: 100_000,
      model: largeModel,
      staticPromptTokens: 2_000,
      summaryBudgetTokens: 5_000,
    });
    expect(capped.outputAllowance).toBe(5_000);
    const normal = checkpointObserverBudget({
      window: 100_000,
      model: largeModel,
      staticPromptTokens: 2_000,
    });
    expect(normal.outputAllowance).toBe(25_000);
  });

  it("fits text to a token budget while preserving a truncation marker", () => {
    const text = "x".repeat(20_000);
    const fitted = fitTextToTokens(text, 100, "[truncated for budget]");
    expect(fitted).toContain("[truncated for budget]");
    expect(fitted.length).toBeLessThan(text.length);
  });
});
