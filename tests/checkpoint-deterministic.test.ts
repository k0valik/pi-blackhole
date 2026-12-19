import { describe, expect, it } from "vitest";
import { buildDeterministicAppendix } from "../src/om/checkpoint/deterministic.js";

describe("checkpoint deterministic appendix", () => {
  it("keeps VCC file and commit sections plus runtime metadata", () => {
    const vcc = [
      "[Session Goal]",
      "- summarize",
      "[Files And Changes]",
      "- Modified (1):",
      "  src/a.ts",
      "[Commits]",
      "- abc1234 feat: something",
    ].join("\n");
    const text = buildDeterministicAppendix({
      cwd: "/tmp/demo",
      vccSummary: vcc,
      gitSnapshot: "Branch: dev\nHEAD: abc1234",
    });
    expect(text).toContain("[Deterministic State]");
    expect(text).toContain("Working directory: /tmp/demo");
    expect(text).toContain("Git:\nBranch: dev\nHEAD: abc1234");
    expect(text).toContain("[Files And Changes]\n- Modified (1):\n  src/a.ts");
    expect(text).toContain("[Commits]\n- abc1234 feat: something");
  });

  it("bounds oversized deterministic sections", () => {
    const huge = "x".repeat(20_000);
    const vcc = `[Files And Changes]\n${huge}\n[Commits]\n${huge}`;
    const text = buildDeterministicAppendix({
      gitSnapshot: huge,
      vccSummary: vcc,
    });
    expect(text).toContain("[Git truncated]");
    expect(text).toContain("[Files And Changes truncated]");
    expect(text).toContain("[Commits truncated]");
    expect(text.length).toBeLessThan(20_000);
  });
});
