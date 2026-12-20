import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectCheckpoints } from "../src/om/checkpoint/store.js";
import type { Entry } from "../src/om/ledger/types.js";

const fixtureDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "live-review-checkpointed-compaction-empty-to-512k",
);

function loadFixtureEntries(): Entry[] {
  const lines = readFileSync(join(fixtureDir, "session.jsonl"), "utf8").trim().split("\n");
  return lines.slice(1).map((line) => JSON.parse(line) as Entry);
}

describe("empty-seed to 512k live review fixture", () => {
  it("preserves both compactions and four checkpoints across the 256k and 512k stages", () => {
    const entries = loadFixtureEntries();
    const compactions = entries.filter((entry) => entry.type === "compaction");
    expect(compactions).toHaveLength(2);
    expect(compactions[0]?.summary).toContain("Compaction: #1 in session (first)");
    expect(compactions[1]?.summary).toContain("Compaction: #2 in session (1 prior)");

    const checkpoints = collectCheckpoints(entries);
    expect(checkpoints.map((item) => item.record.sequence)).toEqual([1, 2, 3, 4]);
    expect(checkpoints.map((item) => item.record.cycle)).toEqual([0, 0, 1, 1]);
    expect(checkpoints.map((item) => item.record.source)).toEqual([
      "observer",
      "observer",
      "observer",
      "agent",
    ]);
  });

  it("preserves the final independent review response", () => {
    const response = readFileSync(join(fixtureDir, "review-response.md"), "utf8");
    expect(response).toContain("## Blocking issues");
    expect(response).toContain("## Medium concerns");
    expect(response).toContain("## Test gaps");
    expect(response).toContain("## Verdict");
  });
});
