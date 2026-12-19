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
  /** Forced manual /blackhole flow can bypass the 50% eligibility gate. */
  manual?: boolean;
  /** Runtime-only idempotency marker: this intent already appended its checkpoint. */
  checkpointRecorded?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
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
    completed: normalizeStringArray(value.completed),
    inProgress: normalizeStringArray(value.inProgress),
    blocked: normalizeStringArray(value.blocked),
    nextActions: normalizeStringArray(value.nextActions),
    constraints: normalizeStringArray(value.constraints),
  };
}

export function normalizeCheckpointDelta(value: unknown): CheckpointDelta {
  if (!isRecord(value)) return emptyCheckpointDelta();
  return {
    decisions: normalizeStringArray(value.decisions),
    rejectedApproaches: normalizeStringArray(value.rejectedApproaches),
    importantEvents: normalizeStringArray(value.importantEvents),
    filesChanged: normalizeStringArray(value.filesChanged),
    verification: normalizeVerification(value.verification),
    openQuestions: normalizeStringArray(value.openQuestions),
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
 * Apply an agent-provided patch onto the canonical state. Scalar fields
 * replace when non-empty; list fields append unique entries so earlier
 * completed work and constraints are never silently erased by a delta update.
 */
export function applyStatePatch(
  base: CheckpointState,
  patch: CheckpointStatePatch | undefined,
): CheckpointState {
  if (!patch) return base;
  const appendUnique = (existing: string[], incoming: string[] | undefined): string[] => {
    if (!incoming) return existing;
    const seen = new Set(existing);
    const out = [...existing];
    for (const raw of incoming) {
      const value = raw.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  };
  return {
    objective: patch.objective?.trim() ? patch.objective.trim() : base.objective,
    currentState: patch.currentState?.trim() ? patch.currentState.trim() : base.currentState,
    completed: appendUnique(base.completed, patch.completed),
    inProgress:
      patch.inProgress !== undefined ? normalizeStringArray(patch.inProgress) : base.inProgress,
    blocked: patch.blocked !== undefined ? normalizeStringArray(patch.blocked) : base.blocked,
    nextActions:
      patch.nextActions !== undefined ? normalizeStringArray(patch.nextActions) : base.nextActions,
    constraints: appendUnique(base.constraints, patch.constraints),
  };
}

export function applyDeltaPatch(
  patch: CheckpointDeltaPatch | undefined,
  narrative?: string,
): CheckpointDelta {
  const delta = emptyCheckpointDelta();
  if (patch) {
    delta.decisions = normalizeStringArray(patch.decisions);
    delta.rejectedApproaches = normalizeStringArray(patch.rejectedApproaches);
    delta.importantEvents = normalizeStringArray(patch.importantEvents);
    delta.filesChanged = normalizeStringArray(patch.filesChanged);
    delta.verification = normalizeVerification(patch.verification);
    delta.openQuestions = normalizeStringArray(patch.openQuestions);
  }
  if (narrative?.trim()) {
    const event = narrative.trim();
    if (!delta.importantEvents.includes(event)) delta.importantEvents.push(event);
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
