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
/** Minimum share of usable input reserved for the new conversation slice. */
export const OBSERVER_CHUNK_RESERVE_FRACTION = 0.25;

/**
 * Budget for rendered previous-checkpoint background in the observer prompt.
 * There is no fixed token cap: larger observer windows can carry every prior
 * checkpoint, while the newest chunk keeps at least 25% of usable input (or
 * half of a tiny window, floored by the chunk-fit minimum when possible).
 */
export function observerPreambleBudgetTokens(usableWithoutPreamble: number): number {
  if (!Number.isFinite(usableWithoutPreamble) || usableWithoutPreamble <= 0) return 0;
  const usable = Math.floor(usableWithoutPreamble);
  if (usable <= 0) return 0;
  const minChunk = Math.min(OBSERVER_MIN_CHUNK_TOKENS, Math.floor(usable * 0.5));
  const reserve = Math.max(minChunk, Math.floor(usable * OBSERVER_CHUNK_RESERVE_FRACTION));
  return Math.max(0, usable - reserve);
}

/** Rendered checkpoint summary budget relative to the effective threshold. */
export const CHECKPOINT_SUMMARY_BUDGET_FRACTION = 0.12;
export const MIN_CHECKPOINT_SUMMARY_BUDGET_TOKENS = 1_500;
export const MAX_CHECKPOINT_SUMMARY_BUDGET_TOKENS = 40_000;
export const DEFAULT_CHECKPOINT_SUMMARY_BUDGET_TOKENS = 6_000;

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
  /** Threshold-relative cap for observer generation output, when known. */
  summaryBudgetTokens?: number;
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
  const modelAllowance = observerOutputAllowance(window, input.model);
  const outputAllowance =
    typeof input.summaryBudgetTokens === "number" &&
    Number.isFinite(input.summaryBudgetTokens) &&
    input.summaryBudgetTokens > 0
      ? Math.max(1, Math.min(modelAllowance, Math.floor(input.summaryBudgetTokens)))
      : modelAllowance;
  const inputBudget = Math.max(0, window - outputAllowance - safetyMarginTokens);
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

/**
 * Resolve the rendered checkpoint summary budget. An explicit positive setting
 * wins; otherwise derive a threshold-relative target so larger-window sessions
 * can carry richer handoffs while small windows stay tight and safe.
 */
export function checkpointSummaryBudgetTokens(input: {
  threshold?: number;
  configured?: number;
}): number {
  const configured = input.configured;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const threshold = input.threshold;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) {
    return DEFAULT_CHECKPOINT_SUMMARY_BUDGET_TOKENS;
  }
  return Math.min(
    MAX_CHECKPOINT_SUMMARY_BUDGET_TOKENS,
    Math.max(
      MIN_CHECKPOINT_SUMMARY_BUDGET_TOKENS,
      Math.floor(threshold * CHECKPOINT_SUMMARY_BUDGET_FRACTION),
    ),
  );
}

/**
 * Hard deterministic bound for a rendered section/summary: when over budget,
 * keep a leading prefix that fits and append a recall/truncation marker.
 */
export function fitTextToTokens(text: string, maxTokens: number, marker: string): string {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0 || estimateStringTokens(text) <= maxTokens) {
    return text;
  }
  const suffix = `\n${marker}`;
  if (estimateStringTokens(suffix) > maxTokens) {
    // Degenerate budget smaller than the marker itself: truncate the marker.
    let lo = 0;
    let hi = suffix.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (estimateStringTokens(marker.slice(0, mid)) <= maxTokens) lo = mid;
      else hi = mid - 1;
    }
    return marker.slice(0, lo).trim();
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateStringTokens(text.slice(0, mid) + suffix) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo).replace(/\s+$/, "")}${suffix}`;
}
