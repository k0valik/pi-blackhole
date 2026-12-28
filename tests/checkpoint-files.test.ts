import { describe, expect, it } from "vitest";
import { buildGlobalIndexById } from "../src/core/global-indices.js";
import type { Entry } from "../src/om/ledger/types.js";
import {
  collectCheckpointFileIndex,
  formatDeterministicFilesSection,
  parseSummaryFilePaths,
  selectDeterministicFiles,
} from "../src/om/checkpoint/files.js";

let idCounter = 0;
let timestampCounter = 0;

function messageEntry(message: Record<string, unknown>): Entry {
  const id = `m${++idCounter}`;
  return {
    type: "message",
    id,
    timestamp: new Date(1_700_000_000_000 + timestampCounter * 1000).toISOString(),
    message: { ...message, timestamp: ++timestampCounter },
  };
}

function touchEntries(
  toolName: string,
  path: string,
  args: Record<string, unknown> = {},
  resultText = "ok",
): Entry[] {
  const callId = `call-${++idCounter}`;
  return [
    messageEntry({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: callId,
          name: toolName,
          arguments: { path, ...args },
        },
      ],
    }),
    messageEntry({
      role: "toolResult",
      toolCallId: callId,
      toolName,
      content: [{ type: "text", text: resultText }],
      isError: false,
    }),
  ];
}

function readFile(path: string, times = 1): Entry[] {
  const out: Entry[] = [];
  for (let i = 0; i < times; i++) out.push(...touchEntries("read", path, {}, "contents"));
  return out;
}

function editFile(path: string, times = 1): Entry[] {
  const out: Entry[] = [];
  for (let i = 0; i < times; i++) out.push(...touchEntries("edit", path, {}, "ok"));
  return out;
}

describe("checkpoint deterministic file index", () => {
  it("collects canonical paths with relative project display and operation counts", () => {
    const entries = [
      ...readFile("src/a.ts", 2),
      ...editFile("/repo/src/a.ts", 1),
      ...editFile("/tmp/outside.ts", 1),
    ];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const local = index.files.find((file) => file.displayPath === "src/a.ts");
    expect(local).toBeDefined();
    expect(local!.path).toBe("/repo/src/a.ts");
    expect(local!.counts.read).toBe(2);
    expect(local!.counts.edit).toBe(1);
    const outside = index.files.find((file) => file.path === "/tmp/outside.ts");
    expect(outside?.displayPath).toBe("/tmp/outside.ts");
  });

  it("includes current git-dirty files even when they have no transcript touch", () => {
    const index = collectCheckpointFileIndex({
      entries: readFile("src/a.ts"),
      cwd: "/repo",
      gitTags: new Map([["/repo/src/dirty.ts", "staged"]]),
    });
    const dirty = index.files.find((file) => file.displayPath === "src/dirty.ts");
    expect(dirty?.dirtyTag).toBe("staged");
  });

  it("ranks frequently changed and read files at the top while LRU-evicting stale low-activity files", () => {
    const entries: Entry[] = [];
    entries.push(...readFile("src/hot.ts", 4));
    entries.push(...editFile("src/hot.ts", 8));
    entries.push(...readFile("src/stale-old.ts", 1));
    for (let i = 0; i < 28; i++) {
      entries.push(...editFile(`src/file-${String(i).padStart(2, "0")}.ts`, 1));
      entries.push(...readFile(`src/file-${String(i).padStart(2, "0")}.ts`, 1));
    }
    entries.push(...editFile("src/recent.ts", 1));
    entries.push(...readFile("src/recent.ts", 1));

    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, { maxFiles: 20 });
    expect(selection.hot[0]?.displayPath).toBe("src/hot.ts");
    expect(selection.selected.some((file) => file.displayPath === "src/recent.ts")).toBe(true);
    expect(selection.selected.some((file) => file.displayPath === "src/stale-old.ts")).toBe(false);
    expect(selection.selected).toHaveLength(20);
    const section = formatDeterministicFilesSection(selection);
    expect(section).toContain("[Files — 20 of ");
    expect(section).toMatch(/\(\+\d+ (?:more touched|unseen)/);
  });

  it("preserves an early plan document as a reference anchor under the file cap", () => {
    const entries: Entry[] = [...readFile("docs/plan.md", 1)];
    for (let i = 0; i < 30; i++) {
      entries.push(...editFile(`src/hot-${String(i).padStart(2, "0")}.ts`, 3));
      entries.push(...readFile(`src/hot-${String(i).padStart(2, "0")}.ts`, 2));
    }
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, { maxFiles: 20 });
    expect(selection.anchors.map((file) => file.displayPath)).toEqual(["docs/plan.md"]);
    expect(selection.selected.some((file) => file.displayPath === "docs/plan.md")).toBe(true);
    const section = formatDeterministicFilesSection(selection);
    expect(section).toContain("docs/plan.md [anchor]");
  });

  it("pins a low-activity file explicitly referenced by the canonical checkpoint state", () => {
    const entries = [
      ...readFile("notes/important.custom", 1),
      ...editFile("src/main.ts", 6),
      ...readFile("src/main.ts", 4),
    ];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, {
      maxFiles: 1,
      pinnedText: "Continue by reading notes/important.custom before editing.",
    });
    expect(selection.pinned.map((file) => file.displayPath)).toEqual(["notes/important.custom"]);
    expect(selection.selected.map((file) => file.displayPath)).toEqual(["notes/important.custom"]);
    expect(formatDeterministicFilesSection(selection)).toContain("notes/important.custom [pinned]");
  });

  it("caps rendered pinned tags even when more than maxPinned files are referenced", () => {
    const entries = [
      ...readFile("src/a.ts", 1),
      ...readFile("src/b.ts", 1),
      ...readFile("src/c.ts", 1),
    ];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, {
      maxFiles: 10,
      maxPinned: 2,
      pinnedText: "Continue with src/a.ts, src/b.ts, and src/c.ts.",
    });
    expect(selection.pinned).toHaveLength(2);
    expect(selection.selected.filter((file) => file.pinned)).toHaveLength(2);
    const section = formatDeterministicFilesSection(selection);
    expect(section.match(/\[pinned\]/g)).toHaveLength(2);
  });

  it("surfaces unseen files in append mode and never repeats paths already visible in prior segments", () => {
    const entries: Entry[] = [];
    for (let i = 0; i < 12; i++) {
      entries.push(...editFile(`src/f-${String(i).padStart(2, "0")}.ts`, 12 - i));
    }
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const first = selectDeterministicFiles(index, { maxFiles: 5, mode: "replace" });
    const visible = parseSummaryFilePaths(formatDeterministicFilesSection(first));
    expect(visible).toHaveLength(5);

    const second = selectDeterministicFiles(index, {
      maxFiles: 5,
      mode: "append",
      previousVisiblePaths: visible,
    });
    expect(second.selected).toHaveLength(5);
    for (const path of visible) {
      expect(second.selected.some((file) => file.displayPath === path)).toBe(false);
    }
    expect(second.previouslyVisibleCount).toBe(5);
    expect(second.unseenTotal).toBe(7);
    expect(formatDeterministicFilesSection(second)).toContain("already shown");
  });

  it("renders an explicit no-new-files line in append mode when every file was already visible", () => {
    const entries = [...readFile("src/only.ts", 1)];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, {
      maxFiles: 20,
      mode: "append",
      previousVisiblePaths: ["src/only.ts"],
    });
    expect(selection.selected).toHaveLength(0);
    const section = formatDeterministicFilesSection(selection);
    expect(section).toContain("[Files — all 1 touched files are already listed");
  });

  it("does a fresh ranking in replace mode even when prior files were visible", () => {
    const entries = [...readFile("src/old-visible.ts", 1), ...editFile("src/new-hot.ts", 5)];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    const selection = selectDeterministicFiles(index, {
      maxFiles: 1,
      mode: "replace",
      previousVisiblePaths: ["src/old-visible.ts"],
    });
    expect(selection.selected.map((file) => file.displayPath)).toEqual(["src/new-hot.ts"]);
  });

  it("drops files whose last operation was delete and recreates when written again", () => {
    const entries = [
      ...readFile("src/deleted.ts"),
      ...touchEntries("bash", "", { command: "rm src/deleted.ts" }, ""),
    ];
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo" });
    expect(index.files.some((file) => file.displayPath === "src/deleted.ts")).toBe(false);
  });

  it("marks git-dirty files in the rendered section and trims local path prefixes", () => {
    const entries = [...editFile("src/a.ts", 2), ...editFile("/tmp/out.ts", 2)];
    const index = collectCheckpointFileIndex({
      entries,
      cwd: "/repo",
      gitTags: new Map([["/repo/src/a.ts", "unstaged"]]),
    });
    const selection = selectDeterministicFiles(index, { maxFiles: 20 });
    const section = formatDeterministicFilesSection(selection);
    expect(section).toContain("relative to /repo");
    expect(section).toContain("- * src/a.ts");
    expect(section).toContain("- /tmp/out.ts");
    expect(section).not.toContain("/repo/src/a.ts");
  });

  it("renders the latest four source anchors for each touched file", () => {
    const entries = [...editFile("src/a.ts", 5)];
    const indexByEntryId = buildGlobalIndexById(entries);
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo", indexByEntryId });
    const selection = selectDeterministicFiles(index, { maxFiles: 20 });
    const section = formatDeterministicFilesSection(selection);
    expect(section).toContain("- src/a.ts #2 / #4 / #6 / #8");
  });

  it("parses new rendered file sections and legacy VCC Files And Changes sections", () => {
    const entries = [...readFile("src/a.ts"), ...editFile("src/b.ts")];
    const indexByEntryId = buildGlobalIndexById(entries);
    const index = collectCheckpointFileIndex({ entries, cwd: "/repo", indexByEntryId });
    const selection = selectDeterministicFiles(index, { maxFiles: 20 });
    const rendered = formatDeterministicFilesSection(selection);
    expect(rendered).toContain("- src/a.ts #0");
    expect(rendered).toContain("- src/b.ts #2");
    expect(new Set(parseSummaryFilePaths(rendered))).toEqual(new Set(["src/a.ts", "src/b.ts"]));

    const legacy = [
      "[Files And Changes]",
      "- Modified (1):",
      "  src/legacy.ts,",
      "Read: docs/plan.md, src/also-read.ts",
      "",
      "[Commits]",
      "- abc1234 feat: something",
    ].join("\n");
    expect(parseSummaryFilePaths(legacy)).toEqual([
      "src/legacy.ts",
      "docs/plan.md",
      "src/also-read.ts",
    ]);
  });
});
