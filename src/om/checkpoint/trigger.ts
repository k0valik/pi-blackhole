/**
 * Lifecycle trigger for checkpointed observational memory.
 *
 * Runs background observer checkpoints at progress fractions of the effective
 * compaction threshold, and emits a preparation notice near the threshold.
 * Auto observer launches are suppressed in manual/off/pi-default compaction
 * modes; `/blackhole` drives the observer itself in manual flow.
 *
 * Post-tool events only prepare the cooperative handoff. They never launch an
 * observer or compact while a tool batch is still running; those operations
 * remain at safe lifecycle boundaries.
 */
import type { ExtensionAPI, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import { matchesSkippedProvider } from "../../core/provider-skip.js";
import type { SubagentContextLike } from "../../core/subagent-detector.js";
import type { Entry } from "../ledger/types.js";
import { debugLog } from "../debug-log.js";
import { isStaleExtensionContextError } from "../retryable-error.js";
import type { Runtime } from "../runtime.js";
import type { CheckpointObserverCtx } from "./observer.js";
import { CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS, runCheckpointObserverPass } from "./observer.js";
import {
  checkpointObserverBudget,
  checkpointSummaryBudgetTokens,
  observerPreambleBudgetTokens,
  observerSpacingTokens,
} from "./budget.js";
import { renderObserverPreamble } from "./render.js";
import { contextAccountingDebug } from "../context-accounting.js";
import { autoCompactThreshold } from "../model-budget.js";
import { COMPACTION_NOTICE_FRACTION, compactionCycleNumber, nextCheckpointDue } from "./store.js";

const noticeSentByRuntime = new WeakMap<Runtime, Map<string, string>>();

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
): void {
  let map = noticeSentByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    noticeSentByRuntime.set(runtime, map);
  }
  if (map.get(key) === "sent") return;
  map.set(key, "sent");
  const text =
    "STOP EXPANDING THE TASK — COMPACTION IS NEAR. Do not start new tool calls, exploration, or long reasoning now. " +
    "YOUR NEXT ACTION MUST BE TO CALL self_compact ALONE with a concise forward-looking handoff for your future self: " +
    "ordered next steps, blockers, active constraints (retire revoked ones with state.supersededConstraints), " +
    "decisions and rationale, rejected approaches, and non-obvious context. Do not recap implementation details, " +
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
  debugLog("checkpoint.notice_sent", { key }, runtime.config.debugLog === true);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pi persists tool results only after the whole batch finishes. For notice
 * accounting, include just this finalized result without mutating the branch.
 * Nested calls are excluded by the caller because they never enter it.
 */
function transientToolResultEntry(event: ToolExecutionEndEvent): Entry {
  const result = isRecord(event.result) ? event.result : undefined;
  return {
    type: "message",
    id: `blackhole-notice:${event.toolCallId}`,
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content: Array.isArray(result?.content) ? result.content : [],
      ...(result?.details !== undefined ? { details: result.details } : {}),
      isError: event.isError,
      timestamp: Date.now(),
    },
  };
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

  const launch = (ctx: CheckpointObserverCtx, finalizedToolResult?: ToolExecutionEndEvent) => {
    try {
      runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
      if (runtime.isConsolidationShutdownSuppressed()) return;
      if (!autoObserverAllowed(runtime, ctx)) return;
      if (runtime.compactInFlight) return;
      // tool_execution_end fires after this call's abort signal may already
      // have fired; never inject a handoff request into a cancelled run.
      if (finalizedToolResult && ctx.signal?.aborted) return;
      const sessionId = currentSessionIdentity(ctx);
      if (sessionId && runtime.pendingSelfCompact?.sessionId === sessionId) return;
      if (!runtime.isGenerationActive(runtime.captureGeneration(sessionId))) return;
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const due = nextCheckpointDue(
        finalizedToolResult ? [...entries, transientToolResultEntry(finalizedToolResult)] : entries,
        runtime.config,
        ctx.model,
        {
          observerSpacingTokens: observerSpacingForTrigger(runtime, entries, ctx.model),
        },
      );
      const cycleKey = `${ctx.sessionManager.getSessionId()}:${compactionCycleNumber(entries)}`;
      if (due.tokens >= Math.floor(due.threshold * COMPACTION_NOTICE_FRACTION)) {
        sendNotice(pi, runtime, ctx, `notice:${cycleKey}`);
      }
      // Steering is delivered after the current batch. Observer launches stay
      // on agent_start/turn_end so they see the complete persisted branch.
      if (finalizedToolResult) return;
      if (!due.due) return;
      if (runtime.isConsolidationRetryGated()) return;
      if (runtime.consolidationInFlight) {
        const generation = runtime.captureGeneration(currentSessionIdentity(ctx));
        const detachedCtx = ctx;
        runtime.requestConsolidationRecheck(generation, () => launch(detachedCtx));
        return;
      }
      const generation = runtime.captureGeneration(sessionId);
      if (!runtime.isGenerationActive(generation)) return;
      const runId = `checkpoint-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
      debugLog(
        "checkpoint.launch",
        {
          fraction: due.fraction,
          reason: due.reason,
          uncoveredTokens: due.uncoveredTokens,
          observerSpacingTokens: due.observerSpacingTokens,
          context: contextAccountingDebug(due.measurement),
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
      void runId;
    } catch (error) {
      if (isStaleExtensionContextError(error)) return;
      debugLog(
        "checkpoint.trigger_error",
        { error: error instanceof Error ? error.message : String(error) },
        runtime.config.debugLog === true,
      );
    }
  };

  pi.on("agent_start", (_event, ctx) => launch(ctx as unknown as CheckpointObserverCtx));
  pi.on("turn_end", (_event, ctx) => launch(ctx as unknown as CheckpointObserverCtx));
  pi.on("tool_execution_end", (event, ctx) => {
    // Nested calls never become transcript entries, so they cannot change the
    // context that the preparation notice is accounting for.
    if (event.parentToolCallId) return;
    launch(ctx as unknown as CheckpointObserverCtx, event);
  });
}
