/**
 * Observer input-budget calculation shared by checkpoint scheduling and chunk
 * fitting. Keeps the observer model window, output allowance, static prompt
 * overhead, turn headroom, previous state preamble, and safety margin priced
 * in one place.
 */
import type { Model } from "@earendil-works/pi-ai";
import { estimateStringTokens } from "../tokens.js";
import {
  MIN_WORKER_OUTPUT_ALLOWANCE_TOKENS,
  WORKER_SAFETY_MARGIN_TOKENS,
  WORKER_TURN_HEADROOM_TOKENS,
  workerInputBudget,
  workerOutputAllowance,
  workerOutputReserveTokens,
} from "../prompt-budget.js";

/** Headroom for later tool turns (tool call + receipt) in the observer loop. */
export const OBSERVER_TURN_HEADROOM_TOKENS = WORKER_TURN_HEADROOM_TOKENS;
/** Safety margin applied on top of every fit-check. */
export const OBSERVER_SAFETY_MARGIN_TOKENS = WORKER_SAFETY_MARGIN_TOKENS;
/** Minimum usable generation cap for tiny windows. */
export const OBSERVER_MIN_OUTPUT_ALLOWANCE_TOKENS = MIN_WORKER_OUTPUT_ALLOWANCE_TOKENS;
/** Floor for observer chunk fitting when enough budget exists. */
export const OBSERVER_MIN_CHUNK_TOKENS = 512;

export function observerOutputReserveTokens(model: Model<any> | undefined): number {
  return workerOutputReserveTokens(model);
}

/**
 * Output allowance sharing the observer model's window with its prompt.
 * Capped at a quarter of the window, floored at the minimum usable generation
 * cap, and never inflated past the model reserve.
 */
export function observerOutputAllowance(window: number, model: Model<any> | undefined): number {
  return workerOutputAllowance(window, model);
}

/** Largest prompt-input estimate the observer model can accept. */
export function observerInputBudget(window: number, model: Model<any> | undefined): number {
  return workerInputBudget(window, model);
}

export interface CheckpointObserverBudgetInput {
  window: number;
  model?: Model<any>;
  staticPromptTokens: number;
  priorStateText?: string;
  priorStateTokens?: number;
  safetyMarginTokens?: number;
  turnHeadroomTokens?: number;
}

export interface CheckpointObserverBudget {
  window: number;
  outputAllowance: number;
  inputBudget: number;
  staticPromptTokens: number;
  turnHeadroomTokens: number;
  safetyMarginTokens: number;
  priorStateTokens: number;
  /** Token budget available for the serialized new chunk. */
  usableChunkTokens: number;
}

export function checkpointObserverBudget(
  input: CheckpointObserverBudgetInput,
): CheckpointObserverBudget {
  const window = Number.isFinite(input.window) && input.window > 0 ? input.window : 128_000;
  const safetyMarginTokens = input.safetyMarginTokens ?? OBSERVER_SAFETY_MARGIN_TOKENS;
  const turnHeadroomTokens = input.turnHeadroomTokens ?? OBSERVER_TURN_HEADROOM_TOKENS;
  const outputAllowance = observerOutputAllowance(window, input.model);
  const inputBudget =
    input.safetyMarginTokens === undefined
      ? observerInputBudget(window, input.model)
      : Math.max(0, window - outputAllowance - safetyMarginTokens);
  const priorStateTokens =
    input.priorStateTokens ?? estimateStringTokens(input.priorStateText ?? "");
  const usableChunkTokens = Math.max(
    0,
    inputBudget - input.staticPromptTokens - turnHeadroomTokens - priorStateTokens,
  );
  return {
    window,
    outputAllowance,
    inputBudget,
    staticPromptTokens: input.staticPromptTokens,
    turnHeadroomTokens,
    safetyMarginTokens,
    priorStateTokens,
    usableChunkTokens,
  };
}

/**
 * Spacing at which a smaller observer window can no longer wait for the next
 * percentage-of-threshold checkpoint without accumulating a multi-chunk
 * backlog. Returns undefined when the budget is too small to hold any chunk.
 */
export function observerSpacingTokens(
  budget: Pick<CheckpointObserverBudget, "usableChunkTokens">,
): number | undefined {
  return budget.usableChunkTokens > 0 ? budget.usableChunkTokens : undefined;
}
