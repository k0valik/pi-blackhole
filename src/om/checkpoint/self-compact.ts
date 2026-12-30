/**
 * Agent-facing `self_compact` tool.
 *
 * The tool handler never mutates session history directly: it validates
 * harness-side eligibility, stores an idempotent pending intent on the runtime,
 * and returns an ack. The compaction trigger executes the intent at a safe turn
 * boundary via the non-aborting inline path.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { debugLog } from "../debug-log.js";
import { matchesSkippedProvider } from "../../core/provider-skip.js";
import type { Entry } from "../ledger/types.js";
import type { Runtime } from "../runtime.js";
import { contextAccountingDebug, measureContextUsage } from "../context-accounting.js";
import { latestCheckpoint, uncoveredSourceEntries } from "./store.js";
import {
  normalizeStringArray,
  type CheckpointDeltaPatch,
  type CheckpointStatePatch,
  type PendingSelfCompact,
} from "./types.js";

export const SELF_COMPACT_TOOL_NAME = "self_compact";

const OptionalStringArray = Type.Optional(Type.Array(Type.String()));
const OptionalString = Type.Optional(Type.String());

export const SelfCompactSchema = Type.Object({
  summary: Type.Optional(
    Type.String({
      description:
        "Forward-looking handoff to your future self: where things stand, next steps, blockers, constraints, decisions/rationale, rejected approaches, and non-obvious context. Do not recap code, git, or recall.",
    }),
  ),
  reason: OptionalString,
  state: Type.Optional(
    Type.Object({
      objective: Type.Optional(
        Type.String({ description: "Overall user goal for the current work." }),
      ),
      currentState: Type.Optional(
        Type.String({ description: "Concise orientation for a resuming assistant." }),
      ),
      completed: Type.Optional(
        Type.Array(Type.String(), {
          description: "Durable milestones only; never record tool/reading/search progress.",
        }),
      ),
      inProgress: OptionalStringArray,
      blocked: OptionalStringArray,
      nextActions: Type.Optional(
        Type.Array(Type.String(), {
          description: "Ordered concrete next steps.",
        }),
      ),
      constraints: Type.Optional(
        Type.Array(Type.String(), {
          description: "Active constraints; preserve exact existing wording for unchanged ones.",
        }),
      ),
      supersededConstraints: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Exact prior constraints explicitly revoked or replaced; removes them from canonical state.",
        }),
      ),
    }),
  ),
  delta: Type.Optional(
    Type.Object({
      decisions: Type.Optional(
        Type.Array(Type.String(), {
          description: "New decisions with brief rationale.",
        }),
      ),
      rejectedApproaches: Type.Optional(
        Type.Array(Type.String(), {
          description: "Rejected approaches and why.",
        }),
      ),
      failuresAndFixes: Type.Optional(
        Type.Array(Type.String(), {
          description: "Only non-obvious failures and the fix or prevention rule.",
        }),
      ),
      importantEvents: Type.Optional(
        Type.Array(Type.String(), {
          description: "Only durable non-obvious events.",
        }),
      ),
      filesChanged: Type.Optional(
        Type.Array(Type.String(), {
          description: "Key changed files only; omit exhaustive lists.",
        }),
      ),
      verification: Type.Optional(
        Type.Object({
          testsPassed: OptionalStringArray,
          testsFailed: OptionalStringArray,
          testsNotRun: OptionalStringArray,
        }),
      ),
      openQuestions: Type.Optional(
        Type.Array(Type.String(), {
          description: "Unresolved continuation questions; mirror into blocked or nextActions.",
        }),
      ),
    }),
  ),
});

export type SelfCompactParams = Static<typeof SelfCompactSchema>;

type UnknownRecord = Record<string, unknown>;

const STATE_PATCH_KEYS = [
  "objective",
  "currentState",
  "completed",
  "inProgress",
  "blocked",
  "nextActions",
  "constraints",
  "supersededConstraints",
] as const;

const DELTA_PATCH_KEYS = [
  "decisions",
  "rejectedApproaches",
  "failuresAndFixes",
  "importantEvents",
  "filesChanged",
  "verification",
  "openQuestions",
] as const;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function pickPatchKeys(value: unknown, keys: readonly string[]): UnknownRecord | undefined {
  if (!isRecord(value)) return undefined;
  const picked: UnknownRecord = {};
  for (const key of keys) {
    if (key in value && value[key] !== undefined) picked[key] = value[key];
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function mergePatchValue(primary: unknown, fallback: unknown): unknown {
  if (primary === undefined) return fallback;
  if (fallback === undefined) return primary;
  if (Array.isArray(primary) || Array.isArray(fallback)) {
    const left = Array.isArray(primary) ? primary : [];
    const right = Array.isArray(fallback) ? fallback : [];
    return [...left, ...right];
  }
  if (isRecord(primary) && isRecord(fallback)) {
    const merged: UnknownRecord = { ...fallback };
    for (const [key, value] of Object.entries(primary)) {
      merged[key] = mergePatchValue(value, merged[key]);
    }
    return merged;
  }
  return primary;
}

function mergePatchRecords(
  ...sources: Array<UnknownRecord | undefined>
): UnknownRecord | undefined {
  let merged: UnknownRecord | undefined;
  for (const source of sources) {
    if (!source) continue;
    if (!merged) {
      merged = { ...source };
      continue;
    }
    for (const [key, value] of Object.entries(source)) {
      merged[key] = mergePatchValue(merged[key], value);
    }
  }
  return merged;
}

function normalizeStatePatch(value: unknown): CheckpointStatePatch | undefined {
  if (!isRecord(value)) return undefined;
  const patch: CheckpointStatePatch = {};
  if (typeof value.objective === "string" && value.objective.trim()) {
    patch.objective = value.objective.trim();
  }
  if (typeof value.currentState === "string" && value.currentState.trim()) {
    patch.currentState = value.currentState.trim();
  }
  if (value.completed !== undefined) patch.completed = normalizeStringArray(value.completed);
  if (value.inProgress !== undefined) patch.inProgress = normalizeStringArray(value.inProgress);
  if (value.blocked !== undefined) patch.blocked = normalizeStringArray(value.blocked);
  if (value.nextActions !== undefined) patch.nextActions = normalizeStringArray(value.nextActions);
  if (value.constraints !== undefined) patch.constraints = normalizeStringArray(value.constraints);
  if (value.supersededConstraints !== undefined) {
    patch.supersededConstraints = normalizeStringArray(value.supersededConstraints);
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function normalizeDeltaPatch(value: unknown): CheckpointDeltaPatch | undefined {
  if (!isRecord(value)) return undefined;
  const patch: CheckpointDeltaPatch = {};
  if (value.decisions !== undefined) patch.decisions = normalizeStringArray(value.decisions);
  if (value.rejectedApproaches !== undefined) {
    patch.rejectedApproaches = normalizeStringArray(value.rejectedApproaches);
  }
  if (value.failuresAndFixes !== undefined) {
    patch.failuresAndFixes = normalizeStringArray(value.failuresAndFixes);
  }
  if (value.importantEvents !== undefined) {
    patch.importantEvents = normalizeStringArray(value.importantEvents);
  }
  if (value.filesChanged !== undefined) {
    patch.filesChanged = normalizeStringArray(value.filesChanged);
  }
  if (value.openQuestions !== undefined) {
    patch.openQuestions = normalizeStringArray(value.openQuestions);
  }
  if (isRecord(value.verification)) {
    patch.verification = {
      ...(value.verification.testsPassed !== undefined
        ? { testsPassed: normalizeStringArray(value.verification.testsPassed) }
        : {}),
      ...(value.verification.testsFailed !== undefined
        ? { testsFailed: normalizeStringArray(value.verification.testsFailed) }
        : {}),
      ...(value.verification.testsNotRun !== undefined
        ? { testsNotRun: normalizeStringArray(value.verification.testsNotRun) }
        : {}),
    };
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function deriveSummary(
  params: UnknownRecord,
  state: CheckpointStatePatch | undefined,
  delta: CheckpointDeltaPatch | undefined,
): string {
  const explicit = typeof params.summary === "string" ? params.summary.trim() : "";
  if (explicit) return explicit;
  if (state?.currentState?.trim()) return state.currentState.trim();
  if (state?.objective?.trim()) return state.objective.trim();
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (reason) return reason;
  const candidates = [
    ...(state?.nextActions ?? []),
    ...(state?.blocked ?? []),
    ...(state?.inProgress ?? []),
    ...(state?.completed ?? []),
    ...(state?.constraints ?? []),
    ...(delta?.importantEvents ?? []),
    ...(delta?.decisions ?? []),
    ...(delta?.failuresAndFixes ?? []),
    ...(delta?.rejectedApproaches ?? []),
    ...(delta?.openQuestions ?? []),
    ...(delta?.filesChanged ?? []),
    ...(delta?.verification?.testsFailed ?? []),
    ...(delta?.verification?.testsNotRun ?? []),
    ...(delta?.verification?.testsPassed ?? []),
  ];
  return candidates.find((item) => item.trim().length > 0)?.trim() ?? "";
}

export function hasSiblingToolCalls(entries: Entry[], sessionManager?: unknown): boolean {
  const inspect = (messages: unknown[]): boolean => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const value = messages[index] as
        | { role?: unknown; content?: unknown; stopReason?: unknown }
        | undefined;
      if (!value || typeof value !== "object" || value.role !== "assistant") continue;
      if (!Array.isArray(value.content)) return false;
      if (value.stopReason === "error" || value.stopReason === "aborted") continue;
      let toolCalls = 0;
      for (const block of value.content) {
        if (
          block &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "toolCall"
        ) {
          toolCalls++;
        }
      }
      return toolCalls > 1;
    }
    return false;
  };
  try {
    const built = (
      sessionManager as
        | { buildSessionContext?: () => { messages?: unknown[] } | undefined }
        | undefined
    )?.buildSessionContext?.();
    if (Array.isArray(built?.messages)) return inspect(built.messages);
  } catch {
    // Fall back to branch entries below.
  }
  return inspect(entries.map((entry) => (entry?.type === "message" ? entry.message : undefined)));
}

export function registerSelfCompactTool(pi: ExtensionAPI, runtime: Runtime): void {
  pi.registerTool({
    name: SELF_COMPACT_TOOL_NAME,
    label: "Self compact",
    description:
      "A forward-looking handoff to your future self then compact at the next safe turn boundary. " +
      "Use only after a compaction preparation notice (not part of normal task work). " +
      "Call self_compact alone with summary and optional state/delta patches covering work since the last checkpoint; " +
      "the harness validates eligibility.",
    promptSnippet: "Hand off to your future self and compact at the next safe turn boundary",
    promptGuidelines: [
      "Use self_compact alone as your next action only after a compaction preparation notice, then continue the task from the handoff.",
    ],
    parameters: SelfCompactSchema,
    async execute(_toolCallId, params: SelfCompactParams, signal, _onUpdate, ctx) {
      try {
        runtime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
        if (runtime.config.compactionEngine === "pi-default") {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: blackhole does not own compaction in pi-default engine mode.",
              },
            ],
            details: { accepted: false, reason: "compactionEngine_pi_default" },
          };
        }
        if (matchesSkippedProvider(runtime.config, ctx.model)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: another compaction engine owns this provider.",
              },
            ],
            details: { accepted: false, reason: "provider_skipped" },
          };
        }
        if (typeof runtime.isMemoryEnabled === "function" && !runtime.isMemoryEnabled(ctx)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: observational memory is disabled for this session, so its handoff would not enter compaction output.",
              },
            ],
            details: { accepted: false, reason: "memory_disabled" },
          };
        }
        const sessionId = ctx.sessionManager.getSessionId();
        const entries = ctx.sessionManager.getBranch() as Entry[];
        if (signal?.aborted === true || ctx.signal?.aborted === true) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: the active run is being aborted.",
              },
            ],
            details: { accepted: false, reason: "run_aborted" },
          };
        }
        if (hasSiblingToolCalls(entries, ctx.sessionManager)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: call it alone, not in parallel with other tool calls.",
              },
            ],
            details: { accepted: false, reason: "pending_tool_calls" },
          };
        }
        if (runtime.inlineCompactionAdapterStatus?.supported === false) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "self_compact rejected: inline compaction is unavailable on this host" +
                  (runtime.inlineCompactionAdapterStatus.reason
                    ? ` (${runtime.inlineCompactionAdapterStatus.reason})`
                    : "") +
                  ".",
              },
            ],
            details: { accepted: false, reason: "inline_compaction_unavailable" },
          };
        }
        if (runtime.pendingSelfCompact?.sessionId === sessionId) {
          return {
            content: [
              {
                type: "text" as const,
                text: `self_compact already scheduled (request ${runtime.pendingSelfCompact.id}); compaction will run at the next safe turn boundary.`,
              },
            ],
            details: { accepted: true, idempotent: true, id: runtime.pendingSelfCompact.id },
          };
        }
        const hasCheckpoint = latestCheckpoint(entries) !== undefined;
        if (uncoveredSourceEntries(entries).length === 0 && !hasCheckpoint) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: there is no new source content since the last checkpoint.",
              },
            ],
            details: { accepted: false, reason: "no_new_content" },
          };
        }
        const measurement = measureContextUsage(entries, runtime.config, ctx.model);
        const { tokens, threshold, selfCompactEligibleAt: eligibleAt } = measurement;
        if (!measurement.selfCompactEligible) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `self_compact not eligible yet: current context ~${tokens.toLocaleString()} tokens ` +
                  `(${measurement.source}); eligible at ~${eligibleAt.toLocaleString()} tokens ` +
                  `(threshold ${threshold.toLocaleString()} of ${measurement.window.toLocaleString()}-token window). ` +
                  `Continue working and call again later.`,
              },
            ],
            details: {
              accepted: false,
              reason: "threshold_not_reached",
              eligibleAt,
              tokens,
              threshold,
              window: measurement.window,
              usageSource: measurement.source,
            },
          };
        }
        const rawParams: UnknownRecord = isRecord(params) ? params : {};
        const rawState = rawParams.state;
        const rawDelta = rawParams.delta;
        const statePatch = normalizeStatePatch(
          mergePatchRecords(
            pickPatchKeys(rawState, STATE_PATCH_KEYS),
            pickPatchKeys(rawDelta, STATE_PATCH_KEYS),
            pickPatchKeys(rawParams, STATE_PATCH_KEYS),
          ),
        );
        const deltaPatch = normalizeDeltaPatch(
          mergePatchRecords(
            pickPatchKeys(rawDelta, DELTA_PATCH_KEYS),
            pickPatchKeys(rawState, DELTA_PATCH_KEYS),
            pickPatchKeys(rawParams, DELTA_PATCH_KEYS),
          ),
        );
        const summary = deriveSummary(rawParams, statePatch, deltaPatch);
        if (!summary) {
          return {
            content: [
              {
                type: "text" as const,
                text: "self_compact rejected: summary must be non-empty (or provide state/delta content).",
              },
            ],
            details: { accepted: false, reason: "empty_summary" },
          };
        }
        if (runtime.config.compaction !== "auto") {
          return {
            content: [
              {
                type: "text" as const,
                text: `self_compact rejected: blackhole auto-compaction is disabled (compaction="${runtime.config.compaction}"); use /blackhole explicitly or set compaction to "auto".`,
              },
            ],
            details: { accepted: false, reason: "compaction_mode" },
          };
        }
        const pending: PendingSelfCompact = {
          id: `sc-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`,
          sessionId,
          createdAt: Date.now(),
          summary,
          branchEntryIds: entries.map((entry) => entry.id),
          ...(typeof rawParams.reason === "string" && rawParams.reason.trim()
            ? { reason: rawParams.reason.trim() }
            : {}),
          ...(statePatch ? { state: statePatch } : {}),
          ...(deltaPatch ? { delta: deltaPatch } : {}),
        };
        runtime.pendingSelfCompact = pending;
        debugLog(
          "self_compact.accepted",
          {
            id: pending.id,
            tokens,
            threshold,
            eligibleAt,
            context: contextAccountingDebug(measurement),
          },
          runtime.config.debugLog === true,
        );
        return {
          content: [
            {
              type: "text" as const,
              text:
                `self_compact accepted (${pending.id}). Compaction will run at the next safe turn boundary; ` +
                `the forward-looking handoff summary and delta are queued and the run will continue after compaction.`,
            },
          ],
          details: {
            accepted: true,
            id: pending.id,
            eligibleAt,
            tokens,
            threshold,
            window: measurement.window,
            usageSource: measurement.source,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debugLog("self_compact.error", { message }, runtime.config.debugLog === true);
        return {
          content: [{ type: "text" as const, text: `self_compact failed: ${message}` }],
          details: { accepted: false, reason: "error" },
        };
      }
    },
  });
}
