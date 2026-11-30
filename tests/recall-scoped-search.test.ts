import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRecall, type RecallServiceContext } from "../src/core/recall-service.js";
import type { Entry } from "../src/om/ledger/types.js";

const observation = {
  id: "a1b2c3d4e5f6",
  timestamp: "2026-01-01 12:00",
  relevance: "high" as const,
  content: "sticky memory observation",
  sourceEntryIds: ["m0"],
  tokenCount: 4,
};

function sessionFile(entries: Entry[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-recall-service-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  return { dir, file };
}

function message(id: string, role: "user" | "assistant", content: unknown): Entry {
  return { type: "message", id, message: { role, content } };
}

function context(file: string, branchEntries: Entry[], lineageIds: string[]): RecallServiceContext {
  return {
    sessionFile: file,
    branchEntries,
    lineageEntryIds: new Set(lineageIds),
    maxChars: 48_000,
  };
}

async function recall(
  request: Parameters<typeof runRecall>[0],
  ctx: RecallServiceContext,
): Promise<string> {
  return await runRecall(request, ctx);
}

describe("recall service search", () => {
  it("searches the active lineage globally when no refs are supplied", async () => {
    const branch = [
      message("m0", "user", "apple red"),
      message("m1", "assistant", "banana yellow"),
      message("m2", "user", "apple green"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ query: "apple" }, context(file, branch, ["m0", "m1", "m2"]));
      expect(out).toContain("2 matches");
      expect(out).toContain("#0 [user] apple red");
      expect(out).not.toContain("banana yellow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns recent active-lineage entries for an empty call", async () => {
    const branch = [message("m0", "user", "first"), message("m1", "assistant", "second")];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({}, context(file, branch, ["m0", "m1"]));
      expect(out).toContain("Session history (2 entries)");
      expect(out).toContain("#0 [user] first");
      expect(out).toContain("#1 [assistant] second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens refs-only entries sorted ascending and deduped", async () => {
    const branch = [
      message("m0", "user", "zero"),
      message("m1", "assistant", "one"),
      message("m2", "user", "two"),
      message("m3", "assistant", "three"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#3", "#1", "#2-4"] },
        context(file, branch, ["m0", "m1", "m2", "m3"]),
      );
      expect(out).toContain("Refs (3 items):");
      expect(out.indexOf("#1 [assistant] one")).toBeLessThan(out.indexOf("#2 [user] two"));
      expect(out.indexOf("#2 [user] two")).toBeLessThan(out.indexOf("#3 [assistant] three"));
      expect(out).not.toContain("#0 [user] zero");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("searches only within refs when the scope has a hit", async () => {
    const branch = [
      message("m0", "user", "apple red"),
      message("m1", "assistant", "apple green"),
      message("m2", "user", "banana apple"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0"], query: "apple" },
        context(file, branch, ["m0", "m1", "m2"]),
      );
      expect(out).toContain("Scope: #0 (1 entries)");
      expect(out).toContain("1 matches within refs");
      expect(out).toContain("#0 [user] apple red");
      expect(out).not.toContain("banana apple");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to a global search when the scope has zero hits", async () => {
    const branch = [
      message("m0", "user", "apple red"),
      message("m1", "assistant", "apple green"),
      message("m2", "user", "banana"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#2"], query: "apple" },
        context(file, branch, ["m0", "m1", "m2"]),
      );
      expect(out).toContain("Scope: #2 (1 entries)");
      expect(out).toContain("No matches within the referenced scope; showing global results.");
      expect(out).toContain("apple red");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("paginates scoped hits and rejects a page beyond the scoped range", async () => {
    const branch = Array.from({ length: 12 }, (_, i) => message(`m${i}`, "user", `needle ${i}`));
    const { dir, file } = sessionFile(branch);
    try {
      const ctx = context(
        file,
        branch,
        branch.map((entry) => entry.id),
      );
      const page2 = await recall({ refs: ["#0-11"], query: "needle", page: 2 }, ctx);
      expect(page2).toContain("Page 2/3");
      expect(page2).not.toContain("Scope:");
      const page4 = await recall({ refs: ["#0-11"], query: "needle", page: 4 }, ctx);
      expect(page4).toContain("Page 4 exceeds 3 scoped pages; drop refs to search globally.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports invalid refs but still searches the valid scope", async () => {
    const branch = [message("m0", "user", "alpha"), message("m1", "assistant", "beta")];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0", "#999"], query: "alpha" },
        context(file, branch, ["m0", "m1"]),
      );
      expect(out).toContain("Invalid refs ignored: #999 (not on active lineage)");
      expect(out).toContain("#0 [user] alpha");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a teaching error when every ref is invalid", async () => {
    const branch = [message("m0", "user", "alpha")];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ refs: ["#999"] }, context(file, branch, ["m0"]));
      expect(out).toContain("No valid references.");
      expect(out).toContain("#999 (not on active lineage)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a sticky alias from a compaction and shows source anchors", async () => {
    const compaction: Entry = {
      type: "compaction",
      id: "c1",
      details: {
        type: "om.folded",
        version: 1,
        fullFold: false,
        reflections: [],
        observations: [observation],
      },
    };
    const branch = [
      {
        id: "om",
        type: "custom",
        customType: "om.observations.recorded",
        data: { observations: [observation], coversUpToId: "m0" },
      } as Entry,
      message("m0", "user", "source"),
      compaction,
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ refs: ["m1"] }, context(file, branch, ["m0"]));
      expect(out).toContain("[m1] 2026-01-01 12:00 [high] sticky memory observation");
      expect(out).toContain("Sources:");
      expect(out).toContain("source");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists touched files for source:file without a query", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/a.ts", content: "hello\nworld" },
        },
      ]),
      message("m1", "user", "ok"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ source: "file" }, context(file, branch, ["m0", "m1"]));
      expect(out).toContain("1 files touched");
      expect(out).toContain("src/a.ts");
      expect(out).toContain("Search again with an additional query term");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("searches file content when source:file has a query", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/a.ts", content: "draft-max implementation" },
        },
      ]),
      message("m1", "user", "unrelated"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { source: "file", query: "draft-max" },
        context(file, branch, ["m0", "m1"]),
      );
      expect(out).toContain("1 matches");
      expect(out).toContain("draft-max implementation");
      expect(out).not.toContain("files touched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recall service refs details", () => {
  it("shows a large-range teaching note without capping the range", async () => {
    const branch = Array.from({ length: 105 }, (_, i) =>
      message(`m${i}`, "user", `range item ${i}`),
    );
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0-104"] },
        context(
          file,
          branch,
          branch.map((entry) => entry.id),
        ),
      );
      expect(out).toContain("Large source range: 105 entries");
      expect(out).toContain("#0 [user] range item 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pages refs-only entries 10 at a time", async () => {
    const branch = Array.from({ length: 15 }, (_, i) => message(`m${i}`, "user", `item ${i}`));
    const { dir, file } = sessionFile(branch);
    try {
      const ctx = context(
        file,
        branch,
        branch.map((entry) => entry.id),
      );
      const page1 = await recall({ refs: ["#0-14"] }, ctx);
      expect(page1).toContain("Refs (page 1/2, 15 items):");
      expect(page1).toContain("#9 [user] item 9");
      expect(page1).not.toContain("#10 [user] item 10");
      const page2 = await recall({ refs: ["#0-14"], page: 2 }, ctx);
      expect(page2).toContain("Refs (page 2/2, 15 items):");
      expect(page2).toContain("#10 [user] item 10");
      expect(page2).not.toContain("#9 [user] item 9");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders a drill-down instead of the plain entry when both are requested", async () => {
    const branch = [message("m0", "user", "plain body")];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ refs: ["#0", "#0:text"] }, context(file, branch, ["m0"]));
      expect(out).toContain("Entry #0 message text");
      expect(out).not.toContain("#0 [user] plain body");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows the drill-down body together with scoped hits", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/feature.ts", content: "draft-max marker" },
        },
      ]),
      message("m1", "user", "elsewhere"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0:src/feature.ts"], query: "draft-max" },
        context(file, branch, ["m0", "m1"]),
      );
      expect(out).toContain("File: src/feature.ts");
      expect(out).toContain("draft-max marker");
      expect(out).toContain("1 matches within refs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the drill-down body when the scoped query falls back globally", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/feature.ts", content: "draft-max marker" },
        },
      ]),
      message("m1", "user", "apple global"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0:src/feature.ts"], query: "apple" },
        context(file, branch, ["m0", "m1"]),
      );
      expect(out).toContain("No matches within the referenced scope; showing global results.");
      expect(out).toContain("File: src/feature.ts");
      expect(out).toContain("apple global");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks records that are not in the current summary and dropped records", async () => {
    const current = { ...observation, id: "111111111111", sourceEntryIds: ["m0"] };
    const omitted = { ...observation, id: "222222222222", sourceEntryIds: ["m0"] };
    const compaction: Entry = {
      type: "compaction",
      id: "c1",
      details: {
        type: "om.folded",
        version: 1,
        fullFold: false,
        reflections: [],
        observations: [current],
      },
    };
    const branch = [
      {
        id: "om",
        type: "custom",
        customType: "om.observations.recorded",
        data: { observations: [current, omitted], coversUpToId: "m0" },
      } as Entry,
      {
        id: "drop",
        type: "custom",
        customType: "om.observations.dropped",
        data: { observationIds: [omitted.id], coversUpToId: "m0" },
      } as Entry,
      message("m0", "user", "source"),
      compaction,
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ refs: [omitted.id] }, context(file, branch, ["m0"]));
      expect(out).toContain("[222222222222] [dropped] [not in current summary]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a superseded reflection as retired", async () => {
    const oldReflection = {
      id: "333333333333",
      content: "old reflection",
      supportingObservationIds: [observation.id],
      tokenCount: 4,
    };
    const newReflection = {
      id: "444444444444",
      content: "new reflection",
      supportingObservationIds: [observation.id],
      supersedes: [oldReflection.id],
      tokenCount: 4,
    };
    const branch = [
      {
        id: "om",
        type: "custom",
        customType: "om.observations.recorded",
        data: { observations: [observation], coversUpToId: "m0" },
      } as Entry,
      {
        id: "refs",
        type: "custom",
        customType: "om.reflections.recorded",
        data: { reflections: [oldReflection, newReflection], coversUpToId: "m0" },
      } as Entry,
      message("m0", "user", "source"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall({ refs: [oldReflection.id] }, context(file, branch, ["m0"]));
      expect(out).toContain("[333333333333] [retired] old reflection");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the source:file aggregate scope when refs are supplied", async () => {
    const branch = [
      message("m0", "assistant", [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/a.ts", content: "hello" },
        },
      ]),
      message("m1", "user", "ok"),
    ];
    const { dir, file } = sessionFile(branch);
    try {
      const out = await recall(
        { refs: ["#0"], source: "file" },
        context(file, branch, ["m0", "m1"]),
      );
      expect(out).toContain("Scope: #0 (1 entries)");
      expect(out).toContain("1 files touched");
      expect(out).toContain("src/a.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
