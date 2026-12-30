/**
 * Lifecycle trigger for checkpointed observational memory.
 *
 * Runs background observer checkpoints at progress fractions of the effective
 * compaction threshold, and emits a preparation notice near the threshold.
 * Auto observer launches are suppressed in manual/off/pi-default compaction
 * modes; `/blackhole` drives the observer itself in manual flow.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesSkippedProvider } from "../../core/provider-skip.js";
import type { SubagentContextLike } from "../../core/subagent-detector.js";
import type { Entry } from "../ledger/types.js";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import { isStaleExtensionContextError } from "../retryable-error.js";
import type { Runtime } from "../runtime.js";
import { modelIdentity } from "../worker-usage.js";
import type { CheckpointObserverCtx } from "./observer.js";
import {
  CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS,
  createCheckpointRunId,
  runCheckpointObserverPass,
} from "./observer.js";
import {
  checkpointObserverBudget,
  checkpointSummaryBudgetTokens,
  observerPreambleBudgetTokens,
  observerSpacingTokens,
} from "./budget.js";
import { renderObserverPreamble } from "./render.js";
import { contextAccountingDebug } from "../context-accounting.js";
import { autoCompactThreshold } from "../model-budget.js";
import {
  COMPACTION_NOTICE_FRACTION,
  checkpointsSinceLastCompaction,
  collectCheckpoints,
  compactionCycleNumber,
  nextCheckpointDue,
  uncoveredSourceEntries,
} from "./store.js";

const noticeSentByRuntime = new WeakMap<Runtime, Map<string, string>>();

function noticeAlreadySent(runtime: Runtime, key: string): boolean {
  return noticeSentByRuntime.get(runtime)?.get(key) === "sent";
}

function currentSessionIdentity(ctx: CheckpointObserverCtx): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

function autoObserverAllowed(runtime: Runtime, ctx: CheckpointObserverCtx): boolean {
  const config = runtime.config;
  if (!runtime.isMemoryEnabled(ctx as unknown as SubagentContextLike)) return false;
  if (matchesSkippedProvider(config, ctx.model)) return false;
  if (config.compaction === "manual" || config.compaction === "off") return false;
  if (config.compactionEngine === "pi-default") return false;
  if (
    config.compaction === undefined &&
    config.compactionEngine === undefined &&
    config.passive === true
  ) {
    return false;
  }
  return true;
}

function sendNotice(
  pi: ExtensionAPI,
  runtime: Runtime,
  ctx: CheckpointObserverCtx,
  key: string,
  mainContext?: Record<string, unknown>,
): void {
  let map = noticeSentByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    noticeSentByRuntime.set(runtime, map);
  }
  if (map.get(key) === "sent") return;
  map.set(key, "sent");
  const text =
    "COMPACTION PREPARATION NOTICE — context is near the compaction threshold; this is not a request to end the user's task. " +
    "Pause new tool calls, exploration, or long reasoning now and call self_compact alone as your next action: " +
    "put the concise forward-looking handoff in the required `summary` field, and use optional `state`/`delta` patches for " +
    "ordered next steps, blockers, active constraints (retire revoked ones with state.supersededConstraints), " +
    "decisions and rationale (`delta.decisions`), rejected approaches, and non-obvious context. Do not recap implementation details, " +
    "diffs, commits, tests, or files that code, git, or recall can rediscover. If you cannot call self_compact " +
    "immediately, finish only the smallest safe boundary; the harness will compact at the threshold.";
  try {
    if (typeof pi.sendMessage === "function") {
      pi.sendMessage(
        { customType: "blackhole-compaction-notice", content: text, display: false },
        { deliverAs: "steer" },
      );
    }
  } catch {
    // Best-effort notice.
  }
  try {
    ctx.ui?.notify(
      "blackhole: compaction approaching — stop and prepare a self_compact handoff",
      "info",
    );
  } catch {
    // Stale UI context — harmless.
  }
  debugLog(
    "checkpoint.notice_sent",
    { key, ...(mainContext ? { mainContext } : {}) },
    runtime.config.debugLog === true,
  );
}

export function observerSpacingForTrigger(
  runtime: Runtime,
  entries: Entry[],
  model?: unknown,
): number | undefined {
  if (runtime.lastObserverBudget) {
    return observerSpacingTokens(runtime.lastObserverBudget);
  }
  const configuredWindow = runtime.config.observerModel?.contextWindow;
  if (typeof configuredWindow !== "number" || configuredWindow <= 0) return undefined;
  const summaryBudgetTokens = checkpointSummaryBudgetTokens({
    threshold: autoCompactThreshold(runtime.config, model as any),
    configured: runtime.config.checkpointSummaryMaxTokens,
  });
  const baseBudget = checkpointObserverBudget({
    window: configuredWindow,
    staticPromptTokens: CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS,
    summaryBudgetTokens,
  });
  const budget = checkpointObserverBudget({
    window: configuredWindow,
    staticPromptTokens: CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS,
    priorStateText: renderObserverPreamble(entries, {
      maxTokens: observerPreambleBudgetTokens(baseBudget.usableChunkTokens),
    }),
    summaryBudgetTokens,
  });
  return observerSpacingTokens(budget);
}

export function registerCheckpointTrigger(pi: ExtensionAPI, runtime: Runtime): void {
  pi.on("session_start", (event, ctx) => {
    const sessionCtx = ctx as unknown as CheckpointObserverCtx;
    runtime.ensureConfig(sessionCtx.cwd ?? process.cwd(), (msg) =>
      sessionCtx.ui?.notify?.(msg, "warning"),
    );
    runtime.startSession(currentSessionIdentity(sessionCtx));
    runtime.noteSessionStart(sessionCtx as unknown as SubagentContextLike, event);
  });
  pi.on("session_shutdown", (event, ctx) => {
    runtime.noteSessionShutdown(ctx as unknown as SubagentContextLike, event.reason);
    runtime.dispose();
  });

  const launch = (ctx: CheckpointObserverCtx, trigger: "agent_start" | "turn_end") => {
    try {
      runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
      if (runtime.isConsolidationShutdownSuppressed()) return;
      if (!autoObserverAllowed(runtime, ctx)) return;
      if (runtime.compactInFlight) return;
      const sessionId = currentSessionIdentity(ctx);
      if (sessionId && runtime.pendingSelfCompact?.sessionId === sessionId) return;
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const due = nextCheckpointDue(entries, runtime.config, ctx.model, {
        observerSpacingTokens: observerSpacingForTrigger(runtime, entries, ctx.model),
      });
      const cycle = compactionCycleNumber(entries);
      const inCycleCheckpoints = checkpointsSinceLastCompaction(entries).length;
      const cycleKey = `${sessionId ?? ctx.sessionManager.getSessionId()}:${cycle}`;
      const mainContext = {
        ...contextAccountingDebug(due.measurement),
        entries: entries.length,
        checkpoints: collectCheckpoints(entries).length,
        cycle,
      };
      const noticeKey = `notice:${cycleKey}`;
      if (due.tokens >= Math.floor(due.threshold * COMPACTION_NOTICE_FRACTION)) {
        sendNotice(pi, runtime, ctx, noticeKey, mainContext);
      }
      if (!due.due) return;
      if (noticeAlreadySent(runtime, noticeKey)) {
        debugLog(
          "checkpoint.trigger_skip",
          {
            trigger,
            sessionId,
            cycle,
            reason: "notice_sent",
            fraction: due.fraction,
            dueReason: due.reason,
            mainContext,
          },
          runtime.config.debugLog === true,
        );
        return;
      }
      if (runtime.isConsolidationRetryGated()) {
        debugLog(
          "checkpoint.trigger_skip",
          {
            trigger,
            sessionId,
            cycle,
            reason: "retry_gated",
            fraction: due.fraction,
            dueReason: due.reason,
            mainContext,
          },
          runtime.config.debugLog === true,
        );
        return;
      }
      if (runtime.consolidationInFlight) {
        const generation = runtime.captureGeneration(currentSessionIdentity(ctx));
        const detachedCtx = ctx;
        debugLog(
          "checkpoint.trigger_skip",
          {
            trigger,
            sessionId,
            cycle,
            reason: "consolidation_in_flight",
            fraction: due.fraction,
            dueReason: due.reason,
            mainContext,
          },
          runtime.config.debugLog === true,
        );
        runtime.requestConsolidationRecheck(generation, () => launch(detachedCtx, trigger));
        return;
      }
      const generation = runtime.captureGeneration(currentSessionIdentity(ctx));
      if (!runtime.isGenerationActive(generation)) {
        debugLog(
          "checkpoint.trigger_skip",
          {
            trigger,
            sessionId,
            cycle,
            reason: "stale_generation",
            fraction: due.fraction,
            dueReason: due.reason,
            mainContext,
          },
          runtime.config.debugLog === true,
        );
        return;
      }
      const runId = createCheckpointRunId();
      withDebugLogContext(
        { enabled: runtime.config.debugLog === true, cwd: ctx.cwd, runId },
        () => {
          debugLog(
            "checkpoint.launch",
            {
              trigger,
              sessionId,
              cycle,
              inCycleCheckpoints,
              fraction: due.fraction,
              reason: due.reason,
              uncoveredEntries: uncoveredSourceEntries(entries).length,
              uncoveredTokens: due.uncoveredTokens,
              observerSpacingTokens: due.observerSpacingTokens,
              sessionModel: modelIdentity(ctx.model as { provider?: unknown; id?: unknown }),
              hasUI: ctx.hasUI,
              mainContext,
            },
            runtime.config.debugLog === true,
          );
          void runtime.launchConsolidationTask(ctx, async () => {
            runtime.consolidationPhase = "observer";
            runtime.failedInCycle.clear();
            runtime.turnCapSkippedInCycle.clear();
            runtime.sizeSkippedInCycle.clear();
            runtime.resolveFailureNotified = false;
            try {
              await runCheckpointObserverPass(pi, runtime, ctx, generation);
            } finally {
              runtime.consolidationPhase = undefined;
            }
          });
        },
      );
    } catch (error) {
      if (isStaleExtensionContextError(error)) return;
      debugLog(
        "checkpoint.trigger_error",
        {
          trigger,
          error: error instanceof Error ? error.message : String(error),
        },
        runtime.config.debugLog === true,
      );
    }
  };

  pi.on("agent_start", (_event, ctx) =>
    launch(ctx as unknown as CheckpointObserverCtx, "agent_start"),
  );
  pi.on("turn_end", (_event, ctx) => launch(ctx as unknown as CheckpointObserverCtx, "turn_end"));
}
