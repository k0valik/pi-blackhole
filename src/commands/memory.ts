/**
 * /blackhole-memory command — checkpoint status plus historical ledger views.
 *
 * Usage: /blackhole-memory [status|view|full]
 * - status: active checkpoint/context state, plus legacy ledger counts when present
 * - view: historical visible observations/reflections (ledger compatibility)
 * - full: historical recorded observations/reflections (copied to clipboard)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { copyTextToClipboard } from "../om/clipboard.js";
import { resolveCompactThreshold, type CompactThresholdConfig } from "../om/model-budget.js";
import { measureContextUsage } from "../om/context-accounting.js";
import type { Runtime } from "../om/runtime.js";
import {
  diffProjection,
  foldLedger,
  fullProjection,
  observationToSummaryLine,
  reflectionToSummaryLine,
  makeReflectionRenderer,
  renderOptionsFromConfig,
  visibleProjection,
  type Entry,
  type Projection,
} from "../om/ledger/index.js";
import {
  COMPACTION_NOTICE_FRACTION,
  checkpointsSinceLastCompaction,
  collectCheckpoints,
  nextCheckpointDue,
  resolveCheckpointFractions,
  uncoveredSourceEntries,
} from "../om/checkpoint/store.js";
import { hasPendingData } from "../om/pending.js";
import { isManualMode } from "../core/unified-config.js";

function firstArg(args: unknown): string | undefined {
  if (Array.isArray(args)) return typeof args[0] === "string" ? args[0] : undefined;
  if (typeof args === "string") return args.trim().split(/\s+/)[0];
  if (args && typeof args === "object" && "mode" in args) {
    const mode = (args as { mode?: unknown }).mode;
    return typeof mode === "string" ? mode : undefined;
  }
  return undefined;
}

/**
 * Basis suffix for the auto-compaction threshold line. Empty for an explicit
 * fixed token threshold; describes the window-derived basis otherwise
 * (issue #60 + preset curves). The preset branch resolves the same ratio the
 * trigger uses, so display and trigger cannot disagree.
 */
function compactThresholdSuffix(cfg: CompactThresholdConfig, window: number): string {
  const resolved = resolveCompactThreshold(cfg, window);
  const parts: string[] = [];
  if (resolved.candidates.cap !== undefined) {
    parts.push(`cap ${resolved.candidates.cap.toLocaleString()}`);
  }
  const ratioText =
    resolved.ratioSource === "compactAfterRatio"
      ? `${Math.round(resolved.ratio * 100)}% of ${window.toLocaleString()}-token window`
      : `${Math.round(resolved.ratio * 100)}% of ${window.toLocaleString()}-token window (preset: ${resolved.presetName})`;
  parts.push(ratioText);
  if (resolved.candidates.reserve !== undefined) {
    parts.push(`reserve bound ${resolved.candidates.reserve.toLocaleString()}`);
  }
  return parts.length > 1 ? ` · min(${parts.join(", ")})` : ` · ${parts[0]}`;
}

function addedSuffix(count: number): string | undefined {
  return count > 0 ? `+${count.toLocaleString()}` : undefined;
}

function removedSuffix(count: number): string | undefined {
  return count > 0 ? `-${count.toLocaleString()}` : undefined;
}

function appendSuffixes(line: string, suffixes: (string | undefined)[]): string {
  const rendered = suffixes.filter((s): s is string => s !== undefined);
  return rendered.length > 0 ? `${line} ${rendered.join(" ")}` : line;
}

function renderList<T>(items: T[], render: (item: T) => string, empty: string): string {
  return items.length > 0 ? items.map(render).join("\n") : empty;
}

function renderContentOnlyProjection(
  projection: Projection,
  emptyScope: "visible" | "recorded",
  renderReflection = reflectionToSummaryLine,
): string {
  return [
    "── Reflections ──",
    renderList(projection.reflections, renderReflection, `No ${emptyScope} reflections.`),
    "",
    "── Observations ──",
    renderList(projection.observations, observationToSummaryLine, `No ${emptyScope} observations.`),
  ].join("\n");
}

function truncateInline(text: string, max = 160): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export function registerMemoryCommand(pi: ExtensionAPI, runtime: Runtime): void {
  pi.registerCommand("blackhole-memory", {
    description:
      "Show checkpoint status & context counters. /blackhole-memory [view] legacy visible observations & reflections, [full] complete legacy recorded memory (copies to clipboard).",
    handler: async (args, ctx) => {
      runtime.ensureConfig(ctx.cwd, (msg) => ctx.ui?.notify?.(msg, "warning"));
      const entries = ctx.sessionManager.getBranch() as Entry[];
      const sessionId = ctx.sessionManager.getSessionId();
      const mode = firstArg(args);

      // /blackhole-memory full — show full recorded historical ledger + copy to clipboard
      if (mode === "full") {
        const projection = fullProjection(
          entries,
          undefined,
          runtime.config.reflectionSupersedes === true,
        );
        const output = renderContentOnlyProjection(
          projection,
          "recorded",
          makeReflectionRenderer(renderOptionsFromConfig(runtime.config)),
        );
        const copied = await copyTextToClipboard(output).catch(() => false);
        ctx.ui.notify(
          copied
            ? `${output}\n\nCopied to clipboard.`
            : `${output}\n\nFailed to copy to clipboard.`,
          "info",
        );
        return;
      }

      // /blackhole-memory view — show visible historical ledger + copy to clipboard
      if (mode === "view") {
        const projection = visibleProjection(
          entries,
          undefined,
          runtime.config.reflectionSupersedes === true,
        );
        const output = renderContentOnlyProjection(
          projection,
          "visible",
          makeReflectionRenderer(renderOptionsFromConfig(runtime.config)),
        );
        const copied = await copyTextToClipboard(output).catch(() => false);
        ctx.ui.notify(
          copied
            ? `${output}\n\nCopied to clipboard.`
            : `${output}\n\nFailed to copy to clipboard.`,
          "info",
        );
        return;
      }

      // /blackhole-memory (no args) — show status
      if (mode && mode !== "status") {
        ctx.ui.notify("Usage: /blackhole-memory [status|view|full]", "info");
        return;
      }

      const checkpoints = collectCheckpoints(entries);
      const latest = checkpoints[checkpoints.length - 1];
      const uncovered = uncoveredSourceEntries(entries);
      const due = nextCheckpointDue(entries, runtime.config, ctx.model);
      const contextMeasurement = measureContextUsage(entries, runtime.config, ctx.model);
      const compactionProgress = contextMeasurement.tokens;

      const inCycle = checkpointsSinceLastCompaction(entries).length;
      const fractions = resolveCheckpointFractions(runtime.config);
      const nextFraction = fractions[inCycle];
      const scheduleLine = nextFraction
        ? `Next checkpoint: ${Math.round(nextFraction * 100)}% of threshold (~${Math.floor(contextMeasurement.threshold * nextFraction).toLocaleString()} tokens)`
        : `Next checkpoint: observer-budget spacing (~${due.observerSpacingTokens?.toLocaleString() ?? "threshold"} tokens)`;

      const passiveLines =
        runtime.config.passive === true
          ? ["── Mode ──", "Passive: automatic memory workers and auto-compaction disabled", ""]
          : [];

      const lines: string[] = [
        ...passiveLines,
        "── Checkpoints ──",
        latest
          ? `Recorded: ${checkpoints.length} (latest #${latest.record.sequence}, ${latest.record.source}, ${latest.record.coversFromId} → ${latest.record.coversUpToId})`
          : "Recorded: 0 (no checkpoint yet)",
        `Covered: ${uncovered.length === 0 ? "all source entries" : `${uncovered.length} source entr${uncovered.length === 1 ? "y" : "ies"} uncovered (~${due.uncoveredTokens.toLocaleString()} tokens)`}`,
      ];

      if (latest) {
        lines.push(
          `Objective: ${truncateInline(latest.record.state.objective) || "(none)"}`,
          `Current state: ${truncateInline(latest.record.state.currentState) || "(none)"}`,
          `Handoff: ${latest.record.state.nextActions.length} next action${latest.record.state.nextActions.length === 1 ? "" : "s"} · ${latest.record.state.constraints.length} constraint${latest.record.state.constraints.length === 1 ? "" : "s"} · ${latest.record.state.completed.length} completed`,
        );
      }

      lines.push(
        "",
        "── Context ──",
        `Compaction: ~${compactionProgress.toLocaleString()} tokens (${contextMeasurement.source})` +
          (isManualMode(runtime.config)
            ? " [manual]"
            : ` (triggers at ${contextMeasurement.threshold.toLocaleString()}${compactThresholdSuffix(runtime.config, contextMeasurement.window)}; self_compact at ${contextMeasurement.selfCompactEligibleAt.toLocaleString()})`),
        scheduleLine,
        `Preparation notice: ${Math.round(COMPACTION_NOTICE_FRACTION * 100)}% of threshold (~${Math.floor(contextMeasurement.threshold * COMPACTION_NOTICE_FRACTION).toLocaleString()} tokens)`,
      );

      if (runtime.lastObserverBudget) {
        lines.push(
          `Observer budget: ~${runtime.lastObserverBudget.usableChunkTokens.toLocaleString()} usable chunk / ${runtime.lastObserverBudget.window.toLocaleString()}-token window`,
        );
      }

      if (isManualMode(runtime.config) && hasPendingData(sessionId)) {
        lines.push(
          "",
          "── Legacy pending ──",
          "Found an old-style pending file; `/blackhole` will migrate/flush it before compacting.",
        );
      }

      const legacyFolded = foldLedger(entries);
      if (
        legacyFolded.observations.length > 0 ||
        legacyFolded.reflections.length > 0 ||
        legacyFolded.droppedObservationIds.size > 0
      ) {
        const visible = visibleProjection(
          entries,
          undefined,
          runtime.config.reflectionSupersedes === true,
        );
        const full = fullProjection(
          entries,
          undefined,
          runtime.config.reflectionSupersedes === true,
        );
        const drift = diffProjection(visible, full);
        lines.push(
          "",
          "── Legacy ledger (historical compatibility) ──",
          appendSuffixes(
            `Observations: ${legacyFolded.observations.length} recorded / ${legacyFolded.droppedObservationIds.size} dropped / ${visible.observations.length} visible`,
            [
              addedSuffix(drift.observationsOnlyInFull.length),
              removedSuffix(drift.droppedOnlyInFull.length),
            ],
          ),
          appendSuffixes(
            `Reflections:  ${legacyFolded.reflections.length} recorded / ${visible.reflections.length} visible`,
            [addedSuffix(drift.reflectionsOnlyInFull.length)],
          ),
        );
      }

      if (
        runtime.consolidationInFlight ||
        runtime.compactInFlight ||
        runtime.compactHookInFlight ||
        runtime.pendingSelfCompact
      ) {
        lines.push("", "── In flight ──");
        if (runtime.consolidationInFlight) {
          lines.push("Checkpoint observer: running");
        }
        if (runtime.pendingSelfCompact) {
          lines.push(`Pending self_compact: ${runtime.pendingSelfCompact.id}`);
        }
        if (runtime.compactInFlight) lines.push("Auto-compaction: running");
        if (runtime.compactHookInFlight) lines.push("Compaction hook: running");
      }

      // Issue #92: scheduled auto-compactions skipped because the extension ctx
      // went stale before the deferred compaction ran (in-memory subagent/flow
      // sessions disposed right after agent_end). Process-wide counter.
      if ((runtime.staleCtxSkippedCompactions ?? 0) > 0) {
        lines.push(
          "",
          `Skipped compactions (disposed ctx): ${runtime.staleCtxSkippedCompactions.toLocaleString()}`,
        );
      }

      if (runtime.lastObserverError) {
        lines.push("", "── Last error ──", `Observer: ${runtime.lastObserverError}`);
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
