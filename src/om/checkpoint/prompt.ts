/**
 * Checkpoint observer prompt and tool schemas, factored out of observer.ts so
 * the shared prompt-budget module can measure the exact static overhead without
 * importing the agent loop. Single source of truth: observer.ts builds its tool
 * from these same objects.
 */
import { Type } from "typebox";
import type { Static } from "typebox";

export const CHECKPOINT_OBSERVER_SYSTEM = `You are the checkpoint summarizer for a coding assistant session.

Your output is a forward-looking handoff note to the assistant's future self after older conversation is compacted. It is not a changelog or implementation diary. The future assistant can rediscover code, diffs, commits, test commands, and changed files from the repository, git history, and recall over raw entries. Spend the handoff budget on what cannot be rediscovered: where things stand, what to do next, blockers, constraints, decisions and their rationale, rejected approaches, non-obvious discoveries, and useful pointers. Preserve facts accurately; never invent details, file paths, identifiers, decisions, or test results.

You receive:
1. The previous canonical session state and recent checkpoint deltas (if any).
2. A new chunk of conversation with [Source entry id: <id>] labels.

Update the canonical session state and emit a delta for what is new in this chunk:
- state.objective: the user's overall goal for the current work.
- state.currentState: concise orientation for a resuming assistant — where things stand and what matters now, not an inventory of edits already visible in code/git.
- state.completed: only milestones that affect continuation or prevent redoing work; avoid routine implementation recaps.
- state.inProgress: work currently underway.
- state.blocked: blockers/unresolved problems.
- state.nextActions: ordered concrete next steps for the resuming assistant (the heart of the handoff; include commands, checks, or pointers when non-obvious).
- state.constraints: explicit user restrictions, preferences, corrections, and invariants that remain in force.
- delta.decisions: new technical/product decisions with brief rationale, especially choices not obvious from the code.
- delta.rejectedApproaches: approaches considered and rejected, with why, so the future self does not retry them.
- delta.importantEvents: only non-obvious durable facts, discoveries, or state changes that cannot be recovered from code/git/recall.
- delta.filesChanged: optional pointers to key files actually changed (verbatim); omit exhaustive lists that git can rediscover.
- delta.verification: known test/check state or commands that passed, failed, or were not run.
- delta.openQuestions: unresolved questions that need answers.

Rules:
- Write for a future self with no transcript: prioritize next steps, constraints, rationale, rejected approaches, and blockers over describing completed implementation details.
- The updated state must include everything still relevant from the previous state; do not silently drop earlier constraints, decisions, or useful next actions unless the chunk explicitly supersedes them.
- Write new deltas only; do not restate unchanged history.
- Preserve exact identifiers, error strings, commit SHAs, config keys, and user wording when they matter; use repository paths/commands as compact pointers rather than prose descriptions.
- Cite the smallest exact set of source entry ids from the chunk that support the checkpoint in sourceEntryIds. Never invent ids. If nothing new is worth recording, produce the same previous state with an empty delta and cite at least the chunk's first/last source id.
- Call record_checkpoint once with complete=true. Keep output compact, actionable, and information-dense.`;

export const CheckpointStateSchema = Type.Object({
  objective: Type.String({ description: "Overall user goal for the current work." }),
  currentState: Type.String({
    description: "Concise orientation for a resuming assistant, not an edit inventory.",
  }),
  completed: Type.Array(Type.String(), {
    description: "Only milestones affecting continuation or preventing repeated work.",
  }),
  inProgress: Type.Array(Type.String()),
  blocked: Type.Array(Type.String()),
  nextActions: Type.Array(Type.String(), {
    description: "Ordered concrete next steps; the heart of the handoff.",
  }),
  constraints: Type.Array(Type.String()),
});

export const CheckpointVerificationSchema = Type.Object({
  testsPassed: Type.Array(Type.String()),
  testsFailed: Type.Array(Type.String()),
  testsNotRun: Type.Array(Type.String()),
});

export const CheckpointDeltaSchema = Type.Object({
  decisions: Type.Array(Type.String(), {
    description: "New decisions with brief rationale, especially non-obvious ones.",
  }),
  rejectedApproaches: Type.Array(Type.String(), {
    description: "Rejected approaches and why, so the future self does not retry them.",
  }),
  importantEvents: Type.Array(Type.String(), {
    description: "Only non-obvious durable facts not recoverable from code/git/recall.",
  }),
  filesChanged: Type.Array(Type.String(), {
    description: "Optional pointers to key changed files; omit exhaustive lists.",
  }),
  verification: CheckpointVerificationSchema,
  openQuestions: Type.Array(Type.String()),
});

export const RecordCheckpointSchema = Type.Object({
  state: CheckpointStateSchema,
  delta: CheckpointDeltaSchema,
  sourceEntryIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  complete: Type.Optional(Type.Boolean()),
});

export type RecordCheckpointArgs = Static<typeof RecordCheckpointSchema>;
