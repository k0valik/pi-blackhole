/**
 * Opt-in idle/cache-aware compaction.
 *
 * When a run settles with context near the effective threshold, arm a timer for
 * the active model's prompt-cache TTL (or an explicit configured delay). If the
 * session stays idle that long, compact deterministically using existing
 * checkpoints/VCC fallback: the next real request then starts from the smaller
 * compacted context instead of paying a cold full-context prefill after the
 * cache entry has expired. No extra model call is made by this trigger.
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
  idleCompactionAfterMs?: number;
}

export type IdleCompactionDecisionReason =
  | "disabled"
  | "below_fraction"
  | "unknown_cache_ttl"
  | "not_idle_long_enough";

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
}

function normalizedMinFraction(value: number): number {
  return Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : DEFAULT_IDLE_COMPACTION_MIN_FRACTION;
}

/**
 * Prompt-cache TTL for the active session model, in ms. Mirrors pi's own
 * retention resolution: an explicit `PI_CACHE_RETENTION=long` uses the long
 * tier; `none` disables caching; otherwise short is the default. Unknown or
 * invalid model metadata returns undefined so callers leave the feature off.
 */
export function resolveSessionCacheTtlMs(
  model: unknown,
  env: { PI_CACHE_RETENTION?: string } = process.env,
): number | undefined {
  const tierRaw = env?.PI_CACHE_RETENTION?.trim().toLowerCase();
  const tier = tierRaw === "long" ? "long" : tierRaw === "none" ? "none" : "short";
  if (tier === "none") return undefined;
  const promptCache = (model as { promptCache?: { short?: unknown; long?: unknown } } | undefined)
    ?.promptCache;
  const seconds = promptCache?.[tier];
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.floor(seconds * 1000)
    : undefined;
}

export function resolveIdleCompactionDelayMs(
  config: Pick<IdleCompactionConfig, "idleCompactionAfterMs">,
  model: unknown,
  env?: { PI_CACHE_RETENTION?: string },
):
  | { requiredIdleMs: number; source: "configured" }
  | { requiredIdleMs: number; source: "cache-ttl"; cacheTtlMs: number }
  | { reason: "unknown_cache_ttl" } {
  const configured = config.idleCompactionAfterMs;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    const bounded = Math.min(Math.floor(configured), MAX_TIMER_DELAY_MS);
    return { requiredIdleMs: bounded, source: "configured" };
  }
  const cacheTtlMs = resolveSessionCacheTtlMs(model, env);
  if (cacheTtlMs === undefined) return { reason: "unknown_cache_ttl" };
  return { requiredIdleMs: cacheTtlMs, source: "cache-ttl", cacheTtlMs };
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
  const delay = resolveIdleCompactionDelayMs(input.config, input.model, input.env);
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
  if (idleMs < delay.requiredIdleMs) {
    return { eligible: false, reason: "not_idle_long_enough", ...base };
  }
  return { eligible: true, ...base };
}

export interface IdleCompactionCtx {
  cwd?: string;
  hasUI?: boolean;
  ui?: { notify: (message: string, type?: "info" | "warning" | "error") => void };
  model?: unknown;
  isIdle?: () => boolean;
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
  let lastActivityAt: number | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    timerSessionId = undefined;
    timerGeneration = undefined;
  };

  const dbg = (event: string, data?: Record<string, unknown>): void => {
    debugLog(event, data, runtime.config.debugLog === true);
  };

  const armAfterSettled = (ctx: IdleCompactionCtx): void => {
    clearTimer();
    try {
      runtime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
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
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const sessionId = sessionIdOf(ctx);
      if (!sessionId) return;
      const now = Date.now();
      lastActivityAt = now;
      const measurement = measureContextUsage(entries, runtime.config, ctx.model as any);
      const decision = evaluateIdleCompaction({
        config: runtime.config,
        measurement,
        model: ctx.model,
        lastActivityAt: now,
        now,
      });
      const delayMs = decision.requiredIdleMs;
      if (delayMs === undefined || !Number.isFinite(delayMs) || delayMs <= 0) {
        dbg("idle_compaction.not_armed", {
          reason: decision.reason,
          fractionOfThreshold: Number(decision.fractionOfThreshold.toFixed(3)),
          minFraction: decision.minFraction,
        });
        return;
      }
      const generation = runtime.captureGeneration(sessionId);
      timerSessionId = sessionId;
      timerGeneration = generation;
      timer = setTimeout(() => {
        timer = undefined;
        void fire(ctx);
      }, delayMs);
      timer.unref?.();
      dbg("idle_compaction.armed", {
        sessionId,
        delayMs,
        source: decision.source,
        cacheTtlMs: decision.cacheTtlMs,
        fractionOfThreshold: Number(decision.fractionOfThreshold.toFixed(3)),
        minFraction: decision.minFraction,
      });
    } catch {
      clearTimer();
    }
  };

  const fire = async (ctx: IdleCompactionCtx): Promise<void> => {
    const expectedSessionId = timerSessionId;
    const expectedGeneration = timerGeneration;
    const expectedActivityAt = lastActivityAt;
    timerSessionId = undefined;
    timerGeneration = undefined;
    try {
      if (
        runtime.config.compaction === "off" ||
        runtime.config.compaction === "manual" ||
        runtime.config.compactionEngine === "pi-default"
      ) {
        dbg("idle_compaction.skip", { reason: "compaction_mode" });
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
      if (ctx.isIdle?.() === false) {
        dbg("idle_compaction.skip", { reason: "not_idle" });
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
      const measurement = measureContextUsage(entries, runtime.config, ctx.model as any);
      const decision = evaluateIdleCompaction({
        config: runtime.config,
        measurement,
        model: ctx.model,
        lastActivityAt: expectedActivityAt,
        now: Date.now(),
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
      if (!decision.eligible) return;
      if (!isCompactionEligible(ctx.sessionManager, entries, undefined, ctx.model as any)) {
        dbg("idle_compaction.skip", { reason: "not_eligible" });
        return;
      }
      runtime.compactInFlight = true;
      if (runtime.activeCheckpointObserver?.sessionId === sessionId) {
        const outcome = await runtime.waitForActiveCheckpointObserver(
          sessionId,
          runtime.config.observerGraceTimeoutMs,
        );
        dbg("idle_compaction.observer_grace", { sessionId, outcome });
        if (expectedGeneration && !runtime.isGenerationActive(expectedGeneration)) {
          runtime.compactInFlight = false;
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
      dbg("idle_compaction.error", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  pi.on("session_start", () => {
    clearTimer();
    lastActivityAt = undefined;
  });
  pi.on("session_shutdown", () => {
    clearTimer();
    lastActivityAt = undefined;
  });
  pi.on("agent_start", () => {
    clearTimer();
    lastActivityAt = undefined;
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
}
