/**
 * Shared recall service.
 *
 * Owns ref resolution, scoped search, pagination, response budgeting, and the
 * identical text returned by the `recall` tool and `/blackhole-recall`.
 */
import type { Message } from "@earendil-works/pi-ai";
import { loadAllMessages } from "./load-messages.js";
import {
  searchEntriesDetailed,
  getTouchedFiles,
  type SearchHit,
  type TouchedFile,
} from "./search-entries.js";
import type { RenderedEntry } from "./render-entries.js";
import { formatRecallEntry, formatTouchedFile, plural } from "./format-recall.js";
import {
  capDrillDownText,
  capRecallBlocks,
  expandAllocation,
  DEFAULT_RECALL_RESPONSE_MAX_CHARS,
} from "./recall-budget.js";
import { clip } from "./content.js";
import { expandEntryFileDetailed } from "./drill-down.js";
import {
  parseLeadingRefs,
  parseRefsInput,
  type ParsedRef,
  type RecallSource,
} from "./recall-refs.js";
import { visibleSourceIndices, formatAnchorIndices } from "./source-anchors.js";
import {
  contextIndicesFromEntryIds,
  contextOmittedNote,
  contextOnlyMessage,
  type ContextWindowDetection,
} from "./context-window.js";
import {
  buildAliasMap,
  foldLedger,
  memoryDetailsFromCompaction,
  recallMemorySources,
  type Entry,
  type MemoryDetails,
} from "../om/ledger/index.js";
import { supersededIds } from "../om/ledger/types.js";
import { renderRecallSourceEntries } from "../om/serialize.js";
import {
  clipBody,
  findObservationsForEntryIds,
  findReflectionsForEntryIds,
  formatRelatedObservations,
} from "../om/reverse-recall.js";

const SEARCH_PAGE_SIZE = 5;
const REF_PAGE_SIZE = 10;
const DEFAULT_RECENT = 25;
const LARGE_RUN_THRESHOLD = 100;

// Keep a refs-only page below the host's tool-result display cap (~32k chars).
// A wide range used to return ~34k and the middle of the page was truncated by
// the host, so the agent saw #11/#12 and then page 3. Inline bodies are capped
// here; `#N:text:full` / `#N:path:full` remain the unbounded escape hatch.
const REF_MULTI_ENTRY_BUDGET = 25_000;
const REF_SINGLE_ENTRY_BUDGET = 10_000;

export type { RecallSource };

export interface RecallRequest {
  query?: string;
  refs?: string | string[];
  source?: RecallSource;
  page?: number;
}

export interface RecallServiceContext {
  sessionFile: string;
  branchEntries: Entry[];
  lineageEntryIds: Set<string>;
  maxChars?: number;
  /**
   * Compaction-aware model-context detection. Omitted/unavailable means the
   * guard is disabled and recall behaves exactly as before.
   */
  contextWindow?: ContextWindowDetection;
}

interface EntryAt {
  entry: RenderedEntry;
  message: Message;
}

interface ResolvedRefs {
  scope: Set<number>;
  blocks: string[];
  drilldownBlocks: string[];
  entryIndices: Set<number>;
  drilldownIndices: Set<number>;
  /** Drill-downs that rendered the whole entry (or whole file) body. */
  suppressIndices: Set<number>;
  invalid: string[];
  /** Invalid tokens that are ordinary text, not malformed refs. */
  invalidText: string[];
  /** Range coverage notes for partially off-lineage ranges. */
  rangeNotes: string[];
  /** Entries omitted because they are already live model context. */
  contextOmitted: Set<number>;
  /** An mN alias was requested while this session has no sticky aliases. */
  noAliasesReferenced: boolean;
  /** Valid refs that produced output (memory or non-context entries). */
  visibleCount: number;
  validCount: number;
}

function pageError(page: unknown): string | undefined {
  if (page === undefined) return undefined;
  if (typeof page !== "number" || !Number.isFinite(page) || !Number.isInteger(page) || page < 1) {
    return `page must be a positive integer (1, 2, ...); got ${String(page)}.`;
  }
  return undefined;
}

const searchTextTeaching =
  'Refs accepts only refs; pass search text in query (e.g. query:"#1 please").';

function invalidAll(
  invalid: string[],
  invalidText: string[] = [],
  options: { noAliases?: boolean } = {},
): string {
  const detail = invalid.length > 0 ? ` Invalid refs: ${invalid.join(", ")}.` : "";
  const teaching = invalidText.length > 0 ? ` ${searchTextTeaching}` : "";
  const refForms = options.noAliases
    ? "#123, #123-147, #123:text, #123:path, or a 12-hex memory id"
    : "#123, #123-147, #123:text, #123:path, mN, or a 12-hex memory id";
  return `No valid references.${detail} Use ${refForms}.${teaching}`;
}

function invalidRefsLine(invalid: string[], invalidText: string[] = []): string {
  if (invalid.length === 0) return "";
  const base = `Invalid refs ignored: ${invalid.join(", ")}`;
  return invalidText.length > 0 ? `${base}\n\n${searchTextTeaching}` : base;
}

function clipFullEntry(entry: RenderedEntry, alloc: number): RenderedEntry {
  if (alloc <= 0 || entry.summary.length <= alloc) return entry;
  return {
    ...entry,
    summary: `${clip(entry.summary, alloc)}\n… [entry #${entry.index} truncated — use recall #${entry.index}:text:full for the full body, #${entry.index}:path:full for tool file content]`,
  };
}

function indexMapForAll(sessionFile: string): Map<string, number> {
  const all = loadAllMessages(sessionFile, false);
  const map = new Map<string, number>();
  for (let i = 0; i < all.entryIds.length; i++) {
    const id = all.entryIds[i];
    const index = all.rendered[i]?.index;
    if (id && index !== undefined && !map.has(id)) map.set(id, index);
  }
  return map;
}

function latestDetails(branchEntries: Entry[]): MemoryDetails | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const details = memoryDetailsFromCompaction(branchEntries[i]!);
    if (details) return details;
  }
  return undefined;
}

function retiredReflectionIds(branchEntries: Entry[]): Set<string> {
  const retired = new Set<string>();
  for (const reflection of foldLedger(branchEntries).reflections) {
    for (const id of supersededIds(reflection)) retired.add(id);
  }
  return retired;
}

function formatMemoryBlock(
  memoryId: string,
  branchEntries: Entry[],
  aliasMap: Map<string, string>,
  dropped: Set<string>,
  retired: Set<string>,
  latest: MemoryDetails | undefined,
): string | undefined {
  const result = recallMemorySources(branchEntries, memoryId);
  if (result.status === "not_found") return undefined;
  const alias = aliasMap.get(memoryId) ?? memoryId;
  const inLatest = latest
    ? [...latest.observations, ...latest.reflections].some((record) => record.id === memoryId)
    : true;
  const marks: string[] = [];
  if (dropped.has(memoryId)) marks.push("[dropped]");
  if (retired.has(memoryId)) marks.push("[retired]");
  if (latest && !inLatest) marks.push("[not in current summary]");

  const blocks: string[] = [];
  for (const reflection of result.reflections) {
    blocks.push(
      `[${alias}]${marks.length ? ` ${marks.join(" ")}` : ""} ${clipBody(reflection.reflection.content, reflection.reflection.id)}`,
    );
  }
  for (const observation of result.observations) {
    const observationAlias = aliasMap.get(observation.observation.id) ?? observation.observation.id;
    const observationMarks: string[] = [];
    if (observation.status === "dropped") observationMarks.push("[dropped]");
    if (
      latest &&
      ![...latest.observations, ...latest.reflections].some(
        (record) => record.id === observation.observation.id,
      )
    ) {
      observationMarks.push("[not in current summary]");
    }
    blocks.push(
      `[${observationAlias}]${observationMarks.length ? ` ${observationMarks.join(" ")}` : ""} ${observation.observation.timestamp} [${observation.observation.relevance}] ${clipBody(observation.observation.content, observation.observation.id)}`,
    );
  }

  if (result.sourceEntries.length > 0) {
    blocks.push(`Sources:\n\n${renderRecallSourceEntries(result.sourceEntries)}`);
  }
  return blocks.join("\n\n");
}

async function resolveRefs(
  refs: ParsedRef[],
  invalid: string[],
  invalidText: string[],
  contextIndices: Set<number> | undefined,
  context: RecallServiceContext,
  byIndex: Map<number, EntryAt>,
  aliasById: Map<string, string>,
  branchEntries: Entry[],
  indexByEntryId: Map<string, number>,
  maxChars: number,
): Promise<ResolvedRefs> {
  const scope = new Set<number>();
  const blocks: string[] = [];
  const drilldownBlocks: string[] = [];
  const entryIndices = new Set<number>();
  const drilldownIndices = new Set<number>();
  const suppressIndices = new Set<number>();
  const rangeNotes: string[] = [];
  const contextOmitted = new Set<number>();
  const invalidRefs = [...invalid];
  let noAliasesReferenced = false;
  let validCount = 0;
  let visibleCount = 0;
  const dropped = foldLedger(branchEntries).droppedObservationIds;
  const retired = retiredReflectionIds(branchEntries);
  const latest = latestDetails(branchEntries);

  const aliasToId = new Map<string, string>();
  for (const [id, alias] of aliasById) aliasToId.set(alias, id);
  const activeIndices = new Set(byIndex.keys());

  for (const ref of refs) {
    if (ref.kind === "entry") {
      if (!byIndex.has(ref.index)) {
        invalidRefs.push(`#${ref.index} (not on active lineage)`);
        continue;
      }
      validCount++;
      if (contextIndices?.has(ref.index)) {
        contextOmitted.add(ref.index);
        continue;
      }
      entryIndices.add(ref.index);
      scope.add(ref.index);
      visibleCount++;
      continue;
    }
    if (ref.kind === "range") {
      const width = ref.end - ref.start + 1;
      const found = [...byIndex.keys()].filter((i) => i >= ref.start && i <= ref.end);
      if (found.length === 0) {
        invalidRefs.push(`${ref.raw} (not on active lineage)`);
        continue;
      }
      const visibleFound = contextIndices
        ? found.filter((index) => !contextIndices.has(index))
        : found;
      for (const index of found) {
        if (contextIndices?.has(index)) contextOmitted.add(index);
      }
      for (const index of visibleFound) {
        entryIndices.add(index);
        scope.add(index);
      }
      if (found.length < width) {
        const skipped = width - found.length;
        rangeNotes.push(
          `${ref.raw}: ${found.length} of ${width} entries on the active lineage; ${plural(skipped, "entry", "entries")} skipped (off-lineage).`,
        );
      }
      validCount++;
      if (visibleFound.length > 0) visibleCount++;
      continue;
    }
    if (ref.kind === "drilldown") {
      if (!byIndex.has(ref.index)) {
        invalidRefs.push(`${ref.raw} (not on active lineage)`);
        continue;
      }
      validCount++;
      if (contextIndices?.has(ref.index)) {
        contextOmitted.add(ref.index);
        continue;
      }
      const expanded = expandEntryFileDetailed(
        context.sessionFile,
        ref.index,
        ref.pathPattern,
        ref.full,
        ref.offset,
        ref.limit,
        activeIndices,
      );
      const block = capDrillDownText({
        text: expanded.text,
        paging: expanded.paging,
        index: ref.index,
        pathPattern: ref.pathPattern,
        maxChars,
      });
      blocks.push(block);
      drilldownBlocks.push(block);
      drilldownIndices.add(ref.index);
      // Suppress a matching search hit only when the drill-down actually
      // rendered the whole entry/file. A failed drill-down, a file list, or
      // an offset/limit window does not cover the hit, so it must stay visible.
      if (
        expanded.paging &&
        expanded.paging.startLine === 0 &&
        expanded.paging.shownLines >= expanded.paging.totalLines
      ) {
        suppressIndices.add(ref.index);
      }
      scope.add(ref.index);
      visibleCount++;
      continue;
    }

    const memoryId = ref.kind === "memory-alias" ? aliasToId.get(ref.alias) : ref.id.toLowerCase();
    if (!memoryId) {
      if (ref.kind === "memory-alias" && aliasToId.size === 0) {
        noAliasesReferenced = true;
        invalidRefs.push(`${ref.raw} (no sticky memory aliases exist in this session)`);
      } else {
        invalidRefs.push(`${ref.raw} (unknown alias)`);
      }
      continue;
    }
    const result = recallMemorySources(branchEntries, memoryId);
    if (result.status === "not_found") {
      invalidRefs.push(`${ref.raw} (not found on active lineage)`);
      continue;
    }
    const block = formatMemoryBlock(memoryId, branchEntries, aliasById, dropped, retired, latest);
    if (block) blocks.push(block);
    const sourceIds = result.observations.flatMap((observation) => observation.sourceEntryIds);
    const sourceIndices = visibleSourceIndices(sourceIds, {
      indexByEntryId,
      lineageEntryIds: context.lineageEntryIds,
    });
    for (const index of sourceIndices) scope.add(index);
    validCount++;
    visibleCount++;
  }

  return {
    scope,
    blocks,
    drilldownBlocks,
    entryIndices,
    drilldownIndices,
    suppressIndices,
    invalid: invalidRefs,
    invalidText,
    rangeNotes,
    contextOmitted,
    noAliasesReferenced,
    visibleCount,
    validCount,
  };
}

function runIndices(indices: Iterable<number>): Array<[number, number]> {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const runs: Array<[number, number]> = [];
  for (const index of sorted) {
    const last = runs[runs.length - 1];
    if (last && index === last[1] + 1) last[1] = index;
    else runs.push([index, index]);
  }
  return runs;
}

function largeRangeNote(indices: Iterable<number>): string | undefined {
  const run = runIndices(indices).find(([start, end]) => end - start + 1 > LARGE_RUN_THRESHOLD);
  if (!run) return undefined;
  const count = run[1] - run[0] + 1;
  return `Large source range: ${plural(count, "entry", "entries")}; use refs+query to search within it, or page 10 at a time.`;
}

function scopeHeader(scope: Set<number>, notes: string[] = []): string {
  const header = `Scope: ${formatAnchorIndices([...scope]) || "(no visible entries)"} (${plural(scope.size, "entry", "entries")})`;
  return notes.length > 0 ? `${header}\n${notes.join("\n")}` : header;
}

const RECALL_TOOL_NAME = "recall";

/** Recall output is derived context, not session history worth re-reading. */
function isRecallNoise(message: Message | undefined): boolean {
  if (!message) return false;
  const role = (message as { role?: unknown }).role;
  if (role === "toolResult") {
    const toolName = (message as { toolName?: unknown }).toolName;
    return typeof toolName === "string" && toolName.toLowerCase() === RECALL_TOOL_NAME;
  }
  if (role !== "assistant" || !Array.isArray(message.content)) return false;
  let hasText = false;
  let hasRecallCall = false;
  let hasOtherCall = false;
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    const type = (part as { type?: unknown }).type;
    if (type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) hasText = true;
    } else if (type === "toolCall") {
      const name = (part as { name?: unknown }).name;
      if (typeof name === "string" && name.toLowerCase() === RECALL_TOOL_NAME) hasRecallCall = true;
      else hasOtherCall = true;
    }
  }
  return hasRecallCall && !hasText && !hasOtherCall;
}

function searchPage(
  hits: SearchHit[],
  page: number,
  query: string,
  truncated: boolean,
  totalBeforeCap: number,
  scanned: number,
  terms: string[],
  scope?: Set<number>,
  fallback = false,
  scopeNotes: string[] = [],
): string {
  const totalPages = Math.ceil(hits.length / SEARCH_PAGE_SIZE);
  const capNote = truncated ? ` — showing ${hits.length} of ${totalBeforeCap} matches` : "";
  const scannedNote = plural(scanned, "entry", "entries");
  const termsNote = terms.length > 1 ? `, OR terms: ${terms.join(", ")}` : "";
  const count = `${plural(hits.length, "match", "matches")}${capNote} in ${scannedNote}${termsNote}`;
  const header =
    totalPages > 1
      ? `Page ${page}/${totalPages} (${count}) for "${query}":`
      : `${count} for "${query}":`;
  const prefix = scope && page === 1 ? `${scopeHeader(scope, scopeNotes)}\n\n` : "";
  const fallbackNote =
    fallback && page === 1
      ? "No matches within the referenced scope; showing global results.\n\n"
      : "";
  return `${prefix}${fallbackNote}${header}`;
}

function relatedBlock(branchEntries: Entry[], hits: SearchHit[]): string | undefined {
  const ids = hits.map((hit) => hit.id).filter(Boolean);
  if (ids.length === 0) return undefined;
  try {
    const observations = findObservationsForEntryIds(branchEntries, ids);
    const reflections = findReflectionsForEntryIds(branchEntries, ids);
    if (observations.length === 0 && reflections.length === 0) return undefined;
    return formatRelatedObservations(observations, reflections);
  } catch {
    return undefined;
  }
}

function fitBlocks(
  header: string,
  blocks: string[],
  tail: string[],
  budget: number,
): { text: string; kept: number; omitted: number } {
  if (budget <= 0) {
    return {
      text: [header, ...blocks, ...tail].filter(Boolean).join("\n\n"),
      kept: blocks.length,
      omitted: 0,
    };
  }
  let total = header.length;
  const kept: string[] = [];
  for (const block of blocks) {
    const cost = block.length + (kept.length > 0 ? 2 : 0);
    if (total + cost > budget) break;
    kept.push(block);
    total += cost;
  }
  const keptTail: string[] = [];
  for (const block of tail) {
    const cost = block.length + (kept.length + keptTail.length > 0 ? 2 : 0);
    if (total + cost > budget) break;
    keptTail.push(block);
    total += cost;
  }
  return {
    text: [header, ...kept, ...keptTail].filter(Boolean).join("\n\n"),
    kept: kept.length,
    omitted: blocks.length - kept.length,
  };
}

function touchedPageLayout(
  touched: TouchedFile[],
  budget: number,
  teaching: string,
  pageHeader: (page: number) => string,
): { starts: number[]; kept: number[] } {
  const starts: number[] = [];
  const kept: number[] = [];
  let start = 0;
  while (start < touched.length) {
    const header = pageHeader(starts.length + 1);
    const fitted = fitBlocks(
      header,
      touched.slice(start).map(formatTouchedFile),
      [teaching],
      budget,
    );
    starts.push(start);
    kept.push(fitted.kept);
    if (fitted.kept === 0) break;
    start += fitted.kept;
  }
  return { starts, kept };
}

function formatTouchedAggregate(
  touched: TouchedFile[],
  page: number,
  budget: number,
  prefix: string,
  emptyMessage = "No file operations found in session history.",
): string {
  if (touched.length === 0) {
    return `${prefix}${emptyMessage}`;
  }
  const teaching =
    "Search again with an additional query term to search write/edit content for these files. Only write/edit tool calls are tracked; bash-applied changes are not.";
  const pageHeader = (current: number): string =>
    current === 1
      ? `${prefix}${plural(touched.length, "file", "files")} touched:`
      : `Page ${current} (${plural(touched.length, "file", "files")} touched):`;
  const layout = touchedPageLayout(touched, budget, teaching, pageHeader);
  const totalPages = Math.max(1, layout.starts.length);
  if (page > totalPages) {
    return `Page ${page} is outside the available range 1-${totalPages} (${plural(touched.length, "file", "files")} touched). Use a page between 1 and ${totalPages}.`;
  }
  const start = layout.starts[page - 1] ?? 0;
  const fitted = fitBlocks(
    pageHeader(page),
    touched.slice(start).map(formatTouchedFile),
    [teaching],
    budget,
  );
  const omitted = Math.max(0, touched.length - start - fitted.kept);
  const footer =
    omitted > 0
      ? `--- ${plural(omitted, "more file omitted", "more files omitted")}; use page:${page + 1} to continue at the first omitted file ---`
      : "";
  return [fitted.text, footer].filter(Boolean).join("\n\n");
}

async function globalSearch(
  query: string,
  page: number,
  source: RecallSource,
  byIndex: Map<number, EntryAt>,
  rendered: RenderedEntry[],
  rawMessages: Message[],
  branchEntries: Entry[],
  maxChars: number,
  contextIndices?: Set<number>,
  scope?: Set<number>,
  fallback = false,
  prefixBlocks: string[] = [],
  suppressIndices?: Set<number>,
  scopeNotes: string[] = [],
): Promise<string> {
  const result = searchEntriesDetailed(
    rendered,
    rawMessages,
    query,
    { cap: Number.POSITIVE_INFINITY },
    source === "file" ? "file" : undefined,
  );
  const contextHits = contextIndices
    ? result.hits.filter((hit) => contextIndices.has(hit.index))
    : [];
  const hits = contextIndices
    ? result.hits.filter((hit) => !contextIndices.has(hit.index))
    : result.hits;
  if (hits.length === 0 && contextHits.length > 0) {
    return contextOnlyMessage(
      contextHits.map((hit) => hit.index),
      "matches",
    );
  }
  const totalPages = Math.ceil(hits.length / SEARCH_PAGE_SIZE);
  if (hits.length > 0 && page > totalPages) {
    return `Page ${page} is outside the available range 1-${totalPages} (${plural(hits.length, "match", "matches")}). Use a page between 1 and ${totalPages}.`;
  }
  if (hits.length === 0) {
    if (scope) {
      return source === "file"
        ? `No matches within refs or in write/edit content for "${query}".`
        : `No matches within refs or globally for "${query}".`;
    }
    return source === "file"
      ? `No matches for "${query}" in write/edit content.`
      : `No matches for "${query}" in session history.`;
  }
  const pageHits = hits.slice((page - 1) * SEARCH_PAGE_SIZE, page * SEARCH_PAGE_SIZE);
  const suppressedHits = suppressIndices
    ? pageHits.filter((hit) => suppressIndices.has(hit.index))
    : [];
  const visibleHits = suppressIndices
    ? pageHits.filter((hit) => !suppressIndices.has(hit.index))
    : pageHits;
  const suppressedNote =
    suppressedHits.length > 0
      ? `--- ${plural(suppressedHits.length, "hit", "hits")} shown as drill-down above: ${suppressedHits.map((hit) => `#${hit.index}`).join(", ")} ---`
      : "";
  const header = [
    searchPage(
      hits,
      page,
      query,
      false,
      hits.length,
      result.scanned,
      result.terms,
      scope,
      fallback,
      scopeNotes,
    ),
    contextOmittedNote(
      contextHits.map((hit) => hit.index),
      "matches",
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
  const footer =
    page < totalPages
      ? `--- ${plural(hits.length, "match", "matches")}${scope ? " globally" : ""}; use page:${page + 1} for more ---`
      : "";
  const related = relatedBlock(branchEntries, visibleHits);
  const capped = capRecallBlocks({
    header,
    entryBlocks: [...prefixBlocks, ...visibleHits.map((hit) => formatRecallEntry(hit, query))],
    tailBlocks: [suppressedNote, footer, related].filter((block): block is string =>
      Boolean(block),
    ),
    budget: maxChars,
    continuation: page < totalPages ? `Use page:${page + 1} for more results` : "",
  });
  return capped.text;
}

async function scopedSearch(
  query: string,
  page: number,
  source: RecallSource,
  refs: ResolvedRefs,
  byIndex: Map<number, EntryAt>,
  rendered: RenderedEntry[],
  rawMessages: Message[],
  branchEntries: Entry[],
  maxChars: number,
  contextIndices?: Set<number>,
): Promise<string> {
  const scoped: EntryAt[] = [];
  for (const entry of rendered) {
    const at = byIndex.get(entry.index);
    if (at && refs.scope.has(entry.index)) scoped.push(at);
  }
  const scopedResult = searchEntriesDetailed(
    scoped.map((at) => at.entry),
    scoped.map((at) => at.message),
    query,
    { cap: Number.POSITIVE_INFINITY },
    source === "file" ? "file" : undefined,
  );
  if (scopedResult.hits.length === 0) {
    return globalSearch(
      query,
      page,
      source,
      byIndex,
      rendered,
      rawMessages,
      branchEntries,
      maxChars,
      contextIndices,
      refs.scope,
      true,
      refs.drilldownBlocks,
      refs.suppressIndices,
      [...refs.rangeNotes, contextOmittedNote(refs.contextOmitted, "refs")].filter(Boolean),
    );
  }

  const contextHits = contextIndices
    ? scopedResult.hits.filter((hit) => contextIndices.has(hit.index))
    : [];
  const scopedHits = contextIndices
    ? scopedResult.hits.filter((hit) => !contextIndices.has(hit.index))
    : scopedResult.hits;
  if (scopedHits.length === 0 && contextHits.length > 0) {
    return contextOnlyMessage(
      contextHits.map((hit) => hit.index),
      "matches",
    );
  }

  const totalPages = Math.ceil(scopedHits.length / SEARCH_PAGE_SIZE);
  if (page > totalPages) {
    return `Page ${page} exceeds ${totalPages} scoped pages; drop refs to search globally.`;
  }
  const pageHits = scopedHits.slice((page - 1) * SEARCH_PAGE_SIZE, page * SEARCH_PAGE_SIZE);
  const suppressedHits = pageHits.filter((hit) => refs.suppressIndices.has(hit.index));
  const visibleHits = pageHits.filter((hit) => !refs.suppressIndices.has(hit.index));
  const suppressedNote =
    suppressedHits.length > 0
      ? `--- ${plural(suppressedHits.length, "hit", "hits")} shown as drill-down above: ${suppressedHits.map((hit) => `#${hit.index}`).join(", ")} ---`
      : "";
  const scopeNotes = [...refs.rangeNotes, contextOmittedNote(refs.contextOmitted, "refs")].filter(
    Boolean,
  );
  const header = [
    searchPage(
      scopedHits,
      page,
      query,
      false,
      scopedHits.length,
      scopedResult.scanned,
      scopedResult.terms,
      refs.scope,
      false,
      scopeNotes,
    ),
    contextOmittedNote(
      contextHits.map((hit) => hit.index),
      "matches",
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
  const footer =
    `--- ${plural(scopedHits.length, "match", "matches")} within refs; drop refs to search globally.` +
    (page < totalPages ? ` Use page:${page + 1} for more.` : "");
  const related = relatedBlock(branchEntries, visibleHits);
  const capped = capRecallBlocks({
    header,
    entryBlocks: [
      ...refs.drilldownBlocks,
      ...visibleHits.map((hit) => formatRecallEntry(hit, query)),
    ],
    tailBlocks: [suppressedNote, footer, related].filter((block): block is string =>
      Boolean(block),
    ),
    budget: maxChars,
    continuation: page < totalPages ? `Use page:${page + 1} for more scoped results` : "",
  });
  return capped.text;
}

function refsOnly(
  context: RecallServiceContext,
  page: number,
  refs: ResolvedRefs,
  byIndex: Map<number, EntryAt>,
  maxChars: number,
): string {
  if (refs.validCount === 0) return invalidAll(refs.invalid, refs.invalidText);
  const entries = [...refs.entryIndices]
    .filter((index) => !refs.drilldownIndices.has(index))
    .sort((a, b) => a - b);
  const items: Array<{ kind: "block"; text: string } | { kind: "entry"; index: number }> = [
    ...refs.blocks.map((text) => ({ kind: "block" as const, text })),
    ...entries.map((index) => ({ kind: "entry" as const, index })),
  ];
  if (
    refs.entryIndices.size === 0 &&
    refs.drilldownIndices.size > 0 &&
    refs.blocks.length === refs.drilldownBlocks.length &&
    refs.blocks.length === items.length
  ) {
    if (page > 1) {
      return `Page ${page} is outside the available range 1-1 (${plural(items.length, "ref item", "ref items")}). Use page 1.`;
    }
    const prefix = [
      invalidRefsLine(refs.invalid, refs.invalidText),
      contextOmittedNote(refs.contextOmitted, "refs"),
    ]
      .filter(Boolean)
      .join("\n\n");
    return prefix ? `${prefix}\n\n${refs.blocks.join("\n\n")}` : refs.blocks.join("\n\n");
  }
  const totalPages = Math.max(1, Math.ceil(items.length / REF_PAGE_SIZE));
  if (page > totalPages) {
    return `Page ${page} is outside the available range 1-${totalPages} (${plural(items.length, "ref item", "ref items")}). Use a page between 1 and ${totalPages}.`;
  }
  const pageItems = items.slice((page - 1) * REF_PAGE_SIZE, page * REF_PAGE_SIZE);
  const entryItems = pageItems.filter(
    (item): item is { kind: "entry"; index: number } => item.kind === "entry",
  );
  const full =
    entryItems.length > 0
      ? loadAllMessages(context.sessionFile, true, context.lineageEntryIds)
      : undefined;
  const fullByIndex = full
    ? new Map(full.rendered.map((entry) => [entry.index, entry]))
    : undefined;
  const inlineBudget = Math.min(
    maxChars,
    entryItems.length > 1 ? REF_MULTI_ENTRY_BUDGET : REF_SINGLE_ENTRY_BUDGET,
  );
  const alloc = entryItems.length > 0 ? expandAllocation(entryItems.length, inlineBudget) : 0;
  const blocks = pageItems.map((item) => {
    if (item.kind === "block") return item.text;
    const entry = fullByIndex?.get(item.index) ?? byIndex.get(item.index)?.entry;
    return entry
      ? formatRecallEntry(clipFullEntry(entry, alloc))
      : `#${item.index} is not available.`;
  });
  const invalidLine = invalidRefsLine(refs.invalid, refs.invalidText);
  const contextNote = contextOmittedNote(refs.contextOmitted, "refs");
  const note = largeRangeNote(refs.entryIndices);
  const header = [
    invalidLine,
    ...refs.rangeNotes,
    contextNote,
    note,
    totalPages > 1
      ? `Refs (page ${page}/${totalPages}, ${plural(items.length, "item", "items")}):`
      : `Refs (${plural(items.length, "item", "items")}):`,
  ]
    .filter(Boolean)
    .join("\n\n");

  // Budget the page without the footer first. If entries were dropped, a
  // numeric page footer would advance past them; point at the first omitted
  // ref instead so a range walk cannot lose a slice.
  const capped = capRecallBlocks({ header, entryBlocks: blocks, budget: maxChars });
  if (capped.omittedEntries > 0) {
    const kept = blocks.length - capped.omittedEntries;
    const firstOmittedItem = pageItems[kept];
    const omittedEntries = pageItems
      .slice(kept)
      .filter((item): item is { kind: "entry"; index: number } => item.kind === "entry");
    const firstOmitted = omittedEntries[0];
    const lastOmitted = omittedEntries[omittedEntries.length - 1];
    const continuation =
      firstOmittedItem?.kind === "entry" && firstOmitted
        ? `Use refs:"${firstOmitted.index === lastOmitted?.index ? `#${firstOmitted.index}` : `#${firstOmitted.index}-#${lastOmitted?.index}`}" to open the omitted entries${page < totalPages ? ` (page:${page + 1} would skip them)` : ""}.`
        : "Use a narrower refs request; the next page would skip the omitted blocks.";
    return capRecallBlocks({ header, entryBlocks: blocks, budget: maxChars, continuation }).text;
  }
  const footer = page < totalPages ? `--- Use page:${page + 1} for more refs ---` : "";
  return [capped.text, footer].filter(Boolean).join("\n\n");
}

export async function runRecall(
  request: RecallRequest,
  context: RecallServiceContext,
): Promise<string> {
  const maxChars = context.maxChars ?? DEFAULT_RECALL_RESPONSE_MAX_CHARS;
  const source: RecallSource =
    typeof request.source === "string" && request.source.toLowerCase() === "file" ? "file" : "all";
  const pageFailure = pageError(request.page);
  if (pageFailure) return pageFailure;
  const page = request.page ?? 1;

  const leading = parseLeadingRefs(request.query?.trim() ?? "");
  const structured = request.refs
    ? parseRefsInput(request.refs)
    : { refs: [], invalid: [], invalidText: [] };
  const refs = [...structured.refs, ...leading.refs];
  const invalid = [...structured.invalid, ...leading.invalid];
  const invalidText = structured.invalidText;
  const query = leading.query;

  if (refs.length === 0 && invalid.length > 0) {
    return invalidAll(invalid, invalidText);
  }

  const { rendered, rawMessages } = loadAllMessages(
    context.sessionFile,
    false,
    context.lineageEntryIds,
  );
  const byIndex = new Map<number, EntryAt>();
  for (let i = 0; i < rendered.length; i++) {
    const entry = rendered[i]!;
    const message = rawMessages[i];
    if (message) byIndex.set(entry.index, { entry, message });
  }

  const branchEntries = context.branchEntries;
  const aliasMap = buildAliasMap(branchEntries);
  const indexByEntryId = indexMapForAll(context.sessionFile);
  const contextIndices = contextIndicesFromEntryIds(context.contextWindow, indexByEntryId);

  const resolved = await resolveRefs(
    refs,
    invalid,
    invalidText,
    contextIndices,
    context,
    byIndex,
    new Map(aliasMap.byId),
    branchEntries,
    indexByEntryId,
    maxChars,
  );

  if (refs.length > 0 && resolved.validCount === 0) {
    return invalidAll(resolved.invalid, resolved.invalidText, {
      noAliases: resolved.noAliasesReferenced,
    });
  }
  if (refs.length > 0 && resolved.visibleCount === 0 && resolved.contextOmitted.size > 0) {
    const invalid = invalidRefsLine(resolved.invalid, resolved.invalidText);
    const teaching = contextOnlyMessage(resolved.contextOmitted, "refs");
    return invalid ? `${invalid}\n\n${teaching}` : teaching;
  }

  // Refs-only output: memory/drill-down blocks first, then exact entries.
  if (!query) {
    if (source === "file") {
      const allTouched = getTouchedFiles(rawMessages, rendered);
      const touched =
        refs.length > 0
          ? allTouched.filter((file) =>
              file.entries.some((touch) => resolved.scope.has(touch.index)),
            )
          : allTouched;
      const prefixParts = [
        resolved.scope.size > 0 ? scopeHeader(resolved.scope, resolved.rangeNotes) : "",
        invalidRefsLine(resolved.invalid, resolved.invalidText),
        contextOmittedNote(resolved.contextOmitted, "refs"),
      ].filter(Boolean);
      return formatTouchedAggregate(
        touched,
        page,
        maxChars,
        prefixParts.length ? `${prefixParts.join("\n\n")}\n\n` : "",
        refs.length > 0 ? "No file operations found in the referenced scope." : undefined,
      );
    }
    if (refs.length > 0) {
      return refsOnly(context, page, resolved, byIndex, maxChars);
    }
    const recentEntries = rendered.filter((_entry, index) => !isRecallNoise(rawMessages[index]));
    const recentTotalPages = Math.max(1, Math.ceil(recentEntries.length / DEFAULT_RECENT));
    if (page > recentTotalPages) {
      return `Page ${page} is outside the available range 1-${recentTotalPages} (${plural(recentEntries.length, "entry", "entries")}). Use a page between 1 and ${recentTotalPages}.`;
    }
    const end = recentEntries.length - (page - 1) * DEFAULT_RECENT;
    const start = Math.max(0, end - DEFAULT_RECENT);
    const recent = recentEntries.slice(start, end).map((entry) => formatRecallEntry(entry));
    const header =
      recentTotalPages > 1
        ? `Session history (page ${page}/${recentTotalPages}, ${plural(recent.length, "entry", "entries")}):`
        : `Session history (${plural(recent.length, "entry", "entries")}):`;
    const footer = page < recentTotalPages ? `--- Use page:${page + 1} for older entries ---` : "";
    const capped = capRecallBlocks({
      header,
      entryBlocks: recent,
      tailBlocks: footer ? [footer] : undefined,
      budget: maxChars,
      continuation:
        page < recentTotalPages
          ? `Use page:${page + 1} for older entries`
          : "Refine the query or use refs for specific entries",
    });
    return capped.text;
  }

  // Query-only search.
  if (refs.length === 0) {
    return globalSearch(
      query,
      page,
      source,
      byIndex,
      rendered,
      rawMessages,
      branchEntries,
      maxChars,
      contextIndices,
    );
  }

  const scoped = await scopedSearch(
    query,
    page,
    source,
    resolved,
    byIndex,
    rendered,
    rawMessages,
    branchEntries,
    maxChars,
    contextIndices,
  );
  if (resolved.invalid.length > 0) {
    return `${invalidRefsLine(resolved.invalid, resolved.invalidText)}\n\n${scoped}`;
  }
  return scoped;
}
