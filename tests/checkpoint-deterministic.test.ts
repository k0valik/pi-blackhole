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

  it("dedupes VCC commits already listed in Git recent commits", () => {
    const vcc = [
      "[Commits]",
      "- abc1234: feat: deterministic section (#42)",
      "- def5678: feat: only in session (#43)",
    ].join("\n");
    const gitSnapshot = [
      "Branch: dev",
      "HEAD: 9999999",
      "Working tree: clean",
      "Recent commits:",
      "abc12345 feat: deterministic section",
      "aaaa111 chore: older",
    ].join("\n");
    const text = buildDeterministicAppendix({
      cwd: "/tmp/demo",
      vccSummary: vcc,
      gitSnapshot,
    });
    expect(text).toContain(
      "Recent commits:\nabc12345 feat: deterministic section (#42)\naaaa111 chore: older",
    );
    expect(text).toContain("[Commits]\n- def5678: feat: only in session (#43)");
    expect(text).not.toContain("- abc1234: feat: deterministic section (#42)");
  });

  it("omits the VCC commits section when all commits are covered by Git", () => {
    const vcc = "[Commits]\n- abc1234: feat: deterministic section (#42)";
    const gitSnapshot =
      "Branch: dev\nHEAD: 9999999\nRecent commits:\nabc1234 feat: deterministic section";
    const text = buildDeterministicAppendix({
      vccSummary: vcc,
      gitSnapshot,
    });
    expect(text).toContain("Recent commits:\nabc1234 feat: deterministic section (#42)");
    expect(text).not.toContain("[Commits]");
  });

  it("dedupes hashless VCC commit lines by subject", () => {
    const vcc = ["[Commits]", "- feat: deterministic section (#77)", "- feat: unrelated"].join(
      "\n",
    );
    const gitSnapshot = "Branch: dev\nRecent commits:\nabc1234 feat: deterministic section";
    const text = buildDeterministicAppendix({
      vccSummary: vcc,
      gitSnapshot,
    });
    expect(text).toContain("Recent commits:\nabc1234 feat: deterministic section (#77)");
    expect(text).toContain("[Commits]\n- feat: unrelated");
    expect(text).not.toContain("- feat: deterministic section (#77)");
  });

  it("does not duplicate an anchor already present on the Git commit line", () => {
    const vcc = "[Commits]\n- abc1234: feat: deterministic section (#42)";
    const gitSnapshot = "Branch: dev\nRecent commits:\nabc1234 feat: deterministic section (#42)";
    const text = buildDeterministicAppendix({ vccSummary: vcc, gitSnapshot });
    expect(text).toContain("abc1234 feat: deterministic section (#42)");
    expect(text).not.toContain("(#42) (#42)");
    expect(text).not.toContain("[Commits]");
  });
});
