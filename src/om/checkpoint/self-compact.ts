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
  summary: Type.String({
    minLength: 1,
    description:
      "Forward-looking handoff to your future self: where things stand, next steps, blockers, constraints, decisions/rationale, rejected approaches, and non-obvious context. Do not recap implementation details that can be rediscovered from code, git, or recall.",
  }),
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
          description: "Only milestones affecting continuation or preventing repeated work.",
        }),
      ),
      inProgress: OptionalStringArray,
      blocked: OptionalStringArray,
      nextActions: Type.Optional(
        Type.Array(Type.String(), {
          description: "Ordered concrete next steps; the heart of the handoff.",
        }),
      ),
      constraints: OptionalStringArray,
      supersededConstraints: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Exact prior constraints explicitly revoked or replaced; list them here to remove stale restrictions from canonical state.",
        }),
      ),
    }),
  ),
  delta: Type.Optional(
    Type.Object({
      decisions: Type.Optional(
        Type.Array(Type.String(), {
          description: "New decisions with brief rationale, especially non-obvious ones.",
        }),
      ),
      rejectedApproaches: Type.Optional(
        Type.Array(Type.String(), {
          description: "Rejected approaches and why, so they are not retried.",
        }),
      ),
      failuresAndFixes: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Only non-obvious errors/failures and the fix or prevention rule that changes future behavior.",
        }),
      ),
      importantEvents: OptionalStringArray,
      filesChanged: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional pointers to key changed files; omit exhaustive lists.",
        }),
      ),
      verification: Type.Optional(
        Type.Object({
          testsPassed: OptionalStringArray,
          testsFailed: OptionalStringArray,
          testsNotRun: OptionalStringArray,
        }),
      ),
      openQuestions: OptionalStringArray,
    }),
  ),
});

export type SelfCompactParams = Static<typeof SelfCompactSchema>;

function normalizeStatePatch(value: SelfCompactParams["state"]): CheckpointStatePatch | undefined {
  if (!value) return undefined;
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

function normalizeDeltaPatch(value: SelfCompactParams["delta"]): CheckpointDeltaPatch | undefined {
  if (!value) return undefined;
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
  if (value.verification) {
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
      "Hand off to your future self and compact at the next safe turn boundary. This is a one-time handoff, " +
      "not part of normal task work: use it when a compaction preparation notice appears in the conversation, " +
      "or when the context is clearly well past halfway and you need a usable continuation handoff. After a notice, " +
      "make this tool your next action alone with the forward-looking handoff. The harness validates eligibility and " +
      "compacts at the next safe turn boundary. Arguments may include state/delta patches; submit only work since the last checkpoint.",
    promptSnippet:
      "Call self_compact to hand off next steps and continuation context to your future self and compact at a safe boundary",
    promptGuidelines: [
      "Only when an actual compaction preparation notice appears in the conversation: pause the current task and call self_compact alone as your next action; do not start another tool call or exploration first. This notice is a request for a continuation handoff, not an instruction to stop working; after compaction completes, continue the task from the handoff.",
      "Use self_compact for an explicit handoff when a compaction preparation notice asks you to prepare, or when the context is clearly well past halfway to compaction and a usable continuation handoff would help. Write a handoff to your future self: prioritize ordered next steps, blockers, active constraints, decisions/rationale, rejected approaches, and non-obvious context; do not recap implementation details that code, git, or recall can rediscover.",
      "Use state.supersededConstraints for exact prior constraints explicitly revoked or replaced so stale restrictions do not survive.",
      "Keep completed to durable milestones only (never tool reading/search progress), do not paraphrase already-listed constraints, and reflect any unresolved question that affects continuation in blocked or nextActions.",
      "Record only non-obvious failures and fixes that change future behavior; omit routine tool/command mistakes.",
      "Do not call self_compact in parallel with other unfinished tool calls.",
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
        const summary = params.summary.trim();
        if (!summary) {
          return {
            content: [
              { type: "text" as const, text: "self_compact rejected: summary must be non-empty." },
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
          ...(typeof params.reason === "string" && params.reason.trim()
            ? { reason: params.reason.trim() }
            : {}),
          ...(normalizeStatePatch(params.state)
            ? { state: normalizeStatePatch(params.state) }
            : {}),
          ...(normalizeDeltaPatch(params.delta)
            ? { delta: normalizeDeltaPatch(params.delta) }
            : {}),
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
