# Checkpointed Session State

The observational-memory layer on this branch (`feat/checkpointed-compaction`) replaces the older Observer → Reflector → Dropper pipeline with **checkpointed session-state reconstruction**. A single structured observer maintains a rolling canonical state snapshot and bounded historical deltas across compaction cycles, so decisions, constraints, rejected approaches, and the next handoff survive 4–5+ compactions without LLM re-summarization of summaries.

The old three-worker implementation and its detailed contracts remain in the source tree for historical ledger/recall compatibility and tests, but `index.ts` does not register that pipeline. Current runtime behavior lives in `src/om/checkpoint/`.

## Core principle: forward-looking handoff

Compaction output is written for the future assistant with no transcript, not as a changelog or implementation diary:

- Prioritize **ordered next actions**, blockers, active constraints/user corrections, decisions and rationale, rejected approaches, open questions, non-obvious discoveries, and pointers.
- Apply explicit lifecycle to canonical facts: keep still-valid facts, revise changed facts, resolve answered questions, and retire revoked/replaced constraints via `state.supersededConstraints`. Old history does not compete with the latest canonical state.
- Omit details rediscoverable from code/git/`recall`; deterministic appendix owns touched files, commits, git state, cwd, and timestamp. Historical checkpoint deltas keep `filesChanged[]` only as optional pointer/pin input; file paths are not repeated across every delta.
- `state.nextActions` is the heart of the handoff. `state.constraints` and `state.completed` carry durable requirements and continuation-relevant milestones; routine edit inventories are noise.
- Render canonical state with `Next actions`, `Blocked`, and `Constraints` before `Completed`; collapsed history keeps decisions/rejected approaches and recall pointers.

## Checkpoint observer

`src/om/checkpoint/observer.ts` runs a constrained single-pass agent loop whose only tool is `record_checkpoint` (`src/om/checkpoint/prompt.ts`):

```typescript
{
  state: {
    objective, currentState, completed[], inProgress[],
    blocked[], nextActions[], constraints[], supersededConstraints?
  },
  delta: {
    decisions[], rejectedApproaches[], importantEvents[],
    filesChanged[], verification: { testsPassed[], testsFailed[], testsNotRun[] },
    openQuestions[]
  },
  sourceEntryIds: string[], complete: boolean
}
```

- **Coverage honesty:** the observer receives only uncovered source entries (serialized with `[Source entry id: <id>]` labels). Unknown cited ids are filtered; a call with no valid ids is rejected. `complete` is required and validated explicitly: `buildCoverageRange()` advances only over delivered entries; with `complete=true` the head prefix through the last delivered entry, with `complete=false` only the contiguous head prefix cited from the start, and an incomplete chunk with no cited head prefix fails closed (`undefined`) rather than fabricating coverage. Missing `complete` is rejected instead of defaulting to full coverage; persisted `sourceEntryIds` records the delivered coverage range. Failed/malformed observer runs never append a checkpoint or advance coverage.
- **Carry-forward + explicit supersession:** incoming state is merged over the previous canonical state with `applyStatePatch()`, so earlier `completed` milestones and `constraints` are unioned rather than silently erased by a forgetful pass. Scalar objective/currentState replace when non-empty; `nextActions`/`blocked`/`inProgress` reflect the new pass. `state.supersededConstraints` lists exact prior constraint strings to remove; a superseded string is excluded even if repeated in incoming constraints, and unknown entries are harmless.
- **Deterministic list caps and intact strings:** canonical lists normalize to `completed 20` (newest), `inProgress 8`, `blocked 8`, `nextActions 12`, `constraints 24` (newest; oldest evicted at the cap), enforced by both normalization and `applyStatePatch()`. Observer and agent delta lists cap at `decisions 12`, `rejectedApproaches 8`, `importantEvents 12` (newest), `filesChanged 24`, `openQuestions 8`, and `verification 8` per list (newest); narrative appended by an agent handoff is included in `importantEvents` under the same cap. Strings are preserved verbatim in persisted records (live fixture narrative/event items reach ~2,910 chars) and are bounded only when rendered into prompts/summaries, with recall pointers to the intact record.
- **Budgets:** `checkpointObserverBudget()` prices observer output allowance, static prompt overhead (measured once via `prompt-budget.ts` from the actual prompt/schema), turn headroom, prior-state preamble, and safety margin against the observer model window. The output allowance is additionally capped by `checkpointSummaryBudgetTokens()` (see rendering). The rendered previous-checkpoint background has no fixed token cap: it scales with the usable observer input, includes the latest canonical baseline plus every previous checkpoint delta when they fit, and reserves at least 25% of usable input for the new slice (with a 512-token floor / tiny-window share). Under pressure newest deltas survive and older ones are replaced by an omission note naming their checkpoint record ids for `recall`; if even the baseline does not fit it is prefix-bounded with a record-id recall marker. The persisted checkpoint strings remain untouched. `trimSerializedPrefix()` delivers the largest oldest-first source prefix that fits; leftovers stay uncovered for the next checkpoint/cycle. `runtime.lastObserverBudget` is reused for scheduling. A serialized head entry that still exceeds the usable budget fails with `oversized_source_entry` rather than sending an over-budget prompt.
- **Observer prompt separation:** on later checkpoints the observer receives `[Previous Checkpoints — Background Only]` containing `[Previous Canonical State — Authoritative Baseline]` and `[Previous Checkpoint Deltas — Background Only]` (with per-record ids), then the new chunk explicitly marked as the only slice to process. On the first checkpoint the background block is omitted entirely (no placeholder), and the prompt says to build state from the new chunk alone. The system prompt frames the observer as a single snapshot API call with no live transcript and conditionally instructs it that prior checkpoints are background only: do not copy, repeat, or re-summarize them; update only what the new chunk adds or changes.
- **Observer input digest:** observer-only serialization treats tool results above `observerToolResultMaxChars` (default `10000`, `0` disables truncation) as large and keeps only their leading and trailing ~20% edges with omitted char/token counts and a `recall` pointer; identical large results repeated within one chunk are collapsed to an omission marker. Marker presence warns the observer not to invent omitted bytes. Image blocks are rendered as compact references without base64 data — `[image: <path> (<mime>)]` when a path/mime is known, otherwise `[image: <mime>]` or `[image]` — and `read` tool-result images inherit the path from their matching `read` tool call, including when the call was in an earlier chunk. Recall rendering uses the same compact image form. Main-session conversation images are unchanged.
- **Fallback/cooldowns and turn cap:** candidate resolution uses `Runtime.resolveModel()` (`observerModel` → `observerFallbackModels` → base `model` → session model only if `sessionFallback: true`). Retryable failures record cooldowns and try the next candidate; usage/model/thinking are stored on the checkpoint record as optional diagnostics. The observer agent loop honors configured `agentMaxTurns` (falling back to `4` only when the runtime value is unset).
- **Boundary note and steering:** after a checkpoint commits, a small `blackhole-checkpoint` note (`deliverAs: "steer"`) tells the agent what is already covered, to hand off only changes since that point, to stop new work when compaction is near and call `self_compact`, and to retire revoked constraints via `state.supersededConstraints`.

## Checkpoint storage and scheduling

Each checkpoint is an immutable branch custom entry `om.checkpoint.recorded` (`OM_CHECKPOINT_RECORDED`) holding the `CheckpointRecord`. Validators fail closed (`isCheckpointRecord`); invalid/unknown entries are ignored. Because checkpoints are branch entries, fork/resume/branch navigation preserve them.

- `collectCheckpoints` / `latestCheckpoint` / `canonicalCheckpointState` fold branch order; the latest state is canonical.
- `uncoveredSourceEntries` starts after the latest compaction entry and after the latest checkpoint's `coversUpToId`, so each compaction cycle re-covers only new source entries while the canonical state rolls forward.
- **Observer scheduling** (`src/om/checkpoint/trigger.ts` / `store.ts`): checkpoints fire at configured fractions of the effective compaction threshold (`checkpointFractions`, default `[0.35, 0.55]`; invalid values filtered, deduplicated, sorted ascending), or earlier when uncovered tokens reach the observer's usable chunk budget (`observerSpacingTokens`). Each committed checkpoint in a cycle consumes the next fraction slot. Auto scheduling is suppressed in `compaction: manual/off` and `compactionEngine: pi-default`; manual `/blackhole` runs the observer directly when `nextCheckpointDue` reports due before compacting.
- **Preparation notice:** at `0.68` of the effective threshold (`COMPACTION_NOTICE_FRACTION`), once per session/compaction cycle, a `blackhole-compaction-notice` message delivered as `steer` tells the agent to STOP new work and make its next action `self_compact` alone with a concise forward-looking handoff. Notice/steering text does not mutate the cached system prompt.
- **Writer serialization:** `Runtime` tracks an active checkpoint observer run. Compaction writers wait up to `observerGraceTimeoutMs` (default `30000`, `0` cancels immediately) for an already-started observer, letting it append its validated checkpoint first; after the grace timeout the observer is aborted and late appends are suppressed. Observer results snapshot the branch, then verify no competing checkpoint/compaction was appended and rebase sequence/state against the live branch before appending. New automatic observer launches are skipped while compaction is in flight or a `self_compact` intent is pending. If a grace-completed observer covered all entries while `self_compact` was queued, the agent checkpoint is still recorded by rebasing its coverage/state rather than dropping the handoff.

## `self_compact` tool

Always registered by `src/om/checkpoint/self-compact.ts` with a static schema/description (cache-safe). The tool handler never mutates session history mid-call:

1. **Validate harness-side:** rejects `compactionEngine: "pi-default"`, skipped providers, aborted runs, sibling tool calls in the same assistant batch, unavailable inline adapter, and no-new-source-content only when no prior checkpoint exists (a background observer covering the latest source does not discard a queued handoff). Eligibility is `>= 50%` of the effective threshold.
2. **Store intent:** accepts a forward-looking `summary` plus optional `state`/`delta` patches (including `state.supersededConstraints`); stores an idempotent `PendingSelfCompact` with the active branch entry-id snapshot on the runtime and returns an ack. Duplicate calls return the existing request id.
3. **Execute at boundary:** `src/om/compaction-trigger.ts` handles the intent on `turn_end`, drops it if the same-session branch changed (for example `/tree` navigation), waits for an active observer within `observerGraceTimeoutMs`, checks pending tool calls/retry backoff/in-flight state, appends an agent checkpoint (`source: "agent"`) once (idempotency marker survives transient retry), and runs `compactInlineAtTurnBoundary()` — the non-aborting inline path that keeps tool-call/result pairing and continues the same run.
4. **Failure/cancellation:** permanent adapter unavailability is classified once; transient failures retain the pending intent for retry after exponential backoff; cancellation clears the intent. If the run settles immediately after compaction without another turn, `agent_end` emits one synthetic `blackhole-compaction-continue` message (`deliverAs: "followUp"`); a later `turn_end` clears that one-shot marker so a normally continuing run is not restarted.

The hard-threshold backstop remains independent of the tool: at/above the threshold, mid-run `turn_end` compaction still runs inline even under `midRunCompaction: "off"` (which only suppresses below-threshold proactive work), and the settled `agent_end` path remains as backstop.

### Manual `/blackhole` compaction

In `compaction: "manual"`, `/blackhole` keeps the command's manual compact behavior while using checkpoints when available. It first waits up to `observerGraceTimeoutMs` for any already-started observer; then, if `nextCheckpointDue` is due, runs the observer synchronously; then flushes legacy pending memory entries and calls `ctx.compact()`. Existing checkpoints render immediately; with none, VCC `compile()` is the fallback. After `onComplete`, it either sends the supplied follow-up prompt via `sendUserMessage` or, with no follow-up, sends a `blackhole-compaction-continue` steering message (`triggerTurn: true`, `deliverAs: "steer"`) telling the agent to continue from the updated state. No pre-compaction steering request is emitted, so the branch order is tail → compaction summary → continuation steer. The direct command sets `compactInFlight` during the attempt and clears it on completion/error.

## Rendering compaction summaries

`src/om/checkpoint/render.ts` builds the replacement summary (preferred over VCC fallback whenever at least one checkpoint exists):

1. Visible session compaction ordinal: `Compaction: #N in session (M prior)`.
2. `[Session State]`: latest canonical state in forward-looking order, with its 12-hex checkpoint record id and a handoff instruction to continue from next actions and use code/git/recall for omitted detail. Capped at ~45% of `checkpointSummaryMaxTokens` when a summary budget applies; the truncation marker names the record id to open through `recall`.
3. `[Checkpoint History]`: newer blocks rendered with checkpoint record id, decisions/rejected approaches/events/verification/open questions; explicit supersession note that the latest `[Session State]` is canonical. Under the history token budget (explicit or ~20% of summary budget, default `6000` when uncapped), oldest blocks are removed one at a time and replaced by a deterministic `[Checkpoint History — collapsed]` skeleton preserving checkpoint sequence, record id, coverage range (and exact `@ #N` source anchors when lineage indices are known), plus up to three decisions and two rejected approaches — never an LLM rewrite. At most 8 detailed skeletons survive (`MAX_COLLAPSED_SKELETONS`); older checkpoints aggregate into one deterministic recall-pointer line listing record ids (bounded when very large), and collapsed highlights are capped at 600 chars. Opening a checkpoint record id through `recall` returns the full persisted state, delta, narrative, and verification.
4. `[Deterministic State]`: cwd/timestamp/git snapshot, deterministic `[Files — ...]` section (up to 20 paths by default), and `[Commits]` from VCC commit extraction. The file index is collected from branch tool calls (native tools, Bash mutations, nested calls, and arbitrary MCP/custom tools with path-like args) with lazy result-text handling so large read results are never materialized. Ranking combines log-damped edit/read counts, recency/LRU signal, and current git-dirty status; up to 4 paths referenced by the latest canonical state are pinned, and up to 2 early read-only document-like anchors (e.g. a starting plan doc) are reserved independent of frequency. Project-local paths render relative to cwd; others stay absolute. Overflow is explicit (`(+N more touched...)`). In append mode, files already shown in active prior segments are skipped and the next ranked unseen files are surfaced; replace mode always re-ranks the whole branch. VCC `[Files And Changes]` remains only a fallback when no branch file activity is available.
5. `[Fallback Summary]` appended by `before-compact.ts` when uncovered source entries remain alongside checkpoints.

`checkpointSummaryMaxTokens` defaults to `0`, deriving `clamp(floor(0.12 × effective threshold), 1500, 40000)` (fallback `6000` when unknown). Before rendering, up to 30% of this budget is reserved for the uncovered-tail `[Fallback Summary]` (capped with its own deterministic marker), so a near-budget checkpoint cannot prefix-truncate the fallback away; the checkpoint section renders under the remainder. The rendered checkpoint summary and combined summary + fallback are deterministically fitted to this cap with a recall truncation marker; trailing sections can be dropped when over budget. When no checkpoints exist, `renderCheckpointCompactionSummary()` returns `undefined` and `session_before_compact` uses VCC `compile()` as the emergency fallback. `compactionSummaryMode: "append"` stays the default; append-mode segments use the checkpoint summary when available.

Source anchors use exact cited source-entry indices (`formatSourceAnchors`, coalesced ranges only) and remain resolvable through `recall`; checkpoint record ids open full closed state/deltas, and historical `om.folded` details and sticky `mN` aliases stay readable for older sessions. See `tests/checkpoint-recall-compat.test.ts`.

### Retained tail bounds

For `tailBehavior: "minimal"` and `"pi-default"`, `src/core/tail-retention.ts` bounds the raw tail kept after the cut to `25%` of the effective compaction threshold (`TAIL_RETENTION_BUDGET_FRACTION = 0.25`) so a huge pasted prompt, thinking block, or tool output cannot make every compaction reclaim only a small slice. The deterministic projection is persisted on compaction details (`retainedTailProjection`) and replayed by the `context` hook without changing session entries, recall data, or tool-call/result pairing. It strips assistant thinking blocks newest-first, then omits older non-protected text blocks oldest-first, and only then truncates the last user message and last assistant output head+tail if still over budget; every edit carries a `recall` pointer to the full entry. Existing persisted tool-output omissions are applied first and counted at their projected cost. `tailBehavior: "unobserved"` and pressure-bridged tails keep their existing contracts.

## Threshold and context accounting

`src/om/context-accounting.ts` and `model-budget.ts`:

- Effective threshold = `min(compactAfterTokens cap?, ratio × window, window − compactReserveTokens?)`. `compactAfterRatio` replaces the preset ratio when set; otherwise the selected preset curve (`compactAfterPreset`, default built-in default) supplies it. A looser bound cannot disable a tighter one. Invalid/zero values act as unset.
- Context measurement prefers trusted provider usage from the latest assistant message for the active model (no later `model_change` invalidating it) plus trailing transcript estimate; otherwise falls back to a compaction-aware transcript estimate. Threshold recomputes per evaluation, so `/model` switches are picked up.
- Diagnostics expose tokens/source/window/threshold/ratio/candidates/fraction/self-compact eligibility in triggers, `self_compact`, checkpoint scheduling, status bar, and `/blackhole-memory`.

## Idle/cache-aware compaction (opt-in)

`src/om/checkpoint/idle.ts` defines the opt-in policy (`idleCompaction: false` by default, `idleCompactionMinFraction: 0.85`, optional `idleCompactionAfterMs`) and the `agent_settled` timer:

- Arm only when enabled, below normal ownership/mode/provider gates, persisted session, idle, at/above `idleCompactionMinFraction` of the effective threshold, and a delay is known. Delay is explicit `idleCompactionAfterMs` or the active model's `promptCache` TTL for the effective retention tier (`PI_CACHE_RETENTION=long|none|short`). Unknown TTL leaves it off.
- Cancel on `agent_start`, `session_start`/`session_shutdown`, `session_compact`, or abort. Re-evaluate context pressure, eligibility, in-flight/pending `self_compact` state, and generation/session identity before firing.
- Firing sets `compactInFlight`, waits for an active observer checkpoint up to `observerGraceTimeoutMs`, then calls `ctx.compact()` through the normal hook pipeline, which renders existing checkpoints/VCC fallback deterministically — **no extra model call**. Explicit delay config above `2,147,483,647` is rejected and runtime delay resolution clamps to Node's timer limit. If guaranteed savings/behavior aren't met, prefer leaving it off; it is an economic timing optimization, not cache preservation.

## Evaluation harness

`src/om/checkpoint/eval.ts` is a network-free fixture runner and probe scorer:

- `scoreProbe` / `scoreProbes`: case/whitespace-normalized substring checks for required facts plus forbidden phrases.
- `runEvalChain`: feeds fixture cycles through an injected observer (offline fake or real provider), builds coverage-valid checkpoints and compaction entries, renders summaries, scores probes per cycle, and aggregates `observerRuns`, provider `calls`, `failedCalls`, input/output/cache tokens, latency, and cost from `model.cost` rates (`estimateUsageCostUsd`).
- Fixture `tests/fixtures/checkpoint-eval-chain.json` has five cycles and cumulative probes for early constraints, rejected approaches, exact error strings, rationale, and final next action.
- `tests/checkpoint-eval.test.ts` exercises offline scoring/runner/metrics. `tests/checkpoint-live-eval.test.ts` is gated behind `PI_BLACKHOLE_LIVE_EVAL=1` and the `PI_BLACKHOLE_EVAL_*` env vars, runs the real observer chain, and logs checkpoint metrics plus a deterministic VCC-compile baseline comparison.

## Historical ledger compatibility

The old ledger (`src/om/ledger/`), fold/projection/aliases, `/blackhole-export`, and recall read paths stay intact so existing sessions continue working. Sticky `mN` aliases derive from immutable `om.folded` details on lineage compactions; legacy records without new fields load unchanged. Checkpoint output adds new sections rather than changing VCC parsing, and before-compact fallback strips recall/OM notes before appending deterministic sections. Legacy worker modules (`consolidation.ts`, `shutdown-observe.ts`, `agents/{observer,reflector,dropper}`) are currently dormant and scheduled for review/trimming in the plan document; `prompt-budget.ts` and `source-chunking.ts` were kept/extracted because the checkpoint observer uses them.
