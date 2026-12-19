/**
 * Checkpoint compaction evaluation harness.
 *
 * Pure, network-free scoring and multi-cycle chain runner used by offline tests
 * and the gated live-provider evaluation. The runner feeds each fixture cycle
 * through an injected observer, persists checkpoints and compaction entries,
 * renders the checkpoint summary, and scores planted-fact probes plus usage
 * metrics (calls/tokens/latency/cost).
 */
import type { Entry, WorkerUsage } from "../ledger/types.js";
import { serializeSourceAddressedBranchEntries } from "../serialize.js";
import { estimateStringTokens } from "../tokens.js";
import { buildCoverageRange, makeObserverCheckpoint, uncoveredSourceEntries } from "./store.js";
import { renderCheckpointCompactionSummary, renderObserverPreamble } from "./render.js";
import {
  applyStatePatch,
  emptyCheckpointState,
  OM_CHECKPOINT_RECORDED,
  type CheckpointDelta,
  type CheckpointRecord,
  type CheckpointState,
} from "./types.js";

export interface EvalProbe {
  id: string;
  question: string;
  mustInclude: string[];
  /** Optional phrases that must not appear in the rendered handoff. */
  forbidden?: string[];
}

export interface EvalCycle {
  id?: string;
  entries: Entry[];
  probes: EvalProbe[];
}

export interface EvalFixture {
  name: string;
  description?: string;
  cycles: EvalCycle[];
}

export interface ProbeScore {
  probeId: string;
  passed: boolean;
  missing: string[];
  forbiddenHits: string[];
}

export interface ProbeSummary {
  total: number;
  passed: number;
  failed: number;
  allPassed: boolean;
  probes: ProbeScore[];
}

function normalizeEvalText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

export function scoreProbe(text: string, probe: EvalProbe): ProbeScore {
  const haystack = normalizeEvalText(text);
  const missing = probe.mustInclude.filter(
    (phrase) => !haystack.includes(normalizeEvalText(phrase)),
  );
  const forbiddenHits = (probe.forbidden ?? []).filter((phrase) =>
    haystack.includes(normalizeEvalText(phrase)),
  );
  return {
    probeId: probe.id,
    passed: missing.length === 0 && forbiddenHits.length === 0,
    missing,
    forbiddenHits,
  };
}

export function scoreProbes(text: string, probes: readonly EvalProbe[]): ProbeSummary {
  const results = probes.map((probe) => scoreProbe(text, probe));
  const passed = results.filter((result) => result.passed).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    allPassed: passed === results.length,
    probes: results,
  };
}

export interface EvalMetrics {
  observerRuns: number;
  calls: number;
  failedCalls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  durationMs: number;
  estimatedCostUsd?: number;
}

export function emptyEvalMetrics(): EvalMetrics {
  return {
    observerRuns: 0,
    calls: 0,
    failedCalls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    durationMs: 0,
  };
}

/** Model cost rates in USD per million tokens (pi-ai model.cost shape). */
export function estimateUsageCostUsd(
  model: unknown,
  usage: Pick<WorkerUsage, "input" | "output" | "cacheRead" | "cacheWrite"> | undefined,
): number | undefined {
  if (!usage) return undefined;
  const cost = (model as { cost?: Record<string, unknown> } | undefined)?.cost;
  if (!cost) return undefined;
  const rates = ["input", "output", "cacheRead", "cacheWrite"] as const;
  if (rates.some((key) => typeof cost[key] !== "number" || !Number.isFinite(cost[key]))) {
    return undefined;
  }
  return (
    (usage.input * (cost.input as number) +
      usage.output * (cost.output as number) +
      usage.cacheRead * (cost.cacheRead as number) +
      usage.cacheWrite * (cost.cacheWrite as number)) /
    1_000_000
  );
}

export interface EvalObserverResult {
  state: CheckpointState;
  delta: CheckpointDelta;
  sourceEntryIds?: string[];
  complete?: boolean;
  usage?: WorkerUsage;
  costUsd?: number;
}

export interface EvalObserverInput {
  cycleIndex: number;
  cycleId?: string;
  branch: Entry[];
  uncovered: Entry[];
  priorStateText: string;
  chunk: string;
  allowedSourceEntryIds: string[];
}

export type EvalObserver = (
  input: EvalObserverInput,
) => Promise<EvalObserverResult> | EvalObserverResult;

export interface EvalRenderContext {
  indexByEntryId?: ReadonlyMap<string, number>;
  lineageEntryIds?: ReadonlySet<string>;
  vccSummary?: string;
  cwd?: string;
  gitSnapshot?: string;
  historyBudgetTokens?: number;
}

export interface EvalChainOptions {
  fixture: EvalFixture;
  observe: EvalObserver;
  /** Session model used to price provider usage when the observer doesn't return costUsd. */
  model?: unknown;
  render?: EvalRenderContext;
  /** Optional clock override for deterministic fixture timestamps. */
  now?: () => string;
}

export interface EvalCycleResult {
  cycleIndex: number;
  cycleId?: string;
  record: CheckpointRecord;
  summary: string;
  summaryEstimatedTokens: number;
  probes: ProbeSummary;
  usage: EvalMetrics;
}

export interface EvalChainResult {
  cycles: EvalCycleResult[];
  finalSummary: string;
  finalProbes: ProbeSummary;
  metrics: EvalMetrics;
  branch: Entry[];
}

function addMetrics(
  target: EvalMetrics,
  usage: WorkerUsage | undefined,
  costUsd: number | undefined,
): void {
  target.observerRuns += 1;
  if (!usage) return;
  target.calls += usage.calls;
  target.failedCalls += usage.failedCalls;
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheWrite += usage.cacheWrite;
  target.durationMs += usage.durationMs;
  if (costUsd !== undefined && Number.isFinite(costUsd)) {
    target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + costUsd;
  }
}

function defaultNow(): string {
  return new Date().toISOString();
}

export async function runEvalChain(options: EvalChainOptions): Promise<EvalChainResult> {
  const branch: Entry[] = [];
  const cycles: EvalCycleResult[] = [];
  const metrics = emptyEvalMetrics();
  const now = options.now ?? defaultNow;
  let finalSummary = "";
  let finalProbes: ProbeSummary = { total: 0, passed: 0, failed: 0, allPassed: true, probes: [] };

  for (let cycleIndex = 0; cycleIndex < options.fixture.cycles.length; cycleIndex++) {
    const cycle = options.fixture.cycles[cycleIndex]!;
    branch.push(...cycle.entries);
    const uncovered = uncoveredSourceEntries(branch);
    const serialized = serializeSourceAddressedBranchEntries(uncovered);
    const priorStateText = renderObserverPreamble(branch);
    const result = await options.observe({
      cycleIndex,
      cycleId: cycle.id,
      branch: [...branch],
      uncovered,
      priorStateText,
      chunk: serialized.text,
      allowedSourceEntryIds: serialized.sourceEntryIds,
    });
    const costUsd = result.costUsd ?? estimateUsageCostUsd(options.model ?? {}, result.usage);
    addMetrics(metrics, result.usage, costUsd);

    const coverage = buildCoverageRange(
      uncovered,
      result.sourceEntryIds && result.sourceEntryIds.length > 0
        ? result.sourceEntryIds
        : serialized.sourceEntryIds,
      { fullChunk: result.complete !== false },
    );
    if (!coverage) {
      throw new Error(`Fixtures/eval cycle ${cycle.id ?? cycleIndex} produced no coverable range`);
    }
    const previous = branch
      .filter((entry) => entry.type === "custom" && entry.customType === OM_CHECKPOINT_RECORDED)
      .map((entry) => entry.data as CheckpointRecord)
      .at(-1);
    const state = applyStatePatch(previous?.state ?? emptyCheckpointState(), result.state);
    const record = makeObserverCheckpoint({
      entries: branch,
      state,
      delta: result.delta,
      coverage,
      usage: result.usage,
    });
    branch.push({
      type: "custom",
      id: `eval-checkpoint-${cycleIndex + 1}-${record.id}`,
      timestamp: now(),
      customType: OM_CHECKPOINT_RECORDED,
      data: record,
    });
    const summary =
      renderCheckpointCompactionSummary({
        entries: branch,
        indexByEntryId: options.render?.indexByEntryId,
        lineageEntryIds: options.render?.lineageEntryIds,
        vccSummary: options.render?.vccSummary,
        cwd: options.render?.cwd,
        gitSnapshot: options.render?.gitSnapshot,
        historyBudgetTokens: options.render?.historyBudgetTokens,
      }) ?? "";
    if (!summary) {
      throw new Error(`Fixtures/eval cycle ${cycle.id ?? cycleIndex} rendered no summary`);
    }
    finalSummary = summary;
    finalProbes = scoreProbes(summary, cycle.probes);
    cycles.push({
      cycleIndex,
      cycleId: cycle.id,
      record,
      summary,
      summaryEstimatedTokens: estimateStringTokens(summary),
      probes: finalProbes,
      usage: {
        observerRuns: 1,
        calls: result.usage?.calls ?? 0,
        failedCalls: result.usage?.failedCalls ?? 0,
        input: result.usage?.input ?? 0,
        output: result.usage?.output ?? 0,
        cacheRead: result.usage?.cacheRead ?? 0,
        cacheWrite: result.usage?.cacheWrite ?? 0,
        durationMs: result.usage?.durationMs ?? 0,
        ...(costUsd !== undefined ? { estimatedCostUsd: costUsd } : {}),
      },
    });
    // Simulate the compaction written at this cycle boundary: oldest content is
    // now behind the compaction marker; the next cycle's observer sees only new
    // entries while checkpoints carry the rolling canonical state.
    const lastSource = coverage.coversUpToId;
    branch.push({
      type: "compaction",
      id: `eval-compaction-${cycleIndex + 1}`,
      timestamp: now(),
      summary,
      firstKeptEntryId: lastSource,
    });
  }

  return { cycles, finalSummary, finalProbes, metrics, branch };
}
