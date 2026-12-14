/**
 * Current model-context detection.
 *
 * Recall is only useful for content the model cannot already see. Pi exposes
 * the exact compaction-aware projection through `buildSessionProjection()`,
 * which is the same projection used to build the model request: the newest
 * compaction summary plus the kept tail, with `context_edit` replacements
 * applied (a `replacement: null` edit yields no messages and is not live).
 *
 * This module is deliberately fail-open. If the projection is unavailable or
 * malformed, callers must keep the unguarded recall behavior instead of
 * guessing which entries are live.
 */

import { formatAnchorIndices } from "./source-anchors.js";

export interface ContextProjectionEntryLike {
  sourceEntry?: { id?: unknown; type?: unknown; targetId?: unknown };
  messages?: unknown;
}

export interface ContextProjectionLike {
  entries?: unknown;
}

export interface ContextSessionManagerLike {
  buildSessionProjection?: () => ContextProjectionLike;
}

export type ContextWindowDetection =
  | { status: "available"; entryIds: Set<string> }
  | { status: "unavailable"; reason: string };

/**
 * Detect which session entry ids currently contribute messages to the model
 * context. Only entries with a non-empty projected `messages` array count;
 * a `context_edit` with `replacement: null` is excluded by construction.
 *
 * The projection includes a compaction entry whose summary is live, but that
 * entry has no recall `#N`; it is ignored when mapping ids to indices. The
 * kept tail and post-compaction entries are returned, which is exactly what
 * the guard needs.
 */
export function detectContextWindow(sessionManager: unknown): ContextWindowDetection {
  try {
    const manager = sessionManager as ContextSessionManagerLike | undefined;
    if (!manager || typeof manager.buildSessionProjection !== "function") {
      return { status: "unavailable", reason: "session manager has no buildSessionProjection" };
    }

    const projection = manager.buildSessionProjection();
    if (!projection || !Array.isArray(projection.entries)) {
      return { status: "unavailable", reason: "session projection has no entries array" };
    }

    const projectedEntries = projection.entries as ContextProjectionEntryLike[];
    const editedTargets = new Set<string>();
    for (const projected of projectedEntries) {
      if (!projected || typeof projected !== "object") continue;
      const source = projected.sourceEntry;
      if (source?.type !== "context_edit") continue;
      if (typeof source.targetId === "string" && source.targetId.length > 0) {
        editedTargets.add(source.targetId);
      }
    }

    const entryIds = new Set<string>();
    for (const projected of projectedEntries) {
      if (!projected || typeof projected !== "object") continue;
      const id = projected.sourceEntry?.id;
      if (typeof id !== "string" || id.length === 0) continue;
      if (!Array.isArray(projected.messages) || projected.messages.length === 0) continue;
      // A non-null context_edit replaces the source entry's body. The original
      // body is no longer live, so recall may still open it.
      if (editedTargets.has(id)) continue;
      entryIds.add(id);
    }

    return { status: "available", entryIds };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Map live session entry ids to recall `#N` indices. Unmapped ids (compaction
 * summaries, branch summaries, custom entries) are ignored: they are not
 * transcript refs. Returns `undefined` when detection was unavailable, so the
 * caller can leave the feature untouched.
 */
export function contextIndicesFromEntryIds(
  detection: ContextWindowDetection | undefined,
  indexByEntryId: Map<string, number>,
): Set<number> | undefined {
  if (!detection || detection.status === "unavailable") return undefined;
  if (!(detection.entryIds instanceof Set)) return undefined;
  const indices = new Set<number>();
  for (const id of detection.entryIds) {
    const index = indexByEntryId.get(id);
    if (index !== undefined) indices.add(index);
  }
  return indices;
}

const countLabel = (count: number, singular: string, pluralForm: string): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

const MAX_LISTED_LIVE_INDICES = 5;

/** Format live indices, capping long lists because those entries are already visible. */
function formatLiveIndices(indices: Iterable<number>): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  if (sorted.length <= MAX_LISTED_LIVE_INDICES) return formatAnchorIndices(sorted);
  const shown = formatAnchorIndices(sorted.slice(0, MAX_LISTED_LIVE_INDICES));
  return `${shown}, … +${sorted.length - MAX_LISTED_LIVE_INDICES} more`;
}

/** Teaching note for a call whose entire result is already live context. */
export function contextOnlyMessage(indices: Iterable<number>, kind: "refs" | "matches"): string {
  const list = formatLiveIndices(indices) || "(unknown)";
  if (kind === "matches") {
    return `All matches are already in the current window (${list}); recall would only duplicate them. Refine the query or search older history.`;
  }
  return `This context is already in the current window (${list}); recall would only duplicate it. Open an older entry or search older history.`;
}

/** Note for a mixed result: live-context items were omitted (already in context). */
export function contextOmittedNote(indices: Iterable<number>, kind: "refs" | "matches"): string {
  const count = new Set(indices).size;
  if (count === 0) return "";
  return `${countLabel(count, kind === "matches" ? "match" : "entry", kind === "matches" ? "matches" : "entries")} already in the current window (omitted)`;
}
