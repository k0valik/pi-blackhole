/**
 * Prefix compaction replay: run the captured session through the active model
 * (exact cached prefix) or a configured secondary model (canonical serialized
 * replay), appending one summary instruction, and return the agent summary.
 */
import type { Message } from "@earendil-works/pi-ai";
import { estimateStringTokens } from "../tokens.js";
import { serializeConversation } from "../serialize.js";
import type { Entry } from "../ledger/types.js";
import type { Runtime } from "../runtime.js";
import type { OmModelConfig } from "../../core/unified-config.js";
import { getPrefixCapture, type CapturedRequest } from "./capture.js";
import { assertPrefixPreserved, buildForkPayload, lowerOutputCap } from "./fork.js";

export interface PrefixReplayResult {
  ok: boolean;
  mode?: "exact" | "canonical";
  text?: string;
  usage?: unknown;
  provider?: string;
  id?: string;
  api?: string;
  reason?: string;
  captureLeafId?: string | null;
}

export interface PrefixReplayInput {
  runtime: Runtime;
  ctx: any;
  branchEntries: Entry[];
  /** Converted selected messages for the canonical secondary-model path. */
  messages?: Message[];
  previousSummary?: string;
  tokensBefore?: number;
  signal?: AbortSignal;
}

export const PREFIX_COMPACTION_ASK_BASE =
  "You are producing a compaction handoff for the conversation above. " +
  "Reply with plain text only — do not call any tools. " +
  "Start with the marker [Agent Summary], then give a concise forward-looking handoff: " +
  "Objective, Current state, Next actions (ordered), Blocked, Constraints, In progress, " +
  "Decisions and rationale, Rejected approaches, Open questions, and Important events. " +
  "Prioritize what a future assistant needs to continue; omit details rediscoverable " +
  "from code, git, or recall. Do not repeat prior checkpoint summaries unless updating them.";

export function buildPrefixAsk(extra?: string): string {
  return extra ? `${PREFIX_COMPACTION_ASK_BASE}\n\n${extra}` : PREFIX_COMPACTION_ASK_BASE;
}

function replyText(response: any): string {
  const content = response?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const text = content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n")
    .trim();
  if (!text) return "";
  const tagged = /<summary>([\s\S]*?)<\/summary>/i.exec(text);
  return (tagged ? tagged[1] : text).trim();
}

function hasToolCall(response: any): boolean {
  return (
    Array.isArray(response?.content) &&
    response.content.some((block: any) => block?.type === "toolCall")
  );
}

function interpretResponse(
  response: any,
  meta: Omit<PrefixReplayResult, "ok" | "text">,
): PrefixReplayResult {
  if (response?.stopReason === "aborted") {
    return { ok: false, ...meta, reason: response?.errorMessage ?? "aborted" };
  }
  if (response?.stopReason === "error") {
    return { ok: false, ...meta, reason: response?.errorMessage ?? "provider_error" };
  }
  if (response?.stopReason === "length") {
    return { ok: false, ...meta, reason: "truncated_reply" };
  }
  const text = replyText(response);
  if (!text || hasToolCall(response)) {
    return {
      ok: false,
      ...meta,
      reason: hasToolCall(response) ? "tool_call_reply" : "empty_reply",
    };
  }
  return {
    ok: true,
    ...meta,
    text,
    usage: response?.usage,
    provider: typeof response?.provider === "string" ? response.provider : meta.provider,
    id: typeof response?.model === "string" ? response.model : meta.id,
  };
}

function sameTarget(active: any, configured?: OmModelConfig): boolean {
  if (!configured) return true;
  return configured.provider === active?.provider && configured.id === active?.id;
}

function fitsWindow(contextWindow: unknown, inputTokens: number, reserve = 4096): boolean {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return true;
  }
  return inputTokens + reserve <= contextWindow;
}

async function sendExact(
  ctx: any,
  capture: CapturedRequest,
  ask: string,
  signal: AbortSignal | undefined,
  runtime: Runtime,
): Promise<{ response?: any; applied?: boolean; fork?: Record<string, unknown>; error?: string }> {
  const fork = buildForkPayload(capture.api ?? "", capture.payload, ask);
  if (!fork) return { error: "unsupported_api" };
  if (!assertPrefixPreserved(capture.api ?? "", capture.payload, fork)) {
    return { error: "prefix_not_preserved" };
  }
  const registry = ctx?.modelRegistry;
  if (!registry || typeof registry.complete !== "function") return { error: "no_model_registry" };
  let applied = false;
  const stubContext = {
    systemPrompt: "Summarize.",
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "Summarize." }],
        timestamp: 0,
      },
    ],
  };
  const options: Record<string, unknown> = {
    signal,
    sessionId: ctx?.sessionManager?.getSessionId?.(),
    onPayload: () => {
      applied = true;
      return fork;
    },
  };
  // `modelRegistry.complete` goes straight to the provider (with auth/routing
  // and our onPayload override); it does not run the session extension
  // `before_provider_request` chain again, so captured payloads that already
  // reflect other extensions' mutations are not mutated a second time.
  runtime.prefixReplayInFlight = true;
  try {
    let response = await registry.complete(ctx.model, stubContext, options as never);
    if (!applied) return { error: "payload_rewrite_not_applied" };
    // Retry once with a lowered output cap on overflow/error.
    if (response?.stopReason === "error") {
      const lowered = lowerOutputCap(fork, 8192);
      if (lowered) {
        applied = false;
        const retryOptions = {
          ...options,
          onPayload: () => {
            applied = true;
            return lowered;
          },
        };
        const retry = await registry.complete(ctx.model, stubContext, retryOptions as never);
        if (applied) response = retry;
      }
    }
    return { response, applied, fork };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    runtime.prefixReplayInFlight = false;
  }
}

async function sendCanonical(
  ctx: any,
  targetModel: any,
  targetConfig: OmModelConfig,
  transcript: string,
  ask: string,
  signal: AbortSignal | undefined,
  runtime: Runtime,
): Promise<{ response?: any; error?: string }> {
  const registry = ctx?.modelRegistry;
  if (!registry || typeof registry.complete !== "function") return { error: "no_model_registry" };
  const content = `${transcript}\n\n---\n\n${ask}`;
  const context = {
    systemPrompt: "You produce concise, forward-looking compaction handoffs. Reply with text only.",
    messages: [{ role: "user", content, timestamp: Date.now() }],
  };
  const options: Record<string, unknown> = {
    signal,
    sessionId: ctx?.sessionManager?.getSessionId?.(),
  };
  if (targetConfig.thinking) options.reasoning = targetConfig.thinking;
  runtime.prefixReplayInFlight = true;
  try {
    const response = await registry.complete(targetModel, context, options as never);
    return { response };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    runtime.prefixReplayInFlight = false;
  }
}

/**
 * Attempt prefix compaction replay. Never throws; returns { ok: false, reason }
 * so the caller can fall back to deterministic checkpoints/VCC.
 */
export async function runPrefixReplay(input: PrefixReplayInput): Promise<PrefixReplayResult> {
  const { runtime, ctx, branchEntries, signal } = input;
  try {
    runtime.ensureConfig(ctx?.cwd ?? process.cwd());
    const config = runtime.config;
    if (!config.prefixCompaction) return { ok: false, reason: "disabled" };
    if (runtime.idleCompactionActive) return { ok: false, reason: "idle_compaction" };
    if (runtime.agentSuppliedHandoffForNextCompact) {
      return { ok: false, reason: "self_compact_handoff" };
    }
    const active = ctx?.model as
      | { provider?: string; id?: string; api?: string; contextWindow?: number }
      | undefined;
    if (!active?.provider || !active?.id) return { ok: false, reason: "no_active_model" };

    const targetConfig = config.prefixCompactionModel;
    const exact = sameTarget(active, targetConfig);
    if (exact) {
      const capture = getPrefixCapture(runtime);
      if (!capture) return { ok: false, reason: "no_capture" };
      if (capture.provider !== active.provider || capture.id !== active.id) {
        return { ok: false, reason: "capture_model_mismatch" };
      }
      if (!capture.api) return { ok: false, reason: "missing_api" };
      if (capture.api !== active.api) {
        return { ok: false, reason: "capture_model_mismatch" };
      }
      const ask = buildPrefixAsk();
      const inputTokens = (input.tokensBefore ?? 0) + estimateStringTokens(ask);
      if (!fitsWindow(active.contextWindow, inputTokens)) {
        return { ok: false, reason: "context_window" };
      }
      const sent = await sendExact(ctx, capture, ask, signal, runtime);
      if (!sent.response) return { ok: false, reason: sent.error ?? "replay_failed" };
      const result = interpretResponse(sent.response, {
        mode: "exact",
        provider: active.provider,
        id: active.id,
        api: active.api,
        captureLeafId: capture.leafId,
      });
      return result;
    }

    // Secondary model: canonical serialized replay from the current selected
    // conversation (no cache expectation, no patched source payload).
    const targetConfigResolved = targetConfig as OmModelConfig;
    const targetModel = ctx?.modelRegistry?.find?.(
      targetConfigResolved.provider,
      targetConfigResolved.id,
    );
    if (!targetModel) return { ok: false, reason: "target_model_not_found" };
    let messages = input.messages;
    if (!messages) {
      let sourceEntries: Entry[] = branchEntries;
      try {
        const projected = ctx?.sessionManager?.buildContextEntries?.();
        if (Array.isArray(projected) && projected.length > 0) sourceEntries = projected as Entry[];
      } catch {
        // fall back to branch entries
      }
      const entries = sourceEntries.filter(
        (entry): entry is Entry & { message: any } =>
          entry?.type === "message" && typeof (entry as any).message === "object",
      );
      const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
      messages = entries.flatMap((entry) => {
        try {
          return convertToLlm([entry.message]) as Message[];
        } catch {
          return [];
        }
      });
    }
    const transcriptParts: string[] = [];
    if (input.previousSummary?.trim()) {
      transcriptParts.push(`[Previous Compaction Summary]\n${input.previousSummary.trim()}`);
    }
    const transcript = serializeConversation(messages ?? [], { toolResultMaxChars: 20000 });
    if (transcript.trim()) transcriptParts.push(transcript);
    const combined = transcriptParts.join("\n\n");
    const ask = buildPrefixAsk();
    const inputTokens = estimateStringTokens(combined) + estimateStringTokens(ask);
    const window =
      (typeof targetConfigResolved.contextWindow === "number" &&
      Number.isFinite(targetConfigResolved.contextWindow) &&
      targetConfigResolved.contextWindow > 0
        ? targetConfigResolved.contextWindow
        : (targetModel as { contextWindow?: number }).contextWindow) ?? 128_000;
    if (!fitsWindow(window, inputTokens)) return { ok: false, reason: "target_context_window" };
    const sent = await sendCanonical(
      ctx,
      targetModel,
      targetConfigResolved,
      combined,
      ask,
      signal,
      runtime,
    );
    if (!sent.response) return { ok: false, reason: sent.error ?? "replay_failed" };
    return interpretResponse(sent.response, {
      mode: "canonical",
      provider: targetConfigResolved.provider,
      id: targetConfigResolved.id,
      api: (targetModel as { api?: string }).api,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
