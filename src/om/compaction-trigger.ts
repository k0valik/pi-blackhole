import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Entry } from "./ledger/index.js";
import { autoCompactThreshold } from "./model-budget.js";
import { contextAccountingDebug, measureContextUsage } from "./context-accounting.js";
import type { Runtime } from "./runtime.js";
import { debugLog } from "./debug-log.js";
import { AUTO_RETRY_ERROR_RE } from "./retryable-error.js";
import {
  compactInlineAtTurnBoundary,
  hasPendingToolCall,
  InlineCompactionUnavailableError,
  isCompactionEligible,
  type InlineCompaction,
} from "./inline-compaction.js";
import {
  buildAgentCheckpoint,
  collectCheckpoints,
  uncoveredSourceEntries,
} from "./checkpoint/store.js";
import { ensureCheckpointCoverageBeforeCompaction } from "./checkpoint/observer.js";
import { OM_CHECKPOINT_RECORDED, type PendingSelfCompact } from "./checkpoint/types.js";
import { PI_VCC_COMPACT_INSTRUCTION } from "../hooks/before-compact.js";

function lastAssistantMessage(event: any): any {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  return [...messages].reverse().find((message: any) => message?.role === "assistant");
}

function extractAssistantText(message: any): string | undefined {
  if (!message || message.role !== "assistant") return undefined;
  const content = message.content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string);
  const text = parts.join("\n").trim();
  return text || undefined;
}

/** User-facing tail for the adapter-unavailable warning. The settled
 * (agent_end) fallback is viable for persisted sessions, but doomed for
 * non-persisted ones — their parent disposes them right after agent_end
 * (issue #92), so the message must not promise a fallback that cannot run. */
function adapterFallbackNote(sessionManager: { isPersisted?: () => boolean } | undefined): string {
  return sessionManager?.isPersisted?.() === false
    ? "; non-persisted sessions will not be compacted"
    : "; using settled compaction fallback";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function isStaleExtensionContextError(error: unknown): boolean {
  const message = getErrorMessage(error);
  return message.includes("extension ctx is stale") || message.includes("ctx is stale");
}

/** Cap for the per-session stale-skip warn set (bounds memory on long-lived
 * processes hosting many subagent sessions). When the cap is hit the whole
 * set is cleared, so all sessions become warn-eligible again. */
export const STALE_SKIP_WARN_MAX_SESSIONS = 100;

/** Record a scheduled auto-compaction that was skipped because the extension
 * ctx went stale before the deferred microtask could run (issue #92).
 * Always bumps the process-wide counter; warns once per session — via the UI
 * when one exists, console.warn otherwise (headless sessions have no other
 * channel). */
export function recordStaleCtxSkip(
  runtime: {
    staleCtxSkippedCompactions?: number;
    staleCtxWarnedSessions?: Set<string>;
  },
  hasUI: boolean,
  ui: { notify: (message: string, level: string) => void } | undefined,
  sessionId: string,
): void {
  runtime.staleCtxSkippedCompactions = (runtime.staleCtxSkippedCompactions ?? 0) + 1;
  const warned = (runtime.staleCtxWarnedSessions ??= new Set<string>());
  if (warned.has(sessionId)) return;
  if (warned.size >= STALE_SKIP_WARN_MAX_SESSIONS) warned.clear();
  warned.add(sessionId);
  const message =
    `Observational memory: auto-compaction skipped — the extension ctx went stale before the deferred ` +
    `compaction ran (in-memory sessions disposed right after agent_end lose this race); ` +
    `see /blackhole-memory status`;
  notifySafely(hasUI, ui, message, "warning");
  if (!hasUI) console.warn(message);
}

function notifySafely(
  hasUI: boolean,
  ui: any,
  message: string,
  level: "info" | "warning" | "error",
): void {
  if (!hasUI) return;
  try {
    ui?.notify(message, level);
  } catch (error) {
    if (!isStaleExtensionContextError(error)) throw error;
  }
}

/**
 * Shared config gating for auto-compaction (agent_end and turn_end paths).
 * Returns null when compaction may proceed, or a skip reason string.
 */
export function autoCompactionSkipReason(runtime: Runtime): string | null {
  if (runtime.config.compaction === "off") return "compaction_off";
  if (runtime.config.compaction === "manual") return "compaction_manual";
  if (runtime.config.compactionEngine === "pi-default") return "compactionEngine_pi_default";
  // NOTE: memory does not gate compaction — memory:false + compaction:auto = compact without OM

  // LEGACY: old config key guards — only apply when new keys are absent (unmigrated config)
  if (runtime.config.compaction === undefined && runtime.config.compactionEngine === undefined) {
    if (runtime.config.passive === true) return "passive";
    if (runtime.config.noAutoCompact === true) return "manual";
    // Don't force Pi to compact unless the user explicitly opted into blackhole's pipeline.
    if (runtime.config.overrideDefaultCompaction === false)
      return "overrideDefaultCompaction_false";
  }
  return null;
}

export const MID_RUN_RETRY_MAX_DELAY_MS = 30_000;

type RetryRuntime = {
  midRunCompactionRetry: { failures: number; retryAfter: number };
};

/** Clear backoff state after a successful compaction or pressure relief. */
export function resetMidRunRetry(runtime: RetryRuntime): void {
  runtime.midRunCompactionRetry = { failures: 0, retryAfter: 0 };
}

/** Arm the next retry after `delay` ms (1s, 2s, … capped at 30s). Returns the delay. */
export function recordMidRunFailure(runtime: RetryRuntime): number {
  const failures = runtime.midRunCompactionRetry.failures + 1;
  const delay = Math.min(MID_RUN_RETRY_MAX_DELAY_MS, 1000 * 2 ** (failures - 1));
  runtime.midRunCompactionRetry = {
    failures,
    retryAfter: Date.now() + delay,
  };
  return delay;
}

const retryInSeconds = (delayMs: number) => `; retrying in ${Math.ceil(delayMs / 1000)}s`;

export function registerCompactionTrigger(
  pi: ExtensionAPI,
  runtime: Runtime,
  inlineCompact: InlineCompaction = compactInlineAtTurnBoundary,
): void {
  pi.on("agent_start", (_event: any, ctx: any) => {
    // Reset the info gate — allow one info notification during the new turn.
    runtime.resetInfoGate();

    // agent_start fires before the first turn_end, so load the current config
    // here: the resume warning below must not read a stale/default mode.
    if (ctx?.cwd) {
      runtime.ensureConfig(ctx.cwd, (msg: string) => ctx.ui?.notify?.(msg, "warning"));
    }

    // A new turn is starting — abort any pending auto-compaction wait.
    // The new turn's own agent_end will re-evaluate the threshold and
    // schedule a fresh wait if compaction is still needed.
    if (runtime.autoCompactionController) {
      runtime.autoCompactionController.abort();
      runtime.autoCompactionController = null;
      runtime.compactInFlight = false;
    }

    // Resume mode (or the non-persisted fallback) was configured but the
    // adapter is known-permanently unavailable — surface that once so the
    // setting isn't silently inert.
    if (
      (runtime.config.midRunCompaction === "resume" ||
        ctx?.sessionManager?.isPersisted?.() === false) &&
      runtime.inlineCompactionAdapterStatus?.supported === false &&
      !runtime.inlineCompactionWarningEmitted
    ) {
      runtime.inlineCompactionWarningEmitted = true;
      notifySafely(
        ctx?.hasUI ?? false,
        ctx?.ui,
        `Observational memory: mid-run inline compaction unavailable: ${runtime.inlineCompactionAdapterStatus.reason}${adapterFallbackNote(ctx?.sessionManager)}`,
        "warning",
      );
    }
  });

  pi.on("agent_end", (event: any, ctx: any) => {
    try {
      handleAgentEnd(pi, event, ctx, runtime);
    } catch (error) {
      if (isStaleExtensionContextError(error)) return;
      throw error;
    }
  });

  // Mid-run trigger: turn_end fires after every assistant-message + tool-execution
  // cycle while the agent is still working. agent_end only fires when the run
  // exits, so during long tool loops the threshold would otherwise never be
  // evaluated (the configured compactAfterTokens could be exceeded many times
  // over before compaction had a chance to run).
  pi.on("turn_end", async (_event: any, ctx: any) => {
    try {
      await handleTurnEnd(pi, ctx, runtime, inlineCompact);
    } catch (error) {
      if (isStaleExtensionContextError(error)) return;
      throw error;
    }
  });
}

async function handleTurnEnd(
  pi: ExtensionAPI,
  ctx: any,
  runtime: Runtime,
  inlineCompact: InlineCompaction,
): Promise<void> {
  runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
  const dbg = (ev: string, d?: Record<string, unknown>) =>
    debugLog(ev, d, runtime.config.debugLog === true);

  // Agent-requested `self_compact`: execute at this safe turn boundary via the
  // non-aborting inline path regardless of the midRunCompaction setting. Never
  // mutate session history inside the tool handler.
  const pendingSelfCompact = runtime.pendingSelfCompact;
  const continuationSessionId = runtime.selfCompactContinuationSessionId;
  const sessionId =
    pendingSelfCompact || continuationSessionId ? ctx?.sessionManager?.getSessionId?.() : undefined;

  // A later turn_end proves the original run continued after self_compact;
  // clear the one-shot settled-continuation marker before agent_end fires.
  if (
    continuationSessionId &&
    continuationSessionId === sessionId &&
    !(pendingSelfCompact && pendingSelfCompact.sessionId === sessionId)
  ) {
    runtime.selfCompactContinuationSessionId = undefined;
  }

  if (pendingSelfCompact && pendingSelfCompact.sessionId === sessionId) {
    const hasUI = ctx.hasUI;
    const ui = ctx.ui;
    if (ctx.signal?.aborted === true) {
      runtime.pendingSelfCompact = undefined;
      dbg("self_compact.cancelled", {
        id: pendingSelfCompact.id,
        reason: "active_run_aborted",
      });
      return;
    }
    if (runtime.compactInFlight) {
      dbg("self_compact.skip", {
        id: pendingSelfCompact.id,
        reason: "compactInFlight",
      });
      return;
    }
    if (hasPendingToolCall(ctx.sessionManager)) {
      dbg("self_compact.skip", {
        id: pendingSelfCompact.id,
        reason: "pending_tool_call",
      });
      return;
    }
    if (Date.now() < runtime.midRunCompactionRetry.retryAfter) {
      dbg("self_compact.skip", {
        id: pendingSelfCompact.id,
        reason: "retry_backoff",
        retryAfter: runtime.midRunCompactionRetry.retryAfter,
      });
      return;
    }
    const entries = ctx.sessionManager.getBranch() as Entry[];
    if (!pendingSelfCompact.checkpointRecorded) {
      const checkpoint = buildAgentCheckpoint(entries, pendingSelfCompact);
      if (!checkpoint) {
        runtime.pendingSelfCompact = undefined;
        dbg("self_compact.skip", {
          id: pendingSelfCompact.id,
          reason: "no_new_content",
        });
        return;
      }
      pi.appendEntry(OM_CHECKPOINT_RECORDED, checkpoint);
      pendingSelfCompact.checkpointRecorded = true;
      dbg("self_compact.checkpoint_appended", {
        id: checkpoint.id,
        sequence: checkpoint.sequence,
        coversUpToId: checkpoint.coversUpToId,
      });
    }
    runtime.compactInFlight = true;
    runtime.tryEmitInfo(
      hasUI,
      ui,
      "Observational memory: self_compact accepted; compacting at turn boundary",
    );
    try {
      await inlineCompact(ctx.sessionManager);
      resetMidRunRetry(runtime);
      if (sessionId) runtime.selfCompactContinuationSessionId = sessionId;
      if (runtime.pendingSelfCompact?.id === pendingSelfCompact.id) {
        runtime.pendingSelfCompact = undefined;
      }
      dbg("self_compact.inline_complete", { id: pendingSelfCompact.id });
      runtime.tryEmitInfo(hasUI, ui, "Observational memory: self_compact complete");
    } catch (error) {
      if (isStaleExtensionContextError(error)) throw error;
      const message = getErrorMessage(error);
      if (error instanceof InlineCompactionUnavailableError) {
        runtime.inlineCompactionAdapterStatus = { supported: false, reason: message };
        if (runtime.pendingSelfCompact?.id === pendingSelfCompact.id) {
          runtime.pendingSelfCompact = undefined;
        }
        dbg("self_compact.inline_adapter_unavailable", { message });
        if (!runtime.inlineCompactionWarningEmitted) {
          runtime.inlineCompactionWarningEmitted = true;
          notifySafely(hasUI, ui, `Observational memory: ${message}`, "warning");
        }
      } else if (message === "Compaction cancelled") {
        if (runtime.pendingSelfCompact?.id === pendingSelfCompact.id) {
          runtime.pendingSelfCompact = undefined;
        }
        dbg("self_compact.inline_cancelled", { id: pendingSelfCompact.id });
      } else {
        const delay = recordMidRunFailure(runtime);
        dbg("self_compact.inline_error", {
          message,
          failures: runtime.midRunCompactionRetry.failures,
          retryAfter: runtime.midRunCompactionRetry.retryAfter,
        });
        notifySafely(
          hasUI,
          ui,
          `Observational memory: self_compact failed: ${message}${retryInSeconds(delay)}`,
          "error",
        );
      }
    } finally {
      runtime.compactInFlight = false;
      if (hasUI && ctx.signal?.aborted !== true) ui?.setWorkingVisible?.(true);
    }
    return;
  }

  const mode = runtime.config.midRunCompaction ?? "off";
  // Non-persisted sessions (SessionManager.inMemory(): subagents, SDK/flow
  // runners) are disposed by their parent right after agent_end, so the
  // deferred agent_end compaction reliably loses that race (issue #92), and
  // "pause"'s run-interrupting ctx.compact() has no user to hand control back
  // to. Both resolve to the transparent inline path at the turn boundary,
  // which does not abort the runner. Persisted sessions keep the configured
  // semantics exactly. Fail-closed: an unsupported adapter skips via the
  // per-turn inline_adapter_unsupported reason (debug-logged only, not
  // counted) plus the process-once agent_start warning; only scheduled
  // compactions lost to a stale ctx increment the /blackhole-memory counter.
  const nonPersisted = ctx?.sessionManager?.isPersisted?.() === false;
  const inlineMode = mode === "resume" || nonPersisted;
  if (mode === "off" && !nonPersisted) {
    dbg("compaction_trigger.turn_end.skip", { reason: "midRunCompaction_off" });
    return;
  }
  const skipReason = autoCompactionSkipReason(runtime);
  if (skipReason) {
    dbg("compaction_trigger.turn_end.skip", { reason: skipReason });
    return;
  }
  if (runtime.compactInFlight) {
    dbg("compaction_trigger.turn_end.skip", { reason: "compactInFlight" });
    return;
  }
  if (ctx.signal?.aborted === true) {
    dbg("compaction_trigger.turn_end.skip", { reason: "active_run_aborted" });
    return;
  }

  // Effective threshold is composed from cap/ratio/reserve and re-derived from
  // the active model on every event; context usage prefers trusted provider
  // usage for that model, falling back to the transcript estimator.
  const entries = ctx.sessionManager.getBranch() as Entry[];
  const measurement = measureContextUsage(entries, runtime.config, ctx.model);
  const threshold = measurement.threshold;
  const tokens = measurement.tokens;
  if (tokens < threshold) {
    // Pressure relieved (a compaction ran) — clear any failure backoff.
    resetMidRunRetry(runtime);
    return;
  }
  if (Date.now() < runtime.midRunCompactionRetry.retryAfter) {
    // A previous mid-run attempt failed recently; retrying every turn would
    // thrash the same failure. Backoff self-heals: retries resume shortly.
    dbg("compaction_trigger.turn_end.skip", {
      reason: "inline_retry_backoff",
      tokens,
      failures: runtime.midRunCompactionRetry.failures,
      retryAfter: runtime.midRunCompactionRetry.retryAfter,
    });
    return;
  }
  if (inlineMode && runtime.inlineCompactionAdapterStatus?.supported === false) {
    // The adapter already reported permanent unavailability — don't retry
    // a condition that cannot change mid-session.
    dbg("compaction_trigger.turn_end.skip", {
      reason: "inline_adapter_unsupported",
      tokens,
      reason_detail: runtime.inlineCompactionAdapterStatus.reason,
    });
    return;
  }

  if (!isCompactionEligible(ctx.sessionManager, entries, undefined, ctx.model)) {
    dbg("compaction_trigger.turn_end.skip", {
      reason: "not_eligible",
      tokens,
      threshold,
    });
    return;
  }

  const hasUI = ctx.hasUI;
  const ui = ctx.ui;
  dbg("compaction_trigger.turn_end.threshold_reached", {
    tokens,
    threshold,
    mode,
    nonPersisted,
  });
  runtime.tryEmitInfo(
    hasUI,
    ui,
    `Observational memory: compaction threshold reached mid-run (~${tokens.toLocaleString()} tokens); compacting${inlineMode ? " inline" : " and pausing"}`,
  );

  runtime.compactInFlight = true;

  // Only an existing checkpointed cycle needs a final observer drain; the
  // no-checkpoint path uses the VCC compile fallback and must stay synchronous.
  if (collectCheckpoints(entries).length > 0 && uncoveredSourceEntries(entries).length > 0) {
    await ensureCheckpointCoverageBeforeCompaction(pi, runtime, ctx as any, 2);
  }

  if (inlineMode) {
    try {
      await inlineCompact(ctx.sessionManager);
      resetMidRunRetry(runtime);
      dbg("compaction_trigger.turn_end.inline_complete");
      runtime.tryEmitInfo(
        hasUI,
        ui,
        "Observational memory: transparent mid-run compaction complete",
      );
    } catch (error) {
      if (isStaleExtensionContextError(error)) throw error;
      const message = getErrorMessage(error);
      if (error instanceof InlineCompactionUnavailableError) {
        // Permanent: this pi version doesn't expose the inline adapter API.
        // Classify once instead of cycling through the retry/backoff path.
        runtime.inlineCompactionAdapterStatus = {
          supported: false,
          reason: message,
        };
        dbg("compaction_trigger.turn_end.inline_adapter_unavailable", {
          message,
        });
        if (!runtime.inlineCompactionWarningEmitted) {
          runtime.inlineCompactionWarningEmitted = true;
          notifySafely(
            hasUI,
            ui,
            `Observational memory: ${message}${adapterFallbackNote(ctx.sessionManager)}`,
            "warning",
          );
        }
        return;
      }
      const delay = recordMidRunFailure(runtime);
      dbg("compaction_trigger.turn_end.inline_error", {
        message,
        failures: runtime.midRunCompactionRetry.failures,
        retryAfter: runtime.midRunCompactionRetry.retryAfter,
      });
      if (message !== "Compaction cancelled") {
        notifySafely(
          hasUI,
          ui,
          `Observational memory: transparent mid-run compaction failed: ${message}${retryInSeconds(delay)}`,
          "error",
        );
      }
    } finally {
      runtime.compactInFlight = false;

      if (hasUI && ctx.signal?.aborted !== true) {
        ui?.setWorkingVisible?.(true);
      }
    }
    return;
  }

  // pause is explicitly interrupting: native ctx.compact() aborts the current
  // run and leaves continuation to the user.
  ctx.compact({
    onComplete: () => {
      runtime.compactInFlight = false;
      resetMidRunRetry(runtime);
      dbg("compaction_trigger.turn_end.pause_complete");
      runtime.tryEmitInfo(
        hasUI,
        ui,
        "Observational memory: mid-run compaction complete; agent paused",
      );
    },
    onError: (error: { message: string }) => {
      runtime.compactInFlight = false;
      const delay = recordMidRunFailure(runtime);
      const message = error?.message ?? String(error);
      dbg("compaction_trigger.turn_end.pause_error", {
        message,
        failures: runtime.midRunCompactionRetry.failures,
        retryAfter: runtime.midRunCompactionRetry.retryAfter,
      });
      if (message !== "Compaction cancelled") {
        notifySafely(
          hasUI,
          ui,
          `Observational memory: mid-run compaction failed: ${message}${retryInSeconds(delay)}`,
          "error",
        );
      }
    },
  });
}

function handleAgentEnd(pi: ExtensionAPI, event: any, ctx: any, runtime: Runtime): void {
  runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
  // Reset the info gate — allow one notification during agent_end.
  runtime.resetInfoGate();
  // Re-surface this run's repeated resolve-time notices once, deduped. The
  // first hit already scrolled away mid-run; the summary restores it at the
  // boundary where the user is looking. No-op without a UI (RPC mode).
  runtime.flushNoticeSummary(ctx?.hasUI ?? false, ctx?.ui);

  // Pass the config flag explicitly — this handler runs outside ALS context
  // (agent_end events don't flow through consolidation's withDebugLogContext),
  // and the setTimeout callback would lose ALS context anyway.
  const dbg = (ev: string, d?: Record<string, unknown>) =>
    debugLog(ev, d, runtime.config.debugLog === true);

  // Effective auto-compaction threshold for this evaluation (issue #60) — see
  // handleTurnEnd for the derivation rationale. Logged as the resolved number.
  const threshold = autoCompactThreshold(runtime.config, ctx.model);

  // Manual `/blackhole` prefix flow: if the agent settled without calling
  // self_compact (or a pending intent still exists), fold its final assistant
  // text into an agent checkpoint and force the manual compaction to run.
  let forcedManual = false;
  let manualFollowUp: string | undefined;
  try {
    const request = runtime.manualCompactionRequest
      ? runtime.manualCompactionRequest.sessionId === ctx.sessionManager.getSessionId()
        ? runtime.manualCompactionRequest
        : undefined
      : undefined;
    if (request) {
      const sessionId = request.sessionId;
      forcedManual = true;
      manualFollowUp = request.followUpPrompt;
      runtime.manualCompactionRequest = undefined;
      const entries = ctx.sessionManager.getBranch() as Entry[];
      let pending: PendingSelfCompact | undefined =
        runtime.pendingSelfCompact?.sessionId === sessionId
          ? runtime.pendingSelfCompact
          : undefined;
      if (!pending) {
        const finalText = extractAssistantText(lastAssistantMessage(event));
        pending = {
          id: `sc-manual-${Date.now().toString(36)}`,
          sessionId,
          createdAt: Date.now(),
          summary: finalText || "Manual compaction requested.",
          manual: true,
        };
      }
      runtime.pendingSelfCompact = undefined;
      const checkpoint = buildAgentCheckpoint(entries, pending);
      if (checkpoint) {
        pi.appendEntry(OM_CHECKPOINT_RECORDED, checkpoint);
        dbg("manual_compaction.checkpoint_appended", {
          id: checkpoint.id,
          sequence: checkpoint.sequence,
        });
      }
    }
  } catch {
    // Stale ctx or unusual host shape; continue with the normal cleanup path.
  }

  // Synthetic continuation after a self_compact run that settled on its own:
  // one extra turn so the agent resumes the work rather than mistaking the
  // compaction boundary for a finished task.
  try {
    if (
      !forcedManual &&
      runtime.selfCompactContinuationSessionId &&
      runtime.selfCompactContinuationSessionId === ctx.sessionManager.getSessionId() &&
      typeof pi.sendMessage === "function"
    ) {
      runtime.selfCompactContinuationSessionId = undefined;
      pi.sendMessage(
        {
          customType: "blackhole-compaction-continue",
          content:
            "Compaction is complete. Continue the work started: review the updated session state and " +
            "next actions, then proceed without waiting for a new user message.",
          display: false,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      dbg("self_compact.synthetic_continuation");
    }
  } catch {
    // Best-effort continuation.
  }

  dbg("compaction_trigger.agent_end", {
    passive: runtime.config.passive,
    memory: runtime.isMemoryEnabled(ctx),
    manualMode: runtime.config.compaction === "manual" || runtime.config.noAutoCompact === true,
    overrideDefaultCompaction: runtime.config.overrideDefaultCompaction,
    compactInFlight: runtime.compactInFlight,
    compactAfterTokens: runtime.config.compactAfterTokens,
    threshold,
  });

  // Unified + legacy compaction guards (shared with the turn_end path)
  // Fail-closed for non-persisted sessions (issue #92): when the inline
  // adapter is known-permanently unavailable, the turn_end path skips with
  // inline_adapter_unsupported — the settled ctx.compact() fallback must not
  // run either. It would lose the parent-dispose race by design, and the
  // adapter-unavailable warning promises these sessions "will not be
  // compacted". Persisted sessions are unaffected.
  if (
    ctx?.sessionManager?.isPersisted?.() === false &&
    runtime.inlineCompactionAdapterStatus?.supported === false
  ) {
    dbg("compaction_trigger.skip", { reason: "inline_adapter_unsupported" });
    return;
  }
  const skipReason = forcedManual ? null : autoCompactionSkipReason(runtime);
  if (skipReason) {
    dbg("compaction_trigger.skip", { reason: skipReason });
    return;
  }
  if (runtime.compactInFlight) {
    dbg("compaction_trigger.skip", { reason: "compactInFlight" });
    return;
  }

  // Don't trigger compaction if Pi will auto-retry — the agent hasn't truly finished.
  // Pi emits agent_end before its own retry check, so we must detect this ourselves.
  // The next agent_end (after retry succeeds or exhausts attempts) will re-evaluate.
  const lastAssistant = [...event.messages]
    .reverse()
    .find((m): m is Extract<typeof m, { role: "assistant" }> => m.role === "assistant");
  if (
    lastAssistant &&
    lastAssistant.stopReason === "error" &&
    lastAssistant.errorMessage &&
    AUTO_RETRY_ERROR_RE.test(lastAssistant.errorMessage)
  ) {
    return;
  }

  const entries = ctx.sessionManager.getBranch() as Entry[];
  dbg("compaction_trigger.branch_check", {
    branchLength: entries.length,
    hasLastEntry: entries.length > 0,
    lastEntryType: entries.length > 0 ? entries[entries.length - 1].type : "none",
  });

  const measurement = measureContextUsage(entries, runtime.config, ctx.model);
  const tokens = forcedManual ? threshold : measurement.tokens;
  dbg("compaction_trigger.tokens", {
    tokens,
    threshold,
    branchLength: entries.length,
    forcedManual,
    context: contextAccountingDebug(measurement),
  });
  if (tokens < threshold) {
    dbg("compaction_trigger.skip", {
      reason: "below_threshold",
      tokens,
      threshold,
    });
    return;
  }
  if (Date.now() < runtime.midRunCompactionRetry.retryAfter) {
    dbg("compaction_trigger.skip", {
      reason: "mid_run_retry_backoff",
      tokens,
      failures: runtime.midRunCompactionRetry.failures,
      retryAfter: runtime.midRunCompactionRetry.retryAfter,
    });
    return;
  }

  if (!isCompactionEligible(ctx.sessionManager, entries, undefined, ctx.model)) {
    dbg("compaction_trigger.skip", {
      reason: "not_eligible",
      tokens,
      threshold,
    });
    return;
  }

  // Capture ctx properties synchronously — the deferred callback below
  // may outlive the extension ctx (stale after session replacement/reload).
  const hasUI = ctx.hasUI;
  const ui = ctx.ui;
  const sessionId = ctx.sessionManager.getSessionId();

  dbg("compaction_trigger.threshold_reached", { tokens, sessionId, hasUI });

  runtime.tryEmitInfo(
    hasUI,
    ui,
    `Observational memory: compaction threshold reached (~${tokens.toLocaleString()} tokens); triggering compaction`,
  );

  runtime.compactInFlight = true;
  const controller = new AbortController();
  runtime.autoCompactionController = controller;
  const signal = controller.signal;
  dbg("compaction_trigger.scheduled", {
    compactInFlight: runtime.compactInFlight,
  });

  // Issue #31: keep waiting for the agent to become idle instead of bailing
  // after the first non-idle check. The agent may need a few hundred ms to
  // finish async work from other extension handlers (e.g. pi-rewind's
  // checkpoint I/O) before it is truly idle. The only legitimate cancellation
  // is the agent_start handler above aborting the controller.
  void (async () => {
    try {
      // Yield to the event loop first — matches the historical
      // setTimeout(0) deferral that lets other agent_end listeners run.
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Poll isIdle() every 200ms until it returns true. No max-retries
      // cap: the user can be reading the response for arbitrarily long.
      // ctx.compact() itself aborts any in-flight agent operation, so we
      // must wait until the agent is truly idle.
      let isIdle = false;
      while (!isIdle) {
        if (signal.aborted) {
          dbg("compaction_trigger.microtask.bail", {
            reason: "aborted_agent_start",
          });
          return;
        }

        // Validate session identity — bail if the session was replaced/reloaded.
        let currentSessionId: string;
        try {
          currentSessionId = ctx.sessionManager.getSessionId();
        } catch (error) {
          if (isStaleExtensionContextError(error)) {
            runtime.compactInFlight = false;
            runtime.autoCompactionController = null;
            dbg("compaction_trigger.microtask.bail", { reason: "stale_ctx" });
            recordStaleCtxSkip(runtime, hasUI, ui, sessionId);
            return;
          }
          throw error;
        }
        dbg("compaction_trigger.microtask.session_check", {
          currentSessionId,
          expectedSessionId: sessionId,
          match: currentSessionId === sessionId,
        });
        if (currentSessionId !== sessionId) {
          runtime.compactInFlight = false;
          runtime.autoCompactionController = null;
          dbg("compaction_trigger.microtask.bail", {
            reason: "session_changed",
          });
          runtime.tryEmitInfo(
            hasUI,
            ui,
            "Observational memory: compaction cancelled — session changed before compaction",
          );
          return;
        }

        isIdle = ctx.isIdle();
        dbg("compaction_trigger.microtask.idle_check", { isIdle });
        if (!isIdle) {
          // Sleep in 50ms slices so agent_start aborts are noticed quickly.
          // A single 200ms await would let the loop run for 200ms after
          // the user typed — too long, since we want compaction to wait
          // only for the agent to settle, not for a full tick.
          const sliceMs = 50;
          const end = Date.now() + 200;
          while (Date.now() < end) {
            if (signal.aborted) {
              dbg("compaction_trigger.microtask.bail", {
                reason: "aborted_agent_start",
              });
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, sliceMs));
          }
        }
      }

      if (signal.aborted) {
        dbg("compaction_trigger.microtask.bail", {
          reason: "aborted_agent_start",
        });
        return;
      }

      const currentEntries = ctx.sessionManager.getBranch() as Entry[];
      const currentMeasurement = measureContextUsage(currentEntries, runtime.config, ctx.model);
      const currentTokens = currentMeasurement.tokens;
      dbg("compaction_trigger.microtask.recheck_tokens", {
        currentTokens,
        threshold,
        ok: currentTokens >= threshold,
        context: contextAccountingDebug(currentMeasurement),
      });
      if (!forcedManual && currentTokens < threshold) {
        runtime.compactInFlight = false;
        runtime.autoCompactionController = null;
        dbg("compaction_trigger.microtask.bail", {
          reason: "pressure_relieved",
          currentTokens,
          threshold,
        });
        runtime.tryEmitInfo(
          hasUI,
          ui,
          "Observational memory: compaction skipped — another compaction already ran before deferred compaction",
        );
        return;
      }

      if (!isCompactionEligible(ctx.sessionManager, currentEntries, undefined, ctx.model)) {
        runtime.compactInFlight = false;
        runtime.autoCompactionController = null;
        dbg("compaction_trigger.microtask.bail", {
          reason: "not_eligible",
          currentTokens,
          threshold,
        });
        return;
      }

      if (
        collectCheckpoints(currentEntries).length > 0 &&
        uncoveredSourceEntries(currentEntries).length > 0
      ) {
        await ensureCheckpointCoverageBeforeCompaction(pi, runtime, ctx as any, 2);
      }
      dbg("compaction_trigger.microtask.calling_compact", {});
      // Compaction is now actually starting — clear the controller so
      // agent_start doesn't abort an in-progress compact.
      runtime.autoCompactionController = null;
      ctx.compact({
        ...(forcedManual ? { customInstructions: PI_VCC_COMPACT_INSTRUCTION } : {}),
        onComplete: (result: any) => {
          runtime.compactInFlight = false;
          dbg("compaction_trigger.onComplete", { result: !!result, forcedManual });
          runtime.tryEmitInfo(hasUI, ui, "Observational memory: compaction complete");
          if (forcedManual && manualFollowUp) {
            try {
              void Promise.resolve(pi.sendUserMessage(manualFollowUp)).catch(() => {});
            } catch {
              // Best-effort follow-up after manual compaction.
            }
          }
        },
        onError: (error: { message: string }) => {
          runtime.compactInFlight = false;
          dbg("compaction_trigger.onError", {
            message: error?.message ?? String(error),
          });
          if (error.message === "Compaction cancelled") {
            // We already notified the user with the real reason before returning { cancel: true }.
            return;
          }
          notifySafely(hasUI, ui, `Observational memory: ${error.message}`, "error");
        },
      });
    } catch (error) {
      runtime.compactInFlight = false;
      runtime.autoCompactionController = null;
      const msg = getErrorMessage(error);
      if (isStaleExtensionContextError(error)) {
        dbg("compaction_trigger.microtask.bail", {
          reason: "stale_ctx",
          message: msg,
        });
        recordStaleCtxSkip(runtime, hasUI, ui, sessionId);
        return;
      }
      dbg("compaction_trigger.microtask.error", { message: msg });
      notifySafely(hasUI, ui, `Observational memory: compact threw: ${msg}`, "error");
    }
  })();
}
