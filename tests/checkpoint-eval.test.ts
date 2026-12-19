import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  emptyEvalMetrics,
  estimateUsageCostUsd,
  runEvalChain,
  scoreProbe,
  scoreProbes,
  type EvalFixture,
  type EvalObserver,
} from "../src/om/checkpoint/eval.js";
import type { WorkerUsage } from "../src/om/ledger/types.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  readFileSync(resolve(ROOT, "tests/fixtures/checkpoint-eval-chain.json"), "utf8"),
) as EvalFixture;

function usage(overrides: Partial<WorkerUsage> = {}): WorkerUsage {
  return {
    calls: 1,
    failedCalls: 0,
    durationMs: 100,
    input: 1000,
    output: 100,
    cacheRead: 0,
    cacheWrite: 0,
    modelsTried: ["test/observer"],
    ...overrides,
  };
}

const goodObserver: EvalObserver = ({ cycleIndex }) => {
  const stateByCycle = [
    {
      objective: "Rework compaction into checkpointed state reconstruction.",
      currentState: "Groundwork landed.",
      completed: ["Implemented checkpoint store"],
      inProgress: [],
      blocked: [],
      nextActions: ["run pnpm check and commit"],
      constraints: ["keep recall parsing of earlier compaction outputs working"],
    },
    {
      objective: "Rework compaction into checkpointed state reconstruction.",
      currentState: "Self-compact path added.",
      completed: ["Implemented checkpoint store", "Added self_compact eligibility"],
      inProgress: [],
      blocked: [],
      nextActions: ["write the multi-cycle fixture runner and keep tests offline"],
      constraints: ["self_compact must use the non-aborting inline path and never abort a run"],
    },
    {
      objective: "Rework compaction into checkpointed state reconstruction.",
      currentState: "Helpers extracted and budgeted.",
      completed: ["Implemented checkpoint store", "Added self_compact eligibility"],
      inProgress: [],
      blocked: [],
      nextActions: ["implement idle compaction policy tests"],
      constraints: ["do not delete prompt-budget.ts"],
    },
    {
      objective: "Rework compaction into checkpointed state reconstruction.",
      currentState: "Idle compaction policy added.",
      completed: ["Implemented checkpoint store", "Added self_compact eligibility"],
      inProgress: [],
      blocked: [],
      nextActions: ["extend the live eval harness with probe scoring and metrics"],
      constraints: [],
    },
    {
      objective: "Rework compaction into checkpointed state reconstruction.",
      currentState: "Evaluation harness complete.",
      completed: ["Landed multi-cycle fixture runner"],
      inProgress: [],
      blocked: [],
      nextActions: ["run full pnpm test and then user-assisted Pi host validation"],
      constraints: [],
    },
  ];
  const deltaByCycle = [
    {
      decisions: ["rolling canonical state snapshot plus bounded historical deltas"],
      rejectedApproaches: ["LLM re-summarize summaries because it erodes detail"],
      importantEvents: [],
      filesChanged: ["src/om/checkpoint/store.ts"],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    },
    {
      decisions: ["delta patch plus boundary note"],
      rejectedApproaches: [
        "full snapshot rewrite on every call because older constraints can be overwritten",
      ],
      importantEvents: [],
      filesChanged: [],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    },
    {
      decisions: ["reuse prompt-budget.ts for checkpoint observer measurement"],
      rejectedApproaches: [],
      importantEvents: ["Failure string: OBSERVER_INPUT_BUDGET_EXHAUSTED"],
      filesChanged: ["src/om/source-chunking.ts"],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    },
    {
      decisions: ["idle compaction opt-in off by default armed on agent_settled"],
      rejectedApproaches: ["always-on idle timers because they would waste compactions"],
      importantEvents: [],
      filesChanged: ["src/om/checkpoint/idle.ts"],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    },
    {
      decisions: ["probe-scored multi-cycle eval"],
      rejectedApproaches: [],
      importantEvents: ["Metrics include tokens, calls, latency, cost and failure counts"],
      filesChanged: ["src/om/checkpoint/eval.ts"],
      verification: { testsPassed: ["checkpoint eval tests"], testsFailed: [], testsNotRun: [] },
      openQuestions: [],
    },
  ];
  return {
    state: stateByCycle[cycleIndex]!,
    delta: deltaByCycle[cycleIndex]!,
    sourceEntryIds: undefined,
    complete: true,
    usage: usage({ durationMs: 100 + cycleIndex }),
  } as any;
};

describe("checkpoint eval harness", () => {
  it("loads a five-cycle fixture with unique source ids and probes", () => {
    expect(fixture.name).toBe("checkpoint-eval-chain");
    expect(fixture.cycles).toHaveLength(5);
    const ids = fixture.cycles.flatMap((cycle) => cycle.entries.map((entry) => entry.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const cycle of fixture.cycles) {
      expect(cycle.entries.length).toBeGreaterThan(0);
      expect(cycle.probes.length).toBeGreaterThan(0);
    }
  });

  it("scores probes with case/whitespace normalization and forbidden phrase checks", () => {
    expect(
      scoreProbe("Keep Recall   Parsing working", {
        id: "p",
        question: "",
        mustInclude: ["recall parsing"],
      }),
    ).toMatchObject({ passed: true, missing: [], forbiddenHits: [] });
    expect(
      scoreProbe("something else", { id: "p", question: "", mustInclude: ["recall parsing"] }),
    ).toMatchObject({ passed: false, missing: ["recall parsing"] });
    expect(
      scoreProbe("avoid stale state", {
        id: "p",
        question: "",
        mustInclude: [],
        forbidden: ["stale state"],
      }),
    ).toMatchObject({ passed: false, forbiddenHits: ["stale state"] });
    const summary = scoreProbes("recall parsing", [
      { id: "a", question: "", mustInclude: ["recall parsing"] },
      { id: "b", question: "", mustInclude: ["missing"] },
    ]);
    expect(summary).toMatchObject({ total: 2, passed: 1, failed: 1, allPassed: false });
  });

  it("prices provider usage from model cost rates and handles missing rates", () => {
    expect(
      estimateUsageCostUsd(
        { cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } },
        { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0 },
      ),
    ).toBe(3);
    expect(
      estimateUsageCostUsd({}, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
    ).toBeUndefined();
  });

  it("runs a five-cycle chain, preserves early facts, and aggregates usage metrics", async () => {
    const result = await runEvalChain({
      fixture,
      observe: goodObserver,
      model: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
      render: { historyBudgetTokens: 500, cwd: "/tmp/eval" },
    });
    expect(result.cycles).toHaveLength(5);
    expect(result.cycles.map((cycle) => cycle.summary)).toEqual(
      expect.arrayContaining([expect.stringContaining("Compaction: #1 in session (first)")]),
    );
    expect(result.cycles[4]!.summary).toContain("Compaction: #5 in session (4 prior)");
    expect(result.cycles[0]!.probes.allPassed).toBe(true);
    expect(result.cycles[4]!.probes.allPassed).toBe(true);
    expect(
      result.finalProbes.probes.find((probe) => probe.probeId === "final-constraint")?.passed,
    ).toBe(true);
    expect(result.finalSummary).toContain("recall parsing");
    expect(result.finalSummary).toContain("LLM");
    expect(result.finalSummary).toContain("never abort");
    expect(result.finalSummary).toContain("user-assisted Pi host validation");
    expect(result.metrics).toMatchObject({
      observerRuns: 5,
      calls: 5,
      failedCalls: 0,
      input: 5000,
      output: 500,
    });
    expect(result.metrics.estimatedCostUsd).toBeCloseTo((5000 * 1 + 500 * 2) / 1_000_000);
    expect(result.metrics.durationMs).toBe(100 + 101 + 102 + 103 + 104);
  });

  it("reports failed probes when an observer omits planted facts", async () => {
    const forgetful: EvalObserver = () => ({
      state: {
        objective: "unknown",
        currentState: "unknown",
        completed: [],
        inProgress: [],
        blocked: [],
        nextActions: [],
        constraints: [],
      },
      delta: {
        decisions: [],
        rejectedApproaches: [],
        importantEvents: [],
        filesChanged: [],
        verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
        openQuestions: [],
      },
      complete: true,
    });
    const result = await runEvalChain({ fixture, observe: forgetful });
    expect(result.finalProbes.allPassed).toBe(false);
    expect(result.finalProbes.failed).toBeGreaterThan(0);
    expect(result.metrics).toMatchObject({
      ...emptyEvalMetrics(),
      observerRuns: 5,
    });
  });
});
