import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRecall, type RecallServiceContext } from "../src/core/recall-service.js";
import type { Entry } from "../src/om/ledger/types.js";

function sessionFile(entries: Entry[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-recall-regex-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  return { dir, file };
}

function message(id: string, role: "user" | "assistant", content: unknown): Entry {
  return { type: "message", id, message: { role, content } };
}

function context(file: string, branch: Entry[]): RecallServiceContext {
  return {
    sessionFile: file,
    branchEntries: branch,
    lineageEntryIds: new Set(branch.map((entry) => entry.id)),
    maxChars: 48_000,
  };
}

const TRAP = `${"a".repeat(60)}!`;

describe("recall regex budget", () => {
  it("searches a catastrophic pattern as literal text instead of hanging", async () => {
    const branch = [
      message("m0", "user", "first"),
      message("m1", "user", TRAP),
      message("m2", "user", "the code says (a+)+$ here"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query: "(a+)+$" }, context(file, branch));
      expect(out).toContain("searched as literal text");
      expect(out).toContain("the code says (a+)+$ here");
      expect(out).not.toContain(TRAP);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("searches an overlong regex term as literal text and says so on no matches", async () => {
    const branch = [message("m0", "user", "short")];
    const { dir, file } = sessionFile(branch);
    try {
      const query = `x${"y?".repeat(300)}`;
      const out = await runRecall({ query }, context(file, branch));
      expect(out).toContain("No matches");
      expect(out).toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects a catastrophic pattern on an anchored line inside a block", async () => {
    const branch = [message("m0", "user", `first\n${TRAP}\nlast`)];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query: "^(a+)+$" }, context(file, branch));
      expect(out).toContain("No matches");
      expect(out).toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps literal fallback when a scoped search falls back to the lineage", async () => {
    const branch = [
      message("m0", "user", TRAP),
      message("m1", "user", "other"),
      message("m2", "user", TRAP),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query: "#0 (a+)+$" }, context(file, branch));
      expect(out).toContain("No matches");
      expect(out).toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports literal fallback for a file-source search with no matches", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "a.ts", content: TRAP },
        },
      ]),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query: "(a+)+$", source: "file" }, context(file, branch));
      expect(out).toContain("No matches");
      expect(out).toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an ordinary regex pattern matching as regex with no fallback note", async () => {
    const branch = [
      message("m0", "user", "Read the auth module"),
      message("m1", "user", "nothing"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query: "Read.*auth" }, context(file, branch));
      expect(out).toContain("Read the auth module");
      expect(out).not.toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows the literal fallback note on a result page with matches", async () => {
    const query = `x${"y?".repeat(300)}`;
    const branch = [message("m0", "user", `the exact pattern ${query} is here`)];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await runRecall({ query }, context(file, branch));
      expect(out).toContain("1 match");
      expect(out).toContain("searched as literal text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
