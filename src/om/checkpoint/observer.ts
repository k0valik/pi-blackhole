/**
 * Checkpoint Observer — single constrained structured-output pass that turns an
 * uncovered transcript slice into an updated canonical state + delta checkpoint.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentLoop, type AgentLoopConfig, type AgentTool } from "@earendil-works/pi-agent-core";
import type { CacheRetention, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { buildAgentContext } from "../agents/agent-context.js";
import { agentCompletionError } from "../agents/completion.js";
import { createTurnCap, type LegacyTurnCapOption } from "../agents/turn-cap.js";
import {
  createBridgeStreamFn,
  createProviderFetch,
  neverThrow,
  withProviderAttributionHeaders,
  type ProviderFetchOption,
} from "../provider-stream.js";
import { workerCacheKey } from "../worker-cache-key.js";
import { runWorkerAttempt } from "../worker-attempt.js";
import { autoCompactThreshold, effectiveContextWindow } from "../model-budget.js";
import { boundedMaxTokens, AGENT_LOOP_MAX_TOKENS } from "../model-budget.js";
import {
  captureStreamEventUsage,
  modelIdentity,
  type UsageCaptureState,
  type WorkerCallUsage,
  WorkerUsageTracker,
} from "../worker-usage.js";
import {
  checkpointObserverBudget,
  checkpointSummaryBudgetTokens,
  observerPreambleBudgetTokens,
} from "./budget.js";
import { workerStaticPromptTokens } from "../prompt-budget.js";
import { trimSerializedPrefix } from "../source-chunking.js";
import { estimateStringTokens } from "../tokens.js";
import {
  collectToolCallPaths,
  DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS,
  serializeSourceAddressedBranchEntries,
} from "../serialize.js";
import { isStaleExtensionContextError, WorkerStreamError } from "../retryable-error.js";
import { contextAccountingDebug, measureContextUsage } from "../context-accounting.js";
import { currentDebugLogRunId, debugLog, withDebugLogContext } from "../debug-log.js";
import type { Entry, WorkerUsage } from "../ledger/types.js";
import type { Runtime, RuntimeGeneration } from "../runtime.js";
import {
  buildCoverageRange,
  collectCheckpoints,
  compactionCycleNumber,
  latestCheckpoint,
  makeObserverCheckpoint,
  uncoveredSourceEntries,
} from "./store.js";
import {
  applyStatePatch,
  emptyCheckpointState,
  normalizeCheckpointDelta,
  normalizeCheckpointState,
  normalizeStringArray,
  CHECKPOINT_NOTE_CUSTOM_TYPE,
  OM_CHECKPOINT_RECORDED,
  type CheckpointDelta,
  type CheckpointRecord,
  type CheckpointState,
} from "./types.js";
import { renderObserverPreamble } from "./render.js";
import {
  CHECKPOINT_OBSERVER_SYSTEM,
  RecordCheckpointSchema,
  type RecordCheckpointArgs,
} from "./prompt.js";

export {
  CHECKPOINT_OBSERVER_SYSTEM,
  CheckpointDeltaSchema,
  CheckpointStateSchema,
  CheckpointVerificationSchema,
  RecordCheckpointSchema,
  type RecordCheckpointArgs,
} from "./prompt.js";

export const CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS = workerStaticPromptTokens("checkpoint");

function stageThinking(
  runtime: Runtime,
  modelConfig?: { thinking?: ModelThinkingLevel },
): ModelThinkingLevel {
  return (
    modelConfig?.thinking ??
    runtime.config.observerModel?.thinking ??
    runtime.config.model?.thinking ??
    "low"
  );
}

export interface CheckpointObserverAgentArgs {
  model: Model<any>;
  apiKey: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  priorStateText: string;
  /** Whether priorStateText contains persisted background checkpoints. */
  hasPriorCheckpoints?: boolean;
  chunk: string;
  allowedSourceEntryIds: string[];
  signal?: AbortSignal;
  agentLoop?: typeof agentLoop;
  streamFn?: (model: any, context: any, options: any) => any;
  maxTurns?: number;
  maxOutputTokens?: number;
  thinkingLevel?: ModelThinkingLevel;
  providerIdleTimeoutMs?: number;
  modelRegistry?: any;
  sessionId?: string;
  cacheKey?: string;
  cacheRetention?: CacheRetention;
  /** Provider usage callback for each assistant call in this run. Diagnostics only. */
  onUsage?: (usage: WorkerCallUsage) => void;
}

export interface CheckpointObserverAgentResult {
  state: CheckpointState;
  delta: CheckpointDelta;
  sourceEntryIds: string[];
  complete: boolean;
  supersededConstraints?: string[];
  usage?: WorkerUsage;
}

export async function runCheckpointObserverAgent(
  args: CheckpointObserverAgentArgs,
): Promise<CheckpointObserverAgentResult> {
  const allowed = new Set(args.allowedSourceEntryIds);
  let captured: { params: RecordCheckpointArgs; sourceEntryIds: string[] } | undefined;

  const recordCheckpoint: AgentTool<typeof RecordCheckpointSchema> = {
    name: "record_checkpoint",
    label: "Record checkpoint",
    description:
      "Record the updated canonical session state and the delta for the new conversation chunk. " +
      "Call once with complete=true when finished.",
    parameters: RecordCheckpointSchema,
    execute: async (_id, params: RecordCheckpointArgs) => {
      const validIds: string[] = [];
      const seen = new Set<string>();
      for (const id of params.sourceEntryIds) {
        if (!allowed.has(id) || seen.has(id)) continue;
        seen.add(id);
        validIds.push(id);
      }
      if (validIds.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Rejected: no valid sourceEntryIds from the chunk were cited. Retry with exact ids printed in the chunk.",
            },
          ],
          details: { accepted: false },
          terminate: false,
        };
      }
      if (typeof params.complete !== "boolean") {
        return {
          content: [
            {
              type: "text" as const,
              text: "Rejected: include explicit complete=true (whole chunk) or complete=false (cited head prefix only).",
            },
          ],
          details: { accepted: false },
          terminate: false,
        };
      }
      captured = {
        params: { ...params, sourceEntryIds: validIds, complete: params.complete === true },
        sourceEntryIds: validIds,
      };
      return {
        content: [{ type: "text" as const, text: "Checkpoint recorded." }],
        details: { accepted: true },
        terminate: true,
      };
    },
  };

  const priorText = args.priorStateText.trim();
  const hasPriorCheckpoints =
    args.hasPriorCheckpoints ??
    (priorText.length > 0 && priorText !== "No previous checkpoint state exists.");
  const priorBlock = hasPriorCheckpoints
    ? `PREVIOUS CHECKPOINTS — BACKGROUND ONLY (past context; do not copy, repeat, or re-summarize):\n${args.priorStateText}\n\n`
    : "";
  const priorInstruction = hasPriorCheckpoints
    ? "The PREVIOUS CHECKPOINTS block is background reference only: do not copy, repeat, or re-summarize its content. "
    : "";
  const stateInstruction = hasPriorCheckpoints
    ? "The previous canonical state is the authoritative baseline; keep still-valid facts, revise changed facts, and list exact revoked prior constraints in state.supersededConstraints (never silently drop them or keep stale ones)."
    : "This is the first checkpoint, so build the canonical state and delta from this new chunk alone.";
  const userText = `${priorBlock}NEW CONVERSATION CHUNK:
PROCESS ONLY THIS SLICE — record only what this new chunk adds or changes.
${args.chunk}

${priorInstruction}Update ONLY what this new chunk changes. ${stateInstruction} Ignore transient meta/preload instructions and obsolete instructions this chunk supersedes. Tool-result truncation/repetition markers mean omitted bytes exist in recall: do not invent their contents. Write a compact forward-looking handoff for the resuming future assistant: ordered next actions, blockers, active constraints, decisions with rationale, rejected approaches, and non-obvious context; do not recap implementation details discoverable from code, git, or recall. Call record_checkpoint once with the updated state, new delta (only new facts), and exact sourceEntryIds from the chunk. Set complete=true.`;

  const prompts: Message[] = [
    {
      role: "user",
      content: [{ type: "text", text: userText }],
      timestamp: Date.now(),
    },
  ];
  const context = buildAgentContext(CHECKPOINT_OBSERVER_SYSTEM, [
    recordCheckpoint as AgentTool<any>,
  ]);

  const model = args.model as { reasoning?: unknown };
  const reasoning = model.reasoning;
  const thinkingLevel = args.thinkingLevel ?? "low";
  const effectiveMaxTurns = args.maxTurns && args.maxTurns > 0 ? args.maxTurns : 4;
  const turnCap = createTurnCap(effectiveMaxTurns);
  const providerFetch = createProviderFetch(args.providerIdleTimeoutMs);
  const maxOutputTokens =
    typeof args.maxOutputTokens === "number" &&
    Number.isFinite(args.maxOutputTokens) &&
    args.maxOutputTokens > 0
      ? Math.max(1, Math.floor(args.maxOutputTokens))
      : boundedMaxTokens(args.model, AGENT_LOOP_MAX_TOKENS);
  const streamSessionId = args.cacheKey ?? args.sessionId;
  const config: AgentLoopConfig & ProviderFetchOption & LegacyTurnCapOption = {
    model: args.model,
    apiKey: args.apiKey,
    headers: args.headers,
    env: args.env,
    ...(streamSessionId ? { sessionId: streamSessionId } : {}),
    ...(args.cacheRetention ? { cacheRetention: args.cacheRetention } : {}),
    ...(providerFetch ? { fetch: providerFetch } : {}),
    maxTokens: maxOutputTokens,
    convertToLlm: (msgs) => msgs as Message[],
    toolExecution: "sequential",
    ...(reasoning && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
    shouldStopAfterTurn: turnCap.shouldStopAfterTurn,
    finishTurn: turnCap.finishTurn,
  };

  const loop = args.agentLoop ?? agentLoop;
  const bridgeStreamFn = createBridgeStreamFn(streamSimple, args.modelRegistry);
  const streamFn = neverThrow(args.streamFn ?? bridgeStreamFn);
  const stream = loop(prompts, context, config, args.signal, streamFn);
  let agentError: string | undefined;
  const usageState: UsageCaptureState = { sawTurnEndUsage: false };
  const usageTracker = new WorkerUsageTracker();
  try {
    for await (const event of stream) {
      captureStreamEventUsage(event, usageState, (usage) => {
        usageTracker.recordCall(usage);
        args.onUsage?.(usage);
      });
      if (event.type === "agent_end") {
        const msgs = ((event as any).messages || []) as Array<{
          stopReason?: string;
          errorMessage?: string;
        }>;
        agentError = agentCompletionError(msgs, args.signal, captured !== undefined);
      }
    }
    await stream.result();
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (agentError && !captured) {
    throw new WorkerStreamError(`Checkpoint observer: ${agentError}`, 0, false, false);
  }
  if (!captured) {
    throw new WorkerStreamError(
      "Checkpoint observer: record_checkpoint was not called with valid sourceEntryIds",
      0,
      false,
      false,
    );
  }
  const params = captured.params;
  const usage = usageTracker.snapshot();
  const supersededConstraints = normalizeStringArray(params.state.supersededConstraints);
  return {
    state: normalizeCheckpointState(params.state),
    delta: normalizeCheckpointDelta(params.delta),
    sourceEntryIds: captured.sourceEntryIds,
    complete: params.complete === true,
    ...(supersededConstraints.length > 0 ? { supersededConstraints } : {}),
    ...(usage.calls > 0 ? { usage } : {}),
  };
}

export interface CheckpointObserverPassResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  record?: CheckpointRecord;
  error?: string;
}

function sendCheckpointEnvironmentContext(
  pi: ExtensionAPI,
  ctx: CheckpointObserverCtx,
  record: CheckpointRecord,
  anchor?: string,
): void {
  try {
    if (typeof pi.sendMessage !== "function") return;
    // Never deliver a checkpoint ping after the agent has settled or when the
    // host cannot prove a run is currently active.
    if (typeof ctx.isIdle !== "function" || ctx.isIdle() !== false) return;
    const location = anchor || record.coversUpToId;
    const text =
      `--- harness/environment context (informational; no action needed) ---\n` +
      `Background checkpoint #${record.sequence} has been saved for the conversation so far ` +
      `(covering ${record.sourceEntryIds.length} entries through ${location}). ` +
      `Earlier work is already covered and will be part of any later compaction summary. ` +
      `If you later call self_compact, focus its handoff on what changed or remains actionable ` +
      `since this checkpoint rather than repeating already-covered history. ` +
      `Continue your current task normally; this note is not a request to compact or stop.`;
    pi.sendMessage(
      {
        customType: CHECKPOINT_NOTE_CUSTOM_TYPE,
        content: text,
        display: true,
      },
      { triggerTurn: false },
    );
  } catch {
    // Passive context is best-effort and must never break a checkpoint commit.
  }
}

function branchStillAllowsObserverCommit(snapshot: Entry[], live: Entry[]): boolean {
  if (live.length < snapshot.length) return false;
  for (let index = 0; index < snapshot.length; index++) {
    if (snapshot[index]?.id !== live[index]?.id) return false;
  }
  // Any compaction or checkpoint appended after our snapshot is a competing
  // writer: discard this result rather than regressing canonical state/sequence.
  for (let index = snapshot.length; index < live.length; index++) {
    const entry = live[index];
    if (!entry) continue;
    if (entry.type === "compaction") return false;
    if (entry.type === "custom" && entry.customType === OM_CHECKPOINT_RECORDED) return false;
  }
  return true;
}

export function createCheckpointRunId(): string {
  return `checkpoint-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
}

/** Compact main-session context snapshot for observer lifecycle telemetry. */
export function checkpointMainContextDebug(
  entries: Entry[],
  config: Runtime["config"],
  model: unknown,
): Record<string, unknown> {
  const measurement = measureContextUsage(entries, config, model as any);
  return {
    ...contextAccountingDebug(measurement),
    entries: entries.length,
    checkpoints: collectCheckpoints(entries).length,
    cycle: compactionCycleNumber(entries),
  };
}

function safeErrorText(error: unknown, maxChars = 500): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > maxChars ? `${message.slice(0, maxChars - 3)}...` : message;
}

interface ObserverPassTelemetry {
  attempts: number;
  lastModel?: string;
  lastSource?: "candidate" | "session";
}

export async function runCheckpointObserverPass(
  pi: ExtensionAPI,
  runtime: Runtime,
  ctx: CheckpointObserverCtx,
  generation?: RuntimeGeneration,
  deps?: { runAgent?: typeof runCheckpointObserverAgent },
): Promise<CheckpointObserverPassResult> {
  runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
  const enabled = runtime.config.debugLog === true;
  const runId = currentDebugLogRunId() ?? createCheckpointRunId();
  return withDebugLogContext({ enabled, cwd: ctx.cwd, runId }, async () => {
    const passStartedAt = Date.now();
    const telemetry: ObserverPassTelemetry = { attempts: 0 };
    const dbg = (event: string, data: Record<string, unknown> = {}) =>
      debugLog(event, data, enabled);

    const readMainContext = (): Record<string, unknown> | undefined => {
      try {
        return checkpointMainContextDebug(
          ctx.sessionManager.getBranch() as Entry[],
          runtime.config,
          ctx.model,
        );
      } catch {
        return undefined;
      }
    };

    const routineNotice = (message: string, unlockGate = false): boolean => {
      if (typeof runtime.tryEmitWorkerInfo !== "function") return false;
      if (unlockGate && typeof runtime.resetInfoGate === "function") runtime.resetInfoGate();
      return runtime.tryEmitWorkerInfo(ctx.hasUI, ctx.ui, message);
    };

    const warningNotice = (key: string, message: string): void => {
      if (!ctx.hasUI) return;
      const text = `Observational memory: ${message}`;
      if (typeof runtime.emitNotice === "function") {
        runtime.emitNotice(true, ctx.ui, key, text, "warning");
        return;
      }
      try {
        ctx.ui?.notify(text, "warning");
      } catch {
        // Stale UI context — harmless.
      }
    };

    const logSkip = (reason: string, data: Record<string, unknown> = {}) => {
      dbg("checkpoint.skip", { reason, ...data });
    };

    const finish = (
      result: CheckpointObserverPassResult,
      extra: Record<string, unknown> = {},
    ): CheckpointObserverPassResult => {
      const mainContext = readMainContext();
      const outcome = result.ok ? "ok" : result.skipped ? "skipped" : "failed";
      dbg("checkpoint.finish", {
        outcome,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.error ? { error: safeErrorText(result.error) } : {}),
        durationMs: Date.now() - passStartedAt,
        attempts: telemetry.attempts,
        ...(telemetry.lastModel ? { model: telemetry.lastModel } : {}),
        ...(telemetry.lastSource ? { source: telemetry.lastSource } : {}),
        ...(result.record ? { recordId: result.record.id, sequence: result.record.sequence } : {}),
        ...(mainContext ? { mainContext } : {}),
        ...extra,
      });
      return result;
    };

    const runInner = async (): Promise<CheckpointObserverPassResult> => {
      let entries: Entry[];
      try {
        entries = [...(ctx.sessionManager.getBranch() as Entry[])];
      } catch (error) {
        if (isStaleExtensionContextError(error)) {
          logSkip("stale_ctx", { message: safeErrorText(error) });
          return { ok: false, reason: "stale_ctx" };
        }
        throw error;
      }
      let mainContextAtStart: Record<string, unknown> | undefined;
      try {
        mainContextAtStart = checkpointMainContextDebug(entries, runtime.config, ctx.model);
      } catch {
        mainContextAtStart = undefined;
      }
      const uncovered = uncoveredSourceEntries(entries);
      if (uncovered.length === 0) {
        routineNotice("Observational memory: observer skipped (no new content)", true);
        logSkip("no_new_content", { branchEntries: entries.length });
        return { ok: false, skipped: true, reason: "no_new_content" };
      }

      const sessionId = ctx.sessionManager.getSessionId();
      const activeGeneration = generation ?? runtime.captureGeneration(sessionId);
      if (!runtime.isGenerationActive(activeGeneration)) {
        logSkip("stale_generation", { branchEntries: entries.length });
        return { ok: false, skipped: true, reason: "stale_generation" };
      }

      const observerRun = runtime.beginCheckpointObserver(sessionId);
      if (!observerRun) {
        routineNotice("Observational memory: observer skipped (already in flight)", true);
        logSkip("observer_in_flight", { branchEntries: entries.length });
        return { ok: false, skipped: true, reason: "observer_in_flight" };
      }
      const observerSignal = observerRun.controller.signal;
      const forwardAbort = () => {
        if (!observerRun.controller.signal.aborted) {
          observerRun.controller.abort(activeGeneration.signal.reason);
        }
      };
      activeGeneration.signal.addEventListener("abort", forwardAbort, { once: true });
      if (activeGeneration.signal.aborted) forwardAbort();
      const cancelledResult = (): CheckpointObserverPassResult => {
        const reason = !runtime.isGenerationActive(activeGeneration)
          ? "stale_generation"
          : "observer_cancelled";
        logSkip(reason, { branchEntries: entries.length });
        return { ok: false, skipped: true, reason };
      };
      try {
        let lastError: unknown;
        let previousModel: string | undefined;
        for (let attempt = 0; attempt < 5; attempt++) {
          if (!runtime.isGenerationActive(activeGeneration)) {
            logSkip("stale_generation", { attempt, branchEntries: entries.length });
            return { ok: false, skipped: true, reason: "stale_generation" };
          }
          if (observerSignal.aborted || !runtime.isCheckpointObserverRunActive(observerRun)) {
            return cancelledResult();
          }
          let resolved: Awaited<ReturnType<Runtime["resolveModel"]>>;
          try {
            resolved = await runtime.resolveModel(
              {
                model: ctx.model,
                modelRegistry: ctx.modelRegistry,
                hasUI: ctx.hasUI,
                ui: ctx.ui,
                stageModel: runtime.config.observerModel,
                stageFallbacks: runtime.config.observerFallbackModels ?? [],
              },
              observerSignal,
            );
          } catch (error) {
            if (observerSignal.aborted || !runtime.isCheckpointObserverRunActive(observerRun)) {
              return cancelledResult();
            }
            throw error;
          }
          if (!runtime.isGenerationActive(activeGeneration)) {
            logSkip("stale_generation", { attempt, branchEntries: entries.length });
            return { ok: false, skipped: true, reason: "stale_generation" };
          }
          if (observerSignal.aborted || !runtime.isCheckpointObserverRunActive(observerRun)) {
            return cancelledResult();
          }
          if (!resolved.ok) {
            logSkip("model_unavailable", { attempt, modelReason: resolved.reason });
            return { ok: false, reason: resolved.reason };
          }
          const candidateConfig =
            resolved.source === "candidate"
              ? resolved.candidateConfig
              : runtime.config.observerModel;
          const window = effectiveContextWindow(
            resolved.model,
            resolved.source === "candidate" ? resolved.candidateConfig : undefined,
          );
          const summaryBudgetTokens = checkpointSummaryBudgetTokens({
            threshold: autoCompactThreshold(runtime.config, ctx.model as any),
            configured: runtime.config.checkpointSummaryMaxTokens,
          });
          const baseBudget = checkpointObserverBudget({
            window,
            model: resolved.model,
            staticPromptTokens: CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS,
            summaryBudgetTokens,
          });
          const priorStateText = renderObserverPreamble(entries, {
            maxTokens: observerPreambleBudgetTokens(baseBudget.usableChunkTokens),
          });
          const priorCheckpointCount = collectCheckpoints(entries).length;
          const hasPriorCheckpoints = priorCheckpointCount > 0;
          const budget = checkpointObserverBudget({
            window,
            model: resolved.model,
            staticPromptTokens: CHECKPOINT_OBSERVER_STATIC_PROMPT_TOKENS,
            priorStateText,
            summaryBudgetTokens,
          });
          const modelId = modelIdentity(resolved.model as any);
          const modelLabel = modelId ?? "unknown";
          telemetry.lastModel = modelId;
          telemetry.lastSource = resolved.source;
          const budgetDebug = {
            window: budget.window,
            inputBudget: budget.inputBudget,
            outputAllowance: budget.outputAllowance,
            staticPromptTokens: budget.staticPromptTokens,
            turnHeadroomTokens: budget.turnHeadroomTokens,
            safetyMarginTokens: budget.safetyMarginTokens,
            priorStateTokens: budget.priorStateTokens,
            usableChunkTokens: budget.usableChunkTokens,
            summaryBudgetTokens,
          };
          runtime.lastObserverBudget = {
            window,
            inputBudget: budget.inputBudget,
            outputAllowance: budget.outputAllowance,
            usableChunkTokens: budget.usableChunkTokens,
          };
          if (budget.usableChunkTokens <= 0) {
            routineNotice(
              `Observational memory: observer skipped (input budget exhausted for ${modelLabel}: ` +
                `${window.toLocaleString()}-token window, ~${budget.priorStateTokens.toLocaleString()}-token background)`,
              true,
            );
            logSkip("observer_input_budget_exhausted", {
              attempt,
              model: modelId,
              source: resolved.source,
              window,
              budget: budgetDebug,
            });
            return { ok: false, reason: "observer_input_budget_exhausted" };
          }
          const serializeOptions = {
            toolResultMaxChars:
              runtime.config.observerToolResultMaxChars ?? DEFAULT_OBSERVER_TOOL_RESULT_MAX_CHARS,
            collapseRepeatedToolResults: true,
            toolCallPaths: collectToolCallPaths(entries),
          };
          const delivered = trimSerializedPrefix(
            uncovered,
            budget.usableChunkTokens,
            serializeOptions,
          );
          const serialized = serializeSourceAddressedBranchEntries(delivered, serializeOptions);
          if (serialized.sourceEntryIds.length === 0) {
            warningNotice(
              "checkpoint:no_serializable_source_entries",
              "observer skipped: source chunk could not be serialized",
            );
            logSkip("no_serializable_source_entries", {
              attempt,
              model: modelId,
              source: resolved.source,
            });
            return { ok: false, reason: "no_serializable_source_entries" };
          }
          const serializedTokens = estimateStringTokens(serialized.text);
          if (serializedTokens > budget.usableChunkTokens) {
            const message =
              `Checkpoint observer: oversized head source entry (~${serializedTokens} tokens) ` +
              `exceeds usable chunk budget (${budget.usableChunkTokens} tokens)`;
            runtime.lastObserverError = message;
            runtime.markConsolidationError();
            warningNotice(
              `checkpoint:oversized_source_entry:${modelLabel}`,
              `observer skipped: oversized head source entry (~${serializedTokens} tokens) exceeds usable chunk budget (${budget.usableChunkTokens} tokens)`,
            );
            logSkip("oversized_source_entry", {
              attempt,
              model: modelId,
              source: resolved.source,
              window,
              budget: budgetDebug,
              chunk: {
                uncoveredEntries: uncovered.length,
                deliveredEntries: delivered.length,
                tokens: serializedTokens,
              },
            });
            return { ok: false, reason: "oversized_source_entry", error: message };
          }
          const thinking = stageThinking(runtime, candidateConfig);
          if (attempt > 0) {
            dbg("checkpoint.observer_retry", {
              attempt,
              previousModel: previousModel ?? null,
              model: modelId,
              source: resolved.source,
            });
          }
          const chunkDebug = {
            uncoveredEntries: uncovered.length,
            deliveredEntries: delivered.length,
            truncated: delivered.length < uncovered.length,
            chars: serialized.text.length,
            tokens: serializedTokens,
            toolResultMaxChars: serializeOptions.toolResultMaxChars,
          };
          dbg("checkpoint.observer_start", {
            attempt,
            retry: attempt > 0,
            ...(attempt > 0 && previousModel ? { previousModel } : {}),
            model: modelId,
            source: resolved.source,
            thinking,
            window,
            summaryBudgetTokens,
            ...(mainContextAtStart ? { mainContext: mainContextAtStart } : {}),
            prior: {
              count: priorCheckpointCount,
              hasPriorCheckpoints,
              chars: priorStateText.length,
              tokens: budget.priorStateTokens,
            },
            budget: budgetDebug,
            chunk: chunkDebug,
            maxTurns: runtime.config.agentMaxTurns ?? 4,
          });
          if (attempt > 0) {
            routineNotice(
              `Observational memory: observer retrying on ${modelLabel} (attempt ${attempt + 1}, ` +
                `~${serializedTokens.toLocaleString()}-token chunk, ~${budget.priorStateTokens.toLocaleString()}-token background)`,
              true,
            );
          } else {
            routineNotice(
              `Observational memory: observer running on ${modelLabel} ` +
                `(~${serializedTokens.toLocaleString()}-token chunk, ` +
                `~${budget.priorStateTokens.toLocaleString()}-token background, ` +
                `~${budget.usableChunkTokens.toLocaleString()}-token budget)`,
            );
          }
          const headers = withProviderAttributionHeaders(
            resolved.model,
            resolved.headers,
            sessionId,
          );
          const attemptStartedAt = Date.now();
          telemetry.attempts = attempt + 1;
          previousModel = modelId;
          try {
            const runAgent = deps?.runAgent ?? runCheckpointObserverAgent;
            const result = await runWorkerAttempt(
              "observer",
              runtime.config.workerAttemptTimeoutMs,
              observerSignal,
              (signal) =>
                runAgent({
                  model: resolved.model,
                  apiKey: resolved.apiKey,
                  headers,
                  env: resolved.env,
                  priorStateText,
                  hasPriorCheckpoints,
                  chunk: serialized.text,
                  allowedSourceEntryIds: serialized.sourceEntryIds,
                  signal,
                  maxTurns: runtime.config.agentMaxTurns ?? 4,
                  maxOutputTokens: budget.outputAllowance,
                  thinkingLevel: thinking,
                  providerIdleTimeoutMs: runtime.config.providerIdleTimeoutMs,
                  modelRegistry: ctx.modelRegistry,
                  sessionId,
                  cacheKey: workerCacheKey("observer", sessionId),
                  cacheRetention: runtime.config.cacheRetention,
                }),
            );
            const attemptDurationMs = Date.now() - attemptStartedAt;
            dbg("checkpoint.observer_complete", {
              attempt,
              model: modelId,
              source: resolved.source,
              thinking,
              durationMs: attemptDurationMs,
              complete: result.complete === true,
              citedEntries: result.sourceEntryIds.length,
              ...(result.usage ? { usage: result.usage } : {}),
              result: {
                state: {
                  completed: result.state.completed.length,
                  inProgress: result.state.inProgress.length,
                  blocked: result.state.blocked.length,
                  nextActions: result.state.nextActions.length,
                  constraints: result.state.constraints.length,
                },
                delta: {
                  decisions: result.delta.decisions.length,
                  rejectedApproaches: result.delta.rejectedApproaches.length,
                  failuresAndFixes: result.delta.failuresAndFixes.length,
                  importantEvents: result.delta.importantEvents.length,
                  filesChanged: result.delta.filesChanged.length,
                  openQuestions: result.delta.openQuestions.length,
                },
              },
            });
            if (!runtime.isGenerationActive(activeGeneration)) {
              logSkip("stale_generation", { attempt, branchEntries: entries.length });
              return { ok: false, skipped: true, reason: "stale_generation" };
            }
            if (observerSignal.aborted || !runtime.isCheckpointObserverRunActive(observerRun)) {
              return cancelledResult();
            }
            const coverage = buildCoverageRange(uncovered, serialized.sourceEntryIds, {
              fullChunk: result.complete,
              citedIds: result.sourceEntryIds,
            });
            if (!coverage) {
              throw new WorkerStreamError(
                "Checkpoint observer: incomplete result has no cited head prefix",
                0,
                false,
                false,
              );
            }
            // Rebase sequence/state against the live branch immediately before
            // the synchronous append. Any competing compaction/checkpoint
            // appended while the observer awaited the model discards this run;
            // ordinary new source entries appended meanwhile remain uncovered.
            let liveEntries: Entry[];
            try {
              liveEntries = ctx.sessionManager.getBranch() as Entry[];
            } catch (error) {
              if (isStaleExtensionContextError(error)) {
                const message = safeErrorText(error);
                logSkip("stale_ctx", { attempt, model: modelId, source: resolved.source, message });
                return { ok: false, reason: "stale_ctx", error: message };
              }
              throw error;
            }
            if (!branchStillAllowsObserverCommit(entries, liveEntries)) {
              logSkip("branch_changed", {
                attempt,
                model: modelId,
                source: resolved.source,
                snapshotBranchEntries: entries.length,
                liveBranchEntries: liveEntries.length,
              });
              return { ok: false, skipped: true, reason: "branch_changed" };
            }
            // Harness-side carry-forward guard: an observer may rewrite the
            // narrative state, but earlier completed milestones and user
            // constraints are unioned unless explicitly superseded.
            const previousCheckpoint = latestCheckpoint(liveEntries);
            const previousState = previousCheckpoint?.record.state ?? emptyCheckpointState();
            const state = applyStatePatch(previousState, {
              ...result.state,
              ...(result.supersededConstraints
                ? { supersededConstraints: result.supersededConstraints }
                : {}),
            });
            const liveBranchEntriesAtCommit = liveEntries.length;
            const liveBranchDelta = liveBranchEntriesAtCommit - entries.length;
            const record = makeObserverCheckpoint({
              entries: liveEntries,
              state,
              delta: result.delta,
              coverage,
              model: modelId,
              thinking,
              ...(result.usage ? { usage: result.usage } : {}),
            });
            pi.appendEntry(OM_CHECKPOINT_RECORDED, record);
            if (runtime.config.checkpointPassiveContext === true) {
              sendCheckpointEnvironmentContext(pi, ctx, record);
            }
            const recordedAt = Date.now();
            const stateMerge = {
              constraintsBefore: previousState.constraints.length,
              constraintsAfter: state.constraints.length,
              constraintsSupersededRequested: result.supersededConstraints?.length ?? 0,
              constraintsRemoved: previousState.constraints.filter(
                (constraint) => !state.constraints.includes(constraint),
              ).length,
              completedBefore: previousState.completed.length,
              completedAfter: state.completed.length,
              completedAdded: Math.max(0, state.completed.length - previousState.completed.length),
            };
            dbg("checkpoint.recorded", {
              id: record.id,
              sequence: record.sequence,
              previousSequence: previousCheckpoint?.record.sequence ?? 0,
              cycle: record.cycle,
              source: record.source,
              coversFromId: record.coversFromId,
              coversUpToId: record.coversUpToId,
              sourceEntryCount: record.sourceEntryIds.length,
              model: modelId,
              thinking,
              attempt,
              durationMs: attemptDurationMs,
              totalDurationMs: recordedAt - passStartedAt,
              snapshotBranchEntries: entries.length,
              liveBranchEntries: liveBranchEntriesAtCommit,
              liveBranchDelta,
              rebase: liveBranchDelta > 0 ? "rebased" : "none",
              stateMerge,
              stateChars: JSON.stringify(record.state).length,
              deltaChars: JSON.stringify(record.delta).length,
              ...(record.narrative ? { narrativeChars: record.narrative.length } : {}),
              ...(record.usage ? { usage: record.usage } : {}),
            });
            runtime.lastObserverError = undefined;
            routineNotice(
              `Observational memory: checkpoint #${record.sequence} saved ` +
                `(${record.sourceEntryIds.length} entries, ${record.coversFromId} → ${record.coversUpToId}, ${modelLabel})`,
              true,
            );
            return { ok: true, record };
          } catch (error) {
            lastError = error;
            if (!runtime.isGenerationActive(activeGeneration)) {
              logSkip("stale_generation", { attempt, branchEntries: entries.length });
              return { ok: false, skipped: true, reason: "stale_generation" };
            }
            if (observerSignal.aborted || !runtime.isCheckpointObserverRunActive(observerRun)) {
              return cancelledResult();
            }
            const message = error instanceof Error ? error.message : String(error);
            dbg("checkpoint.observer_attempt_error", {
              attempt,
              model: modelId,
              source: resolved.source,
              thinking,
              durationMs: Date.now() - attemptStartedAt,
              errorName: error instanceof Error ? error.name : typeof error,
              message: safeErrorText(message),
            });
            if (resolved.source === "candidate") {
              runtime.recordRetryableError(resolved.candidateConfig, error, "observer");
            } else {
              runtime.recordDeterministicError(
                resolved.model,
                error,
                "observer",
                runtime.config.observerModel,
              );
            }
            if (isStaleExtensionContextError(error)) {
              const safeMessage = safeErrorText(message);
              logSkip("stale_ctx", {
                attempt,
                model: modelId,
                source: resolved.source,
                message: safeMessage,
              });
              return { ok: false, reason: "stale_ctx", error: safeMessage };
            }
          }
        }
        const message = lastError instanceof Error ? lastError.message : String(lastError);
        runtime.lastObserverError = message;
        runtime.markConsolidationError();
        warningNotice("checkpoint:observer_failed", `observer failed: ${safeErrorText(message)}`);
        return { ok: false, error: message, reason: "observer_failed" };
      } finally {
        activeGeneration.signal.removeEventListener("abort", forwardAbort);
        runtime.endCheckpointObserver(observerRun);
      }
    };

    try {
      return finish(await runInner());
    } catch (error) {
      const mainContext = readMainContext();
      dbg("checkpoint.finish", {
        outcome: "error",
        reason: "exception",
        error: safeErrorText(error),
        durationMs: Date.now() - passStartedAt,
        attempts: telemetry.attempts,
        ...(telemetry.lastModel ? { model: telemetry.lastModel } : {}),
        ...(telemetry.lastSource ? { source: telemetry.lastSource } : {}),
        ...(mainContext ? { mainContext } : {}),
      });
      throw error;
    }
  });
}

export async function ensureCheckpointCoverageBeforeCompaction(
  pi: ExtensionAPI,
  runtime: Runtime,
  ctx: CheckpointObserverCtx,
  maxPasses = 3,
): Promise<void> {
  try {
    if (!runtime.isMemoryEnabled(ctx as any)) return;
    let entries = ctx.sessionManager.getBranch() as Entry[];
    if (collectCheckpoints(entries).length === 0) return;
    for (let pass = 0; pass < maxPasses; pass++) {
      entries = ctx.sessionManager.getBranch() as Entry[];
      const uncovered = uncoveredSourceEntries(entries);
      if (uncovered.length === 0) return;
      const result = await runCheckpointObserverPass(pi, runtime, ctx);
      if (!result.ok) return;
    }
  } catch {
    // Fallback path: compaction still proceeds with checkpoint/VCC summary.
  }
}

export interface CheckpointObserverCtx {
  cwd: string;
  hasUI: boolean;
  isIdle?: () => boolean;
  ui?: { notify: (message: string, type?: "warning" | "info" | "error") => void };
  model: unknown;
  modelRegistry: any;
  sessionManager: {
    getBranch: () => unknown;
    getSessionId: () => string;
    isPersisted?: () => boolean;
  };
}
