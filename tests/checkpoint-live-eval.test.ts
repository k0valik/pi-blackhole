/**
 * Fixture-driven checkpoint evaluation harness (offline fixture validation +
 * optional live provider probe).
 *
 * CI always runs the offline fixture check and skips the live call. To exercise
 * a real provider, set:
 *   PI_BLACKHOLE_LIVE_EVAL=1
 *   PI_BLACKHOLE_EVAL_PROVIDER=<provider>       (e.g. openai)
 *   PI_BLACKHOLE_EVAL_MODEL=<model id>          (e.g. gpt-4.1-mini)
 *   PI_BLACKHOLE_EVAL_API=<wire api>            (default openai-completions)
 *   PI_BLACKHOLE_EVAL_BASE_URL=<base url>       (optional for hosted providers)
 *   PI_BLACKHOLE_EVAL_API_KEY=<api key>
 *
 * The live arm serializes the fixture entries, runs the checkpoint observer
 * agent once against the real provider, and prints the structured checkpoint.
 * It never writes to the real agent directory or touches session state.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCheckpointObserverAgent } from "../src/om/checkpoint/observer.js";
import { serializeSourceAddressedBranchEntries } from "../src/om/serialize.js";
import type { Entry } from "../src/om/ledger/types.js";

interface EvalFixture {
  name: string;
  entries: Entry[];
  probes: Array<{ id: string; question: string; mustInclude: string[] }>;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  readFileSync(resolve(ROOT, "tests/fixtures/checkpoint-eval-chain.json"), "utf8"),
) as EvalFixture;

describe("checkpoint fixture eval harness", () => {
  it("loads a valid multi-cycle fixture with probes", () => {
    expect(fixture.name).toBe("checkpoint-eval-chain");
    expect(fixture.entries.length).toBeGreaterThanOrEqual(2);
    expect(fixture.probes.length).toBeGreaterThan(0);
    const serialized = serializeSourceAddressedBranchEntries(fixture.entries);
    expect(serialized.sourceEntryIds).toEqual(fixture.entries.map((entry) => entry.id));
    expect(serialized.text).toContain("[Source entry id: e1]");
  });

  it.skipIf(process.env.PI_BLACKHOLE_LIVE_EVAL !== "1")(
    "runs a live checkpoint observer call against the fixture",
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
      const serialized = serializeSourceAddressedBranchEntries(fixture.entries);
      const result = await runCheckpointObserverAgent({
        model,
        apiKey: apiKey!,
        priorStateText: "No previous checkpoint state exists.",
        chunk: serialized.text,
        allowedSourceEntryIds: serialized.sourceEntryIds,
        maxTurns: 4,
        maxOutputTokens: 8_000,
        thinkingLevel: "off",
      });
      console.log(JSON.stringify(result, null, 2));
      expect(result.state.objective.length).toBeGreaterThan(0);
      expect(result.sourceEntryIds.length).toBeGreaterThan(0);
    },
  );
});
