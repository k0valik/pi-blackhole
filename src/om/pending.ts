/**
 * Legacy pending OM state — read-only compatibility.
 *
 * Older builds buffered observations/reflections/dropper results in
 * `<sessionId>-pending.json` while `compaction: "manual"` was active. The
 * checkpoint transaction no longer creates or updates pending files, so this
 * module only parses/sanitizes existing files for:
 * - the manual `/blackhole` migration flush, which appends historical batches
 *   to the branch and removes the source file;
 * - status/cleanup/export paths that inspect legacy files without modifying
 *   them.
 *
 * No live runtime path writes pending state or cursor files.
 */
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  OM_OBSERVATIONS_COVERAGE,
  isObservationsCoverageData,
  isObservationsUnanchoredData,
} from "./ledger/types.js";

// ── Types ───────────────────────────────────────────────────────────────────

export interface PendingObservation {
  coversUpToId: string;
  data: unknown;
  /** Coverage-only empty close, flushed with this custom type. */
  customType?: typeof OM_OBSERVATIONS_COVERAGE;
}

export interface PendingReflection {
  coversUpToId: string;
  data: unknown;
}

export interface PendingDropped {
  coversUpToId: string;
  data: unknown;
}

/**
 * Coverage-inert kept facts buffered in manual mode. Unlike the other batch
 * shapes this carries no coversUpToId: the facts were recorded without any
 * head-anchored prefix, so there is no honest coverage point to store.
 */
export interface PendingUnanchored {
  data: unknown;
}

export interface PendingOMState {
  /** Legacy latest observation run (replaced each time, not accumulated). */
  observation?: PendingObservation;
  /** Legacy latest reflection run (replaced each time, not accumulated). */
  reflection?: PendingReflection;
  /** Legacy latest dropper run (replaced each time, not accumulated). */
  dropped?: PendingDropped;
  /** Historical observation batches with per-run coverage. */
  observationBatches?: PendingObservation[];
  /** Historical reflection batches with per-run coverage. */
  reflectionBatches?: PendingReflection[];
  /** Historical dropper batches (preserves drop tombstones across runs). */
  droppedBatches?: PendingDropped[];
  /** Historical coverage-inert kept facts. */
  unanchoredBatches?: PendingUnanchored[];
  /** Historical pipeline progress cursors retained for export/debug reads. */
  cursors?: {
    observer?: { entryId: string; state: string };
    reflector?: { entryId: string; state: string };
    dropper?: { entryId: string; state: string; activePoolSignature?: string };
  };
}

// ── Persistence paths ───────────────────────────────────────────────────────

const PENDING_DIR = "pi-blackhole";
const PENDING_SUFFIX = "-pending.json";
const STALE_SUFFIX = "-pending.stale.json";

function pendingPath(sessionId: string): string {
  return join(getAgentDir(), PENDING_DIR, `${sessionId}${PENDING_SUFFIX}`);
}

function stalePath(sessionId: string): string {
  return join(getAgentDir(), PENDING_DIR, `${sessionId}${STALE_SUFFIX}`);
}

function defaultState(): PendingOMState {
  return {};
}

function isPendingObservationBatch(value: unknown): value is PendingObservation {
  if (!value || typeof value !== "object") return false;
  const batch = value as Record<string, unknown>;
  if (typeof batch.coversUpToId !== "string" || batch.data === undefined) return false;
  if (batch.customType === undefined) return true;
  return batch.customType === OM_OBSERVATIONS_COVERAGE && isObservationsCoverageData(batch.data);
}

function isEmptyState(s: PendingOMState): boolean {
  const hasCursors = s.cursors && (s.cursors.observer || s.cursors.reflector || s.cursors.dropper);
  if (hasCursors) return false;
  return (
    !s.observation &&
    !s.reflection &&
    !s.dropped &&
    (!s.observationBatches || s.observationBatches.length === 0) &&
    (!s.reflectionBatches || s.reflectionBatches.length === 0) &&
    (!s.droppedBatches || s.droppedBatches.length === 0) &&
    (!s.unanchoredBatches || s.unanchoredBatches.length === 0)
  );
}

// ── Read-only parsing ───────────────────────────────────────────────────────

/** Validate that unknown value is shape-compatible with PendingOMState. */
function isPendingOMState(value: unknown): value is PendingOMState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const hasObs = !!(
    v.observation &&
    typeof v.observation === "object" &&
    typeof (v.observation as any).coversUpToId === "string"
  );
  const hasRef = !!(
    v.reflection &&
    typeof v.reflection === "object" &&
    typeof (v.reflection as any).coversUpToId === "string"
  );
  const hasDrop = !!(
    v.dropped &&
    typeof v.dropped === "object" &&
    typeof (v.dropped as any).coversUpToId === "string"
  );
  const hasBatches =
    Array.isArray(v.observationBatches) ||
    Array.isArray(v.reflectionBatches) ||
    Array.isArray(v.droppedBatches) ||
    Array.isArray(v.unanchoredBatches);
  // Accept cursor-only states (no observations/reflections yet, but persisted).
  const hasCursors = !!(v.cursors && typeof v.cursors === "object");
  return hasObs || hasRef || hasDrop || hasBatches || hasCursors;
}

/**
 * Sanitize pending state: filter out corrupted batch entries (missing required
 * fields). Returns a clean copy; does not mutate the input.
 */
function sanitizePendingState(raw: PendingOMState): PendingOMState {
  const sanitized: PendingOMState = {
    ...raw,
    observation: isPendingObservationBatch(raw.observation) ? raw.observation : undefined,
    reflection: raw.reflection ?? undefined,
    dropped: raw.dropped ?? undefined,
  };
  if (Array.isArray(raw.observationBatches)) {
    sanitized.observationBatches = raw.observationBatches.filter((b): b is PendingObservation =>
      isPendingObservationBatch(b),
    );
  }
  if (Array.isArray(raw.reflectionBatches)) {
    sanitized.reflectionBatches = raw.reflectionBatches.filter(
      (b): b is PendingReflection =>
        !!b &&
        typeof b === "object" &&
        typeof (b as any).coversUpToId === "string" &&
        (b as any).data !== undefined,
    );
  }
  if (Array.isArray(raw.droppedBatches)) {
    sanitized.droppedBatches = raw.droppedBatches.filter(
      (b): b is PendingDropped =>
        !!b &&
        typeof b === "object" &&
        typeof (b as any).coversUpToId === "string" &&
        (b as any).data !== undefined,
    );
  }
  if (Array.isArray(raw.unanchoredBatches)) {
    sanitized.unanchoredBatches = raw.unanchoredBatches.filter(
      (b): b is PendingUnanchored =>
        !!b &&
        typeof b === "object" &&
        (b as any).data !== undefined &&
        isObservationsUnanchoredData((b as PendingUnanchored).data),
    );
  }
  return sanitized;
}

function readSessionState(sessionId: string): PendingOMState {
  const path = pendingPath(sessionId);
  if (!existsSync(path)) return defaultState();

  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (isPendingOMState(raw)) return sanitizePendingState(raw);
    return defaultState();
  } catch {
    return defaultState();
  }
}

// ── Public read API ─────────────────────────────────────────────────────────

/** Read the pending OM state for a specific session. */
export function readPendingState(sessionId: string): PendingOMState {
  return readSessionState(sessionId);
}

/** Check whether there is any pending OM state for a specific session. */
export function hasPendingData(sessionId: string): boolean {
  return !isEmptyState(readSessionState(sessionId));
}

/**
 * Remove a legacy pending file for a session after its contents have been
 * migrated/flushed to the branch. Historical stale backups are removed too.
 */
export function clearPendingState(sessionId: string): void {
  for (const path of [pendingPath(sessionId), stalePath(sessionId)]) {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {
      // Best-effort: pending state is historical and non-critical after flush.
    }
  }
}

/**
 * List all session IDs that have legacy pending data by scanning the pending
 * directory for `*-pending.json` files.
 */
export function listPendingSessions(): string[] {
  const dir = join(getAgentDir(), PENDING_DIR);
  if (!existsSync(dir)) return [];

  try {
    const files = readdirSync(dir);
    const sessions: string[] = [];
    for (const file of files) {
      if (!file.endsWith(PENDING_SUFFIX)) continue;
      const sessionId = file.slice(0, -PENDING_SUFFIX.length);
      if (!sessionId) continue;
      if (!isEmptyState(readSessionState(sessionId))) sessions.push(sessionId);
    }
    return sessions;
  } catch {
    return [];
  }
}
