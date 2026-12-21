/**
 * Footer status bar — checkpoint/context gauges plus live observer events,
 * drawn with ctx.ui.setStatus("blackhole", ...).
 *
 * Gauges:
 * - O = uncovered source tokens filling the next checkpoint target (fraction
 *       slot or observer-budget spacing). Hidden while memory is off.
 * - S = context tokens relative to the self_compact eligibility threshold.
 * - X = context tokens relative to the auto-compaction threshold.
 *
 * Worker events sit beside the gauges: a spinner while the checkpoint observer
 * runs, then `✓ +N` for 5 seconds when checkpoints were appended. A skipped
 * observer never appears. Compactions show `✓ [compact] <reason>`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Runtime, ConsolidationPhase } from "./runtime.js";
import type { SubagentContextLike } from "../core/subagent-detector.js";
import type { Entry } from "./ledger/types.js";
import {
  collectCheckpoints,
  checkpointsSinceLastCompaction,
  nextCheckpointDue,
  resolveCheckpointFractions,
} from "./checkpoint/store.js";
import { observerSpacingTokens } from "./checkpoint/budget.js";
import { autoCompactThreshold } from "./model-budget.js";
import { measureContextUsage } from "./context-accounting.js";
import { debugLog } from "./debug-log.js";

const STATUS_KEY = "blackhole";
// Match pi's own working spinner (pi-tui Loader): 10 braille frames at 80 ms,
// so the footer never shows a second, out-of-sync spinner style.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 80;
const SETTLE_MS = 5000;
const GAUGE_CELLS = 8;
// Fraction of a gauge's max at which it starts warning (orange).
const WARN_FRACTION = 0.8;

type ThemeShim = { fg: (style: string, text: string) => string };
const EMPTY_THEME: ThemeShim = { fg: (_style, text) => text };

type WorkerType = ConsolidationPhase | "compact";
type WorkerState = { kind: "running" } | { kind: "done"; delta?: number; note?: string };

interface WorkerEntry {
  type: WorkerType;
  state: WorkerState;
  startCounts?: Counts;
  settleTimer?: ReturnType<typeof setTimeout>;
}

interface Counts {
  checkpoints: number;
}

interface Gauges {
  uncovered: number;
  uncoveredTarget: number;
  selfCompact: number;
  selfCompactTarget: number;
  ctxTokens: number;
  ctxTarget: number;
}

interface StatusBarUi {
  setStatus?: (key: string, text: string | undefined) => void;
  theme?: ThemeShim;
}

/** Register the footer status bar. Gated by config.statusBar at render time. */
export function registerStatusBar(pi: ExtensionAPI, runtime: Runtime): void {
  let ui: StatusBarUi | undefined;
  let model: Parameters<typeof autoCompactThreshold>[1];
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let statusWritten = false;
  let lastRendered: string | undefined;
  const workers: WorkerEntry[] = [];
  let gauges: Gauges = {
    uncovered: 0,
    uncoveredTarget: 1,
    selfCompact: 0,
    selfCompactTarget: 1,
    ctxTokens: 0,
    ctxTarget: 1,
  };
  // Change detection so the branch scan only re-runs when something moved.
  let lastBranchLen = 0;
  let lastTailId: string | undefined;
  let lastInFlight = false;
  let lastPhase: ConsolidationPhase | undefined;
  let lastMemoryOn = true;

  function theme(): ThemeShim {
    try {
      const t = ui?.theme;
      // SDK/UI bridges may expose Pi's truthy theme proxy before initTheme().
      // Probe fg inside the guard: merely reading ui.theme does not touch it.
      // Bind the receiver here, but keep this call per-render (never hoist it)
      // so a theme initialized later, or switched mid-session, is picked up.
      return t ? { fg: t.fg.bind(t) } : EMPTY_THEME;
    } catch {
      // Optional footer colors must not take down a background agent's timer.
      return EMPTY_THEME;
    }
  }

  // ── rendering ──────────────────────────────────────────────────────────────

  /** Compact colored fill bar, e.g. `▕████░░░░▏`. Warning color past 100%. */
  function gaugeBar(t: ThemeShim, value: number, max: number): string {
    const frac = max > 0 ? value / max : 0;
    const filled = Math.min(GAUGE_CELLS, Math.round(Math.min(1.2, frac) * GAUGE_CELLS));
    // Fill tiers: dim under WARN_FRACTION, warning (orange in default themes)
    // as it nears the trigger, error (red) at or above 100%.
    let color = "dim";
    if (frac >= 1) color = "error";
    else if (frac >= WARN_FRACTION) color = "warning";
    return (
      t.fg(color, "▕") +
      t.fg(color, "█".repeat(filled)) +
      t.fg(color, "░".repeat(GAUGE_CELLS - filled)) +
      t.fg(color, "▏")
    );
  }

  function clearStatus(): void {
    if (ui?.setStatus && statusWritten) ui.setStatus(STATUS_KEY, undefined);
    statusWritten = false;
    lastRendered = undefined;
  }

  /**
   * Compose the footer string for one theme. Every theme call lives here, so a
   * theme that throws while formatting takes down the composition, not the caller.
   */
  function composeFooter(t: ThemeShim): string {
    const segments: string[] = [];
    if (runtime.isMemoryEnabled(lastCtx as unknown as SubagentContextLike | undefined)) {
      segments.push(
        `${t.fg("muted", "O")}${gaugeBar(t, gauges.uncovered, gauges.uncoveredTarget)}`,
      );
    }
    segments.push(
      `${t.fg("muted", "S")}${gaugeBar(t, gauges.selfCompact, gauges.selfCompactTarget)}`,
    );
    segments.push(`${t.fg("muted", "X")}${gaugeBar(t, gauges.ctxTokens, gauges.ctxTarget)}`);
    let s = `${t.fg("success", "bh")} ${segments.join("  ")}`;
    const parts: string[] = [];
    for (const w of workers) {
      if (w.state.kind === "running") {
        parts.push(`${t.fg("accent", SPINNER_FRAMES[frame])} ${t.fg("accent", `[${w.type}]`)}`);
      } else {
        const delta =
          w.state.delta && w.state.delta > 0 ? ` ${t.fg("success", `+${w.state.delta}`)}` : "";
        const note = w.state.note ? ` ${t.fg("muted", w.state.note)}` : "";
        parts.push(`${t.fg("success", "✓")} ${t.fg("muted", `[${w.type}]`)}${delta}${note}`);
      }
    }
    if (parts.length > 0) s += `  ${parts.join(" ")}`;
    return s;
  }

  /**
   * Compose the footer and write it to ctx.ui.setStatus. Every render-time
   * gate lives here so a config change (om-on/om-off, /blackhole settings)
   * is picked up on the next tick without re-registering.
   */
  function render(): void {
    if (!ui) return; // no UI or ctx.hasUI === false — nothing to draw into
    if (runtime.config.statusBar === false) {
      clearStatus();
      return;
    }
    if (!ui.setStatus) return;
    let s: string;
    try {
      s = composeFooter(theme());
    } catch (error) {
      // Colors are cosmetic: a theme that throws while formatting must not take
      // down a background agent's timer. Recompose once in plain text; that pass
      // is deliberately unguarded so a failure there still surfaces. An unknown
      // style key also lands here, so record it instead of hiding it.
      debugLog(
        "statusBar.themeRenderFailed",
        { error: String(error) },
        runtime.config.debugLog === true,
      );
      s = composeFooter(EMPTY_THEME);
    }
    if (s === lastRendered) return;
    lastRendered = s;
    ui.setStatus(STATUS_KEY, s);
    statusWritten = true;
  }

  // ── worker lifecycle ───────────────────────────────────────────────────────

  function runningWorker(): WorkerEntry | undefined {
    return workers.find((w) => w.state.kind === "running");
  }

  function removeWorker(w: WorkerEntry): void {
    if (w.settleTimer) clearTimeout(w.settleTimer);
    w.settleTimer = undefined;
    const i = workers.indexOf(w);
    if (i !== -1) workers.splice(i, 1);
  }

  function armSettle(w: WorkerEntry): void {
    w.settleTimer = setTimeout(() => {
      removeWorker(w);
      render();
    }, SETTLE_MS);
    w.settleTimer.unref?.();
  }

  /** Close a running observer. A skipped observer (no new checkpoint) is
   *  removed silently; one that appended a checkpoint shows `✓ +N` briefly. */
  function finishWorker(w: WorkerEntry, counts: Counts): void {
    const delta = w.startCounts ? Math.max(0, counts.checkpoints - w.startCounts.checkpoints) : 0;
    if (delta <= 0) {
      removeWorker(w);
      return;
    }
    w.state = { kind: "done", delta };
    armSettle(w);
  }

  function syncWorkers(counts: Counts): void {
    const running = runningWorker();
    if (runtime.consolidationInFlight) {
      // Covers pre-phase launch: launchConsolidationTask sets inFlight before
      // the observer sets its phase. The tick picks the phase up.
      startSpinner();
      const phase = runtime.consolidationPhase;
      if (phase && (!running || running.type !== phase)) {
        if (running) finishWorker(running, counts);
        workers.push({ type: phase, state: { kind: "running" }, startCounts: counts });
      }
    } else if (running) {
      finishWorker(running, counts);
    }
  }

  function startSpinner(): void {
    if (spinnerTimer) return;
    spinnerTimer = setInterval(() => {
      frame = (frame + 1) % SPINNER_FRAMES.length;
      tick();
      // Keep ticking while the observer runs with no phase yet, so the tick
      // can pick up the first phase.
      if (!runningWorker() && !runtime.consolidationInFlight) stopSpinner();
    }, SPINNER_INTERVAL_MS);
    spinnerTimer.unref?.();
  }

  function stopSpinner(): void {
    if (!spinnerTimer) return;
    clearInterval(spinnerTimer);
    spinnerTimer = undefined;
  }

  // Minimal structural view of the handler ctx the bar needs. SAFETY: every
  // real Pi handler ctx carries sessionManager.getBranch; the shape only
  // widens what the handlers already expose, never narrows a missing field.
  interface BranchCtx {
    sessionManager?: { getBranch?: () => Entry[] };
  }

  // ── checkpoint reads ───────────────────────────────────────────────────────

  function branchOf(ctx: BranchCtx | undefined): Entry[] {
    return ctx?.sessionManager?.getBranch?.() ?? [];
  }

  function nextObserverTarget(entries: Entry[], threshold: number): number {
    const inCycle = checkpointsSinceLastCompaction(entries).length;
    const fraction = resolveCheckpointFractions(runtime.config)[inCycle];
    const fractionTarget = fraction !== undefined ? Math.floor(threshold * fraction) : undefined;
    const spacingTarget = runtime.lastObserverBudget
      ? observerSpacingTokens(runtime.lastObserverBudget)
      : undefined;
    const targets = [fractionTarget, spacingTarget].filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
    );
    return targets.length > 0 ? Math.min(...targets) : Math.max(1, threshold);
  }

  function recompute(ctx: BranchCtx): void {
    let entries: Entry[];
    try {
      entries = branchOf(ctx);
    } catch {
      // Stale extension context (session replaced) — keep the last render.
      return;
    }
    lastBranchLen = entries.length;
    lastTailId = entries[entries.length - 1]?.id;
    lastInFlight = runtime.consolidationInFlight;
    lastPhase = runtime.consolidationPhase;
    lastMemoryOn = runtime.isMemoryEnabled(ctx as unknown as SubagentContextLike);
    const measurement = measureContextUsage(entries, runtime.config, model);
    const threshold = measurement.threshold || autoCompactThreshold(runtime.config, model);
    const due = nextCheckpointDue(entries, runtime.config, model, {
      observerSpacingTokens: runtime.lastObserverBudget
        ? observerSpacingTokens(runtime.lastObserverBudget)
        : undefined,
    });
    gauges = {
      uncovered: due.uncoveredTokens,
      uncoveredTarget: nextObserverTarget(entries, threshold),
      selfCompact: measurement.tokens,
      selfCompactTarget: Math.max(1, measurement.selfCompactEligibleAt),
      ctxTokens: measurement.tokens,
      ctxTarget: Math.max(1, threshold),
    };
    syncWorkers({ checkpoints: collectCheckpoints(entries).length });
    render();
  }

  /** Spinner tick: re-read the branch only when branch or runtime state moved. */
  const IDLE_POLL_MS = 1_000;
  let idlePollTimer: ReturnType<typeof setInterval> | undefined;

  function tick(): void {
    if (
      lastCtx &&
      runtime.consolidationInFlight === lastInFlight &&
      runtime.consolidationPhase === lastPhase &&
      // A memory flip changes whether the O gauge is measured, so it forces a
      // recompute instead of a bare render.
      runtime.isMemoryEnabled(lastCtx as unknown as SubagentContextLike) === lastMemoryOn
    ) {
      try {
        const entries = branchOf(lastCtx);
        const tail = entries[entries.length - 1]?.id;
        if (entries.length === lastBranchLen && tail === lastTailId) {
          render();
          return;
        }
      } catch {
        render();
        return;
      }
    }
    if (lastCtx) recompute(lastCtx);
    else render();
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  let lastCtx: BranchCtx | undefined;

  function clearWorkers(): void {
    stopSpinner();
    for (const w of workers) if (w.settleTimer) clearTimeout(w.settleTimer);
    workers.length = 0;
  }

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.hasUI !== false ? (ctx.ui as StatusBarUi | undefined) : undefined;
    model = ctx.model;
    lastCtx = ctx as BranchCtx;
    clearWorkers();
    if (!ui) return;
    recompute(ctx as BranchCtx);
    // The checkpoint observer can launch after this module's event handlers
    // ran (handler order inside one event is not guaranteed), and an idle
    // session emits no events for minutes. Poll runtime state independently
    // so no run is missed. tick() is cheap when nothing moved.
    if (!idlePollTimer) {
      idlePollTimer = setInterval(tick, IDLE_POLL_MS);
      idlePollTimer.unref?.();
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    if (!ui) return;
    model = ctx.model ?? model;
    lastCtx = ctx as BranchCtx;
    recompute(ctx as BranchCtx);
  });

  // The checkpoint observer launches on agent_start/turn_end, so those are
  // where a run becomes observable. Without these handlers the spinner can
  // only ever start at agent_end, by which time the observer is usually done.
  pi.on("agent_start", (_event, ctx) => {
    if (!ui) return;
    model = ctx.model ?? model;
    lastCtx = ctx as BranchCtx;
    recompute(ctx as BranchCtx);
  });

  pi.on("turn_end", (_event, ctx) => {
    if (!ui) return;
    lastCtx = ctx as BranchCtx;
    recompute(ctx as BranchCtx);
  });

  pi.on("session_compact", (event, ctx) => {
    if (!ui) return;
    lastCtx = ctx as BranchCtx;
    const w: WorkerEntry = { type: "compact", state: { kind: "done", note: String(event.reason) } };
    workers.push(w);
    armSettle(w);
    recompute(ctx as BranchCtx);
  });

  pi.on("session_shutdown", () => {
    clearWorkers();
    if (idlePollTimer) clearInterval(idlePollTimer);
    idlePollTimer = undefined;
    clearStatus();
    ui = undefined;
    lastCtx = undefined;
  });
}
