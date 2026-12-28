/**
 * Deterministic file activity index for checkpoint summaries.
 *
 * Files are collected from tool calls on the active branch (native tools,
 * Bash mutations, arbitrary MCP/custom path-bearing tools, and nested calls),
 * then reduced to a bounded, ranked list with explicit protection for:
 *  - pinned files referenced by the latest canonical checkpoint state
 *  - early read-only reference documents (e.g. a session-planning doc)
 *  - hot changed/read files ranked by damped activity + recency + git status
 *
 * Append-mode summaries exclude files already rendered in active prior
 * segments and surface additional ranked files instead. Replace-mode summaries
 * always recompute a fresh ranking from the whole branch.
 */
import path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { Entry } from "../ledger/types.js";
import {
  collectFilesTouched,
  type FileTouchCounts,
  type FileTouchOperation,
  type FilesTouchedEntry,
} from "../../extract/file-touch.js";
import { displayPath, toLookupPath } from "../../extract/files.js";

export const DEFAULT_CHECKPOINT_FILE_LIMIT = 20;
export const DEFAULT_PINNED_FILE_LIMIT = 4;
export const DEFAULT_ANCHOR_FILE_LIMIT = 2;

export interface DeterministicFileActivity extends FilesTouchedEntry {
  /** Display form: cwd-relative inside the workspace, absolute outside it. */
  displayPath: string;
  /** Current git working-tree tag, if the file is dirty. */
  dirtyTag?: string;
  pinned: boolean;
  anchor: boolean;
  previouslyVisible: boolean;
  score: number;
}

export interface DeterministicFileIndex {
  cwd?: string;
  files: DeterministicFileActivity[];
  maxSeenOrder: number;
}

export interface BuildDeterministicFileIndexInput {
  entries: Entry[];
  cwd?: string;
  gitTags?: ReadonlyMap<string, string>;
  /** Session-global `#N` index per session entry id. */
  indexByEntryId?: ReadonlyMap<string, number>;
}

export interface SelectDeterministicFileOptions {
  maxFiles?: number;
  maxPinned?: number;
  maxAnchors?: number;
  mode?: "replace" | "append";
  pinnedText?: string;
  previousVisiblePaths?: readonly string[];
  cwd?: string;
}

export interface DeterministicFileSelection {
  mode: "replace" | "append";
  cwd?: string;
  selected: DeterministicFileActivity[];
  pinned: DeterministicFileActivity[];
  hot: DeterministicFileActivity[];
  anchors: DeterministicFileActivity[];
  totalTouched: number;
  previouslyVisibleCount: number;
  unseenTotal: number;
  omittedCount: number;
  selectedPaths: string[];
}

export interface RenderDeterministicFilesInput extends BuildDeterministicFileIndexInput {
  index?: DeterministicFileIndex;
  maxFiles?: number;
  maxPinned?: number;
  maxAnchors?: number;
  mode?: "replace" | "append";
  pinnedText?: string;
  previousVisiblePaths?: readonly string[];
}

export interface RenderDeterministicFilesResult {
  index: DeterministicFileIndex;
  selection: DeterministicFileSelection;
  section: string;
}

function emptyCounts(): FileTouchCounts {
  return { read: 0, write: 0, edit: 0, move: 0, delete: 0 };
}

function normalizeKey(value: string): string {
  return value.replace(/\\/g, "/");
}

function canonicalPath(value: string, cwd?: string): string {
  const normalized = toLookupPath(value, cwd);
  const absolute =
    normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)
      ? normalized
      : cwd
        ? path.resolve(cwd, normalized)
        : normalized;
  return normalizeKey(absolute);
}

function entriesToMessages(
  entries: Entry[],
  indexByEntryId?: ReadonlyMap<string, number>,
): { messages: Message[]; sourceIndices: Array<number | undefined> } {
  const messages: Message[] = [];
  const sourceIndices: Array<number | undefined> = [];
  for (const entry of entries) {
    if (entry?.type !== "message" || !entry.message) continue;
    messages.push(entry.message as Message);
    sourceIndices.push(indexByEntryId?.get(entry.id));
  }
  return { messages, sourceIndices };
}

function gitTagMap(
  gitTags: ReadonlyMap<string, string> | undefined,
  cwd?: string,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [filePath, tag] of gitTags ?? []) {
    out.set(canonicalPath(filePath, cwd), tag);
  }
  return out;
}

export function collectCheckpointFileIndex(
  input: BuildDeterministicFileIndexInput,
): DeterministicFileIndex {
  const cwd = input.cwd;
  const { messages, sourceIndices } = entriesToMessages(input.entries, input.indexByEntryId);
  const touched = collectFilesTouched(messages, cwd, sourceIndices);
  const tags = gitTagMap(input.gitTags, cwd);
  const byPath = new Map<string, DeterministicFileActivity>();
  let maxSeenOrder = 0;

  for (const entry of touched) {
    if (entry.lastOperation === "delete") continue;
    const canonical = canonicalPath(entry.path, cwd);
    const display = normalizeKey(displayPath(canonical, cwd));
    const dirtyTag = tags.get(canonical);
    if (dirtyTag === "deleted") continue;
    maxSeenOrder = Math.max(maxSeenOrder, entry.lastSeen);
    byPath.set(canonical, {
      ...entry,
      path: canonical,
      displayPath: display,
      ...(dirtyTag ? { dirtyTag } : {}),
      pinned: false,
      anchor: false,
      previouslyVisible: false,
      score: 0,
    });
  }

  // Current git-dirty files can be relevant even if the current branch view
  // did not include a tool call for them (pre-existing edits, external tools).
  for (const [canonical, dirtyTag] of tags) {
    if (dirtyTag === "deleted" || byPath.has(canonical)) continue;
    const display = normalizeKey(displayPath(canonical, cwd));
    byPath.set(canonical, {
      path: canonical,
      displayPath: display,
      operations: new Set<FileTouchOperation>(),
      counts: emptyCounts(),
      lastOperation: "write",
      firstTimestamp: 0,
      lastTimestamp: 0,
      firstSeen: Number.POSITIVE_INFINITY,
      lastSeen: -1,
      sourceIndices: [],
      dirtyTag,
      pinned: false,
      anchor: false,
      previouslyVisible: false,
      score: 0,
    });
  }

  const files = [...byPath.values()].sort((a, b) => {
    if (a.displayPath < b.displayPath) return -1;
    if (a.displayPath > b.displayPath) return 1;
    return 0;
  });
  return { ...(cwd ? { cwd } : {}), files, maxSeenOrder };
}

function isDocLikePath(displayPathValue: string): boolean {
  return (
    /\.(?:md|mdx|markdown|txt|rst|adoc)$/i.test(displayPathValue) ||
    /(?:^|\/)(?:docs?|work_docs|notes?|plans?|specs?)(?:\/|$)/i.test(displayPathValue) ||
    /(?:^|\/)(?:readme|plan|design|spec|architecture|notes?|todo|guide)(?:[._/-]|$)/i.test(
      displayPathValue,
    )
  );
}

function hasPathBoundary(text: string, index: number, length: number): boolean {
  const isPathChar = (char: string | undefined): boolean =>
    char !== undefined && /[A-Za-z0-9_./-]/.test(char);
  const before = index === 0 ? undefined : text[index - 1];
  const after = text[index + length];
  return !isPathChar(before) && !isPathChar(after);
}

function textMentionsPath(text: string, file: DeterministicFileActivity): boolean {
  if (!text) return false;
  const candidates = new Set<string>([file.displayPath, file.path]);
  for (const candidate of candidates) {
    if (!candidate) continue;
    let from = 0;
    while (from <= text.length) {
      const index = text.indexOf(candidate, from);
      if (index < 0) break;
      if (hasPathBoundary(text, index, candidate.length)) return true;
      from = index + 1;
    }
  }
  return false;
}

function editCountOf(file: DeterministicFileActivity): number {
  return file.counts.edit + file.counts.write + file.counts.move;
}

function scoreFile(file: DeterministicFileActivity, maxSeenOrder: number): number {
  const editCount = editCountOf(file);
  const readCount = file.counts.read;
  const activity =
    4 * Math.log2(1 + Math.min(editCount, 64)) + 1.5 * Math.log2(1 + Math.min(readCount, 64));
  const recency =
    maxSeenOrder > 0 && file.lastSeen >= 0
      ? Math.max(0, Math.min(1, file.lastSeen / maxSeenOrder))
      : 0;
  const dirtyBonus = file.dirtyTag && file.dirtyTag !== "deleted" ? 8 : 0;
  const pinnedBonus = file.pinned ? 100 : 0;
  const previousBonus = file.previouslyVisible ? 0.25 : 0;
  return activity + 2 * recency + dirtyBonus + pinnedBonus + previousBonus;
}

function byScore(a: DeterministicFileActivity, b: DeterministicFileActivity): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
  if (a.displayPath < b.displayPath) return -1;
  if (a.displayPath > b.displayPath) return 1;
  return 0;
}

function byFirstSeen(a: DeterministicFileActivity, b: DeterministicFileActivity): number {
  if (a.firstSeen !== b.firstSeen) return a.firstSeen - b.firstSeen;
  if (a.displayPath < b.displayPath) return -1;
  if (a.displayPath > b.displayPath) return 1;
  return 0;
}

export function selectDeterministicFiles(
  index: DeterministicFileIndex,
  options: SelectDeterministicFileOptions = {},
): DeterministicFileSelection {
  const mode = options.mode ?? "replace";
  const cwd = options.cwd ?? index.cwd;
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_CHECKPOINT_FILE_LIMIT));
  const maxPinned = Math.max(0, Math.floor(options.maxPinned ?? DEFAULT_PINNED_FILE_LIMIT));
  const maxAnchors = Math.max(0, Math.floor(options.maxAnchors ?? DEFAULT_ANCHOR_FILE_LIMIT));
  const visiblePaths = new Set(
    (options.previousVisiblePaths ?? [])
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => canonicalPath(value, cwd)),
  );
  const visibleDisplayPaths = new Set(
    (options.previousVisiblePaths ?? [])
      .map((value) => value.trim().replace(/\\/g, "/"))
      .filter(Boolean),
  );
  const pinnedText = options.pinnedText ?? "";
  const active = index.files.filter(
    (file) => file.lastOperation !== "delete" && file.dirtyTag !== "deleted",
  );
  const totalTouched = active.length;
  const prepared = active.map((file) => {
    const previouslyVisible =
      visiblePaths.has(file.path) || visibleDisplayPaths.has(file.displayPath);
    const pinned = pinnedText.length > 0 && textMentionsPath(pinnedText, file);
    const anchor = !pinned && editCountOf(file) === 0 && isDocLikePath(file.displayPath);
    const activity = {
      ...file,
      previouslyVisible,
      pinned,
      anchor,
      score: 0,
    };
    activity.score = scoreFile(activity, index.maxSeenOrder);
    return activity;
  });
  const previouslyVisibleCount = prepared.filter((file) => file.previouslyVisible).length;
  const pool = mode === "append" ? prepared.filter((file) => !file.previouslyVisible) : prepared;
  const unseenTotal = mode === "append" ? pool.length : totalTouched;

  const selectedPinned: DeterministicFileActivity[] = [];
  const selectedAnchors: DeterministicFileActivity[] = [];
  const selectedHot: DeterministicFileActivity[] = [];
  const selectedPaths = new Set<string>();
  let selectedCount = 0;
  const add = (file: DeterministicFileActivity, group: DeterministicFileActivity[]): boolean => {
    if (selectedCount >= maxFiles || selectedPaths.has(file.path)) return false;
    group.push(file);
    selectedCount += 1;
    selectedPaths.add(file.path);
    return true;
  };

  const pinned = pool
    .filter((file) => file.pinned)
    .sort(byScore)
    .slice(0, Math.min(maxPinned, maxFiles));
  for (const file of pinned) add(file, selectedPinned);

  const anchors = pool
    .filter((file) => file.anchor && !selectedPaths.has(file.path))
    .sort(byFirstSeen)
    .slice(0, Math.max(0, Math.min(maxAnchors, maxFiles - selectedCount)));
  // Reserve anchor slots before filling with hot files so early reference
  // documents cannot be fully evicted by many hot source files.
  for (const file of anchors) add(file, selectedAnchors);

  const hot = pool
    .filter((file) => !selectedPaths.has(file.path))
    .sort(byScore)
    .slice(0, Math.max(0, maxFiles - selectedCount));
  for (const file of hot) add(file, selectedHot);

  // Keep current hot files at the top of the rendered list; pinned entries
  // lead when explicitly referenced, while protected anchors trail so they
  // cannot push hot working-set files down. Internal slot selection above
  // still reserves their capacity first.
  // Pinned is a capped selection tier, not merely a property of any text
  // mentioned in canonical state. Files that overflow maxPinned can still be
  // selected as hot activity, but must not render another `[pinned]` tag.
  const selectedPinnedPaths = new Set(selectedPinned.map((file) => file.path));
  const normalizedHot = selectedHot.map((file) => ({
    ...file,
    pinned: selectedPinnedPaths.has(file.path),
    anchor: false,
  }));
  const selected = [...selectedPinned, ...normalizedHot, ...selectedAnchors];
  const omittedCount = Math.max(0, unseenTotal - selected.length);
  return {
    mode,
    ...(cwd ? { cwd } : {}),
    selected,
    pinned: selectedPinned,
    hot: normalizedHot,
    anchors: selectedAnchors,
    totalTouched,
    previouslyVisibleCount,
    unseenTotal,
    omittedCount,
    selectedPaths: selected.map((file) => file.displayPath),
  };
}

export function formatDeterministicFilesSection(
  selection: DeterministicFileSelection,
  options: { cwd?: string } = {},
): string {
  if (selection.totalTouched === 0) return "";
  if (selection.mode === "append" && selection.selected.length === 0) {
    return `[Files — all ${selection.totalTouched} touched files are already listed in prior segments]`;
  }
  if (selection.selected.length === 0) return "";
  const relativeTo = options.cwd ?? selection.cwd;
  const relative = relativeTo ? `; relative to ${relativeTo}` : `; relative to cwd`;
  const header =
    selection.mode === "append" && selection.previouslyVisibleCount > 0
      ? `[Files — ${selection.selected.length} of ${selection.unseenTotal} unseen touched; ${selection.previouslyVisibleCount} already shown in prior segments${relative}; * = git-dirty]`
      : `[Files — ${selection.selected.length} of ${selection.totalTouched} touched${relative}; * = git-dirty]`;
  const lines = [header];
  for (const file of selection.selected) {
    const dirty = file.dirtyTag && file.dirtyTag !== "deleted" ? "* " : "";
    const tags = [
      ...(file.pinned ? ["pinned"] : []),
      ...(file.anchor && !file.pinned ? ["anchor"] : []),
    ];
    const tagSuffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const anchors = [...new Set(file.sourceIndices)]
      .sort((a, b) => a - b)
      .slice(-4)
      .map((index) => `#${index}`);
    const anchorSuffix = anchors.length > 0 ? ` ${anchors.join(" / ")}` : "";
    lines.push(`- ${dirty}${file.displayPath}${tagSuffix}${anchorSuffix}`);
  }
  if (selection.omittedCount > 0) {
    lines.push(
      selection.mode === "append"
        ? `(+${selection.omittedCount} unseen more; use git status or recall)`
        : `(+${selection.omittedCount} more touched; use git status or recall)`,
    );
  }
  return lines.join("\n");
}

export function renderDeterministicFiles(
  input: RenderDeterministicFilesInput,
): RenderDeterministicFilesResult {
  const index =
    input.index ??
    collectCheckpointFileIndex({
      entries: input.entries ?? [],
      cwd: input.cwd,
      gitTags: input.gitTags,
      indexByEntryId: input.indexByEntryId,
    });
  const selection = selectDeterministicFiles(index, {
    maxFiles: input.maxFiles,
    maxPinned: input.maxPinned,
    maxAnchors: input.maxAnchors,
    mode: input.mode,
    pinnedText: input.pinnedText,
    previousVisiblePaths: input.previousVisiblePaths,
    cwd: input.cwd,
  });
  return {
    index,
    selection,
    section: formatDeterministicFilesSection(selection, { cwd: input.cwd }),
  };
}

function addParsedPath(out: string[], seen: Set<string>, raw: string): void {
  const value = raw.trim().replace(/^["'`]|["'`]$/g, "");
  if (!value || seen.has(value)) return;
  seen.add(value);
  out.push(value);
}

function parseFilesSection(summary: string): string[] {
  const lines = summary.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  let inFiles = false;
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.startsWith("[Files —")) {
      inFiles = true;
      continue;
    }
    if (!inFiles) continue;
    if (line.startsWith("[") || line.startsWith("(+")) break;
    if (!line.trim()) continue;
    let body = line.trim();
    if (!body.startsWith("- ")) continue;
    body = body.slice(2).trim();
    if (body.startsWith("* ")) body = body.slice(2).trim();
    body = body.replace(/\s+#\d+(?:\s*\/\s*#\d+)*$/, "").trim();
    body = body.replace(/\s+\[(?:pinned|anchor)(?:,\s*(?:pinned|anchor))*\]$/, "").trim();
    addParsedPath(out, seen, body);
  }
  return out;
}

function parseLegacyVccSections(summary: string): string[] {
  const lines = summary.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  type Mode = "none" | "files" | "modified" | "created" | "xml-read" | "xml-modified";
  let mode: Mode = "none";
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line === "[Files And Changes]") {
      mode = "files";
      continue;
    }
    if (line.startsWith("[") && mode !== "none") {
      mode = "none";
      continue;
    }
    if (line.startsWith("<read-files>")) {
      mode = "xml-read";
      continue;
    }
    if (line.startsWith("<modified-files>")) {
      mode = "xml-modified";
      continue;
    }
    if (line.startsWith("</read-files>") || line.startsWith("</modified-files>")) {
      mode = "none";
      continue;
    }
    if (mode === "xml-read" || mode === "xml-modified") {
      if (line.trim()) addParsedPath(out, seen, line);
      continue;
    }
    if (mode === "files" || mode === "modified" || mode === "created") {
      if (!line.trim()) {
        mode = "none";
        continue;
      }
      if (/^(?:`)?\[(?:Commits|Session Goal|Outstanding Context)/.test(line.trim())) {
        mode = "none";
        continue;
      }
      if (/^-?\s*Modified\s*\(\d+\):\s*$/.test(line.trim())) {
        mode = "modified";
        continue;
      }
      if (/^-?\s*Created\s*\(\d+\):\s*$/.test(line.trim())) {
        mode = "created";
        continue;
      }
      const readMatch = line.match(/^(?:-\s*)?Read:\s*(.+)$/);
      if (readMatch) {
        for (const part of readMatch[1]!.split(",")) addParsedPath(out, seen, part);
        continue;
      }
      const indented = line.match(/^\s{2,}(.+?),\s*$/);
      if (indented) {
        addParsedPath(out, seen, indented[1]!);
      }
    }
  }
  return out;
}

/**
 * Extract paths already shown in a prior rendered summary. Supports both the
 * new `[Files — ...]` section and legacy VCC `[Files And Changes]` /
 * `<read-files>` / `<modified-files>` forms.
 */
export function parseSummaryFilePaths(summary: string): string[] {
  const out = [...parseFilesSection(summary)];
  const seen = new Set(out);
  for (const item of parseLegacyVccSections(summary)) addParsedPath(out, seen, item);
  return out;
}
