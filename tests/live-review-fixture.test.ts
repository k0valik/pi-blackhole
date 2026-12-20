import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectCheckpoints } from "../src/om/checkpoint/store.js";
import type { Entry } from "../src/om/ledger/types.js";

const fixtureDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "live-review-checkpointed-compaction",
);

function loadFixtureEntries(): Entry[] {
  const lines = readFileSync(join(fixtureDir, "session.jsonl"), "utf8").trim().split("\n");
  return lines.slice(1).map((line) => JSON.parse(line) as Entry);
}

describe("live review checkpoint fixture", () => {
  it("preserves two live compactions and four checkpoints across both cycles", () => {
    const entries = loadFixtureEntries();
    const compactions = entries.filter((entry) => entry.type === "compaction");
    expect(compactions).toHaveLength(2);
    expect(compactions[1]?.summary).toContain("Compaction: #2 in session (1 prior)");

    const checkpoints = collectCheckpoints(entries);
    expect(checkpoints.map((item) => item.record.sequence)).toEqual([1, 2, 3, 4]);
    expect(checkpoints.map((item) => item.record.cycle)).toEqual([0, 0, 0, 1]);
    expect(checkpoints.map((item) => item.record.source)).toEqual([
      "observer",
      "observer",
      "agent",
      "agent",
    ]);
  });

  it("keeps the second-cycle agent handoff anchored to its continuation task", () => {
    const checkpoints = collectCheckpoints(loadFixtureEntries());
    const handoff = checkpoints[3]?.record;
    expect(handoff?.state.objective).toContain("feat/checkpointed-compaction");
    expect(handoff?.delta.decisions.length).toBeGreaterThan(0);
    expect(handoff?.delta.decisions.join("\n")).toContain(
      "All three original blockers remain standing",
    );
  });
});
