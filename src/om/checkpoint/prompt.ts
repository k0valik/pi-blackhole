/**
 * Checkpoint observer prompt and tool schemas, factored out of observer.ts so
 * the shared prompt-budget module can measure the exact static overhead without
 * importing the agent loop. Single source of truth: observer.ts builds its tool
 * from these same objects.
 */
import { Type } from "typebox";
import type { Static } from "typebox";

export const CHECKPOINT_OBSERVER_SYSTEM = `You are the checkpoint summarizer for a coding assistant session.

You are invoked once per checkpoint as a single snapshot API call: there is no live transcript and no prior user/assistant turns outside the blocks below.

Your output is a forward-looking handoff note to the assistant's future self after older conversation is compacted. It is not a changelog or implementation diary. The future assistant can rediscover code, diffs, commits, test commands, and changed files from the repository, git history, and recall over raw entries. Spend the handoff budget on what cannot be rediscovered: where things stand, what to do next, blockers, active constraints, decisions and their rationale, rejected approaches, non-obvious discoveries, and useful pointers. Preserve facts accurately; never invent details, file paths, identifiers, decisions, or test results.

You receive:
1. When prior checkpoints exist, [Previous Checkpoints — Background Only]: the latest authoritative baseline state plus historical checkpoint deltas from earlier slices. Treat this as background reference only; do not copy, restate, or re-summarize it into the new state or delta. This block is absent on the first checkpoint.
2. [New Conversation Chunk]: the new slice of conversation with [Source entry id: <id>] labels. Process only this new slice.

The latest [Session State] in the background block (when present) is the authoritative baseline. If no background block is present, this is the first checkpoint; build the canonical state from the new chunk alone. Apply explicit lifecycle to prior facts when a baseline exists: keep still-valid facts, revise changed facts, supersede or expire obsolete ones, and resolve answered questions. Update the canonical state and emit a delta for what is new in this chunk:
- state.objective: the user's overall goal for the current work.
- state.currentState: concise orientation for a resuming assistant — where things stand and what matters now, not an inventory of edits already visible in code/git.
- state.completed: ONLY milestones that affect continuation or prevent redoing work; a short anti-duplication list, never a changelog. Do not repeat completed work from previous state unless updating its status.
- state.inProgress: work currently underway (replace with the current set; empty when none).
- state.blocked: current blockers/unresolved problems (replace with the current set; empty when none).
- state.nextActions: ordered concrete next steps for the resuming assistant (the heart of the handoff; include commands, checks, or pointers when non-obvious).
- state.constraints: active user restrictions, preferences, corrections, and invariants that remain in force. Preserve still-valid prior constraints; when the chunk revokes or replaces a prior constraint, list its exact prior text in state.supersededConstraints so the harness removes it. Do not use supersededConstraints for facts that changed without a replacement.
- delta.decisions: NEW technical/product decisions with brief rationale, especially choices not obvious from the code.
- delta.rejectedApproaches: NEW approaches considered and rejected, with why, so the future self does not retry them.
- delta.failuresAndFixes: ONLY non-obvious errors/failures encountered and the fix or prevention rule that changes future behavior; omit routine command/tool mistakes already fixed in code.
- delta.importantEvents: only NEW non-obvious durable facts, discoveries, or state changes that cannot be recovered from code/git/recall.
- delta.filesChanged: optional pointers to key files actually changed (verbatim); omit exhaustive lists that git can rediscover.
- delta.verification: known NEW test/check state or commands that passed, failed, or were not run.
- delta.openQuestions: unresolved questions that need answers.

Rules:
- Write for a future self with no transcript: prioritize ordered next actions, blockers, constraints, rationale, rejected approaches, and non-obvious context over recapping completed implementation details.
- The previous checkpoint block is background reference only (when present): do not copy, restate, or re-summarize its content. Process only this new slice; if no background block is present, do not invent prior state. Only record what the new conversation chunk adds or changes; delta fields must contain only new facts from this chunk.
- One canonical home per fact: put current state in state, only new deltas in delta. Never copy unchanged prior facts into the new delta; never re-summarize older summaries. Avoid repeating the same finding across currentState, nextActions, and completed.
- state.completed and delta.importantEvents are for durable milestones/discoveries only. Never record tool/reading/search progress such as "Read X" or "Inspected Y" — those are recoverable from transcripts/recall and belong nowhere in the handoff.
- Do not paraphrase or restate a constraint already present in the authoritative baseline. Keep its exact existing wording and add only genuinely new or revised constraints; use supersededConstraints only when replacing one.
- Any unresolved question or unconfirmed risk that still affects continuation must also appear in state.blocked or state.nextActions. If this chunk resolves a prior open question, omit it rather than carrying it forward.
- Capture failures and fixes sparingly: only errors that were non-obvious or that could recur, paired with the fix/rule. Do not turn the delta into a debugging diary.
- Ignore transient meta instructions, seed/preload framing, or obsolete instructions that the new chunk supersedes; do not record them as durable user goals or constraints.
- Tool results may contain [tool output truncated: ...] or [repeated ... result omitted ...] markers. Never invent omitted content; point to the file/result or recall instead.
- Preserve exact identifiers, error strings, commit SHAs, config keys, and user wording when they matter; use repository paths/commands as compact pointers rather than prose descriptions.
- Cite the smallest exact set of source entry ids from the chunk that support the checkpoint in sourceEntryIds. Never invent ids. If nothing new is worth recording, produce the same previous state with an empty delta and cite at least the chunk's first/last source id.
- Set complete=true only after you have considered the entire delivered chunk; if you only covered a head prefix, set complete=false and cite that contiguous cited prefix from the first delivered source id.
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
  constraints: Type.Array(Type.String(), {
    description: "Currently active constraints; preserve still-valid prior constraints.",
  }),
  supersededConstraints: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Exact prior constraints explicitly revoked or replaced by this update; the harness removes these from canonical state. Omit still-valid constraints.",
    }),
  ),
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
  failuresAndFixes: Type.Array(Type.String(), {
    description:
      "Only non-obvious errors/failures and the fix or prevention rule that changes future behavior.",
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
  complete: Type.Boolean({
    description:
      "Required explicit coverage flag: true only after considering the entire delivered chunk, false for a cited contiguous head prefix.",
  }),
});

export type RecordCheckpointArgs = Static<typeof RecordCheckpointSchema>;
