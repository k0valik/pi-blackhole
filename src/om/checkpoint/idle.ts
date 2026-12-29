/**
 * Opt-in after-expiry idle compaction.
 *
 * When a run settles with context near the effective threshold, arm a timer for
 * the estimated prompt-cache expiry of the active session model. The deadline
 * is derived from the last cache use on the active branch (a successful
 * assistant request or a pi `cache_warm` usage entry) plus the declared model
 * TTL (or the configured `idleCompactionCacheTtlMs` heuristic). Idle compaction
 * fires AFTER expiry, deterministically using existing checkpoints/VCC
 * fallback: no extra model call, no warm-up, and no prefix replay (after expiry
 * there is no warm prefix to reuse).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesSkippedProvider } from "../../core/provider-skip.js";
import { MAX_TIMER_DELAY_MS } from "../../core/config-env.js";
import type { Entry } from "../ledger/types.js";
import { measureContextUsage, type ContextUsageMeasurement } from "../context-accounting.js";
import {
  autoCompactionSkipReason,
  recordMidRunFailure,
  resetMidRunRetry,
} from "../compaction-trigger.js";
import { isCompactionEligible } from "../inline-compaction.js";
import { debugLog } from "../debug-log.js";
import type { Runtime, RuntimeGeneration } from "../runtime.js";

export const DEFAULT_IDLE_COMPACTION_MIN_FRACTION = 0.85;

export interface IdleCompactionConfig {
  idleCompaction: boolean;
  idleCompactionMinFraction: number;
  idleCompactionCacheTtlMs?: number;
  /** @deprecated Legacy alias for idleCompactionCacheTtlMs. */
  idleCompactionAfterMs?: number;
}

export type IdleCompactionDecisionReason =
  | "disabled"
  | "below_fraction"
  | "unknown_cache_ttl"
  | "cache_disabled"
  | "not_idle_long_enough"
  | "no_cache_use";

export interface IdleCompactionDecision {
  eligible: boolean;
  reason?: IdleCompactionDecisionReason;
  requiredIdleMs?: number;
  idleMs?: number;
  source?: "configured" | "cache-ttl";
  cacheTtlMs?: number;
  minFraction: number;
  fractionOfThreshold: number;
}

export interface IdleCompactionEvaluationInput {
  config: IdleCompactionConfig;
  measurement: Pick<ContextUsageMeasurement, "tokens" | "threshold">;
  model?: unknown;
  lastActivityAt?: number;
  now?: number;
  env?: { PI_CACHE_RETENTION?: string };
  /** Effective config retention (overrides env when set). */
  retention?: string;
}

function normalizedMinFraction(value: number): number {
  return Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : DEFAULT_IDLE_COMPACTION_MIN_FRACTION;
}

function effectiveTier(
  env?: { PI_CACHE_RETENTION?: string },
  retention?: string,
): "none" | "short" | "long" {
  const raw = (retention ?? env?.PI_CACHE_RETENTION ?? "").trim().toLowerCase();
  return raw === "long" ? "long" : raw === "none" ? "none" : "short";
}

/**
 * Prompt-cache TTL for the active session model, in ms. Mirrors pi's own
 * retention resolution: explicit `long` uses the long tier, `none` disables
 * caching, otherwise short is the default. Unknown/invalid metadata returns
 * undefined so callers fall back to the configured heuristic or stay off.
 */
export function resolveSessionCacheTtlMs(
  model: unknown,
  env: { PI_CACHE_RETENTION?: string } = process.env,
  retention?: string,
): number | undefined {
  const tier = effectiveTier(env, retention);
  if (tier === "none") return undefined;
  const promptCache = (model as { promptCache?: { short?: unknown; long?: unknown } } | undefined)
    ?.promptCache;
  const seconds = promptCache?.[tier];
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.floor(seconds * 1000)
    : undefined;
}

export function resolveIdleCompactionDelayMs(
  config: Pick<IdleCompactionConfig, "idleCompactionCacheTtlMs" | "idleCompactionAfterMs">,
  model: unknown,
  env?: { PI_CACHE_RETENTION?: string },
  retention?: string,
):
  | { requiredIdleMs: number; source: "configured" }
  | { requiredIdleMs: number; source: "cache-ttl"; cacheTtlMs: number }
  | { reason: "unknown_cache_ttl" | "cache_disabled" } {
  if (effectiveTier(env, retention) === "none") return { reason: "cache_disabled" };
  const declared = resolveSessionCacheTtlMs(model, env, retention);
  if (declared !== undefined) {
    return { requiredIdleMs: declared, source: "cache-ttl", cacheTtlMs: declared };
  }
  const configured =
    typeof config.idleCompactionCacheTtlMs === "number" &&
    Number.isFinite(config.idleCompactionCacheTtlMs) &&
    config.idleCompactionCacheTtlMs > 0
      ? config.idleCompactionCacheTtlMs
      : config.idleCompactionAfterMs;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    const bounded = Math.min(Math.floor(configured), MAX_TIMER_DELAY_MS);
    return { requiredIdleMs: bounded, source: "configured" };
  }
  return { reason: "unknown_cache_ttl" };
}

export function evaluateIdleCompaction(
  input: IdleCompactionEvaluationInput,
): IdleCompactionDecision {
  const minFraction = normalizedMinFraction(input.config.idleCompactionMinFraction);
  const fractionOfThreshold =
    input.measurement.threshold > 0 ? input.measurement.tokens / input.measurement.threshold : 0;
  if (!input.config.idleCompaction) {
    return { eligible: false, reason: "disabled", minFraction, fractionOfThreshold };
  }
  if (fractionOfThreshold < minFraction) {
    return { eligible: false, reason: "below_fraction", minFraction, fractionOfThreshold };
  }
  const delay = resolveIdleCompactionDelayMs(input.config, input.model, input.env, input.retention);
  if ("reason" in delay) {
    return { eligible: false, reason: delay.reason, minFraction, fractionOfThreshold };
  }
  const now = input.now ?? Date.now();
  const idleMs = input.lastActivityAt === undefined ? 0 : Math.max(0, now - input.lastActivityAt);
  const base = {
    requiredIdleMs: delay.requiredIdleMs,
    idleMs,
    source: delay.source,
    ...(delay.source === "cache-ttl" ? { cacheTtlMs: delay.cacheTtlMs } : {}),
    minFraction,
    fractionOfThreshold,
  };
  if (input.lastActivityAt === undefined) {
    return { eligible: false, reason: "no_cache_use", ...base };
  }
  if (idleMs < delay.requiredIdleMs) {
    return { eligible: false, reason: "not_idle_long_enough", ...base };
  }
  return { eligible: true, ...base };
}

function parseTimeMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function matchesActiveModel(provider: unknown, modelId: unknown, activeModel: unknown): boolean {
  const active = activeModel as { provider?: unknown; id?: unknown } | undefined;
  if (!active?.provider && !active?.id) return true;
  if (provider === undefined && modelId === undefined) return true;
  if (active.provider !== undefined && provider !== undefined && active.provider !== provider) {
    return false;
  }
  if (active.id !== undefined && modelId !== undefined && active.id !== modelId) return false;
  return true;
}

/**
 * Most recent cache use on the active branch after the latest compaction and
 * model/thinking boundary. Counts successful/aborted assistant replies (request
 * start time) and pi `cache_warm` usage entries for the active model; failed
 * error replies do not count. Entries before the latest compaction belong to
 * the old prefix and are ignored.
 */
export function findLastCacheUse(
  entries: readonly Entry[],
  model?: unknown,
): { lastUseAt?: number; source?: "assistant" | "cache_warm" } {
  let boundary = -1;
  for (let i = 0; i < entries.length; i++) {
    const type = (entries[i] as { type?: string }).type;
    if (type === "compaction" || type === "model_change" || type === "thinking_level_change") {
      boundary = i;
    }
  }
  let best: { lastUseAt?: number; source?: "assistant" | "cache_warm" } = {};
  for (let i = boundary + 1; i < entries.length; i++) {
    const entry = entries[i] as any;
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      if (entry.message.stopReason === "error") continue;
      if (!matchesActiveModel(entry.message.provider, entry.message.model, model)) continue;
      const at = Math.max(
        parseTimeMs(entry.timestamp) ?? 0,
        parseTimeMs(entry.message.timestamp) ?? 0,
      );
      if (at > 0 && (best.lastUseAt === undefined || at > best.lastUseAt)) {
        best = { lastUseAt: at, source: "assistant" };
      }
      continue;
    }
    if (entry?.type === "usage" && entry.kind === "cache_warm") {
      if (!matchesActiveModel(entry.provider, entry.model, model)) continue;
      const at = parseTimeMs(entry.timestamp);
      if (at !== undefined && (best.lastUseAt === undefined || at > best.lastUseAt)) {
        best = { lastUseAt: at, source: "cache_warm" };
      }
    }
  }
  return best;
}

export interface IdleCompactionCtx {
  cwd?: string;
  hasUI?: boolean;
  ui?: { notify: (message: string, type?: "info" | "warning" | "error") => void };
  model?: unknown;
  isIdle?: () => boolean;
  isBusy?: () => boolean;
  hasPendingMessages?: () => boolean;
  compact: (options?: {
    onComplete?: (result?: unknown) => void;
    onError?: (error: { message: string }) => void;
  }) => void;
  sessionManager: {
    getBranch: () => unknown;
    getSessionId: () => string;
    isPersisted?: () => boolean;
  };
}

function sessionIdOf(ctx: IdleCompactionCtx): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

function notifyIdleError(ctx: IdleCompactionCtx, message: string): void {
  if (!ctx.hasUI) return;
  try {
    ctx.ui?.notify(`Observational memory: ${message}`, "warning");
  } catch {
    // Stale UI context — harmless.
  }
}

export function registerIdleCompactionTrigger(pi: ExtensionAPI, runtime: Runtime): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerSessionId: string | undefined;
  let timerGeneration: RuntimeGeneration | undefined;
  let timerCacheUseAt: number | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    timerSessionId = undefined;
    timerGeneration = undefined;
    timerCacheUseAt = undefined;
  };

  const dbg = (event: string, data?: Record<string, unknown>) => {
    debugLog(event, data, runtime.config.debugLog === true);
  };

  const scheduleFire = (
    ctx: IdleCompactionCtx,
    sessionId: string,
    generation: RuntimeGeneration,
    cacheUseAt: number,
    deadline: number,
  ): void => {
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, deadline - Date.now()));
    timerSessionId = sessionId;
    timerGeneration = generation;
    timerCacheUseAt = cacheUseAt;
    timer = setTimeout(() => {
      timer = undefined;
      void fire(ctx);
    }, delayMs);
    timer.unref?.();
    dbg("idle_compaction.armed", { sessionId, delayMs, cacheUseAt, deadline });
  };

  const armAfterSettled = (ctx: IdleCompactionCtx): void => {
    clearTimer();
    try {
      runtime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
      if (
        typeof runtime.isCompactionEnabled === "function" &&
        !runtime.isCompactionEnabled(ctx as any)
      ) {
        dbg("idle_compaction.skip", { reason: "subagent" });
        return;
      }
      if (!runtime.config.idleCompaction) {
        dbg("idle_compaction.skip", { reason: "disabled" });
        return;
      }
      const skipReason = autoCompactionSkipReason(runtime);
      if (skipReason) {
        dbg("idle_compaction.skip", { reason: skipReason });
        return;
      }
      if (matchesSkippedProvider(runtime.config, ctx.model)) {
        dbg("idle_compaction.skip", { reason: "provider_skipped" });
        return;
      }
      if (ctx.sessionManager.isPersisted?.() === false) {
        dbg("idle_compaction.skip", { reason: "non_persisted" });
        return;
      }
      if (ctx.isIdle?.() === false) {
        dbg("idle_compaction.skip", { reason: "not_idle" });
        return;
      }
      if (ctx.hasPendingMessages?.() === true) {
        dbg("idle_compaction.skip", { reason: "pending_messages" });
        return;
      }
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const sessionId = sessionIdOf(ctx);
      if (!sessionId) return;
      const baseline = findLastCacheUse(entries, ctx.model);
      if (baseline.lastUseAt === undefined) {
        dbg("idle_compaction.skip", { reason: "no_cache_use" });
        return;
      }
      const now = Date.now();
      const measurement = measureContextUsage(entries, runtime.config, ctx.model as any);
      const minFraction = normalizedMinFraction(runtime.config.idleCompactionMinFraction);
      const fraction = measurement.threshold > 0 ? measurement.tokens / measurement.threshold : 0;
      if (fraction < minFraction) {
        dbg("idle_compaction.skip", {
          reason: "below_fraction",
          fractionOfThreshold: Number(fraction.toFixed(3)),
          minFraction,
        });
        return;
      }
      const delay = resolveIdleCompactionDelayMs(
        runtime.config,
        ctx.model,
        undefined,
        runtime.config.cacheRetention,
      );
      if ("reason" in delay) {
        dbg("idle_compaction.skip", { reason: delay.reason, fractionOfThreshold: fraction });
        return;
      }
      const deadline = baseline.lastUseAt + delay.requiredIdleMs;
      const generation = runtime.captureGeneration(sessionId);
      dbg("idle_compaction.plan", {
        sessionId,
        requiredIdleMs: delay.requiredIdleMs,
        source: delay.source,
        cacheTtlMs: "cacheTtlMs" in delay ? delay.cacheTtlMs : undefined,
        lastUseAt: baseline.lastUseAt,
        lastUseSource: baseline.source,
        deadline,
        now,
        fractionOfThreshold: Number(fraction.toFixed(3)),
        minFraction,
      });
      scheduleFire(ctx, sessionId, generation, baseline.lastUseAt, deadline);
    } catch {
      clearTimer();
    }
  };

  const fire = async (ctx: IdleCompactionCtx): Promise<void> => {
    const expectedSessionId = timerSessionId;
    const expectedGeneration = timerGeneration;
    const expectedCacheUseAt = timerCacheUseAt;
    timerSessionId = undefined;
    timerGeneration = undefined;
    timerCacheUseAt = undefined;
    try {
      if (
        runtime.config.compaction === "off" ||
        runtime.config.compaction === "manual" ||
        runtime.config.compactionEngine === "pi-default"
      ) {
        dbg("idle_compaction.skip", { reason: "compaction_mode" });
        return;
      }
      if (
        typeof runtime.isCompactionEnabled === "function" &&
        !runtime.isCompactionEnabled(ctx as any)
      ) {
        dbg("idle_compaction.skip", { reason: "subagent" });
        return;
      }
      if (!runtime.config.idleCompaction) {
        dbg("idle_compaction.skip", { reason: "disabled" });
        return;
      }
      const skipReason = autoCompactionSkipReason(runtime);
      if (skipReason) {
        dbg("idle_compaction.skip", { reason: skipReason });
        return;
      }
      if (matchesSkippedProvider(runtime.config, ctx.model)) {
        dbg("idle_compaction.skip", { reason: "provider_skipped" });
        return;
      }
      const sessionId = sessionIdOf(ctx);
      if (!sessionId || sessionId !== expectedSessionId) {
        dbg("idle_compaction.skip", { reason: "session_changed" });
        return;
      }
      if (expectedGeneration && !runtime.isGenerationActive(expectedGeneration)) {
        dbg("idle_compaction.skip", { reason: "stale_generation" });
        return;
      }
      if (ctx.isIdle?.() === false || ctx.isBusy?.() === true) {
        dbg("idle_compaction.skip", { reason: "not_idle" });
        return;
      }
      if (ctx.hasPendingMessages?.() === true) {
        dbg("idle_compaction.skip", { reason: "pending_messages" });
        return;
      }
      if (runtime.compactInFlight) {
        dbg("idle_compaction.skip", { reason: "compactInFlight" });
        return;
      }
      if (runtime.pendingSelfCompact?.sessionId === sessionId) {
        dbg("idle_compaction.skip", { reason: "self_compact_pending" });
        return;
      }
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const baseline = findLastCacheUse(entries, ctx.model);
      if (baseline.lastUseAt === undefined) {
        dbg("idle_compaction.skip", { reason: "no_cache_use" });
        return;
      }
      if (expectedCacheUseAt !== undefined && baseline.lastUseAt > expectedCacheUseAt) {
        // A cache refresh (cache_warm) or newer real request moved the deadline.
        dbg("idle_compaction.rearm", {
          sessionId,
          previousCacheUseAt: expectedCacheUseAt,
          nextCacheUseAt: baseline.lastUseAt,
          source: baseline.source,
        });
        armAfterSettled(ctx);
        return;
      }
      const measurement = measureContextUsage(entries, runtime.config, ctx.model as any);
      const decision = evaluateIdleCompaction({
        config: runtime.config,
        measurement,
        model: ctx.model,
        lastActivityAt: baseline.lastUseAt,
        now: Date.now(),
        retention: runtime.config.cacheRetention,
      });
      dbg("idle_compaction.evaluate", {
        eligible: decision.eligible,
        reason: decision.reason,
        fractionOfThreshold: Number(decision.fractionOfThreshold.toFixed(3)),
        minFraction: decision.minFraction,
        idleMs: decision.idleMs,
        requiredIdleMs: decision.requiredIdleMs,
        source: decision.source,
        cacheTtlMs: decision.cacheTtlMs,
      });
      if (!decision.eligible) {
        if (decision.reason === "not_idle_long_enough" && decision.requiredIdleMs !== undefined) {
          const remaining = Math.max(0, decision.requiredIdleMs - (decision.idleMs ?? 0));
          const generation = runtime.captureGeneration(sessionId);
          scheduleFire(ctx, sessionId, generation, baseline.lastUseAt, Date.now() + remaining);
        }
        return;
      }
      if (!isCompactionEligible(ctx.sessionManager, entries, undefined, ctx.model as any)) {
        dbg("idle_compaction.skip", { reason: "not_eligible" });
        return;
      }
      runtime.compactInFlight = true;
      runtime.idleCompactionActive = true;
      if (runtime.activeCheckpointObserver?.sessionId === sessionId) {
        const outcome = await runtime.waitForActiveCheckpointObserver(
          sessionId,
          runtime.config.observerGraceTimeoutMs,
        );
        dbg("idle_compaction.observer_grace", { sessionId, outcome });
        if (expectedGeneration && !runtime.isGenerationActive(expectedGeneration)) {
          runtime.compactInFlight = false;
          runtime.idleCompactionActive = false;
          dbg("idle_compaction.skip", { reason: "stale_generation" });
          return;
        }
      }
      dbg("idle_compaction.compacting", {
        sessionId,
        idleMs: decision.idleMs,
        requiredIdleMs: decision.requiredIdleMs,
        source: decision.source,
        cacheTtlMs: decision.cacheTtlMs,
        fractionOfThreshold: Number(decision.fractionOfThreshold.toFixed(3)),
      });
      ctx.compact({
        onComplete: () => {
          runtime.compactInFlight = false;
          runtime.idleCompactionActive = false;
          runtime.suppressCacheWarmingUntilNextTurn = true;
          resetMidRunRetry(runtime);
          dbg("idle_compaction.complete", { sessionId });
          runtime.tryEmitInfo(
            ctx.hasUI === true,
            ctx.ui,
            "Observational memory: idle compaction complete",
          );
        },
        onError: (error) => {
          runtime.compactInFlight = false;
          runtime.idleCompactionActive = false;
          const message = error?.message ?? String(error);
          const delay = recordMidRunFailure(runtime);
          dbg("idle_compaction.error", {
            sessionId,
            message,
            failures: runtime.midRunCompactionRetry.failures,
            retryAfter: runtime.midRunCompactionRetry.retryAfter,
          });
          if (message !== "Compaction cancelled") {
            notifyIdleError(ctx, `idle compaction failed: ${message}`);
          }
          void delay;
        },
      });
    } catch (error) {
      runtime.compactInFlight = false;
      runtime.idleCompactionActive = false;
      dbg("idle_compaction.error", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // Suppress pi's own idle cache warming of the fresh compacted prefix after
  // idle compaction, until the next real turn.
  pi.on("cache_warming_decision", () => {
    if (runtime.suppressCacheWarmingUntilNextTurn) return { action: "stop" } as any;
    return undefined;
  });

  pi.on("session_start", () => {
    clearTimer();
    runtime.idleCompactionActive = false;
    runtime.suppressCacheWarmingUntilNextTurn = false;
  });
  pi.on("session_shutdown", () => {
    clearTimer();
    runtime.idleCompactionActive = false;
  });
  pi.on("agent_start", () => {
    clearTimer();
    runtime.suppressCacheWarmingUntilNextTurn = false;
  });
  pi.on("agent_settled", (event, ctx) => {
    if ((event as { aborted?: unknown } | undefined)?.aborted === true) {
      clearTimer();
      return;
    }
    armAfterSettled(ctx as unknown as IdleCompactionCtx);
  });
  pi.on("session_compact", () => {
    clearTimer();
  });
  pi.on("session_tree", () => {
    clearTimer();
  });
}
