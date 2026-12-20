# Checkpointed Session State

The observational-memory layer on this branch (`feat/checkpointed-compaction`) replaces the older Observer → Reflector → Dropper pipeline with **checkpointed session-state reconstruction**. A single structured observer maintains a rolling canonical state snapshot and bounded historical deltas across compaction cycles, so decisions, constraints, rejected approaches, and the next handoff survive 4–5+ compactions without LLM re-summarization of summaries.

The old three-worker implementation and its detailed contracts remain in the source tree for historical ledger/recall compatibility and tests, but `index.ts` does not register that pipeline. Current runtime behavior lives in `src/om/checkpoint/`.

## Core principle: forward-looking handoff

Compaction output is written for the future assistant with no transcript, not as a changelog or implementation diary:

- Prioritize **ordered next actions**, blockers, constraints/user corrections, decisions and rationale, rejected approaches, open questions, non-obvious discoveries, and pointers.
- Omit details rediscoverable from code/git/`recall`; deterministic appendix owns touched files, commits, git state, cwd, and timestamp. Historical checkpoint deltas keep `filesChanged[]` only as optional pointer/pin input; file paths are not repeated across every delta.
- `state.nextActions` is the heart of the handoff. `state.constraints` and `state.completed` carry durable requirements and continuation-relevant milestones; routine edit inventories are noise.
- Render canonical state with `Next actions`, `Blocked`, and `Constraints` before `Completed`; collapsed history keeps decisions/rejected approaches and recall pointers.

## Checkpoint observer

`src/om/checkpoint/observer.ts` runs a constrained single-pass agent loop whose only tool is `record_checkpoint` (`src/om/checkpoint/prompt.ts`):

```typescript
{
  state: {
    objective, currentState, completed[], inProgress[],
    blocked[], nextActions[], constraints[]
  },
  delta: {
    decisions[], rejectedApproaches[], importantEvents[],
    filesChanged[], verification: { testsPassed[], testsFailed[], testsNotRun[] },
    openQuestions[]
  },
  sourceEntryIds: string[], complete?: boolean
}
```

- **Coverage honesty:** the observer receives only uncovered source entries (serialized with `[Source entry id: <id>]` labels). Unknown cited ids are filtered; a call with no valid ids is rejected. `buildCoverageRange()` advances only over delivered entries: with `complete=true` the head prefix through the last delivered entry; with `complete=false` only the contiguous head prefix cited from the start. Failed/malformed observer runs never append a checkpoint or advance coverage.
- **Carry-forward guard:** incoming state is merged over the previous canonical state with `applyStatePatch()`, so earlier `completed` milestones and `constraints` are unioned rather than silently erased by a forgetful pass. Scalar objective/currentState replace when non-empty; `nextActions`/`blocked`/`inProgress` reflect the new pass.
- **Budgets:** `checkpointObserverBudget()` prices observer output allowance, static prompt overhead (measured once via `prompt-budget.ts` from the actual prompt/schema), turn headroom, prior-state preamble, and safety margin against the observer model window. `trimSerializedPrefix()` delivers the largest oldest-first source prefix that fits; leftovers stay uncovered for the next checkpoint/cycle. `runtime.lastObserverBudget` is reused for scheduling.
- **Fallback/cooldowns:** candidate resolution uses `Runtime.resolveModel()` (`observerModel` → `observerFallbackModels` → base `model` → session model only if `sessionFallback: true`). Retryable failures record cooldowns and try the next candidate; usage/model/thinking are stored on the checkpoint record as optional diagnostics.
- **Boundary note:** after a checkpoint commits, a small `blackhole-checkpoint` note tells the agent what is already covered and that a future `self_compact` should hand off only changes since that point.

## Checkpoint storage and scheduling

Each checkpoint is an immutable branch custom entry `om.checkpoint.recorded` (`OM_CHECKPOINT_RECORDED`) holding the `CheckpointRecord`. Validators fail closed (`isCheckpointRecord`); invalid/unknown entries are ignored. Because checkpoints are branch entries, fork/resume/branch navigation preserve them.

- `collectCheckpoints` / `latestCheckpoint` / `canonicalCheckpointState` fold branch order; the latest state is canonical.
- `uncoveredSourceEntries` starts after the latest compaction entry and after the latest checkpoint's `coversUpToId`, so each compaction cycle re-covers only new source entries while the canonical state rolls forward.
- **Observer scheduling** (`src/om/checkpoint/trigger.ts` / `store.ts`): checkpoints fire at fractions `0.3` and `0.55` of the effective compaction threshold, or earlier when uncovered tokens reach the observer's usable chunk budget (`observerSpacingTokens`). Auto scheduling is suppressed in `compaction: manual/off` and `compactionEngine: pi-default`; `/blackhole` drives the observer directly in manual flow.
- **Preparation notice:** at `0.68` of the effective threshold, once per session/compaction cycle, a `blackhole-compaction-notice` message asks the agent to prepare a forward-looking handoff and call `self_compact` when ready. Notice/steering text does not mutate the cached system prompt.

## `self_compact` tool

Always registered by `src/om/checkpoint/self-compact.ts` with a static schema/description (cache-safe). The tool handler never mutates session history mid-call:

1. **Validate harness-side:** rejects `compactionEngine: "pi-default"`, skipped providers, aborted runs, sibling tool calls in the same assistant batch, unavailable inline adapter, and no-new-source-content. Eligibility is `>= 50%` of the effective threshold unless a manual `/blackhole` request bypassed it.
2. **Store intent:** accepts a forward-looking `summary` plus optional `state`/`delta` patches; stores an idempotent, session-scoped `PendingSelfCompact` on the runtime and returns an ack. Duplicate calls return the existing request id.
3. **Execute at boundary:** `src/om/compaction-trigger.ts` handles the intent on `turn_end`, checks pending tool calls/retry backoff/in-flight state, appends an agent checkpoint (`source: "agent"`) once (idempotency marker survives transient retry), and runs `compactInlineAtTurnBoundary()` — the non-aborting inline path that keeps tool-call/result pairing and continues the same run.
4. **Failure/cancellation:** permanent adapter unavailability is classified once; transient failures retain the pending intent for retry after exponential backoff; cancellation clears the intent. If the run settles immediately after compaction without another turn, `agent_end` emits one synthetic `blackhole-compaction-continue` message; a later `turn_end` clears that one-shot marker so a normally continuing run is not restarted.

The hard-threshold backstop remains independent of the tool: threshold-triggered mid-run/`agent_end` compaction runs even if the agent never calls `self_compact`.

## Rendering compaction summaries

`src/om/checkpoint/render.ts` builds the replacement summary (preferred over VCC fallback whenever at least one checkpoint exists):

1. Visible session compaction ordinal: `Compaction: #N in session (M prior)`.
2. `[Session State]`: latest canonical state in forward-looking order, with a handoff instruction to continue from next actions and use code/git/recall for omitted detail.
3. `[Checkpoint History]`: newer blocks rendered with decisions/rejected approaches/events/verification/open questions; explicit supersession note that the latest `[Session State]` is canonical. Under the history token budget, oldest blocks are removed one at a time and replaced by a deterministic `[Checkpoint History — collapsed]` skeleton preserving checkpoint sequence, coverage range (and exact `@ #N` source anchors when lineage indices are known), plus up to three decisions and two rejected approaches — never an LLM rewrite.
4. `[Deterministic State]`: cwd/timestamp/git snapshot, deterministic `[Files — ...]` section (up to 20 paths by default), and `[Commits]` from VCC commit extraction. The file index is collected from branch tool calls (native tools, Bash mutations, nested calls, and arbitrary MCP/custom tools with path-like args) with lazy result-text handling so large read results are never materialized. Ranking combines log-damped edit/read counts, recency/LRU signal, and current git-dirty status; up to 4 paths referenced by the latest canonical state are pinned, and up to 2 early read-only document-like anchors (e.g. a starting plan doc) are reserved independent of frequency. Project-local paths render relative to cwd; others stay absolute. Overflow is explicit (`(+N more touched...)`). In append mode, files already shown in active prior segments are skipped and the next ranked unseen files are surfaced; replace mode always re-ranks the whole branch. VCC `[Files And Changes]` remains only a fallback when no branch file activity is available.
5. `[Fallback Summary]` appended by `before-compact.ts` when uncovered source entries remain alongside checkpoints.

When no checkpoints exist, `renderCheckpointCompactionSummary()` returns `undefined` and `session_before_compact` uses VCC `compile()` as the emergency fallback. `compactionSummaryMode: "append"` stays the default; append-mode segments use the checkpoint summary when available.

Source anchors use exact cited source-entry indices (`formatSourceAnchors`, coalesced ranges only) and remain resolvable through `recall`; historical `om.folded` details and sticky `mN` aliases stay readable for older sessions. See `tests/checkpoint-recall-compat.test.ts`.

## Threshold and context accounting

`src/om/context-accounting.ts` and `model-budget.ts`:

- Effective threshold = `min(compactAfterTokens cap?, ratio × window, window − compactReserveTokens?)`. `compactAfterRatio` replaces the preset ratio when set; otherwise the selected preset curve (`compactAfterPreset`, default built-in default) supplies it. A looser bound cannot disable a tighter one. Invalid/zero values act as unset.
- Context measurement prefers trusted provider usage from the latest assistant message for the active model (no later `model_change` invalidating it) plus trailing transcript estimate; otherwise falls back to a compaction-aware transcript estimate. Threshold recomputes per evaluation, so `/model` switches are picked up.
- Diagnostics expose tokens/source/window/threshold/ratio/candidates/fraction/self-compact eligibility in triggers, `self_compact`, checkpoint scheduling, status bar, and `/blackhole-memory`.

## Idle/cache-aware compaction (opt-in)

`src/om/checkpoint/idle.ts` defines the opt-in policy (`idleCompaction: false` by default, `idleCompactionMinFraction: 0.85`, optional `idleCompactionAfterMs`) and the `agent_settled` timer:

- Arm only when enabled, below normal ownership/mode/provider gates, persisted session, idle, at/above `idleCompactionMinFraction` of the effective threshold, and a delay is known. Delay is explicit `idleCompactionAfterMs` or the active model's `promptCache` TTL for the effective retention tier (`PI_CACHE_RETENTION=long|none|short`). Unknown TTL leaves it off.
- Cancel on `agent_start`, `session_start`/`session_shutdown`, `session_compact`, or abort. Re-evaluate context pressure, eligibility, in-flight/pending `self_compact` state, and generation/session identity before firing.
- Firing calls `ctx.compact()` through the normal hook pipeline, which renders existing checkpoints/VCC fallback deterministically — **no extra model call**. If guaranteed savings/behavior aren't met, prefer leaving it off; it is an economic timing optimization, not cache preservation.

## Evaluation harness

`src/om/checkpoint/eval.ts` is a network-free fixture runner and probe scorer:

- `scoreProbe` / `scoreProbes`: case/whitespace-normalized substring checks for required facts plus forbidden phrases.
- `runEvalChain`: feeds fixture cycles through an injected observer (offline fake or real provider), builds coverage-valid checkpoints and compaction entries, renders summaries, scores probes per cycle, and aggregates `observerRuns`, provider `calls`, `failedCalls`, input/output/cache tokens, latency, and cost from `model.cost` rates (`estimateUsageCostUsd`).
- Fixture `tests/fixtures/checkpoint-eval-chain.json` has five cycles and cumulative probes for early constraints, rejected approaches, exact error strings, rationale, and final next action.
- `tests/checkpoint-eval.test.ts` exercises offline scoring/runner/metrics. `tests/checkpoint-live-eval.test.ts` is gated behind `PI_BLACKHOLE_LIVE_EVAL=1` and the `PI_BLACKHOLE_EVAL_*` env vars, runs the real observer chain, and logs checkpoint metrics plus a deterministic VCC-compile baseline comparison.

## Historical ledger compatibility

The old ledger (`src/om/ledger/`), fold/projection/aliases, `/blackhole-export`, and recall read paths stay intact so existing sessions continue working. Sticky `mN` aliases derive from immutable `om.folded` details on lineage compactions; legacy records without new fields load unchanged. Checkpoint output adds new sections rather than changing VCC parsing, and before-compact fallback strips recall/OM notes before appending deterministic sections. Legacy worker modules (`consolidation.ts`, `shutdown-observe.ts`, `agents/{observer,reflector,dropper}`) are currently dormant and scheduled for review/trimming in the plan document; `prompt-budget.ts` and `source-chunking.ts` were kept/extracted because the checkpoint observer uses them.
