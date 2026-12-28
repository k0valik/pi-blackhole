/**
 * Capture the last successful provider request per session for prefix-cache
 * compaction replay. In-memory only; cleared on session/model/compaction
 * boundaries.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesSkippedProvider } from "../../core/provider-skip.js";
import type { Entry } from "../ledger/types.js";
import type { Runtime } from "../runtime.js";

export interface CapturedRequest {
  payload: Record<string, unknown>;
  provider?: string;
  id?: string;
  api?: string;
  sessionId?: string;
  /** Last branch entry id included in the captured request. */
  leafId?: string | null;
  capturedAt: number;
}

function clonePayload(payload: unknown): Record<string, unknown> | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  try {
    return structuredClone(payload) as Record<string, unknown>;
  } catch {
    try {
      return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
}

function currentLeafId(ctx: any): string | null {
  try {
    const leaf = ctx?.sessionManager?.getLeafId?.();
    if (typeof leaf === "string") return leaf;
  } catch {
    // fall through
  }
  try {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (Array.isArray(branch) && branch.length > 0) {
      const id = branch[branch.length - 1]?.id;
      return typeof id === "string" ? id : null;
    }
  } catch {
    // ignore
  }
  return null;
}

function matchesModel(
  pending: CapturedRequest,
  message: { provider?: unknown; model?: unknown },
): boolean {
  if (
    pending.provider &&
    typeof message.provider === "string" &&
    message.provider !== pending.provider
  ) {
    return false;
  }
  if (pending.id && typeof message.model === "string" && message.model !== pending.id) {
    return false;
  }
  return true;
}

export function getPrefixCapture(runtime: Runtime): CapturedRequest | undefined {
  return runtime.prefixCapture as CapturedRequest | undefined;
}

export function clearPrefixCapture(runtime: Runtime): void {
  runtime.prefixCapture = undefined;
  runtime.prefixPendingCapture = undefined;
}

/**
 * Whether the captured exact-prefix conversation covers all entries selected
 * for compaction. Selected entries after the captured request's leaf were not
 * seen by the replay model and must not be silently summarized away.
 */
export function captureCoversSelectedIds(
  entries: readonly Entry[],
  capture: Pick<CapturedRequest, "leafId">,
  selectedIds: readonly string[],
): boolean {
  if (!capture.leafId) return false;
  const leafIndex = entries.findIndex((entry) => entry?.id === capture.leafId);
  if (leafIndex < 0) return false;
  for (const id of selectedIds) {
    const index = entries.findIndex((entry) => entry?.id === id);
    if (index < 0) continue;
    if (index > leafIndex) return false;
  }
  return true;
}

export function registerPrefixCapture(pi: ExtensionAPI, runtime: Runtime): void {
  pi.on("before_provider_request", (event: any, ctx: any) => {
    try {
      runtime.ensureConfig(ctx?.cwd ?? process.cwd());
      if (!runtime.config.prefixCompaction) return undefined;
      if (runtime.prefixReplayInFlight) return undefined;
      if (matchesSkippedProvider(runtime.config, ctx?.model)) return undefined;
      const model = ctx?.model as { provider?: unknown; id?: unknown; api?: unknown } | undefined;
      const payload = clonePayload(event?.payload);
      if (!payload) return undefined;
      const capture: CapturedRequest = {
        payload,
        provider: typeof model?.provider === "string" ? model.provider : undefined,
        id: typeof model?.id === "string" ? model.id : undefined,
        api: typeof model?.api === "string" ? model.api : undefined,
        sessionId: (() => {
          try {
            return ctx?.sessionManager?.getSessionId?.();
          } catch {
            return undefined;
          }
        })(),
        leafId: currentLeafId(ctx),
        capturedAt: Date.now(),
      };
      runtime.prefixPendingCapture = capture;
    } catch {
      // Capture is best-effort; compaction falls back deterministically.
    }
    return undefined;
  });

  pi.on("message_end", (event: any) => {
    try {
      if (runtime.prefixReplayInFlight) return;
      if (event?.message?.role !== "assistant") return;
      const pending = runtime.prefixPendingCapture as CapturedRequest | undefined;
      if (!pending) return;
      runtime.prefixPendingCapture = undefined;
      const stopReason = event.message.stopReason;
      if (stopReason === "error" || stopReason === "aborted") return;
      if (!matchesModel(pending, event.message)) return;
      runtime.prefixCapture = pending;
    } catch {
      // ignore
    }
  });

  const clear = () => clearPrefixCapture(runtime);
  pi.on("session_start", clear);
  pi.on("session_shutdown", clear);
  pi.on("session_compact", clear);
  pi.on("session_tree", clear);
  pi.on("model_select", clear);
}
