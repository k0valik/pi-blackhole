/**
 * Before-compact hook — handles pi-vcc compaction + OM content injection.
 *
 * Upstream: https://github.com/sting8k/pi-vcc (src/hooks/before-compact.ts)
 * Modified by pi-vcc-om:
 * - After pi-vcc compiles its summary, calls buildCompactionProjection
 *   and renderSummary to append observations/reflections to the output.
 * - This is the single joining point between pi-vcc and OM.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "fs";
import {
  compile,
  compileSegment,
  extractRecallNote,
  stripOMContent,
  stripRecallNotes,
} from "../core/summarize";
import {
  buildAppendOnlyDetails,
  collectActiveSegments,
  coverageForMessages,
  projectAppendOnlyContext,
} from "../core/compaction-chain.js";
import { getModelProvider, matchesSkippedProvider } from "../core/provider-skip.js";
import type { SubagentContextLike } from "../core/subagent-detector.js";
import { isPiVccAppendDetails, type PiVccCompactionDetails } from "../details";
import {
  assignAliasesForSelection,
  buildAliasMap,
  buildCompactionProjection,
  foldLedger,
  makeReflectionRenderer,
  observationToSummaryLine,
  priorityOverflowNote,
  renderSummary,
  renderOptionsFromConfig,
  type AliasMap,
  type MemoryRenderContext,
} from "../om/ledger/index.js";
import type { Entry, Observation } from "../om/ledger/types.js";
import type { Runtime } from "../om/runtime.js";
import { debugLog } from "../om/debug-log.js";
import { getCooldownEntry } from "../om/cooldown.js";
import { autoCompactThreshold, effectiveContextWindow } from "../om/model-budget.js";
import { DEFAULTS, configFileNeedsMigration } from "../core/unified-config.js";
import { buildRetainedToolOutputProjection } from "../core/tool-output-budget.js";
import { buildGlobalIndexById, loadGlobalIndexById } from "../core/global-indices.js";
import { loadGitFileTags } from "../extract/git-status.js";
import { collectFilesTouched } from "../extract/file-touch.js";
import { isToolSafeCut } from "../core/tool-safe-cut.js";
import { observedPrefixIndex } from "../core/observation-boundary.js";
import { selectPressureTail } from "../core/context-pressure.js";
import { buildRetainedTailProjection, tailRetentionBudgetTokens } from "../core/tail-retention.js";
import { estimateEntryTokens, estimateStringTokens } from "../om/tokens.js";
import {
  renderAppendCompactionParts,
  renderCheckpointCompactionSummary,
  renderPriorCheckpointProvenance,
} from "../om/checkpoint/render.js";
import { checkpointSummaryBudgetTokens, fitTextToTokens } from "../om/checkpoint/budget.js";
import { collectCheckpointFileIndex } from "../om/checkpoint/files.js";
import { collectCheckpoints, uncoveredSourceEntries } from "../om/checkpoint/store.js";
import {
  captureCoversSelectedIds,
  getPrefixCapture,
  runPrefixReplay,
  type PrefixReplayResult,
} from "../om/prefix-compaction/index.js";

/**
 * Entries that belong to the provider-visible conversation tail. Distinct from
 * the observer's `isSourceEntry` (om/ledger/progress.ts), which excludes
 * `custom_message` from observer input: extension injections are aimed at the
 * main session model, so the unobserved-tail anchor must keep marking them —
 * otherwise a still-pending injection between the OM boundary and the cut
 * would be evicted from context at the next compaction (see
 * tests/unobserved-live-window.test.ts).
 */
function isProviderConversationEntry(entry: { type: string }): boolean {
  return (
    entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary"
  );
}

/** Count the actual host wrapper, not only the summary's text. */
const summaryContextTokens = (summary: string): number =>
  convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]).reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );

/** Conservative width for an alias that has not been assigned yet. */
const ALIAS_PLACEHOLDER = "m00000";

interface MemoryRenderEnvironment {
  aliasMap: AliasMap;
  observationById: ReadonlyMap<string, Observation>;
  indexByEntryId: ReadonlyMap<string, number>;
  lineageEntryIds: ReadonlySet<string>;
}

function buildMemoryRenderEnvironment(
  branchEntries: readonly Entry[],
  globalIndexById: ReadonlyMap<string, number> | undefined,
): MemoryRenderEnvironment {
  const folded = foldLedger(branchEntries as Entry[]);
  return {
    aliasMap: buildAliasMap(branchEntries),
    observationById: folded.observationsById,
    indexByEntryId: globalIndexById ?? new Map(),
    lineageEntryIds: new Set(branchEntries.map((entry) => entry.id)),
  };
}

function renderContextFor(
  environment: MemoryRenderEnvironment,
  aliasById: ReadonlyMap<string, string>,
  aliasPlaceholder?: string,
): MemoryRenderContext {
  return {
    aliasById,
    observationById: environment.observationById,
    indexByEntryId: environment.indexByEntryId,
    lineageEntryIds: environment.lineageEntryIds,
    ...(aliasPlaceholder ? { aliasPlaceholder } : {}),
  };
}

export const PI_VCC_COMPACT_INSTRUCTION = "__pi_vcc__";

// ── Migration reminder ────────────────────────────────────────────────────────

/** Per-session notification count for migration reminder (max 2). */
const migrationNotifyCount = new Map<string, number>();

/**
 * Show migration reminder notification if user's on-disk config still has legacy keys.
 * At most 2 notifications per session. Call after compaction completes.
 */
export function notifyMigrationReminder(
  sessionId: string,
  notify: (msg: string, level: string) => void,
): void {
  const count = migrationNotifyCount.get(sessionId) ?? 0;
  if (count >= 2) return;
  if (!configFileNeedsMigration()) return;
  migrationNotifyCount.set(sessionId, count + 1);
  notify("blackhole: Use `/blackhole configure` to save your updated configuration.", "info");
}

const formatTokens = (n: number): string => {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

export interface CompactionStats {
  summarized: number;
  kept: number;
  keptTokensEst: number;
  compactAll: boolean;
  totalUserTurns: number;
  keptUserTurns: number;
  requestedKeepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  keepFallbackToCompactAll: boolean;
  smartKeepAdjusted: boolean;
  smartFromKeep: number;
}

/**
 * Format compaction stats for user-visible notification.
 * Example output:
 *   blackhole: 6 source entries processed; tail kept 1/4 user turns (~0.5k tok).
 */
export const formatCompactionStats = (stats: CompactionStats): string => {
  const parts: string[] = [`${stats.summarized} source entries processed`];
  parts.push(`tail kept ${stats.keptUserTurns}/${stats.totalUserTurns} user turns`);
  if (stats.smartKeepAdjusted) {
    parts.push(`smart keep:${stats.smartFromKeep}→${stats.keptUserTurns}`);
  }
  if (stats.keepFallbackToCompactAll) {
    parts.push(`compact-all`);
  }
  return `blackhole: ${parts.join("; ")} (~${formatTokens(stats.keptTokensEst)} tok).`;
};

const dbg = (debug: boolean, data: Record<string, unknown>) => {
  if (!debug) return;
  try {
    writeFileSync("/tmp/pi-blackhole-debug.json", JSON.stringify(data, null, 2));
  } catch {}
};

const previewContent = (content: unknown): string => {
  if (typeof content === "string") return content.slice(0, 300);
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (c?.type === "text") return c.text ?? "";
        if (c?.type === "toolCall") return `[toolCall:${c.name}]`;
        if (c?.type === "thinking") return `[thinking]`;
        if (c?.type === "image") return `[image:${c.mimeType}]`;
        return `[${c?.type ?? "unknown"}]`;
      })
      .join("\n")
      .slice(0, 300);
  }
  return "";
};

interface EntryWithMessage {
  entry: { id: string; type: string };
  message: { role: string; content: unknown };
}

export type OwnCutCancelReason = "no_live_messages" | "too_few_live_messages";

export type OwnCutResult =
  | {
      ok: true;
      messages: any[];
      /** Session entry ids backing `messages`, in the same order. */
      selectedIds: string[];
      firstKeptEntryId: string;
      compactAll: boolean;
    }
  | { ok: false; reason: OwnCutCancelReason };

export function buildOwnCut(
  branchEntries: any[],
  /** Pi's firstKeptEntryId from preparation (undefined = don't use Pi's cut). */
  piFirstKeptEntryId?: string,
  /** "pi-default" = use Pi's cut, "minimal" = keep only last user message (current). */
  tailBehavior?: "pi-default" | "minimal" | "unobserved",
  options?: {
    /** Overflow recovery may cut inside the active turn at a tool-safe
     *  assistant boundary when no user-turn boundary advanced the window. */
    allowIntraTurnCut?: boolean;
  },
): OwnCutResult {
  // Find the last compaction entry and its firstKeptEntryId
  let lastCompactionIdx = -1;
  let lastKeptId: string | undefined;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i].type === "compaction") {
      lastCompactionIdx = i;
      lastKeptId = branchEntries[i].firstKeptEntryId;
      break;
    }
  }

  if (tailBehavior === "unobserved") {
    // Restrict selection to the currently retained window. Older messages are
    // already represented by previousSummary even when OM coverage lags behind.
    const keptIndex = lastKeptId ? branchEntries.findIndex((entry) => entry.id === lastKeptId) : -1;
    const liveStart =
      lastCompactionIdx < 0 ? 0 : keptIndex >= 0 ? keptIndex : lastCompactionIdx + 1;
    const messages = branchEntries
      .slice(liveStart)
      .filter((entry) => entry.type === "message" && entry.message);
    if (messages.length === 0) return { ok: false, reason: "no_live_messages" };
    const boundary = observedPrefixIndex(branchEntries);
    let cut = messages.findIndex((entry) => branchEntries.indexOf(entry) > boundary);
    const firstUnobservedCut = cut < 0 ? messages.length - 1 : cut;
    if (cut < 0) cut = messages.length - 1;
    // A whole user turn is the conservative validity boundary. In particular,
    // an observed tool call must not be separated from its pending result.
    while (
      cut > 0 &&
      (messages[cut].message.role !== "user" ||
        !isToolSafeCut(branchEntries, branchEntries.indexOf(messages[cut])))
    )
      cut--;
    // No user-turn boundary inside the retained window (e.g. one long active
    // turn). On overflow recovery, fall back to the first unobserved tool-safe
    // cut so the observed prefix can be summarized instead of deferring every
    // attempt (#215). Tool-safety alone is the hard constraint: never orphan a
    // retained tool result, never split a call/result pair.
    if (options?.allowIntraTurnCut && cut === 0 && firstUnobservedCut > 0) {
      let alt = firstUnobservedCut;
      while (alt > 0 && !isToolSafeCut(branchEntries, branchEntries.indexOf(messages[alt]))) alt--;
      if (alt > 0 && messages[alt].message.role !== "toolResult") cut = alt;
    }
    return {
      ok: true,
      messages: messages.slice(0, cut).map((entry) => entry.message),
      selectedIds: messages.slice(0, cut).map((entry) => entry.id),
      firstKeptEntryId:
        branchEntries.find(
          (entry, index) =>
            index >= liveStart &&
            index > boundary &&
            index < branchEntries.indexOf(messages[cut]) &&
            isProviderConversationEntry(entry),
        )?.id ?? messages[cut].id,
      compactAll: false,
    };
  }

  // Orphan recovery: triggers when lastKeptId is set to "" (sentinel from prior
  // compact-all) OR set to an id that no longer exists in the branch. In both cases,
  // start collecting from right after the last compaction entry.
  const hasPriorCompaction = lastCompactionIdx >= 0;
  const hasValidKeptId = !!lastKeptId && branchEntries.some((e: any) => e.id === lastKeptId);
  const orphanRecovery = hasPriorCompaction && !hasValidKeptId;

  // Collect live messages
  const liveMessages: EntryWithMessage[] = [];
  if (orphanRecovery) {
    for (let i = lastCompactionIdx + 1; i < branchEntries.length; i++) {
      const e = branchEntries[i];
      if (e.type === "compaction") continue;
      if (e.type === "message" && e.message) {
        liveMessages.push({ entry: e, message: e.message });
      }
    }
  } else {
    let foundKept = !lastKeptId; // if no prior compaction, start collecting immediately
    for (const e of branchEntries) {
      if (!foundKept && e.id === lastKeptId) foundKept = true;
      if (!foundKept) continue;
      if (e.type === "compaction") continue;
      if (e.type === "message" && e.message) {
        liveMessages.push({ entry: e, message: e.message });
      }
    }
  }

  // Minimal normally cuts at the last user message. If Pi found a later safe
  // split-turn boundary, use it too so one oversized current turn is not kept whole.
  // With no user message after the first live one, minimal has no cut of its own
  // (index 0), so any Pi cut past the window start is later and wins.
  let minimalCutIdx = liveMessages.length - 1;
  while (minimalCutIdx > 0 && liveMessages[minimalCutIdx]?.message.role !== "user") {
    minimalCutIdx--;
  }

  // ── Pi's cut path: always use in pi-default; in minimal only when later ──
  if (piFirstKeptEntryId) {
    const cutInBranch = branchEntries.findIndex((e: any) => e.id === piFirstKeptEntryId);
    if (cutInBranch >= 0) {
      const liveCutIdx = liveMessages.findIndex((lm) => lm.entry.id === piFirstKeptEntryId);
      if (liveCutIdx > 0 && (tailBehavior === "pi-default" || liveCutIdx > minimalCutIdx)) {
        return {
          ok: true,
          messages: liveMessages.slice(0, liveCutIdx).map((e) => e.message),
          selectedIds: liveMessages.slice(0, liveCutIdx).map((e) => e.entry.id),
          firstKeptEntryId: piFirstKeptEntryId,
          compactAll: false,
        };
      }
      if (liveCutIdx === 0 && tailBehavior === "pi-default") {
        // Pi's cut is at first live message.
        // Pi wants to keep everything, so only compact-all is acceptable (summarizes
        // everything for a fresh page).  If minimal path would aggressively cut
        // (multiple user messages), cancel to respect Pi's guidance.
        let lastUserIdx = liveMessages.length - 1;
        while (lastUserIdx > 0 && liveMessages[lastUserIdx].message.role !== "user") {
          lastUserIdx--;
        }
        if (lastUserIdx > 0) {
          // Multiple user messages — minimal would aggressively cut, violating Pi
          return { ok: false, reason: "too_few_live_messages" };
        }
        // Single user message — fall through to minimal path (will compact-all)
      }
      // liveCutIdx === -1: piFirstKeptEntryId not found in liveMessages
      // (e.g., refers to a non-message entry like type:"custom" OM metadata or
      // type:"compaction"). Resolve to the next message entry after pi's cut point.
      if (liveCutIdx < 0) {
        const nextMsgEntry = branchEntries.find(
          (e: any, i: number) => i > cutInBranch && e.type === "message" && e.message,
        );
        if (nextMsgEntry) {
          const resolvedId: string = nextMsgEntry.id;
          const resolvedLiveIdx = liveMessages.findIndex((lm) => lm.entry.id === resolvedId);
          if (
            resolvedLiveIdx > 0 &&
            (tailBehavior === "pi-default" || resolvedLiveIdx > minimalCutIdx)
          ) {
            return {
              ok: true,
              messages: liveMessages.slice(0, resolvedLiveIdx).map((e) => e.message),
              selectedIds: liveMessages.slice(0, resolvedLiveIdx).map((e) => e.entry.id),
              firstKeptEntryId: resolvedId,
              compactAll: false,
            };
          }
          if (resolvedLiveIdx === 0 && tailBehavior === "pi-default") {
            let lastUserIdx = liveMessages.length - 1;
            while (lastUserIdx > 0 && liveMessages[lastUserIdx].message.role !== "user") {
              lastUserIdx--;
            }
            if (lastUserIdx > 0) {
              return { ok: false, reason: "too_few_live_messages" };
            }
            // Single user message — fall through to minimal (will compact-all)
          }
          // resolvedLiveIdx === -1: resolved message not in liveMessages
          // (shouldn't happen since liveMessages starts from prior firstKeptEntryId
          // which should be before or at pi's cut), but fall through if it does.
        }
        // No message found after pi's cut point in branch — fall through
      }
    }
    // piFirstKeptEntryId not found in branch → fall through to minimal / orphan recovery
  }

  if (liveMessages.length === 0) return { ok: false, reason: "no_live_messages" };
  if (liveMessages.length <= 2) return { ok: false, reason: "too_few_live_messages" };

  // Summarize all messages, keep only the last user message as context
  let cutIdx = liveMessages.length - 1;
  while (cutIdx > 0 && liveMessages[cutIdx].message.role !== "user") {
    cutIdx--;
  }

  if (cutIdx <= 0) {
    // Single user prompt scenario (or no user at all).
    // Compact EVERYTHING and keep no tail. This handles both:
    //  - Single user prompt at index 0: compact all, fresh start after summary
    //  - No user message at all (e.g., long assistant/tool chain): still compact
    //    to recover from context overflow rather than cancelling and leaving
    //    the session unrecoverable.
    // firstKeptEntryId="" is a sentinel: pi-core's buildSessionContext won't match it
    // (so 0 kept from pre-compaction), and next buildOwnCut triggers orphan recovery.
    return {
      ok: true,
      messages: liveMessages.map((e) => e.message),
      selectedIds: liveMessages.map((e) => e.entry.id),
      firstKeptEntryId: "",
      compactAll: true,
    };
  }

  return {
    ok: true,
    messages: liveMessages.slice(0, cutIdx).map((e) => e.message),
    selectedIds: liveMessages.slice(0, cutIdx).map((e) => e.entry.id),
    firstKeptEntryId: liveMessages[cutIdx].entry.id,
    compactAll: false,
  };
}

const REASON_MESSAGES: Record<OwnCutCancelReason, string> = {
  no_live_messages: "blackhole: Nothing to compact (no live messages)",
  too_few_live_messages:
    'blackhole: Too few live messages — Pi\'s default logic preserves visible context. Set tailBehavior to "minimal" in config to force compaction with fewer messages.',
};

/** Issue #207: `provider/id` of the active session model, or null when the
 *  host exposes no model identity. Pi's native summarizer runs on this model
 *  whenever our hook yields; virtual models re-resolve at request time, so
 *  this is the configured model, not the routed result. */
export function sessionModelIdentity(model: unknown): string | null {
  const m = model as { provider?: unknown; id?: unknown } | undefined;
  return typeof m?.provider === "string" && typeof m?.id === "string"
    ? `${m.provider}/${m.id}`
    : null;
}

/**
 * Issue #207 — call at every yield site: each `return` that hands compaction
 * back to Pi sends the summary to Pi's own summarizer, which runs on the
 * ACTIVE SESSION MODEL (pi captures `this.model` before emitting
 * session_before_compact). That is a separate ownership domain from the OM
 * worker chain — `sessionFallback` and OM candidate cooldowns never apply to
 * it. Trace the boundary so the debug log answers "which model is about to
 * summarize", and warn once per cooldown window when the session model sits
 * inside one of OUR persisted windows: the one case where the boundary is
 * actionable (switch via /model, or set compactionEngine "blackhole").
 */
function noteYieldToPiSummarizer(omRuntime: Runtime, ctx: ExtensionContext, reason: string): void {
  const identity = sessionModelIdentity(ctx.model);
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  const entry =
    identity && typeof model?.provider === "string" && typeof model?.id === "string"
      ? getCooldownEntry({ provider: model.provider, id: model.id })
      : undefined;
  debugLog(
    "before_compact.yields_to_pi_summarizer",
    {
      reason,
      model: identity,
      cooldownActive: entry !== undefined,
      cooldownUntil: entry?.until,
    },
    omRuntime.config.debugLog === true,
  );
  if (!identity || !entry) return;
  // One warning per cooldown window (appendFallbackNotified convention): a
  // fresh window after this one expires can announce again.
  const noticeKey = `yield-cooldown:${identity}:${entry.until}`;
  if (omRuntime.yieldCooldownNoticeKey === noticeKey) return;
  omRuntime.yieldCooldownNoticeKey = noticeKey;
  ctx.ui?.notify?.(
    `blackhole: compaction yielded to Pi — Pi's summarizer will use the session model ${identity}, which is in a cooldown window until ${entry.until}. Switch with /model, or set compactionEngine "blackhole" to keep summarization off the session model.`,
    "warning",
  );
}

export const registerBeforeCompactHook = (pi: ExtensionAPI, omRuntime: Runtime) => {
  const handle = (
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
    prefixReplay?: PrefixReplayResult,
  ): any => {
    const { preparation, branchEntries, customInstructions } = event;
    const isPiVcc = customInstructions === PI_VCC_COMPACT_INSTRUCTION;
    const skipPrefixReplayForHandoff = omRuntime.agentSuppliedHandoffForNextCompact;
    omRuntime.agentSuppliedHandoffForNextCompact = false;

    // Establish attribution for this attempt before config/context access can
    // throw. Every attempt overwrites stale state; success/failure hooks consume it.
    omRuntime.compactWasPiVcc = isPiVcc;
    omRuntime.lastCompactCancelled = false;
    omRuntime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
    const trace = (ev: string, d?: Record<string, unknown>) =>
      debugLog(ev, d, omRuntime.config.debugLog === true);

    // Subagent gate: detected children yield the compaction hook to Pi's native
    // summarizer when Blackhole compaction is disabled for them. Returning
    // undefined keeps the hook out of the compaction result entirely; Pi can
    // still compact natively at its own threshold if the host/runner allows it.
    if (
      typeof omRuntime.isCompactionEnabled === "function" &&
      !omRuntime.isCompactionEnabled(ctx as unknown as SubagentContextLike)
    ) {
      // We did not own this attempt: clear attribution flags so compact-failed
      // and session_compact handlers treat it as Pi's compaction.
      omRuntime.compactWasPiVcc = false;
      omRuntime.lastCompactCancelled = false;
      trace("before_compact.yield_to_pi_subagent", { reason: "subagent_compaction_off" });
      return;
    }

    // Provider-aware skip: another engine owns compaction for this provider
    // (e.g. pi-codex-compaction for OpenAI Codex). Step aside entirely so
    // exactly one compaction engine acts per turn, regardless of extension
    // registration order. Applies to auto and explicit (/blackhole) paths.
    // EXPERIMENTAL compat shim — do not extend; see src/core/provider-skip.ts.
    if (matchesSkippedProvider(omRuntime.config, ctx.model)) {
      trace("before_compact.provider_skipped", {
        provider: getModelProvider(ctx.model),
        skipForProviders: omRuntime.config.skipForProviders,
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "provider_skipped");
      return;
    }

    trace("before_compact.enter", {
      customInstructions,
      isPiVcc,
      overrideDefaultCompaction: omRuntime.config.overrideDefaultCompaction,
      manualMode:
        omRuntime.config.compaction === "manual" || omRuntime.config.noAutoCompact === true,
      branchLength: branchEntries.length,
      hasPreviousSummary: !!preparation.previousSummary,
      model: sessionModelIdentity(ctx.model),
    });

    // Always handle explicit /blackhole marker.
    // Otherwise, only handle when user opted in via settings.

    // NEW: Unified compaction guards
    // compaction "off": blackhole skips auto-triggered, but /blackhole still uses blackhole pipeline
    if (omRuntime.config.compaction === "off" && !isPiVcc) {
      trace("before_compact.return_early", { reason: "compaction_off" });
      noteYieldToPiSummarizer(omRuntime, ctx, "compaction_off");
      return;
    }

    // compactionEngine "pi-default" means let Pi handle auto-triggered compactions
    if (omRuntime.config.compactionEngine === "pi-default" && !isPiVcc) {
      trace("before_compact.return_early", {
        reason: "compactionEngine_pi_default",
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "compactionEngine_pi_default");
      return;
    }

    // compaction "manual": /compact falls through to Pi, /blackhole still works
    if (omRuntime.config.compaction === "manual" && !isPiVcc) {
      trace("before_compact.return_early", { reason: "compaction_manual" });
      noteYieldToPiSummarizer(omRuntime, ctx, "compaction_manual");
      return;
    }

    // LEGACY: old config key guards — only apply when new keys are absent (unmigrated config)
    if (
      omRuntime.config.compaction === undefined &&
      omRuntime.config.compactionEngine === undefined
    ) {
      if (!isPiVcc && !omRuntime.config.overrideDefaultCompaction) {
        trace("before_compact.return_early", {
          reason: "overrideDefaultCompaction=false and not /blackhole",
        });
        noteYieldToPiSummarizer(omRuntime, ctx, "overrideDefaultCompaction=false");
        return;
      }

      if (
        (omRuntime.config.compaction === "manual" || omRuntime.config.noAutoCompact) &&
        !isPiVcc
      ) {
        trace("before_compact.cancel", {
          reason: "manual mode and not /blackhole",
        });
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }

    // Determine effective tail behavior for buildOwnCut
    // Both /blackhole and auto-triggered default to "minimal" (aggressive cut);
    // users can opt into "pi-default" (gentler) by setting tailBehavior in config.
    const effectiveTailBehavior = omRuntime.config.tailBehavior ?? "minimal";

    trace("before_compact.tail_behavior", {
      effectiveTailBehavior,
      configTailBehavior: omRuntime.config.tailBehavior,
      isPiVcc,
      piFirstKeptEntryId: preparation.firstKeptEntryId,
    });

    const allowIntraTurnCut = event.reason === "overflow";
    let ownCut = buildOwnCut(
      branchEntries as any[],
      preparation.firstKeptEntryId,
      effectiveTailBehavior,
      { allowIntraTurnCut },
    );
    if (!ownCut.ok) {
      const lastComp = [...branchEntries].reverse().find((e: any) => e.type === "compaction");
      const lastCompIdx = lastComp ? (branchEntries as any[]).indexOf(lastComp) : -1;

      // Recompute liveMessages view (same logic as buildOwnCut) for diagnostic
      const lastKeptId: string | undefined = (lastComp as any)?.firstKeptEntryId;
      const hasPriorCompaction = lastCompIdx >= 0;
      const hasValidKeptId =
        !!lastKeptId && (branchEntries as any[]).some((e: any) => e.id === lastKeptId);
      const diagOrphan = hasPriorCompaction && !hasValidKeptId;
      const liveRoles: string[] = [];
      if (diagOrphan) {
        for (let i = lastCompIdx + 1; i < branchEntries.length; i++) {
          const e = (branchEntries as any[])[i];
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      } else {
        let foundKept = !lastKeptId;
        for (const e of branchEntries as any[]) {
          if (!foundKept && e.id === lastKeptId) foundKept = true;
          if (!foundKept) continue;
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      }
      const userIndices = liveRoles.reduce<number[]>(
        (acc, r, i) => (r === "user" ? (acc.push(i), acc) : acc),
        [],
      );

      dbg(omRuntime.config.debug, {
        cancelled: true,
        reason: ownCut.reason,
        isPiVcc,
        counts: {
          total: branchEntries.length,
          messages: (branchEntries as any[]).filter((e: any) => e.type === "message").length,
          compactions: (branchEntries as any[]).filter((e: any) => e.type === "compaction").length,
          entriesAfterLastCompaction:
            lastCompIdx >= 0 ? branchEntries.length - lastCompIdx - 1 : null,
        },
        liveMessages: {
          count: liveRoles.length,
          userCount: userIndices.length,
          firstUserIdx: userIndices[0] ?? null,
          lastUserIdx: userIndices[userIndices.length - 1] ?? null,
          roleSequence:
            liveRoles.length <= 30
              ? liveRoles
              : [...liveRoles.slice(0, 10), "...", ...liveRoles.slice(-10)],
        },
        lastCompaction: lastComp
          ? {
              hasFirstKeptEntryId: !!(lastComp as any).firstKeptEntryId,
              foundInBranch: (lastComp as any).firstKeptEntryId
                ? (branchEntries as any[]).some(
                    (e: any) => e.id === (lastComp as any).firstKeptEntryId,
                  )
                : null,
            }
          : null,
        tail: (branchEntries as any[]).slice(-5).map((e: any) => ({
          type: e.type,
          role: e.type === "message" ? e.message?.role : undefined,
          hasContent: e.type === "message" ? e.message?.content != null : undefined,
        })),
      });

      trace("before_compact.cancel", { reason: ownCut.reason, isPiVcc });
      try {
        ctx?.ui?.notify?.(REASON_MESSAGES[ownCut.reason], "warning");
      } catch {}
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }

    // On overflow, an unobserved cut that selects nothing cannot advance
    // firstKept; the same raw window would remain. Before yielding to Pi's
    // summarizer, try the minimal tail cut in-house: it can honor Pi's
    // split-turn boundary even when unobserved has no usable user-turn
    // boundary (#219). Non-overflow compaction keeps the unobserved retention
    // contract and defers instead.
    if (
      event.reason === "overflow" &&
      effectiveTailBehavior === "unobserved" &&
      !ownCut.compactAll &&
      ownCut.selectedIds.length === 0
    ) {
      const minimalCut = buildOwnCut(
        branchEntries as any[],
        preparation.firstKeptEntryId,
        "minimal",
      );
      if (minimalCut.ok && (minimalCut.compactAll || minimalCut.selectedIds.length > 0)) {
        ownCut = minimalCut;
        trace("before_compact.unobserved_minimal_fallback", {
          firstKeptEntryId: minimalCut.firstKeptEntryId,
          selected: minimalCut.selectedIds.length,
          compactAll: minimalCut.compactAll,
        });
        ctx.ui?.notify?.(
          "blackhole: unobserved tail cannot advance; using the minimal tail cut to recover from overflow.",
          "warning",
        );
      } else {
        trace("before_compact.unobserved_minimal_fallback", {
          ok: false,
          reason: minimalCut.ok ? "empty_selection" : minimalCut.reason,
        });
      }
    }

    let allEntries: any[] = [];
    try {
      const entries = ctx.sessionManager?.getEntries?.();
      if (Array.isArray(entries)) allEntries = entries;
    } catch {
      // Omitted outputs remain generically recallable when an index is unproven.
    }
    let globalIndexById: Map<string, number> | undefined;
    try {
      if (allEntries.length > 0) globalIndexById = buildGlobalIndexById(allEntries);
    } catch {
      globalIndexById = undefined;
    }
    if (!globalIndexById) {
      try {
        const sf = (ctx as any)?.sessionManager?.getSessionFile?.();
        if (typeof sf === "string" && sf) globalIndexById = loadGlobalIndexById(sf);
      } catch {
        globalIndexById = undefined;
      }
    }

    const memoryRenderEnvironment = buildMemoryRenderEnvironment(
      branchEntries as Entry[],
      globalIndexById,
    );
    const budgetRenderContext = renderContextFor(
      memoryRenderEnvironment,
      memoryRenderEnvironment.aliasMap.byId,
      ALIAS_PLACEHOLDER,
    );
    const renderBudgetObservation = (observation: Observation): string =>
      observationToSummaryLine(observation, budgetRenderContext);
    const renderBudgetReflection = makeReflectionRenderer(
      renderOptionsFromConfig(omRuntime.config),
      budgetRenderContext,
    );

    const pressureEnabled = omRuntime.config.contextPressureFallback === "vcc";
    let pressureBridged = false;
    if (pressureEnabled) {
      const preferredCut = ownCut;
      const originalSelected = new Set(preferredCut.selectedIds);
      const preferredIndex = branchEntries.findIndex(
        (entry) => entry.id === preferredCut.firstKeptEntryId,
      );
      const candidateEntries = (id: string) => {
        const end =
          id === "" ? branchEntries.length : branchEntries.findIndex((entry) => entry.id === id);
        return branchEntries.filter(
          (entry, index) =>
            entry.type === "message" &&
            (originalSelected.has(entry.id) ||
              (preferredIndex >= 0 && index >= preferredIndex && index < end)),
        );
      };
      const pressure = selectPressureTail({
        entries: branchEntries,
        firstKeptEntryId: preferredCut.firstKeptEntryId,
        contextWindow:
          ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
            ? effectiveContextWindow(ctx.model)
            : undefined,
        reserveTokens:
          (preparation.settings?.reserveTokens ?? Number.NaN) +
          estimateStringTokens(ctx.getSystemPrompt?.() ?? ""),
        keepRecentTokens: preparation.settings?.keepRecentTokens ?? Number.NaN,
        summaryTokens: (id) => {
          const sources = candidateEntries(id);
          const messages = sources.flatMap((entry) =>
            entry.type === "message" ? convertToLlm([entry.message]) : [],
          );
          const summary = compile({
            messages,
            previousSummary: preparation.previousSummary,
            fileOps: {
              readFiles: [...preparation.fileOps.read],
              modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
            },
            cwd: ctx.cwd ?? process.cwd(),
          });
          const projectionBoundary =
            effectiveTailBehavior === "unobserved"
              ? (branchEntries[observedPrefixIndex(branchEntries)]?.id ?? id)
              : id;
          const projection = buildCompactionProjection(branchEntries, projectionBoundary, {
            observationsPoolMaxTokens: omRuntime.config.observationsPoolMaxTokens,
            reflectionsPoolMaxTokens:
              omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
            fullFoldAlways: omRuntime.config.fullFoldAlways,
            reflectionTimestamps: omRuntime.config.reflectionTimestamps,
            reflectionSupersedes: omRuntime.config.reflectionSupersedes,
            renderObservation: renderBudgetObservation,
            renderReflection: renderBudgetReflection,
          });
          return summaryContextTokens(
            summary +
              "\n\n" +
              renderSummary(
                omRuntime.isMemoryEnabled(ctx) ? projection.reflections : [],
                omRuntime.isMemoryEnabled(ctx) ? projection.observations : [],
                renderOptionsFromConfig(omRuntime.config),
                budgetRenderContext,
              ),
          );
        },
      });
      if (!pressure.ok) {
        // On overflow, cancelling here leaves the same oversized context for the
        // retry. Delegate to Pi, which can split the turn at assistant cut points
        // and reads raw messages (#215).
        if (event.reason === "overflow") {
          trace("before_compact.yield_to_pi_overflow", { reason: `pressure_${pressure.reason}` });
          noteYieldToPiSummarizer(omRuntime, ctx, `pressure_${pressure.reason}_overflow`);
          ctx.ui?.notify?.(
            "blackhole: no safe fitting raw tail; yielding this compaction to Pi's summarizer to recover.",
            "warning",
          );
          omRuntime.lastCompactCancelled = false;
          return;
        }
        trace("before_compact.cancel", { reason: pressure.reason });
        ctx.ui?.notify?.(
          "blackhole: context pressure fallback deferred; no safe fitting raw tail or capacity is unknown.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
      pressureBridged = pressure.bridgedIds.length > 0;
      if (pressureBridged) {
        const selected = candidateEntries(pressure.firstKeptEntryId);
        ownCut = {
          ok: true,
          messages: selected.flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
          selectedIds: selected.map((entry) => entry.id),
          firstKeptEntryId: pressure.firstKeptEntryId,
          compactAll: false,
        };
      }
    }

    // A cut that selects nothing cannot move firstKept: the same summary and
    // the same raw tail would be written again. On overflow, no amount of
    // re-summarizing helps — yield to Pi, which can split the turn and reads
    // the raw messages. Otherwise keep the active window intact and wait for
    // an observed/turn boundary instead of writing a no-op compaction (#215).
    if (
      effectiveTailBehavior === "unobserved" &&
      !ownCut.compactAll &&
      ownCut.selectedIds.length === 0
    ) {
      if (allowIntraTurnCut) {
        trace("before_compact.yield_to_pi_overflow", { reason: "no_unobserved_progress" });
        noteYieldToPiSummarizer(omRuntime, ctx, "unobserved_no_progress_overflow");
        ctx.ui?.notify?.(
          "blackhole: no observed cut can free space inside the active turn; yielding this compaction to Pi's summarizer to recover.",
          "warning",
        );
        omRuntime.lastCompactCancelled = false;
        return;
      }
      trace("before_compact.cancel", { reason: "no_unobserved_progress" });
      ctx.ui?.notify?.(
        "blackhole: unobserved tail preserved; no newly observed content can be summarized yet, keeping the active window intact.",
        "warning",
      );
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }

    trace("before_compact.proceeding", {
      messageCount: ownCut.messages.length,
      firstKeptEntryId: ownCut.firstKeptEntryId,
      compactAll: ownCut.compactAll,
      isPiVcc,
    });

    const agentMessages = ownCut.messages;
    const agentSelectedIds = ownCut.selectedIds;
    const firstKeptEntryId = ownCut.firstKeptEntryId;

    let effectivePrefixReplay = prefixReplay;
    if (effectivePrefixReplay?.ok && effectivePrefixReplay.mode === "exact") {
      const capture = getPrefixCapture(omRuntime);
      if (
        skipPrefixReplayForHandoff ||
        !capture ||
        !captureCoversSelectedIds(branchEntries as Entry[], capture, agentSelectedIds)
      ) {
        trace("before_compact.prefix_replay_discarded", {
          reason: skipPrefixReplayForHandoff
            ? "self_compact_handoff"
            : !capture
              ? "no_capture"
              : "stale_capture",
          captureLeafId: effectivePrefixReplay.captureLeafId,
        });
        effectivePrefixReplay = { ok: false, reason: "stale_capture" };
      }
    }
    const agentSummaryText =
      effectivePrefixReplay?.ok && effectivePrefixReplay.text?.trim()
        ? effectivePrefixReplay.text.trim()
        : undefined;
    if (prefixReplay && !prefixReplay.ok) {
      trace("before_compact.prefix_replay_failed", { reason: prefixReplay.reason });
    }

    // ── Session-global indices for summary refs ──────────────────────
    // Recall numbers messages across the whole session file (all windows,
    // all branches); the selected window is zero-based. Map each selected
    // entry id to its global index so emitted (#N) refs resolve via recall.
    // convertToLlm is elementwise (drops/replaces per message, order
    // preserved), so align by converting singletons — never by position.
    const convertedWithIndices: Array<{ message: any; sourceIndex: number | undefined }> = [];
    for (let i = 0; i < agentMessages.length; i++) {
      let converted: any[];
      try {
        converted = convertToLlm([agentMessages[i]]);
      } catch {
        continue;
      }
      if (converted.length === 0) continue;
      const id = agentSelectedIds[i];
      convertedWithIndices.push({
        message: converted[0],
        sourceIndex: typeof id === "string" ? globalIndexById?.get(id) : undefined,
      });
    }
    const messages = convertedWithIndices.map((x) => x.message);
    // No map at all (facades without entries/file) keeps the legacy
    // positional behavior. A present map with a missing id yields undefined
    // for that position, which renderers display as no ref (fail-closed).
    // Parallel to `messages` by construction.
    const sourceIndices =
      globalIndexById === undefined ? undefined : convertedWithIndices.map((x) => x.sourceIndex);

    // Count kept messages and estimate tokens
    const keptIdx = (branchEntries as any[]).findIndex((e: any) => e.id === firstKeptEntryId);
    const keptEntries =
      keptIdx >= 0
        ? (branchEntries as any[]).slice(keptIdx).filter((e: any) => e.type === "message")
        : [];
    const keptChars = keptEntries.reduce((sum: number, e: any) => {
      const c = e.message?.content;
      if (typeof c === "string") return sum + c.length;
      if (Array.isArray(c))
        return (
          sum +
          c.reduce((s: number, p: any) => {
            if (p.text) return s + p.text.length;
            if (p.type === "toolCall")
              return (
                s +
                (p.name?.length ?? 0) +
                (typeof p.input === "string"
                  ? p.input.length
                  : JSON.stringify(p.input ?? "").length)
              );
            if (p.type === "toolResult")
              return (
                s +
                (typeof p.content === "string"
                  ? p.content.length
                  : JSON.stringify(p.content ?? "").length)
              );
            return s;
          }, 0)
        );
      return sum;
    }, 0);
    const totalUserTurns = (branchEntries as any[]).filter(
      (e: any) => e.type === "message" && e.message?.role === "user",
    ).length;
    const keptUserTurns = ownCut.compactAll
      ? 0
      : (branchEntries as any[])
          .slice(keptIdx)
          .filter((e: any) => e.type === "message" && e.message?.role === "user").length;
    omRuntime.compactionStats = {
      summarized: agentMessages.length,
      kept: keptEntries.length,
      keptTokensEst: Math.round(keptChars / 4),
      compactAll: ownCut.compactAll,
      totalUserTurns,
      keptUserTurns,
      requestedKeepUserTurns: 1,
      keepUserTurnsExplicit: false,
      keepFallbackToCompactAll: ownCut.compactAll,
      smartKeepAdjusted: false,
      smartFromKeep: 1,
    };

    const fileOps = {
      readFiles: [...preparation.fileOps.read],
      modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
    };
    // Git working-tree tags for fresh-window annotations; empty (no
    // annotations) outside a repo or if git fails.
    const gitTags = loadGitFileTags(ctx.cwd ?? process.cwd());
    const vccSummary = compile({
      messages,
      previousSummary: preparation.previousSummary,
      fileOps,
      sourceIndices,
      touchMessages: agentMessages,
      cwd: ctx.cwd ?? process.cwd(),
      gitTags,
    });
    const checkpointEntries = branchEntries as Entry[];
    const checkpointCwd = ctx.cwd ?? process.cwd();
    const memoryEnabled = omRuntime.isMemoryEnabled(ctx);
    const checkpointFileIndex = memoryEnabled
      ? collectCheckpointFileIndex({
          entries: checkpointEntries,
          cwd: checkpointCwd,
          gitTags,
          indexByEntryId: globalIndexById,
        })
      : undefined;
    const checkpointSummaryMaxTokens = checkpointSummaryBudgetTokens({
      threshold: autoCompactThreshold(omRuntime.config, ctx.model),
      configured: omRuntime.config.checkpointSummaryMaxTokens,
    });
    const capRenderedSummary = (text: string): string =>
      fitTextToTokens(
        text,
        checkpointSummaryMaxTokens,
        "[Summary truncated to token budget; inspect recall for full state and history.]",
      );
    const checkpointRecords = memoryEnabled ? collectCheckpoints(checkpointEntries) : [];
    const hasCheckpointRecords = checkpointRecords.length > 0;
    const uncovered = hasCheckpointRecords && uncoveredSourceEntries(checkpointEntries).length > 0;
    const rawVccFallback =
      hasCheckpointRecords && uncovered
        ? stripRecallNotes(stripOMContent(vccSummary)).trim() || vccSummary.trim()
        : "";
    const fallbackBudgetTokens = Math.max(1, Math.floor(checkpointSummaryMaxTokens * 0.3));
    const fittedFallback = rawVccFallback
      ? fitTextToTokens(
          rawVccFallback,
          fallbackBudgetTokens,
          "[Fallback summary truncated to token budget; use recall for uncovered entries.]",
        )
      : "";
    const fallbackBlock = fittedFallback ? `\n\n[Fallback Summary]\n${fittedFallback}` : "";
    const fallbackBlockTokens = fallbackBlock ? estimateStringTokens(fallbackBlock) : 0;
    // Reserve the fallback's budget before rendering the checkpoint section so
    // a near-budget checkpoint can never prefix-truncate the uncovered tail away.
    const checkpointSectionBudget = Math.max(
      1,
      checkpointSummaryMaxTokens - fallbackBlockTokens - (fallbackBlock ? 2 : 0),
    );
    const renderCheckpoint = () =>
      renderCheckpointCompactionSummary({
        entries: checkpointEntries,
        indexByEntryId: globalIndexById,
        lineageEntryIds: memoryRenderEnvironment.lineageEntryIds,
        vccSummary,
        cwd: checkpointCwd,
        gitTags,
        fileIndex: checkpointFileIndex,
        files: { mode: "replace" },
        maxSummaryTokens: checkpointSectionBudget,
        restoreRecentFiles: omRuntime.config.restoreRecentFiles,
        firstKeptEntryId,
        ...(agentSummaryText ? { agentSummary: agentSummaryText } : {}),
      });
    const withFallback = (summary: string | undefined): string | undefined => {
      if (!summary) return summary;
      if (!memoryEnabled) return fallbackBlock ? `${summary}${fallbackBlock}` : summary;
      if (!fallbackBlock) return capRenderedSummary(summary);
      const combined = `${summary}${fallbackBlock}`;
      if (estimateStringTokens(combined) <= checkpointSummaryMaxTokens) return combined;
      const checkpointBudget = Math.max(
        1,
        checkpointSummaryMaxTokens - estimateStringTokens(fallbackBlock),
      );
      const boundedCheckpoint = fitTextToTokens(
        summary,
        checkpointBudget,
        "[Summary truncated to token budget; inspect recall for full state, history, and repository facts.]",
      );
      return `${boundedCheckpoint}${fallbackBlock}`;
    };
    let checkpointSummary = memoryEnabled ? withFallback(renderCheckpoint()) : undefined;
    const rawSummary = checkpointSummary ?? vccSummary;
    let summary = memoryEnabled && !checkpointSummary ? capRenderedSummary(rawSummary) : rawSummary;
    if (!checkpointSummary && agentSummaryText) {
      const agentSection = `[Agent Summary]\n${agentSummaryText.replace(/^\[Agent Summary\]\s*/i, "").trim()}`;
      summary = `${rawSummary}\n\n${agentSection}`;
    }

    // Append-mode provider projection: immutable delta-only segments plus one
    // mutable bottom overlay (canonical state + deterministic appendix).
    const appendMode = omRuntime.config.compactionSummaryMode === "append";
    const activeAppendChain = appendMode ? collectActiveSegments(branchEntries as any) : undefined;
    const appendThroughCheckpointSequence = activeAppendChain?.ok
      ? (activeAppendChain.segments.at(-1)?.segment.checkpointThroughSequence ?? 0)
      : 0;
    const appendOverlayBudget = Math.max(1, Math.floor(checkpointSummaryMaxTokens * 0.55));
    const appendSegmentTotalBudget = Math.max(1, checkpointSummaryMaxTokens - appendOverlayBudget);
    const appendSegmentBudget = Math.max(
      1,
      appendSegmentTotalBudget - fallbackBlockTokens - (fallbackBlock ? 2 : 0),
    );
    const appendParts =
      appendMode && memoryEnabled && hasCheckpointRecords
        ? renderAppendCompactionParts({
            entries: checkpointEntries,
            indexByEntryId: globalIndexById,
            lineageEntryIds: memoryRenderEnvironment.lineageEntryIds,
            vccSummary,
            cwd: checkpointCwd,
            gitTags,
            fileIndex: checkpointFileIndex,
            maxSegmentTokens: appendSegmentBudget,
            maxOverlayTokens: appendOverlayBudget,
            throughCheckpointSequence: appendThroughCheckpointSequence,
            rebaseHint: isPiVcc || pressureBridged,
            restoreRecentFiles: omRuntime.config.restoreRecentFiles,
            firstKeptEntryId,
            ...(agentSummaryText ? { agentSummary: agentSummaryText } : {}),
          })
        : undefined;
    const appendOverlaySummary = appendMode
      ? (appendParts?.overlaySummary ??
        fitTextToTokens(
          stripRecallNotes(stripOMContent(summary)).trim(),
          appendOverlayBudget,
          "[Bottom overlay truncated to token budget; inspect recall for full state and repository facts.]",
        ))
      : "";
    const freshSegmentSummary = appendMode
      ? appendParts
        ? `${appendParts.segmentSummary}${fallbackBlock}`
        : (() => {
            const compiled = compileSegment({
              messages,
              fileOps,
              sourceIndices,
              touchMessages: agentMessages,
              cwd: checkpointCwd,
              gitTags,
            }).trim();
            const bounded = compiled
              ? fitTextToTokens(
                  compiled,
                  appendSegmentBudget,
                  "[Append segment delta truncated to token budget; use recall for omitted entries.]",
                )
              : "";
            return `${bounded}${fallbackBlock}`;
          })()
      : "";

    const branchIds = branchEntries.map((e: any) => e.id);
    const cutIdx = branchIds.indexOf(firstKeptEntryId);
    const cutWindow =
      cutIdx >= 0
        ? branchEntries
            .slice(Math.max(0, cutIdx - 3), Math.min(branchEntries.length, cutIdx + 3))
            .map((e: any) => ({
              id: e.id,
              type: e.type,
              role: e.type === "message" ? e.message?.role : undefined,
              preview: e.type === "message" ? previewContent(e.message?.content) : undefined,
            }))
        : [];

    dbg(omRuntime.config.debug, {
      usedOwnCut: true,
      messagesToSummarize: agentMessages.length,
      messagesPreviewHead: agentMessages.slice(0, 3).map((m: any) => ({
        role: m.role,
        preview: previewContent(m.content),
      })),
      messagesPreviewTail: agentMessages.slice(-3).map((m: any) => ({
        role: m.role,
        preview: previewContent(m.content),
      })),
      convertedMessages: messages.length,
      firstKeptEntryId,
      cutWindow,
      tokensBefore: preparation.tokensBefore,
      summaryLength: summary.length,
      summaryPreview: summary.slice(0, 500),
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
    });

    // The trace call below applies the debugLog flag internally, but its
    // argument object is evaluated eagerly — gate the diagnostic collection
    // here so it costs nothing when debugging is off.
    const debugLogEnabled = omRuntime.config.debugLog === true;
    trace("before_compact.summary_generated", {
      summaryLength: summary.length,
      messageCount: agentMessages.length,
      // Live attribution signal (#105): how many files the touch collector
      // saw in the raw pre-conversion messages. A 0 here alongside a rich
      // window means the in-memory toolCall block shape differs from the
      // serialized JSONL shape the collector was built against. Computed only
      // when debugLog is enabled (zero cost by default, and no duplicate of
      // the collection pass inside compile → buildSections).
      filesTouchedCount: !debugLogEnabled
        ? undefined
        : (() => {
            try {
              return collectFilesTouched(agentMessages, ctx.cwd ?? process.cwd()).length;
            } catch {
              return undefined;
            }
          })(),
    });

    const retainedToolOutputProjection =
      effectiveTailBehavior === "unobserved" || pressureBridged
        ? undefined
        : buildRetainedToolOutputProjection(
            keptEntries,
            allEntries,
            omRuntime.config.retainedToolOutputMaxTokens,
          );
    trace("before_compact.tool_output_budget", {
      retainedTokens: retainedToolOutputProjection?.retainedTokens,
      omittedTokens: retainedToolOutputProjection?.omittedTokens,
      omittedCount: retainedToolOutputProjection?.omissions.length,
      pendingCount: retainedToolOutputProjection?.pendingCount,
    });
    const tailBudgetTokens = tailRetentionBudgetTokens(
      autoCompactThreshold(omRuntime.config, ctx.model),
    );
    const retainedTailProjection =
      effectiveTailBehavior === "unobserved" || pressureBridged
        ? undefined
        : buildRetainedTailProjection({
            entries: branchEntries as Entry[],
            firstKeptEntryId,
            maxTokens: tailBudgetTokens,
            indexByEntryId: globalIndexById,
            priorProjectionOmissions: retainedToolOutputProjection?.omissions,
          });
    trace("before_compact.tail_retention", {
      budgetTokens: tailBudgetTokens,
      beforeTokens: retainedTailProjection?.beforeTokens,
      afterTokens: retainedTailProjection?.afterTokens,
      omittedTokens: retainedTailProjection?.omittedTokens,
      edits: retainedTailProjection?.edits.length,
    });

    const legacyDetails: PiVccCompactionDetails = {
      compactor: "blackhole",
      version: 1,
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
      sourceMessageCount: agentMessages.length,
      previousSummaryUsed: Boolean(preparation.previousSummary),
      retainedToolOutputProjection,
      ...(retainedTailProjection ? { retainedTailProjection } : {}),
    };

    // ── Inject observational-memory content ───────────────────────────
    let omContent: string;
    let omDetails: Record<string, unknown> | undefined;
    let omHasContent = false;
    trace("before_compact.om_injection", {
      memoryEnabled: omRuntime.isMemoryEnabled(ctx),
    });
    if (omRuntime.isMemoryEnabled(ctx)) {
      // A conservative tool-safe cut can precede the completed batch end.
      // Include completed OM facts even when that means duplicating a little
      // retained raw evidence; never lose earlier facts from a straddling batch.
      const omBoundary =
        effectiveTailBehavior === "unobserved"
          ? (branchEntries[observedPrefixIndex(branchEntries)]?.id ?? firstKeptEntryId)
          : firstKeptEntryId;
      const projection = buildCompactionProjection(branchEntries as any[], omBoundary, {
        observationsPoolMaxTokens: omRuntime.config.observationsPoolMaxTokens,
        reflectionsPoolMaxTokens:
          omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
        fullFoldAlways: omRuntime.config.fullFoldAlways,
        reflectionTimestamps: omRuntime.config.reflectionTimestamps,
        reflectionSupersedes: omRuntime.config.reflectionSupersedes,
        renderObservation: renderBudgetObservation,
        renderReflection: renderBudgetReflection,
      });
      const finalAliases = assignAliasesForSelection(
        memoryRenderEnvironment.aliasMap,
        projection.reflections,
        projection.observations,
      );
      const finalRenderContext = renderContextFor(memoryRenderEnvironment, finalAliases.byId);
      omContent = renderSummary(
        projection.reflections,
        projection.observations,
        renderOptionsFromConfig(omRuntime.config),
        finalRenderContext,
      );
      omDetails = projection.details;
      omHasContent = projection.reflections.length > 0 || projection.observations.length > 0;
      // #208: report priority reflections (e.g. active user restrictions)
      // that could not fit the bounded pool, instead of silently evicting
      // them behind newer ordinary reflections.
      // Deliberately NOT counted into omHasContent below: a pointer-only
      // note is not replacement content. With an empty VCC summary the
      // empty-summary gates keep deferring (raw tail stays, restrictions
      // included) or delegating to Pi's summarizer (which reads the raw
      // restriction text); owning a compaction that replaces that text with
      // a recall pointer would be the worse trade.
      const overflowNote = priorityOverflowNote(projection.priorityOverflow);
      if (overflowNote) {
        trace("before_compact.reflection_priority_overflow", {
          count: projection.priorityOverflow.length,
          ids: projection.priorityOverflow.map((reflection) => reflection.id),
        });
        omContent += `\n\n${overflowNote}`;
      }
    } else {
      omContent = renderSummary([], []);
    }

    // An empty replacement summary would discard the context Pi's native
    // compactor is designed to preserve. Decline ownership only when neither
    // Blackhole's VCC summary nor the OM projection produced any content;
    // non-empty Blackhole summaries retain the existing deterministic path.
    // (renderSummary([], []) always emits the OM recall footer, so the check
    // must not key off footer-inclusive omContent.)
    const fallbackSummary = summary + "\n\n" + omContent;
    if (effectiveTailBehavior === "unobserved") {
      const window =
        ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
          ? effectiveContextWindow(ctx.model)
          : undefined;
      const reserve = preparation.settings?.reserveTokens ?? 0;
      const estimated =
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "") +
        summaryContextTokens(fallbackSummary) +
        (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
          (total, entry) => total + estimateEntryTokens(entry),
          0,
        );
      if (
        !window ||
        estimated > window - reserve ||
        (summary.trim().length === 0 && !omHasContent)
      ) {
        // An overflow request cannot be recovered by preserving the tail: the
        // next request would fail again with the same context. Hand the
        // compaction to Pi's native summarizer, which can split the active
        // turn at assistant cut points and reads the raw (even unobserved)
        // messages. Cancelling here leaves the session permanently over the
        // window (#215).
        if (event.reason === "overflow") {
          trace("before_compact.yield_to_pi_overflow", {
            reason: "unobserved_context_unavailable",
            estimated,
            window,
            reserve,
          });
          noteYieldToPiSummarizer(omRuntime, ctx, "unobserved_context_unavailable_overflow");
          ctx.ui?.notify?.(
            "blackhole: active context exceeds the window; yielding this compaction to Pi's summarizer to recover.",
            "warning",
          );
          omRuntime.lastCompactCancelled = false;
          return;
        }
        trace("before_compact.cancel", { reason: "unobserved_context_unavailable", estimated });
        ctx.ui?.notify?.(
          "blackhole: unobserved tail preserved; compaction deferred (no useful summary or insufficient known context capacity).",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    if (pressureEnabled && summary.trim().length === 0 && !omHasContent) {
      ctx.ui?.notify?.(
        "blackhole: context pressure fallback deferred; no useful summary.",
        "warning",
      );
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }
    if (summary.trim().length === 0 && !omHasContent) {
      // Returning undefined delegates to Pi's native summarizer:
      // ExtensionHandler permits void, and pi only acts on result?.compaction.
      trace("before_compact.native_fallback", {
        reason: "empty_blackhole_summary",
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "empty_blackhole_summary");
      return;
    }

    const warnAppendFallback = (reason: string) => {
      trace("before_compact.append_fallback", { reason });
      if (omRuntime.appendFallbackNotified) return;
      omRuntime.appendFallbackNotified = true;
      ctx?.ui?.notify?.(
        `pi-blackhole: append summary mode fell back to a complete replacement summary (${reason}); run /blackhole to rebase back into append segments`,
        "warning",
      );
    };
    let details: PiVccCompactionDetails = legacyDetails;
    if (omRuntime.config.compactionSummaryMode === "append") {
      const rawCurrentCoverage = coverageForMessages(
        branchEntries as any[],
        agentSelectedIds,
        firstKeptEntryId,
      );
      const firstCoveredGlobalIndex = rawCurrentCoverage
        ? globalIndexById?.get(rawCurrentCoverage.firstCoveredEntryId)
        : undefined;
      const lastCoveredGlobalIndex = rawCurrentCoverage
        ? globalIndexById?.get(rawCurrentCoverage.lastCoveredEntryId)
        : undefined;
      const currentCoverage = rawCurrentCoverage
        ? {
            ...rawCurrentCoverage,
            ...(firstCoveredGlobalIndex !== undefined ? { firstCoveredGlobalIndex } : {}),
            ...(lastCoveredGlobalIndex !== undefined ? { lastCoveredGlobalIndex } : {}),
          }
        : undefined;
      const hasPriorCompaction = branchEntries.some((entry) => entry.type === "compaction");
      const hasCompletePreviousSummary =
        !hasPriorCompaction || Boolean(preparation.previousSummary);
      if (
        currentCoverage &&
        freshSegmentSummary.trim().length > 0 &&
        appendOverlaySummary.trim().length > 0 &&
        hasCompletePreviousSummary
      ) {
        const trailingSummary = [extractRecallNote(summary), omContent]
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join("\n\n");
        try {
          const rebaseCarrySummary =
            appendThroughCheckpointSequence > 0
              ? renderPriorCheckpointProvenance(
                  checkpointEntries,
                  appendThroughCheckpointSequence,
                  {
                    indexByEntryId: globalIndexById,
                    lineageEntryIds: memoryRenderEnvironment.lineageEntryIds,
                  },
                  Math.max(200, Math.floor(checkpointSummaryMaxTokens * 0.2)),
                )
              : "";
          const result = buildAppendOnlyDetails({
            branchEntries: branchEntries as any[],
            manualRebase: isPiVcc || pressureBridged,
            freshSummary: freshSegmentSummary,
            ...(rebaseCarrySummary ? { rebaseCarrySummary } : {}),
            overlaySummary: appendOverlaySummary,
            trailingSummary,
            currentCoverage,
            checkpointThroughSequence:
              appendParts?.throughCheckpointSequence ?? appendThroughCheckpointSequence,
            checkpointRecordIds: appendParts?.checkpointRecordIds ?? [],
            tokensBefore: preparation.tokensBefore,
            sections: legacyDetails.sections,
            previousSummaryUsed: legacyDetails.previousSummaryUsed,
            retainedToolOutputProjection,
            retainedTailProjection,
            model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            contextWindowTokens:
              ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
                ? effectiveContextWindow(ctx.model)
                : undefined,
            reserveTokens: preparation.settings?.reserveTokens,
            overflow: event.reason === "overflow",
          });
          details = result.details;
          trace("before_compact.append_decision", {
            ...result.decision,
            observationBudget: omRuntime.config.observationsPoolMaxTokens,
            reflectionBudget:
              omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
          });
          if (result.decision.insufficientRecovery) {
            ctx.ui?.notify?.(
              "blackhole: estimated context still exceeds available capacity after compaction; Pi overflow retry/error handling remains in control",
              "warning",
            );
          }
        } catch (error) {
          warnAppendFallback(
            `invalid-chain: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        warnAppendFallback(
          !currentCoverage
            ? "coverage"
            : !hasCompletePreviousSummary
              ? "missing-previous-summary"
              : "empty-summary",
        );
      }
    }
    if (pressureEnabled) {
      // Final render is authoritative: refs, OM and append metadata can cost more
      // than the candidate estimate. Never publish a knowingly oversized cut.
      const estimated =
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "") +
        summaryContextTokens(fallbackSummary) +
        (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
          (total, entry) => total + estimateEntryTokens(entry),
          0,
        );
      const capacity =
        (ctx.model ? effectiveContextWindow(ctx.model) : 0) -
        (preparation.settings?.reserveTokens ?? 0);
      if (estimated > capacity) {
        ctx.ui?.notify?.(
          "blackhole: context pressure fallback deferred; final summary and raw tail exceed capacity.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    if (
      (effectiveTailBehavior === "unobserved" || pressureEnabled) &&
      isPiVccAppendDetails(details)
    ) {
      let candidateId = "blackhole-pressure-candidate";
      while (branchEntries.some((entry) => entry.id === candidateId)) candidateId += "-";
      const candidateMessages = projectAppendOnlyContext(
        [{ role: "compactionSummary", summary: fallbackSummary, tokensBefore: 0, timestamp: 0 }],
        [
          ...branchEntries,
          {
            id: candidateId,
            type: "compaction",
            summary: fallbackSummary,
            firstKeptEntryId,
            details,
          },
        ],
      );
      const summaryTokens = convertToLlm(candidateMessages).reduce(
        (total, message) => total + estimateTokens(message),
        0,
      );
      const rawTokens = (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
        (total, entry) => total + estimateEntryTokens(entry),
        0,
      );
      const capacity =
        (ctx.model ? effectiveContextWindow(ctx.model) : 0) -
        (preparation.settings?.reserveTokens ?? 0) -
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "");
      if (summaryTokens + rawTokens > capacity) {
        ctx.ui?.notify?.(
          "blackhole: compaction deferred; append context and raw tail exceed capacity.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    return {
      compaction: {
        summary: fallbackSummary,
        details: {
          ...details,
          "om.folded": omDetails,
          ...(effectivePrefixReplay?.ok
            ? {
                prefixCompaction: {
                  mode: effectivePrefixReplay.mode,
                  provider: effectivePrefixReplay.provider,
                  model: effectivePrefixReplay.id,
                  api: effectivePrefixReplay.api,
                  captureLeafId: effectivePrefixReplay.captureLeafId,
                  usage: effectivePrefixReplay.usage,
                },
              }
            : {}),
          ...(effectiveTailBehavior === "unobserved" || pressureEnabled
            ? { "om.preserveSourceHistory": true }
            : {}),
        },
        tokensBefore: preparation.tokensBefore,
        firstKeptEntryId,
        ...(effectivePrefixReplay?.ok && effectivePrefixReplay.usage
          ? { usage: effectivePrefixReplay.usage }
          : {}),
      },
    };
  };

  pi.on("session_before_compact", (event, ctx) => {
    try {
      omRuntime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
      const isPiVcc = event.customInstructions === PI_VCC_COMPACT_INSTRUCTION;
      const wantsReplay =
        omRuntime.config.prefixCompaction === true &&
        !omRuntime.idleCompactionActive &&
        !omRuntime.agentSuppliedHandoffForNextCompact &&
        !matchesSkippedProvider(omRuntime.config, ctx.model) &&
        omRuntime.config.compactionEngine !== "pi-default" &&
        (omRuntime.config.compaction !== "off" || isPiVcc) &&
        (omRuntime.config.compaction !== "manual" || isPiVcc);
      if (!wantsReplay) return handle(event, ctx);
      const branchEntries = event.branchEntries as Entry[];
      const targetConfig = omRuntime.config.prefixCompactionModel;
      const activeModel = ctx.model as { provider?: string; id?: string } | undefined;
      const exactPath =
        !targetConfig ||
        (targetConfig.provider === activeModel?.provider && targetConfig.id === activeModel?.id);
      if (exactPath) {
        const capture = getPrefixCapture(omRuntime);
        if (!capture) return handle(event, ctx, { ok: false, reason: "no_capture" });
        // Check stale-capture coverage BEFORE paying for the replay request.
        // handle() repeats this check against its final cut as a safety net.
        const cut = buildOwnCut(
          branchEntries as any[],
          event.preparation?.firstKeptEntryId,
          omRuntime.config.tailBehavior ?? "minimal",
          { allowIntraTurnCut: event.reason === "overflow" },
        );
        if (!cut.ok || !captureCoversSelectedIds(branchEntries, capture, cut.selectedIds)) {
          return handle(event, ctx, {
            ok: false,
            reason: cut.ok ? "stale_capture" : "cut_unavailable",
            captureLeafId: capture.leafId,
          });
        }
      }
      return runPrefixReplay({
        runtime: omRuntime,
        ctx,
        branchEntries,
        previousSummary: event.preparation?.previousSummary,
        tokensBefore: event.preparation?.tokensBefore,
        signal: event.signal,
      }).then((result) => handle(event, ctx, result));
    } catch {
      return handle(event, ctx);
    }
  });

  // Fire success toast for /compact path only (delayed to let UI settle).
  // /blackhole path uses its own onComplete callback in the command handler.
  pi.on("session_compact", (event, ctx) => {
    const compactWasPiVcc = omRuntime.compactWasPiVcc;
    omRuntime.compactWasPiVcc = false;
    if (!event.fromExtension) return;
    if (compactWasPiVcc) return; // /blackhole handles its own toast via onComplete
    const stats = omRuntime.compactionStats;
    if (!stats) return;
    const sessionId = ctx.sessionManager.getSessionId();
    setTimeout(() => {
      try {
        ctx?.ui?.notify?.(formatCompactionStats(stats), "info");
        notifyMigrationReminder(sessionId, (msg, level) => ctx?.ui?.notify?.(msg, level as any));
      } catch {}
    }, 500);
  });
};
