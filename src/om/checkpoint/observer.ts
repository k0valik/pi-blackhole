/**
 * Checkpoint Observer — single constrained structured-output pass that turns an
 * uncovered transcript slice into an updated canonical state + delta checkpoint.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentLoop, type AgentLoopConfig, type AgentTool } from "@earendil-works/pi-agent-core";
import type { CacheRetention, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import type { Static } from "typebox";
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
import { effectiveContextWindow } from "../model-budget.js";
import { boundedMaxTokens, AGENT_LOOP_MAX_TOKENS } from "../model-budget.js";
import {
  WORKER_TURN_HEADROOM_TOKENS,
  workerInputBudget,
  workerOutputAllowance,
} from "../prompt-budget.js";
import { modelIdentity } from "../worker-usage.js";
import { estimateStringTokens } from "../tokens.js";
import { serializeSourceAddressedBranchEntries } from "../serialize.js";
import { isStaleExtensionContextError, WorkerStreamError } from "../retryable-error.js";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import type { Entry } from "../ledger/types.js";
import type { Runtime, RuntimeGeneration } from "../runtime.js";
import {
  buildCoverageRange,
  collectCheckpoints,
  makeObserverCheckpoint,
  uncoveredSourceEntries,
} from "./store.js";
import {
  normalizeCheckpointDelta,
  normalizeCheckpointState,
  CHECKPOINT_NOTE_CUSTOM_TYPE,
  OM_CHECKPOINT_RECORDED,
  type CheckpointDelta,
  type CheckpointRecord,
  type CheckpointState,
} from "./types.js";
import { renderObserverPreamble } from "./render.js";

export const CHECKPOINT_OBSERVER_SYSTEM = `You are the checkpoint summarizer for a coding assistant session.

Your output becomes the assistant's memory after older conversation is compacted. A future assistant session will resume this work with only your structured checkpoint plus later messages. Preserve facts accurately; never invent details, file paths, identifiers, decisions, or test results.

You receive:
1. The previous canonical session state and recent checkpoint deltas (if any).
2. A new chunk of conversation with [Source entry id: <id>] labels.

Update the canonical session state and emit a delta for what is new in this chunk:
- state.objective: the user's overall goal for this session.
- state.currentState: concise current situation, including what is implemented and where things stand.
- state.completed: concrete things finished (including important decisions already acted on).
- state.inProgress: work currently underway.
- state.blocked: blockers/unresolved problems.
- state.nextActions: ordered immediate next steps for the resuming assistant.
- state.constraints: explicit user restrictions, preferences, corrections, and invariants that remain in force.
- delta.decisions: new technical/product decisions with brief rationale.
- delta.rejectedApproaches: approaches considered and rejected, with why.
- delta.importantEvents: other durable facts, discoveries, or state changes.
- delta.filesChanged: file paths created/edited/moved/deleted (verbatim).
- delta.verification: tests/checks that passed, failed, or were not run.
- delta.openQuestions: unresolved questions that need answers.

Rules:
- The updated state must include everything still relevant from the previous state; do not silently drop earlier constraints, completed work, or decisions unless the chunk explicitly supersedes them.
- Write new deltas only; do not restate unchanged history.
- Preserve exact file paths, identifiers, error strings, commit SHAs, config keys, and user wording when they matter.
- Cite the smallest exact set of source entry ids from the chunk that support the checkpoint in sourceEntryIds. Never invent ids. If nothing new is worth recording, produce the same previous state with an empty delta and cite at least the chunk's first/last source id.
- Call record_checkpoint once with complete=true. Keep output compact and information-dense.`;

export const CheckpointStateSchema = Type.Object({
  objective: Type.String(),
  currentState: Type.String(),
  completed: Type.Array(Type.String()),
  inProgress: Type.Array(Type.String()),
  blocked: Type.Array(Type.String()),
  nextActions: Type.Array(Type.String()),
  constraints: Type.Array(Type.String()),
});

export const CheckpointVerificationSchema = Type.Object({
  testsPassed: Type.Array(Type.String()),
  testsFailed: Type.Array(Type.String()),
  testsNotRun: Type.Array(Type.String()),
});

export const CheckpointDeltaSchema = Type.Object({
  decisions: Type.Array(Type.String()),
  rejectedApproaches: Type.Array(Type.String()),
  importantEvents: Type.Array(Type.String()),
  filesChanged: Type.Array(Type.String()),
  verification: CheckpointVerificationSchema,
  openQuestions: Type.Array(Type.String()),
});

export const RecordCheckpointSchema = Type.Object({
  state: CheckpointStateSchema,
  delta: CheckpointDeltaSchema,
  sourceEntryIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  complete: Type.Optional(Type.Boolean()),
});

export type RecordCheckpointArgs = Static<typeof RecordCheckpointSchema>;

function schemaStaticJson(schema: unknown): string {
  if (schema == null) return "";
  try {
    const toJson = (schema as { toJsonSchema?: () => unknown }).toJsonSchema;
    if (typeof toJson === "function") return JSON.stringify(toJson.call(schema)) ?? "";
    return JSON.stringify(schema) ?? "";
  } catch {
    return "";
  }
}

const STATIC_PROMPT_TOKENS =
  estimateStringTokens(CHECKPOINT_OBSERVER_SYSTEM) +
  estimateStringTokens(schemaStaticJson(RecordCheckpointSchema)) +
  256;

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

function fitDeliveredEntries(entries: Entry[], maxTokens: number): Entry[] {
  if (entries.length === 0) return entries;
  const fits = (count: number): boolean => {
    const serialized = serializeSourceAddressedBranchEntries(entries.slice(0, count));
    return estimateStringTokens(serialized.text) <= maxTokens;
  };
  if (fits(entries.length)) return entries;
  let lo = 1;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return entries.slice(0, lo);
}

export interface CheckpointObserverAgentArgs {
  model: Model<any>;
  apiKey: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  priorStateText: string;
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
}

export interface CheckpointObserverAgentResult {
  state: CheckpointState;
  delta: CheckpointDelta;
  sourceEntryIds: string[];
  complete: boolean;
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
      captured = {
        params: { ...params, sourceEntryIds: validIds, complete: params.complete !== false },
        sourceEntryIds: validIds,
      };
      return {
        content: [{ type: "text" as const, text: "Checkpoint recorded." }],
        details: { accepted: true },
        terminate: true,
      };
    },
  };

  const userText = `PREVIOUS CANONICAL STATE AND RECENT DELTAS:
${args.priorStateText}

NEW CONVERSATION CHUNK:
${args.chunk}

Call record_checkpoint once with the updated state, new delta, and exact sourceEntryIds from the chunk. Set complete=true.`;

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
  try {
    for await (const event of stream) {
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
  return {
    state: normalizeCheckpointState(params.state),
    delta: normalizeCheckpointDelta(params.delta),
    sourceEntryIds: captured.sourceEntryIds,
    complete: params.complete !== false,
  };
}

export interface CheckpointObserverPassResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  record?: CheckpointRecord;
  error?: string;
}

export function sendCheckpointBoundaryNote(
  pi: ExtensionAPI,
  record: CheckpointRecord,
  anchor?: string,
): void {
  try {
    if (typeof pi.sendMessage !== "function") return;
    const location = anchor || `entry ${record.coversUpToId}`;
    const text =
      `Checkpoint ${record.sequence} saved (${location}). ` +
      `When you call self_compact, summarize only work after this checkpoint; earlier work is already captured.`;
    pi.sendMessage(
      {
        customType: CHECKPOINT_NOTE_CUSTOM_TYPE,
        content: text,
        display: false,
      },
      { deliverAs: "nextTurn" },
    );
  } catch {
    // Boundary note is a best-effort context hint; never break a checkpoint commit.
  }
}

export async function runCheckpointObserverPass(
  pi: ExtensionAPI,
  runtime: Runtime,
  ctx: CheckpointObserverCtx,
  generation?: RuntimeGeneration,
  deps?: { runAgent?: typeof runCheckpointObserverAgent },
): Promise<CheckpointObserverPassResult> {
  runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
  let entries: Entry[];
  try {
    entries = ctx.sessionManager.getBranch() as Entry[];
  } catch (error) {
    if (isStaleExtensionContextError(error)) return { ok: false, reason: "stale_ctx" };
    throw error;
  }
  const uncovered = uncoveredSourceEntries(entries);
  if (uncovered.length === 0) return { ok: false, skipped: true, reason: "no_new_content" };

  const sessionId = ctx.sessionManager.getSessionId();
  const activeGeneration = generation ?? runtime.captureGeneration(sessionId);
  if (!runtime.isGenerationActive(activeGeneration)) {
    return { ok: false, skipped: true, reason: "stale_generation" };
  }

  const runId = `checkpoint-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  return withDebugLogContext(
    { enabled: runtime.config.debugLog === true, cwd: ctx.cwd, runId },
    async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!runtime.isGenerationActive(activeGeneration)) {
          return { ok: false, skipped: true, reason: "stale_generation" };
        }
        const resolved = await runtime.resolveModel(
          {
            model: ctx.model,
            modelRegistry: ctx.modelRegistry,
            hasUI: ctx.hasUI,
            ui: ctx.ui,
            stageModel: runtime.config.observerModel,
            stageFallbacks: runtime.config.observerFallbackModels ?? [],
          },
          activeGeneration.signal,
        );
        if (!resolved.ok) {
          return { ok: false, reason: resolved.reason };
        }
        const candidateConfig =
          resolved.source === "candidate" ? resolved.candidateConfig : runtime.config.observerModel;
        const window = effectiveContextWindow(
          resolved.model,
          resolved.source === "candidate" ? resolved.candidateConfig : undefined,
        );
        const outputAllowance = workerOutputAllowance(window, resolved.model);
        const inputBudget = workerInputBudget(window, resolved.model);
        const priorStateText = renderObserverPreamble(entries);
        const usableChunkTokens = Math.max(
          512,
          inputBudget -
            STATIC_PROMPT_TOKENS -
            WORKER_TURN_HEADROOM_TOKENS -
            estimateStringTokens(priorStateText),
        );
        const delivered = fitDeliveredEntries(uncovered, usableChunkTokens);
        const serialized = serializeSourceAddressedBranchEntries(delivered);
        if (serialized.sourceEntryIds.length === 0) {
          return { ok: false, reason: "no_serializable_source_entries" };
        }
        const thinking = stageThinking(runtime, candidateConfig);
        const modelId = modelIdentity(resolved.model);
        const headers = withProviderAttributionHeaders(resolved.model, resolved.headers, sessionId);
        try {
          const runAgent = deps?.runAgent ?? runCheckpointObserverAgent;
          const result = await runWorkerAttempt(
            "observer",
            runtime.config.workerAttemptTimeoutMs,
            activeGeneration.signal,
            (signal) =>
              runAgent({
                model: resolved.model,
                apiKey: resolved.apiKey,
                headers,
                env: resolved.env,
                priorStateText,
                chunk: serialized.text,
                allowedSourceEntryIds: serialized.sourceEntryIds,
                signal,
                maxTurns: 4,
                maxOutputTokens: outputAllowance,
                thinkingLevel: thinking,
                providerIdleTimeoutMs: runtime.config.providerIdleTimeoutMs,
                modelRegistry: ctx.modelRegistry,
                sessionId,
                cacheKey: workerCacheKey("observer", sessionId),
                cacheRetention: runtime.config.cacheRetention,
              }),
          );
          if (!runtime.isGenerationActive(activeGeneration)) {
            return { ok: false, skipped: true, reason: "stale_generation" };
          }
          const coverage = buildCoverageRange(uncovered, serialized.sourceEntryIds, {
            fullChunk: result.complete,
            citedIds: result.sourceEntryIds,
          });
          if (!coverage) {
            throw new WorkerStreamError(
              "Checkpoint observer: produced no coverable source range",
              0,
              false,
              false,
            );
          }
          const record = makeObserverCheckpoint({
            entries,
            state: result.state,
            delta: result.delta,
            coverage,
            model: modelId,
            thinking,
          });
          pi.appendEntry(OM_CHECKPOINT_RECORDED, record);
          sendCheckpointBoundaryNote(pi, record);
          debugLog("checkpoint.recorded", {
            id: record.id,
            sequence: record.sequence,
            source: record.source,
            coversFromId: record.coversFromId,
            coversUpToId: record.coversUpToId,
            sourceEntryCount: record.sourceEntryIds.length,
            model: modelId,
          });
          runtime.lastObserverError = undefined;
          return { ok: true, record };
        } catch (error) {
          lastError = error;
          if (!runtime.isGenerationActive(activeGeneration)) {
            return { ok: false, skipped: true, reason: "stale_generation" };
          }
          const message = error instanceof Error ? error.message : String(error);
          debugLog("checkpoint.observer_attempt_error", {
            attempt,
            model: modelId,
            message,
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
            return { ok: false, reason: "stale_ctx", error: message };
          }
        }
      }
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      runtime.lastObserverError = message;
      runtime.markConsolidationError();
      return { ok: false, error: message, reason: "observer_failed" };
    },
  );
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
  ui?: { notify: (message: string, type?: "warning" | "info" | "error") => void };
  model: unknown;
  modelRegistry: any;
  sessionManager: {
    getBranch: () => unknown;
    getSessionId: () => string;
    isPersisted?: () => boolean;
  };
}
