/**
 * Shared context-accounting foundation for compaction and checkpoint scheduling.
 *
 * Measures the current session context from the latest trusted provider usage
 * when it belongs to the active model, otherwise falls back to a conservative
 * transcript estimate. Threshold resolution composes cap/ratio/reserve bounds
 * and is re-derived from the active model on every evaluation.
 */
import type { Model } from "@earendil-works/pi-ai";
import type { Entry } from "./ledger/types.js";
import {
  entryIndexForId,
  findLastCompactionIndex,
  lastValidUsageIndex,
  rawTokensAfterIndex,
} from "./ledger/progress.js";
import { estimateStringTokens, getUsageTokens } from "./tokens.js";
import {
  resolveCompactThreshold,
  sessionContextWindow,
  type CompactThresholdConfig,
  type ResolvedCompactThreshold,
  type SessionWindowConfig,
} from "./model-budget.js";

export const SELF_COMPACT_ELIGIBLE_FRACTION = 0.5;

export type ContextUsageSource = "provider-usage" | "estimator";

export interface ContextUsageMeasurement {
  /** Current context tokens used for threshold comparisons. */
  tokens: number;
  source: ContextUsageSource;
  /** Trusted provider usage when source is provider-usage. */
  providerUsageTokens?: number;
  /** Conservative transcript estimate (independent of provider usage). */
  estimatedTokens: number;
  window: number;
  threshold: number;
  thresholdInfo: ResolvedCompactThreshold;
  /** tokens / threshold, clamped to >= 0 (0 when threshold is 0, defensive). */
  fractionOfThreshold: number;
  selfCompactEligibleAt: number;
  selfCompactEligible: boolean;
}

export interface ContextAccountingOptions {
  selfCompactEligibleFraction?: number;
}

function modelIdentity(model: Model<any> | undefined): {
  provider?: string;
  id?: string;
} {
  if (!model || typeof model !== "object") return {};
  const record = model as { provider?: unknown; id?: unknown };
  return {
    provider: typeof record.provider === "string" ? record.provider : undefined,
    id: typeof record.id === "string" ? record.id : undefined,
  };
}

/**
 * A provider usage baseline is trustworthy for the active model when the
 * assistant message names the same model and no later model_change switched
 * away from it. Older/legacy messages without provider/model metadata stay
 * usable unless a later model_change proves incompatibility.
 */
function usageMatchesActiveModel(
  entries: Entry[],
  usageIndex: number,
  model: Model<any> | undefined,
): boolean {
  const active = modelIdentity(model);
  if (!active.provider && !active.id) return true;
  const message = entries[usageIndex]?.message as
    | { provider?: unknown; model?: unknown }
    | undefined;
  const usageProvider = typeof message?.provider === "string" ? message.provider : undefined;
  const usageModel = typeof message?.model === "string" ? message.model : undefined;
  if (active.provider && usageProvider && usageProvider !== active.provider) return false;
  if (active.id && usageModel && usageModel !== active.id) return false;
  for (let i = usageIndex + 1; i < entries.length; i++) {
    const entry = entries[i] as unknown as {
      type?: unknown;
      provider?: unknown;
      modelId?: unknown;
      model?: unknown;
    };
    if (entry?.type !== "model_change") continue;
    const provider = typeof entry.provider === "string" ? entry.provider : undefined;
    const modelId =
      typeof entry.modelId === "string"
        ? entry.modelId
        : typeof entry.model === "string"
          ? entry.model
          : undefined;
    if (active.provider && provider && provider !== active.provider) return false;
    if (active.id && modelId && modelId !== active.id) return false;
  }
  return true;
}

/**
 * Conservative transcript estimate of the current context: retained tail after
 * the latest compaction plus the compaction summary itself. Falls back to all
 * source entries from the branch root when no compaction exists.
 */
export function estimateContextTokens(entries: Entry[]): number {
  const compactionIndex = findLastCompactionIndex(entries);
  if (compactionIndex === -1) return rawTokensAfterIndex(entries, -1);
  const compaction = entries[compactionIndex];
  const summaryTokens =
    typeof compaction?.summary === "string" ? estimateStringTokens(compaction.summary) : 0;
  const firstKeptId =
    typeof compaction?.firstKeptEntryId === "string" ? compaction.firstKeptEntryId : undefined;
  const firstKeptIndex = firstKeptId ? entryIndexForId(entries, firstKeptId) : -1;
  if (firstKeptIndex >= 0) {
    return summaryTokens + rawTokensAfterIndex(entries, firstKeptIndex - 1);
  }
  return summaryTokens + rawTokensAfterIndex(entries, compactionIndex);
}

export function measureContextUsage(
  entries: Entry[],
  config: CompactThresholdConfig & SessionWindowConfig,
  model: Model<any> | undefined,
  options: ContextAccountingOptions = {},
): ContextUsageMeasurement {
  const window = sessionContextWindow(model, config);
  const thresholdInfo = resolveCompactThreshold(config, window);
  const threshold = thresholdInfo.threshold;
  const estimatedTokens = estimateContextTokens(entries);

  const compactionIndex = findLastCompactionIndex(entries);
  const scanStart = compactionIndex === -1 ? 0 : compactionIndex + 1;
  const usageIndex = lastValidUsageIndex(entries, entries.length - 1, scanStart);
  let tokens = estimatedTokens;
  let source: ContextUsageSource = "estimator";
  let providerUsageTokens: number | undefined;
  if (usageIndex >= 0 && usageMatchesActiveModel(entries, usageIndex, model)) {
    const usage = getUsageTokens(entries[usageIndex].message);
    if (usage !== undefined) {
      providerUsageTokens = usage;
      tokens = usage + rawTokensAfterIndex(entries, usageIndex);
      source = "provider-usage";
    }
  }

  const eligibleFraction = options.selfCompactEligibleFraction ?? SELF_COMPACT_ELIGIBLE_FRACTION;
  const selfCompactEligibleAt = Math.max(1, Math.floor(threshold * eligibleFraction));
  return {
    tokens,
    source,
    ...(providerUsageTokens !== undefined ? { providerUsageTokens } : {}),
    estimatedTokens,
    window,
    threshold,
    thresholdInfo,
    fractionOfThreshold: threshold > 0 ? tokens / threshold : 0,
    selfCompactEligibleAt,
    selfCompactEligible: tokens >= selfCompactEligibleAt,
  };
}

/** Compact debug-log payload for context/threshold decisions. */
export function contextAccountingDebug(
  measurement: ContextUsageMeasurement,
): Record<string, unknown> {
  return {
    tokens: measurement.tokens,
    source: measurement.source,
    estimatedTokens: measurement.estimatedTokens,
    ...(measurement.providerUsageTokens !== undefined
      ? { providerUsageTokens: measurement.providerUsageTokens }
      : {}),
    window: measurement.window,
    threshold: measurement.threshold,
    ratio: measurement.thresholdInfo.ratio,
    ratioSource: measurement.thresholdInfo.ratioSource,
    candidates: measurement.thresholdInfo.candidates,
    fractionOfThreshold: Number(measurement.fractionOfThreshold.toFixed(3)),
    selfCompactEligible: measurement.selfCompactEligible,
    selfCompactEligibleAt: measurement.selfCompactEligibleAt,
  };
}
