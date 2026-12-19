import { describe, expect, it } from "vitest";
import {
  checkpointObserverBudget,
  observerInputBudget,
  observerOutputAllowance,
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
