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
  importantEvents: 12,
  filesChanged: 24,
  openQuestions: 8,
  verification: 8,
} as const;

/** Deterministic per-string caps so checkpoint text cannot wedge observer budgets. */
export const CHECKPOINT_STRING_LIMITS = {
  objective: 1_000,
  currentState: 2_000,
  item: 600,
  narrative: 4_000,
} as const;

const STRING_TRUNCATION_SUFFIX = " … [truncated]";

export function capCheckpointString(value: string, maxChars: number): string {
  const text = value.trim();
  if (maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars <= STRING_TRUNCATION_SUFFIX.length) return text.slice(0, maxChars);
  return (
    text.slice(0, maxChars - STRING_TRUNCATION_SUFFIX.length).trimEnd() + STRING_TRUNCATION_SUFFIX
  );
}

function capList(values: string[], max: number, newest: boolean): string[] {
  if (values.length <= max) return values;
  return newest ? values.slice(-max) : values.slice(0, max);
}

export interface CheckpointDeltaPatch {
  decisions?: string[];
  rejectedApproaches?: string[];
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

export function normalizeStringArray(value: unknown, maxItemChars?: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const normalized =
      maxItemChars && maxItemChars > 0 ? capCheckpointString(trimmed, maxItemChars) : trimmed;
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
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
    importantEvents: [],
    filesChanged: [],
    verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
    openQuestions: [],
  };
}

function normalizeVerification(value: unknown): CheckpointVerification {
  if (!isRecord(value)) return { testsPassed: [], testsFailed: [], testsNotRun: [] };
  const itemLimit = CHECKPOINT_STRING_LIMITS.item;
  return {
    testsPassed: normalizeStringArray(value.testsPassed, itemLimit),
    testsFailed: normalizeStringArray(value.testsFailed, itemLimit),
    testsNotRun: normalizeStringArray(value.testsNotRun, itemLimit),
  };
}

export function normalizeCheckpointState(value: unknown): CheckpointState {
  if (!isRecord(value)) return emptyCheckpointState();
  const itemLimit = CHECKPOINT_STRING_LIMITS.item;
  return {
    objective: isString(value.objective)
      ? capCheckpointString(value.objective, CHECKPOINT_STRING_LIMITS.objective)
      : "",
    currentState: isString(value.currentState)
      ? capCheckpointString(value.currentState, CHECKPOINT_STRING_LIMITS.currentState)
      : "",
    completed: capList(
      normalizeStringArray(value.completed, itemLimit),
      CHECKPOINT_STATE_LIMITS.completed,
      true,
    ),
    inProgress: capList(
      normalizeStringArray(value.inProgress, itemLimit),
      CHECKPOINT_STATE_LIMITS.inProgress,
      false,
    ),
    blocked: capList(
      normalizeStringArray(value.blocked, itemLimit),
      CHECKPOINT_STATE_LIMITS.blocked,
      false,
    ),
    nextActions: capList(
      normalizeStringArray(value.nextActions, itemLimit),
      CHECKPOINT_STATE_LIMITS.nextActions,
      false,
    ),
    constraints: capList(
      normalizeStringArray(value.constraints, itemLimit),
      CHECKPOINT_STATE_LIMITS.constraints,
      true,
    ),
  };
}

export function normalizeCheckpointDelta(value: unknown): CheckpointDelta {
  if (!isRecord(value)) return emptyCheckpointDelta();
  const itemLimit = CHECKPOINT_STRING_LIMITS.item;
  const verification = normalizeVerification(value.verification);
  return {
    decisions: capList(
      normalizeStringArray(value.decisions, itemLimit),
      CHECKPOINT_DELTA_LIMITS.decisions,
      false,
    ),
    rejectedApproaches: capList(
      normalizeStringArray(value.rejectedApproaches, itemLimit),
      CHECKPOINT_DELTA_LIMITS.rejectedApproaches,
      false,
    ),
    importantEvents: capList(
      normalizeStringArray(value.importantEvents, itemLimit),
      CHECKPOINT_DELTA_LIMITS.importantEvents,
      true,
    ),
    filesChanged: capList(
      normalizeStringArray(value.filesChanged, itemLimit),
      CHECKPOINT_DELTA_LIMITS.filesChanged,
      false,
    ),
    verification: {
      testsPassed: capList(verification.testsPassed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsFailed: capList(verification.testsFailed, CHECKPOINT_DELTA_LIMITS.verification, true),
      testsNotRun: capList(verification.testsNotRun, CHECKPOINT_DELTA_LIMITS.verification, true),
    },
    openQuestions: capList(
      normalizeStringArray(value.openQuestions, itemLimit),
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
  const itemLimit = CHECKPOINT_STRING_LIMITS.item;
  const appendUnique = (existing: string[], incoming: string[] | undefined): string[] => {
    if (!incoming) return existing;
    const seen = new Set(existing);
    const out = [...existing];
    for (const value of normalizeStringArray(incoming, itemLimit)) {
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  };
  const superseded = new Set(
    normalizeStringArray(patch.supersededConstraints).flatMap((constraint) => [
      constraint,
      capCheckpointString(constraint, itemLimit),
    ]),
  );
  const isSuperseded = (constraint: string): boolean =>
    superseded.has(constraint) || superseded.has(capCheckpointString(constraint, itemLimit));
  const remainingConstraints =
    superseded.size > 0
      ? normalizedBase.constraints.filter((constraint) => !isSuperseded(constraint))
      : normalizedBase.constraints;
  const incomingConstraints =
    patch.constraints !== undefined
      ? normalizeStringArray(patch.constraints, itemLimit).filter(
          (constraint) => !isSuperseded(constraint),
        )
      : undefined;
  return {
    objective: patch.objective?.trim()
      ? capCheckpointString(patch.objective, CHECKPOINT_STRING_LIMITS.objective)
      : normalizedBase.objective,
    currentState: patch.currentState?.trim()
      ? capCheckpointString(patch.currentState, CHECKPOINT_STRING_LIMITS.currentState)
      : normalizedBase.currentState,
    completed: capList(
      appendUnique(normalizedBase.completed, patch.completed),
      CHECKPOINT_STATE_LIMITS.completed,
      true,
    ),
    inProgress: capList(
      patch.inProgress !== undefined
        ? normalizeStringArray(patch.inProgress, itemLimit)
        : normalizedBase.inProgress,
      CHECKPOINT_STATE_LIMITS.inProgress,
      false,
    ),
    blocked: capList(
      patch.blocked !== undefined
        ? normalizeStringArray(patch.blocked, itemLimit)
        : normalizedBase.blocked,
      CHECKPOINT_STATE_LIMITS.blocked,
      false,
    ),
    nextActions: capList(
      patch.nextActions !== undefined
        ? normalizeStringArray(patch.nextActions, itemLimit)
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
  const itemLimit = CHECKPOINT_STRING_LIMITS.item;
  if (patch) {
    delta.decisions = capList(
      normalizeStringArray(patch.decisions, itemLimit),
      CHECKPOINT_DELTA_LIMITS.decisions,
      false,
    );
    delta.rejectedApproaches = capList(
      normalizeStringArray(patch.rejectedApproaches, itemLimit),
      CHECKPOINT_DELTA_LIMITS.rejectedApproaches,
      false,
    );
    delta.importantEvents = capList(
      normalizeStringArray(patch.importantEvents, itemLimit),
      CHECKPOINT_DELTA_LIMITS.importantEvents,
      true,
    );
    delta.filesChanged = capList(
      normalizeStringArray(patch.filesChanged, itemLimit),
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
      normalizeStringArray(patch.openQuestions, itemLimit),
      CHECKPOINT_DELTA_LIMITS.openQuestions,
      false,
    );
  }
  if (narrative?.trim()) {
    const event = capCheckpointString(narrative, itemLimit);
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
