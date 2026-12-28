/**
 * Checkpointed compaction data model.
 *
 * A checkpoint is an immutable branch custom entry containing an updated
 * canonical session state plus the deltas that produced it and the exact
 * source-entry range the worker covered. The latest checkpoint's state is the
 * rolling canonical state carried across compaction cycles; older checkpoints
 * are bounded history and are never rewritten.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { WorkerUsage } from "../ledger/types.js";

export const OM_CHECKPOINT_RECORDED = "om.checkpoint.recorded";
export const CHECKPOINT_NOTE_CUSTOM_TYPE = "blackhole-checkpoint";

export interface CheckpointState {
  objective: string;
  currentState: string;
  completed: string[];
  inProgress: string[];
  blocked: string[];
  nextActions: string[];
  constraints: string[];
}

export interface CheckpointVerification {
  testsPassed: string[];
  testsFailed: string[];
  testsNotRun: string[];
}

export interface CheckpointDelta {
  decisions: string[];
  rejectedApproaches: string[];
  failuresAndFixes: string[];
  importantEvents: string[];
  filesChanged: string[];
  verification: CheckpointVerification;
  openQuestions: string[];
}

export interface CheckpointRecord {
  version: 1;
  id: string;
  source: "observer" | "agent";
  createdAt: string;
  sequence: number;
  cycle: number;
  coversFromId: string;
  coversUpToId: string;
  sourceEntryIds: string[];
  state: CheckpointState;
  delta: CheckpointDelta;
  narrative?: string;
  model?: string;
  thinking?: ModelThinkingLevel;
  usage?: WorkerUsage;
}

/** Partial structured update carried by an agent `self_compact` call. */
export interface CheckpointStatePatch {
  objective?: string;
  currentState?: string;
  completed?: string[];
  inProgress?: string[];
  blocked?: string[];
  nextActions?: string[];
  constraints?: string[];
  /** Exact prior constraints explicitly revoked/replaced by the new state. */
  supersededConstraints?: string[];
}

/** Session-wide deterministic caps for canonical state lists. */
export const CHECKPOINT_STATE_LIMITS = {
  completed: 20,
  inProgress: 8,
  blocked: 8,
  nextActions: 12,
  constraints: 24,
} as const;

/** Deterministic caps for one checkpoint delta's lists. */
export const CHECKPOINT_DELTA_LIMITS = {
  decisions: 12,
  rejectedApproaches: 8,
  failuresAndFixes: 8,
  importantEvents: 12,
  filesChanged: 24,
  openQuestions: 8,
  verification: 8,
} as const;

function capList(values: string[], max: number, newest: boolean): string[] {
  if (values.length <= max) return values;
  return newest ? values.slice(-max) : values.slice(0, max);
}

export interface CheckpointDeltaPatch {
  decisions?: string[];
  rejectedApproaches?: string[];
  failuresAndFixes?: string[];
  importantEvents?: string[];
  filesChanged?: string[];
  verification?: Partial<CheckpointVerification>;
  openQuestions?: string[];
}

export interface PendingSelfCompact {
  id: string;
  sessionId: string;
  createdAt: number;
  summary: string;
  reason?: string;
  state?: CheckpointStatePatch;
  delta?: CheckpointDeltaPatch;
  /** Runtime-only idempotency marker: this intent already appended its checkpoint. */
  checkpointRecorded?: boolean;
  /** Entry ids of the active branch when the intent was accepted. */
  branchEntryIds?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

function listEntryKey(value: string): string {
  return (
    value
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[.;:,]+$/, "")
      .toLowerCase() || value.trim().toLowerCase()
  );
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = listEntryKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function emptyCheckpointState(): CheckpointState {
  return {
    objective: "",
    currentState: "",
    completed: [],
    inProgress: [],
    blocked: [],
    nextActions: [],
    constraints: [],
  };
}

export function emptyCheckpointDelta(): CheckpointDelta {
  return {
    decisions: [],
    rejectedApproaches: [],
    failuresAndFixes: [],
    importantEvents: [],
    filesChanged: [],
    verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
    openQuestions: [],
  };
}

function normalizeVerification(value: unknown): CheckpointVerification {
  if (!isRecord(value)) return { testsPassed: [], testsFailed: [], testsNotRun: [] };
  return {
    testsPassed: normalizeStringArray(value.testsPassed),
    testsFailed: normalizeStringArray(value.testsFailed),
    testsNotRun: normalizeStringArray(value.testsNotRun),
  };
}

export function normalizeCheckpointState(value: unknown): CheckpointState {
  if (!isRecord(value)) return emptyCheckpointState();
  return {
    objective: isString(value.objective) ? value.objective.trim() : "",
    currentState: isString(value.currentState) ? value.currentState.trim() : "",
    completed: capList(
      normalizeStringArray(value.completed),
      CHECKPOINT_STATE_LIMITS.completed,
      true,
    ),
    inProgress: capList(
      normalizeStringArray(value.inProgress),
      CHECKPOINT_STATE_LIMITS.inProgress,
      false,
    ),
    blocked: capList(normalizeStringArray(value.blocked), CHECKPOINT_STATE_LIMITS.blocked, false),
    nextActions: capList(
      normalizeStringArray(value.nextActions),
      CHECKPOINT_STATE_LIMITS.nextActions,
      false,
    ),
    constraints: capList(
      normalizeStringArray(value.constraints),
      CHECKPOINT_STATE_LIMITS.constraints,
      true,
    ),
  };
}

export function normalizeCheckpointDelta(value: unknown): CheckpointDelta {
  if (!isRecord(value)) return emptyCheckpointDelta();
  const verification = normalizeVerification(value.verification);
  return {
    decisions: capList(
      normalizeStringArray(value.decisions),
      CHECKPOINT_DELTA_LIMITS.decisions,
      false,
    ),
    rejectedApproaches: capList(
      normalizeStringArray(value.rejectedApproaches),
      CHECKPOINT_DELTA_LIMITS.rejectedApproaches,
      false,
    ),
    failuresAndFixes: capList(
      normalizeStringArray(value.failuresAndFixes),
      CHECKPOINT_DELTA_LIMITS.failuresAndFixes,
      false,
    ),
    importantEvents: capList(
      normalizeStringArray(value.importantEvents),
      CHECKPOINT_DELTA_LIMITS.importantEvents,
      true,
    ),
    filesChanged: capList(
      normalizeStringArray(value.filesChanged),
      CHECKPOINT_DELTA_LIMITS.filesChanged,
      false,
    ),
    verification: {
      testsPassed: capList(verification.testsPassed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsFailed: capList(verification.testsFailed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsNotRun: capList(verification.testsNotRun, CHECKPOINT_DELTA_LIMITS.verification, true),
    },
    openQuestions: capList(
      normalizeStringArray(value.openQuestions),
      CHECKPOINT_DELTA_LIMITS.openQuestions,
      false,
    ),
  };
}

export function isCheckpointState(value: unknown): value is CheckpointState {
  if (!isRecord(value)) return false;
  if (!isString(value.objective) || !isString(value.currentState)) return false;
  for (const key of ["completed", "inProgress", "blocked", "nextActions", "constraints"] as const) {
    if (!Array.isArray(value[key]) || !value[key].every((item) => typeof item === "string")) {
      return false;
    }
  }
  return true;
}

export function isCheckpointDelta(value: unknown): value is CheckpointDelta {
  if (!isRecord(value)) return false;
  for (const key of [
    "decisions",
    "rejectedApproaches",
    "failuresAndFixes",
    "importantEvents",
    "filesChanged",
    "openQuestions",
  ] as const) {
    if (!Array.isArray(value[key]) || !value[key].every((item) => typeof item === "string")) {
      return false;
    }
  }
  if (!isRecord(value.verification)) return false;
  const verification = value.verification;
  for (const key of ["testsPassed", "testsFailed", "testsNotRun"] as const) {
    if (
      !Array.isArray(verification[key]) ||
      !verification[key].every((item) => typeof item === "string")
    ) {
      return false;
    }
  }
  return true;
}

/** Fail-closed validator for persisted checkpoint records. */
export function isCheckpointRecord(value: unknown): value is CheckpointRecord {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (!isString(value.id) || value.id.length === 0) return false;
  if (value.source !== "observer" && value.source !== "agent") return false;
  if (!isString(value.createdAt) || value.createdAt.length === 0) return false;
  if (typeof value.sequence !== "number" || !Number.isInteger(value.sequence) || value.sequence < 1)
    return false;
  if (typeof value.cycle !== "number" || !Number.isInteger(value.cycle) || value.cycle < 0)
    return false;
  if (!isString(value.coversFromId) || value.coversFromId.length === 0) return false;
  if (!isString(value.coversUpToId) || value.coversUpToId.length === 0) return false;
  if (
    !Array.isArray(value.sourceEntryIds) ||
    !value.sourceEntryIds.every((id) => typeof id === "string" && id.length > 0)
  ) {
    return false;
  }
  if (!isCheckpointState(value.state)) return false;
  if (!isCheckpointDelta(value.delta)) return false;
  if (value.narrative !== undefined && !isString(value.narrative)) return false;
  if (value.model !== undefined && !isString(value.model)) return false;
  if (value.thinking !== undefined && !isString(value.thinking)) return false;
  if (value.usage !== undefined && !isRecord(value.usage)) return false;
  return true;
}

/**
 * Apply a patch onto the canonical state. Scalar fields replace when non-empty;
 * completed/constraints append uniquely so a forgetful update cannot erase
 * earlier facts, while an explicit `supersededConstraints` list retires exact
 * prior constraints (constraint reversal). Lists are deterministically bounded.
 */
export function applyStatePatch(
  base: CheckpointState,
  patch: CheckpointStatePatch | undefined,
): CheckpointState {
  const normalizedBase = normalizeCheckpointState(base);
  if (!patch) return normalizedBase;
  const appendUnique = (existing: string[], incoming: string[] | undefined): string[] => {
    if (!incoming) return existing;
    const seen = new Set(existing.map(listEntryKey));
    const out = [...existing];
    for (const value of normalizeStringArray(incoming)) {
      const key = listEntryKey(value);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  };
  const superseded = new Set(normalizeStringArray(patch.supersededConstraints));
  const remainingConstraints =
    superseded.size > 0
      ? normalizedBase.constraints.filter((constraint) => !superseded.has(constraint))
      : normalizedBase.constraints;
  const incomingConstraints =
    patch.constraints !== undefined
      ? normalizeStringArray(patch.constraints).filter((constraint) => !superseded.has(constraint))
      : undefined;
  return {
    objective: patch.objective?.trim() ? patch.objective.trim() : normalizedBase.objective,
    currentState: patch.currentState?.trim()
      ? patch.currentState.trim()
      : normalizedBase.currentState,
    completed: capList(
      appendUnique(normalizedBase.completed, patch.completed),
      CHECKPOINT_STATE_LIMITS.completed,
      true,
    ),
    inProgress: capList(
      patch.inProgress !== undefined
        ? normalizeStringArray(patch.inProgress)
        : normalizedBase.inProgress,
      CHECKPOINT_STATE_LIMITS.inProgress,
      false,
    ),
    blocked: capList(
      patch.blocked !== undefined ? normalizeStringArray(patch.blocked) : normalizedBase.blocked,
      CHECKPOINT_STATE_LIMITS.blocked,
      false,
    ),
    nextActions: capList(
      patch.nextActions !== undefined
        ? normalizeStringArray(patch.nextActions)
        : normalizedBase.nextActions,
      CHECKPOINT_STATE_LIMITS.nextActions,
      false,
    ),
    constraints: capList(
      appendUnique(remainingConstraints, incomingConstraints),
      CHECKPOINT_STATE_LIMITS.constraints,
      true,
    ),
  };
}

export function applyDeltaPatch(
  patch: CheckpointDeltaPatch | undefined,
  narrative?: string,
): CheckpointDelta {
  const delta = emptyCheckpointDelta();
  if (patch) {
    delta.decisions = capList(
      normalizeStringArray(patch.decisions),
      CHECKPOINT_DELTA_LIMITS.decisions,
      false,
    );
    delta.rejectedApproaches = capList(
      normalizeStringArray(patch.rejectedApproaches),
      CHECKPOINT_DELTA_LIMITS.rejectedApproaches,
      false,
    );
    delta.failuresAndFixes = capList(
      normalizeStringArray(patch.failuresAndFixes),
      CHECKPOINT_DELTA_LIMITS.failuresAndFixes,
      false,
    );
    delta.importantEvents = capList(
      normalizeStringArray(patch.importantEvents),
      CHECKPOINT_DELTA_LIMITS.importantEvents,
      true,
    );
    delta.filesChanged = capList(
      normalizeStringArray(patch.filesChanged),
      CHECKPOINT_DELTA_LIMITS.filesChanged,
      false,
    );
    const verification = normalizeVerification(patch.verification);
    delta.verification = {
      testsPassed: capList(verification.testsPassed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsFailed: capList(verification.testsFailed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsNotRun: capList(verification.testsNotRun, CHECKPOINT_DELTA_LIMITS.verification, true),
    };
    delta.openQuestions = capList(
      normalizeStringArray(patch.openQuestions),
      CHECKPOINT_DELTA_LIMITS.openQuestions,
      false,
    );
  }
  if (narrative?.trim()) {
    const event = narrative.trim();
    if (event && !delta.importantEvents.includes(event)) delta.importantEvents.push(event);
    delta.importantEvents = capList(
      delta.importantEvents,
      CHECKPOINT_DELTA_LIMITS.importantEvents,
      true,
    );
  }
  return delta;
}

/** Merge observer-produced state/delta; observer returns a complete snapshot. */
export function normalizeObserverCheckpoint(args: {
  state: unknown;
  delta: unknown;
  sourceEntryIds?: unknown;
}): { state: CheckpointState; delta: CheckpointDelta } {
  return {
    state: normalizeCheckpointState(args.state),
    delta: normalizeCheckpointDelta(args.delta),
  };
}
