/**
 * Multi-cycle checkpoint evaluation harness (offline fixture validation +
 * optional live provider probe chain).
 *
 * CI always runs the offline fixture checks and skips live calls. To exercise
 * a real provider across the five-cycle chain, set:
 *   PI_BLACKHOLE_LIVE_EVAL=1
 *   PI_BLACKHOLE_EVAL_PROVIDER=<provider>
 *   PI_BLACKHOLE_EVAL_MODEL=<model id>
 *   PI_BLACKHOLE_EVAL_API=<wire api>          (default openai-completions)
 *   PI_BLACKHOLE_EVAL_BASE_URL=<base url>     (optional)
 *   PI_BLACKHOLE_EVAL_API_KEY=<api key>
 *   PI_BLACKHOLE_EVAL_CONTEXT_WINDOW=<tokens> (default 256000)
 *   PI_BLACKHOLE_EVAL_MAX_TOKENS=<tokens>    (default 16000)
 *   PI_BLACKHOLE_EVAL_MAX_FAILED_PROBES=<n>  (default 0)
 *
 * The live arm runs the real checkpoint observer once per fixture cycle, feeds
 * its structured state/deltas into the canonical chain, scores probes after
 * each cycle, and logs token/call/latency/cost/failure metrics plus a
 * deterministic VCC-compile baseline comparison. It never writes to the real
 * agent directory or touches session state.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  runEvalChain,
  scoreProbes,
  type EvalFixture,
  type EvalObserver,
} from "../src/om/checkpoint/eval.js";
import { runCheckpointObserverAgent } from "../src/om/checkpoint/observer.js";
import { serializeSourceAddressedBranchEntries } from "../src/om/serialize.js";
import { compile } from "../src/core/summarize.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  readFileSync(resolve(ROOT, "tests/fixtures/checkpoint-eval-chain.json"), "utf8"),
) as EvalFixture;

describe("checkpoint fixture eval harness", () => {
  it("loads a valid five-cycle fixture with unique ids and probes", () => {
    expect(fixture.name).toBe("checkpoint-eval-chain");
    expect(fixture.cycles).toHaveLength(5);
    const ids = fixture.cycles.flatMap((cycle) => cycle.entries.map((entry) => entry.id));
    expect(new Set(ids).size).toBe(ids.length);
    const serialized = serializeSourceAddressedBranchEntries(fixture.cycles[0]!.entries);
    expect(serialized.sourceEntryIds).toEqual(["e1", "e2"]);
    expect(serialized.text).toContain("[Source entry id: e1]");
  });

  it.skipIf(process.env.PI_BLACKHOLE_LIVE_EVAL !== "1")(
    "runs a live five-cycle observer chain and reports probe/metric/baseline results",
    async () => {
      const provider = process.env.PI_BLACKHOLE_EVAL_PROVIDER;
      const id = process.env.PI_BLACKHOLE_EVAL_MODEL;
      const apiKey = process.env.PI_BLACKHOLE_EVAL_API_KEY;
      expect(provider, "PI_BLACKHOLE_EVAL_PROVIDER").toBeTruthy();
      expect(id, "PI_BLACKHOLE_EVAL_MODEL").toBeTruthy();
      expect(apiKey, "PI_BLACKHOLE_EVAL_API_KEY").toBeTruthy();
      const api = process.env.PI_BLACKHOLE_EVAL_API ?? "openai-completions";
      const baseUrl = process.env.PI_BLACKHOLE_EVAL_BASE_URL;
      const model = {
        provider,
        id,
        name: id,
        api,
        ...(baseUrl ? { baseUrl } : {}),
        contextWindow: Number(process.env.PI_BLACKHOLE_EVAL_CONTEXT_WINDOW ?? 256_000),
        maxTokens: Number(process.env.PI_BLACKHOLE_EVAL_MAX_TOKENS ?? 16_000),
      } as any;

      const observe: EvalObserver = async (input) =>
        runCheckpointObserverAgent({
          model,
          apiKey: apiKey!,
          priorStateText: input.priorStateText,
          chunk: input.chunk,
          allowedSourceEntryIds: input.allowedSourceEntryIds,
          maxTurns: 4,
          maxOutputTokens: 8_000,
          thinkingLevel: "off",
        });

      const result = await runEvalChain({
        fixture,
        observe,
        model,
        render: { cwd: ROOT, historyBudgetTokens: 6_000 },
      });

      // Deterministic baseline arm: VCC compile over the accumulated fixture
      // messages with previous-summary merge (no network/LLM call).
      let previousSummary: string | undefined;
      let baselineLast = "";
      const accumulatedMessages: any[] = [];
      for (let index = 0; index < fixture.cycles.length; index++) {
        const cycle = fixture.cycles[index]!;
        accumulatedMessages.push(...cycle.entries.map((entry) => (entry as any).message));
        baselineLast = compile({
          messages: accumulatedMessages,
          previousSummary,
          cwd: ROOT,
        });
        previousSummary = baselineLast;
      }
      const baselineProbes = scoreProbes(baselineLast, fixture.cycles.at(-1)!.probes);

      const report = {
        provider,
        model: id,
        cycles: result.cycles.map((cycle) => ({
          cycle: cycle.cycleId,
          summaryEstTokens: cycle.summaryEstimatedTokens,
          probes: cycle.probes,
          usage: cycle.usage,
        })),
        finalProbes: result.finalProbes,
        metrics: result.metrics,
        baseline: {
          probePassed: baselineProbes.passed,
          probeTotal: baselineProbes.total,
          summaryEstTokens: Math.ceil(baselineLast.length / 4),
        },
      };
      console.log(JSON.stringify(report, null, 2));

      const maxFailed = Number(process.env.PI_BLACKHOLE_EVAL_MAX_FAILED_PROBES ?? 0);
      expect(result.cycles).toHaveLength(fixture.cycles.length);
      expect(result.finalSummary.length).toBeGreaterThan(0);
      expect(result.finalProbes.failed).toBeLessThanOrEqual(maxFailed);
    },
  );
});
