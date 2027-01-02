# Observational Memory

The observational memory (OM) system captures timestamped facts and durable reflections that survive across compactions. Three background workers run during the session, storing results in a session ledger.

## The three workers

Three background workers run automatically when `memory: true` (default). Each uses an `agentLoop` with tool-calling capabilities — not a single LLM call.

### Observer

Reads conversation since the last observation marker and extracts timestamped facts. Input capped to `observerChunkMaxTokens` as an oldest-first prefix; overflow stays in the backlog and drains in bounded follow-up batches within the same run, so coverage only ever advances over entries the model was shown. Runs most frequently.

The observer can call `record_observations` multiple times per run to work through a chunk incrementally. Observations include `sourceEntryIds` linking back to the conversation entries they were extracted from.

### Reflector

Distills new observations into durable reflections: stable facts, patterns, and constraints. Runs less often (threshold: `reflectAfterTokens`).

### Dropper

Prunes low-value observations from active memory when the pool exceeds `observationsPoolMaxTokens`. Keeps reflections in the session ledger.

```
[Conversation turn] ──> (accumulated tokens >= observeAfterTokens)
                            │
                            v
                    1. OBSERVER
                       (extracts timestamped observations via agent loop)
                            │
                            v
                    2. REFLECTOR
                       (synthesizes durable reflections via agent loop)
                            │
                            v
                    3. DROPPER
                       (prunes low-value observations, keeps reflections)
```

## Agent prompts and contracts

Each worker runs an `agentLoop` driven by a system prompt and a single record/drop tool. This section documents the three contracts — objective, inputs, tool schema, validation, edge cases, and shared loop mechanics.

All three workers share the same loop configuration: `toolExecution: "sequential"`, `thinkingLevel: "low"` (default), `maxTurns` capped by the config's `agentMaxTurns` (default 16) through `createTurnCap` in [[src/om/agents/turn-cap.ts]], which emits both Pi's `shouldStopAfterTurn` (0.85/0.86) and `finishTurn` (0.87+) hooks so either generation enforces the same budget, and `maxTokens` bounded by `boundedMaxTokens(model, AGENT_LOOP_MAX_TOKENS)` where [[src/om/model-budget.ts]] `AGENT_LOOP_MAX_TOKENS = 32_000`. The cap still ends the run at the budget, but only reports exhaustion for a turn that did tool work — a run that stopped naturally on exactly its last allowed turn keeps its result instead of failing as cap-cut. A length cut landing on the same turn the cap fires still reports as the cap (a config limit, never a provider failure), except a provider `error`, which keeps its own classification since error turns never spend budget. Record identity is a content hash (`hashId` in [[src/om/ids.ts]]), so identical content is deduplicated within and across calls.

Each worker forwards a stage-scoped prompt-cache key (`om:<stage>:<sessionId>`, hashed when it would exceed OpenAI's 64-character limit) as the stream `sessionId`, so pi-ai can emit `prompt_cache_key` on OpenAI-compatible endpoints and session-affinity headers on Anthropic/OpenRouter-style ones for the stage's stable system-prompt prefix. Provider attribution headers keep using the raw session id. The optional [`cacheRetention`](CONFIG.md) preference is forwarded separately; `none` suppresses the key. When a worker's stream fails outright — before it can emit `agent_end` at all, or when `result()` rejects — the run rethrows that error unchanged with the number of records it had already written attached, so `observer.error` / `reflector.error` / `dropper.error` still report `discardedCount`. It is attached rather than wrapped in `WorkerStreamError` on purpose: the stage's catch switches on the identity of stale-context and timeout errors, and replacing one would send it down the cooldown path instead of aborting or breaking. The final stream function is wrapped (`neverThrow`), so a throwing stream arrives as the provider's own terminal error stream — classified like any provider error — instead of an unhandled rejection plus a hung run. The hard `workerAttemptTimeoutMs` deadline is the deliberate exception: it rejects immediately with its own error instead of waiting to learn what the worker had recorded, so that path still logs `discardedCount: undefined`. Observer and reflector loops end early through a `complete: true` flag on their final tool call: when that batch is flagged complete and rejected nothing, the host sends `terminate`, so a finished run stops instead of spending the remaining turn budget. The gate is per batch, not per run — an incomplete batch, or a complete batch that rejected entries, lets the loop continue so the model can correct and close on a later batch.

### Observer contract

Compresses a chunk of recent conversation into timestamped, rated observations. System prompt `OBSERVER_SYSTEM` in [[src/om/agents/observer/prompts.ts]]; agent `runObserver` in [[src/om/agents/observer/agent.ts]].

**Tool**: `record_observations` — `observations[]`, each `{ content: string (minLength 1, single-line), relevance: low|medium|high|critical, sourceEntryIds: string[] (minItems 1) }` (timestamps are derived from the cited source entries, not taken from the model), plus optional `complete?: boolean` (`true` on the final batch; the host sends `terminate` when it is `true` and that batch rejected nothing — a model that omits the flag only loses the early stop). The array may be empty only alongside `complete: true`, which is how a chunk with nothing worth recording closes the run.

**Injected inputs** (assembled into the user message): current reflections, current observations formatted `[id] date [relevance] content`, the new conversation chunk with `[Source entry id: <id>]` labels and inline message timestamps, and a current local-time fallback.

**Conversation chunk scope**: the chunk contains only `message` and `branch_summary` entries, excluding `role: "system"` message entries. `custom_message` entries — extension injections aimed at the main session model (recalled memories, rosters, reminders, one-shot results) — are excluded from observer chunks, from coverage, and from all trigger token accounting (the trigger measures the already-cut data, so thresholds track what the observer is actually sent). This keeps memory extensions that inject recall output as custom messages from feeding their own stored content back into new observations. Recall history search still surfaces raw custom messages, and the compaction tail anchor keeps them in the live window. Pi's persisted `role: "system"` snapshots and `sections` patches are provider context rather than conversation; they are excluded from observer chunks, coverage, gauges and trigger accounting as well (so a large system prompt cannot fire the observer on the first exchange), while provider-capacity estimation still prices their sections. Legacy ranged coverage markers anchored at a leading system entry remain valid.

**Image references**: worker/observer, recall, and VCC normalization projections never replay base64 image bytes. Each image block renders as `[image: <path> (<mime>)]` when a source path or URI is known, otherwise `[image: <mime>]` or `[image]`; `read` tool-result images inherit the path from their matching read tool call, including across observer chunks and recall evidence when the call is outside the cited source entries. Main-session conversation images stay unchanged.

**Validation**: `normalizeSourceEntryIds` *filters* unknown ids rather than rejecting the whole batch (one hallucinated id must not discard valid observations — the same pattern as the dropper). Content is truncated by `truncateRecordContent`. Each observation with no surviving valid `sourceEntryIds` is rejected individually. Duplicates are skipped by content hash.

**Edge cases**: when nothing is recorded, `ObserverEmptyReason` distinguishes `no_new_content`, `tool_not_called`, `all_rejected` (every `sourceEntryIds` invalid), `all_duplicates`, and `empty_array`. Both observer prompts instruct the empty `complete: true` batch as the only nothing-new close, so it reports `no_new_content` (info level); replying with plain text instead leaves the tool uncalled and reports `tool_not_called` (warning), as does an unflagged empty batch. An empty outcome advances the cursor to `"empty"` — the chunk counts as covered — only when the run closed with a validated `complete: true` batch (`coverageComplete`: `no_new_content`, or a duplicates close that was clean). The other outcomes (`tool_not_called`, `all_rejected`, an unflagged `empty_array`) are non-progress: coverage stays unchanged and a later cycle re-offers the same source range, with no error retry gate and no same-cycle fallback. Completion is fail-closed: only an explicit `stop` — or an exempt ending (a recording `complete: true` close, a turn-cap cut) — counts as success. `length`, `aborted`, a terminal `toolUse` with no close and no cap, any other stop reason, or an already-aborted signal makes `runObserver` throw a `WorkerStreamError` carrying the count of observations it discarded, so the cursor stays put and the stage falls back to another model — unless the run had already closed the chunk with a valid `complete: true` batch while it had recorded observations. A turn-cap cut on a tool-work turn that recorded observations with a verifiable cited prefix does not throw: the run returns the batch with `partialCoverageId` (the end of the contiguous cited prefix — the scan stops at the first uncited entry, so later cited entries past a gap are re-offered, never silently claimed), the stage commits that prefix and drains the remainder in-run, and the model is skipped in-cycle only, never a persisted cooldown. A partial id outside the delivered chunk fails closed instead: the batch is discarded — the unproven point is never committed — and the stage halves the delivered entries and retries on the smaller input, converging to a single entry (which always yields a prefix or an empty advance), still with no cooldown and no in-cycle skip of the retrying model; only a single-entry chunk that still cannot commit falls back to the skip-and-abort path. Citations forming no head-anchored prefix at all no longer discard the run either: the agent returns the batch as `unanchoredObservations`, and the stage stores it under the `om.observations.unanchored` key — coverage-inert facts that join the pool, preamble, and reflector/dropper inputs (content-hash dedup collapses later re-emits) while no cursor or coverage scan reads them — then halves and retries exactly as above, still with no cooldown; manual mode buffers them in pending `unanchoredBatches` and `/blackhole` flushes them under the same key. Old builds fold the new key as an unknown custom type (log-only); new code reads old branches unchanged, so no migration is needed. A run that stopped on its own stays success even if the attempt signal aborted in the settle window. A cap firing before anything was recorded is still an empty success, and a cap turn that did no tool work (the model stopped naturally on exactly its last allowed turn) does not report exhaustion. `complete: true` is what declares the chunk covered, so the size of the closing batch does not matter — an empty close after a partial batch still counts as coverage. The close is kept and the failure is surfaced as `errorAfterClose`: a warning naming only the error class (the provider text stays in the cooldown/debug log, per [#80](https://github.com/k0valik/pi-blackhole/issues/80)), an `observer.error_after_close` debug entry, and a model cooldown for deterministic errors. A later batch that records new observations or has rejected entries withdraws the close; one that is empty or all-duplicate does not. A `complete: true` close from a run that recorded nothing at all still throws, so a failing provider cannot turn each chunk into a silent `no_new_content` skip.

**`ask_user_question` answers**: a result block from that tool holds the user's own choices. The prompt tells the observer to record each selected choice, and the meaning of any user notes, as its own single-fact observation citing that result's entry id, at relevance `high` or above, and never to record unselected options. The full result text already reaches the observer chunk; this rule only changes how it is recorded.\n\n**Why it matters**: the relevance level assigned here drives downstream dropping, and `sourceEntryIds` are the only provenance link back to the raw conversation. The prompt enforces single-fact granularity (one fact per observation) so retrieval and dropping can operate at fact resolution.

### Reflector contract

Distills durable reflections from active observations — explicitly not a second observation layer. System prompt `REFLECTOR_SYSTEM` in [[src/om/agents/reflector/prompts.ts]]; agent `runReflector` in [[src/om/agents/reflector/agent.ts]].

**Tool**: `record_reflections` — `reflections[]` (minItems 1), each `{ content: string (minLength 1), supportingObservationIds: string[] (minItems 1) }`, plus optional `complete?: boolean` (`true` when the full active observation set has been reviewed; the host sends `terminate` when it is `true` and that batch rejected nothing). Unlike the observer there is no empty close: a reflection batch may not be empty, so a run with nothing stable enough ends by replying in plain text without calling the tool.

**Injected inputs**: current reflections, current observations shown as `[id] date [relevance] [coverage: none|partial|strong] content` (coverage tiers from [[src/om/agents/dropper/coverage.ts]]), and optional compact summaries of existing reflections/observations marked "for context only — do NOT re-process".

**Validation**: `normalizeReflectionContent` rejects empty or multiline content. `normalizeSupportingObservationIds` is **strict** — if *any* id is unknown, the reflection is rejected (unlike the observer/dropper filter pattern), because inflated support ids would make observations look more-covered than they are and cause unsafe downstream drops. Dedup is against existing reflections plus this run.

**Corrections**: the near-duplicate rule ("emit nothing" when a reader could not tell which of two reflections is authoritative) has one exception: a candidate that corrects a fact that has since changed (a blocker resolved, a failing check now passing, a decision reversed) is emitted and states the current fact in full. The prompt change adds no schema field, config key or model call.

**Edge cases**: returns `{ reflections: undefined }` immediately when `observations.length === 0`. Emitting zero reflections is a valid, expected outcome ("it is better to emit zero reflections than one per observation"). A failure follows the observer's fail-closed contract: `runReflector` throws a `WorkerStreamError` carrying the count of reflections it discarded when the run ends on anything but a clean `stop` or an exempt close, and when the agent turn cap cuts off a run that recorded something — so the stage never advances the reflector cursor over observations it did not crystallize — unless a valid `complete: true` batch that recorded reflections already closed the review. That close is kept and the trailing failure is returned as `errorAfterClose`, which the stage logs as `reflector.error_after_close`, warns about, and cools when deterministic — exactly like the observer's kept close; a later batch that records or rejects anything retracts the close. An error before anything was recorded throws, as it always did, and a cap before anything was recorded is still an empty success.

**Coverage tiers as review context**: `none`/`partial`/`strong` are guidance, not a quota, priority score, or instruction to emit. `supportingObservationIds` form a coverage/provenance set that doubles as dropper evidence — the reflector is the sole writer of the coverage relationship the dropper later trusts.

### Dropper contract

Identifies the *safest* active observations to remove from compacted memory; the default action is KEEP and uncertainty resolves to keeping. System prompt `DROPPER_SYSTEM` in [[src/om/agents/dropper/prompts.ts]]; agent `runDropper` in [[src/om/agents/dropper/agent.ts]].

**Tool**: `drop_observations` — `{ ids: string[] (minItems 1), reason?: string }`.

**Deterministic budget gate (before the LLM runs)**: the agent computes pool fullness (`observationPoolFullness` = active tokens / budget), urgency (`dropUrgencyForFullness`: `<0.30` low, `<0.60` medium, else high), and `maxDropCountForPool`. If fullness `< 0.10` (`DROP_SKIP_FULLNESS`), `maxDropsAllowed` is 0 and the LLM is **not called at all**. Otherwise the allowed drop ratio interpolates from `0.10` (`DROP_MIN_RATIO`) at fullness 0.10 up to `0.50` (`DROP_MAX_RATIO`) at fullness 1.0, applied to the non-critical observation count (critical observations are excluded from the ratio base).

**Reflection evidence:** the dropper prompt includes only selected reflections that cite candidates in the current request. The reflection text is capped at 20% of both `dropperInputMaxTokens` and the model's estimated input budget. Coverage and final ranking still use all support links for the candidates, including links whose reflection text was not shown.

**Deterministic final selection (after the LLM proposes)**: `selectDropCandidates` re-ranks the proposed ids by `(coverage drop rank, relevance drop rank, timestamp age, proposal order)` and slices to `maxDropsAllowed`. So the LLM proposes candidates, but the deterministic ranker enforces ordering and the hard cap — the LLM cannot exceed the budget or reorder past the safety ranking.

**Validation**: `normalizeDropObservationIds` filters unknown ids (filter pattern). The tool ack reports running candidate count and the hard `maxDropsAllowed` so the model self-regulates.

**Edge cases**: returns `undefined` when `observations.length === 0` or `maxDropsAllowed <= 0`. Result reasons: `selected_nonempty`, `no_tool_call`, `all_filtered`, `selected_empty`. `drop_observations` carries no complete flag, so no batch can prove the evaluation finished: `runDropper` throws a `WorkerStreamError` carrying the number of candidates it discarded whenever the run ends on anything but a clean `stop` or a turn-cap cut on a tool-work turn, and when the cap cuts off a run that had proposed candidates. The stage therefore never writes an `OM_OBSERVATIONS_DROPPED` marker over a half-evaluated window, and a run that proposed nothing still returns `undefined`. A pool with nothing droppable settles to the empty result without spending a model call.

**Preservation floor**: regardless of relevance, budget pressure, coverage, or age, the prompt forbids dropping observations that uniquely carry user preferences/constraints/corrections, concrete completions, named identifiers, exact errors, decisions + rationale, event dates, unresolved blockers, or non-standard terminology. Dropping removes from active compacted memory only — ledger history and source evidence are retained.

## Session ledger

The session ledger stores observations and reflections as custom entries appended to the Pi branch. The main custom types are:

| Custom type | Constant | Contents |
|-------------|----------|----------|
| `om.observations.recorded` | `OM_OBSERVATIONS_RECORDED` | `Observation[]` + `coversUpToId` |
| `om.reflections.recorded` | `OM_REFLECTIONS_RECORDED` | `Reflection[]` + `coversUpToId` |
| `om.observations.dropped` | `OM_OBSERVATIONS_DROPPED` | `observationIds[]` + `coversUpToId` (tombstones) |
| `om.observations.unanchored` | `OM_OBSERVATIONS_UNANCHORED` | `Observation[]` (coverage-inert) |

Types defined in [[src/om/ledger/types.ts]]. Each observation and reflection has a native 12-char hex identifier. Compaction summaries render a sticky `mN` alias instead; the hex key remains the ledger key and stays resolvable through recall. Type guards (`isObservation`, `isReflection`, etc.) validate data shape.

### Diagnostics files

Background diagnostics use `~/.pi/agent/pi-blackhole/diag.log` (under `PI_CODING_AGENT_DIR` when set), independently of the `debugLog` setting. It records timestamped JSONL messages for config validation warnings, malformed session JSONL, stale-context compaction skips without a UI, and debug-log write failures. The file rotates at 256 KB with one `.1` backup. Diagnostics never write directly to the terminal and silently drop entries if the sink is unavailable; explicit headless CLI output, such as `/blackhole-export`, still uses stdout/stderr.

### Worker diagnostics on entries

Memory entries may carry optional, entry-level worker diagnostics in the same `data` payload as the content fields:

```typescript
{
  model?: string;    // exact "<provider>/<id>" that produced the entry
  thinking?: ModelThinkingLevel;
  usage?: {
    calls: number;
    failedCalls: number;
    durationMs: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    modelsTried: string[]; // ordered, deduplicated "<provider>/<id>"
  };
}
```

The fields are attached when a stage commits the result, so a fallback chain names the run that actually produced the entry rather than a stage-wide "last model" guess. A batched reflector/dropper run aggregates the calls that produced its single merged entry; the `worker.usage` debug event keeps the full stage-cycle aggregate (including failed attempts and the observer's in-run drain batches).

This metadata is diagnostic only: `foldLedger` reads the `observations`, `reflections` and `observationIds` arrays, and the preamble/reflector/dropper renderers read content fields, so diagnostics never become part of an `Observation`/`Reflection` record and never enter a worker prompt. Legacy entries omit the fields; malformed values are ignored by the record validators and are dropped at write time rather than invalidating a memory record. `isWorkerUsage` validates a complete usage snapshot where one is actually consumed.

### Ledger folding

Folding deduplicates observations/reflections and applies tombstones. First-valid-record-wins semantics.

```typescript
interface FoldedLedger {
  observations: Observation[];           // all first-valid (including dropped)
  activeObservations: Observation[];     // not tombstoned
  droppedObservationIds: Set<string>;    // tombstone set
  reflections: Reflection[];             // all first-valid
  observationsById: Map<string, Observation>;
  reflectionsById: Map<string, Reflection>;
}
```

## Projection

Projection builds slices of the ledger for different purposes. Defined in [[src/om/ledger/projection.ts]].

### Full projection

`fullProjection(entries)` — All observations and reflections through branch tip (or specified entry). Used for worker context.

### Visible projection

`visibleProjection(entries)` — What the agent sees after compaction. Uses `MemoryDetails` from the latest compaction entry. Before first compaction, builds from recorded memory and applies the configured reflection retirement.

### Compaction projection

`buildCompactionProjection(entries, firstKeptEntryId, config)` — Builds the memory slice for compaction output. Uses boundary-based folding:

- Observations boundary: `firstKeptEntryId` (normal fold)
  - A batch recorded wholly at or before the boundary is included. A batch that straddles it (its `coversUpToId` is past the boundary) contributes the observations whose cited `sourceEntryIds` are all at or before the boundary; later-sourced observations wait until the boundary reaches their sources, while observations with unplaceable sources stay excluded from that partial projection. Whole-batch inclusion remains unchanged once its coverage boundary is reached.
- Reflections/drops boundary: `latestFullFoldBoundaryId` (maintenance boundary)
  - A reflection run recorded wholly at or before the boundary is included. A run that straddles it contributes the reflections whose every `supportingObservationIds` entry is an observation placed at or before the boundary (by cited sources, or marker position for unanchored ones); others wait for a later compaction. Drops are not applied past the boundary: a drop can rest on a reflection that is still left out, so dropping early could lose the only copy.
- **Full fold**: When observation tokens ≥ `observationsPoolMaxTokens`, fold through branch tip
- **Token cap**: Even if dropper kept some old observations, a safety valve caps to pool budget using `selectPriorObservations()`

### Selection scoring

`selectPriorObservations()` caps observations to a token budget. Relevance tier dominates:

- **High/critical**: Always kept (score base 10)
- **Medium**: Scored by relevance + recency (base 5)
- **Low**: Scored by relevance + recency (base 1)

Recency uses array position (0 = oldest), avoiding wall-clock dependency that punishes multi-day sessions.

## Coverage scoring

Reflection-coverage tiers quantify how many current reflections cite each observation id, giving the dropper evidence that an observation's durable meaning is preserved before it is pruned. Computed deterministically in [[src/om/agents/dropper/coverage.ts]].

Coverage is the bidirectional contract between the reflector and the dropper: the reflector *writes* `supportingObservationIds` (which determine coverage), and the dropper *reads* coverage to decide what is safe to drop. It is recomputed every run from the current reflection and observation sets — it is never persisted.

### Tier model

`reflectionCoverageTierForCount(count)`: `none` (0 reflections cite the id), `partial` (exactly 1), `strong` (2 or more). An observation with no matching reflection defaults to `none`, which is the most protected tier.

### Functions

The module exports pure functions over the current reflection and observation sets; none mutate their inputs or persist state.

- `reflectionSupportCounts(reflections)` → `Map<obsId, count>`. Dedups ids within each reflection via a `Set`, so a reflection listing the same id twice counts once.
- `reflectionCoverageMap(observations, reflections)` → `Map<obsId, tier>`. Builds the per-observation tier map; unknown ids resolve to `none`.
- `REFLECTION_COVERAGE_DROP_RANK` — `{ strong: 0, partial: 1, none: 2 }`. Lower rank drops first, so strongly-covered observations are treated as safer to prune than uncovered ones.
- `summarizeCoverageByRelevance` / `summarizeCoverageByRelevanceForIds` → bucket count and tokens by `relevance × tier`. Used for `dropper.agent_start` / `dropper.result` debug logging so the dropper's input and output coverage distribution is observable.
- `summarizeCoverageTransitionsByRelevance(before, after)` → records `before->after` tier deltas (e.g. `none->strong`) per relevance, skipping unchanged tiers. Used to log how a reflector run shifted coverage.
- `observationToDropperLine(observation, coverage)` → formats `[id] date [relevance] [coverage: X] content` — the exact line format the dropper prompt and reflector input expect.
- `coverageTierForObservation(observation, coverageById)` → single-lookup helper.

### Why it is needed

Without coverage evidence the dropper must guess whether an observation's meaning survives elsewhere. Coverage provides a deterministic signal: strongly-covered observations are likely redundant, while uncovered high/critical ones are load-bearing.

This is what lets the pool be pruned toward `observationsPoolTargetTokens` without silently losing durable facts.

### Invariants and edge cases

Coverage is recomputed every run from the live sets and follows a few load-bearing invariants.

- Coverage is a property of the *current* reflection set vs observation set — staleness is impossible because it is never cached.
- `strong` requires ≥2 **distinct** reflections citing the id (intra-reflection duplicates collapse).
- `summarizeCoverageByRelevanceForIds` silently skips ids absent from `observations` rather than erroring, so partial id lists (e.g. only dropped ids) summarize cleanly.
- The transition summary records only deltas, so a no-op reflector run produces an empty transition map.
- Safety dependence: because the dropper trusts these tiers, the reflector's strict `supportingObservationIds` validation is the load-bearing guard against id inflation — inflated ids would inflate coverage and cause unsafe drops.

## Consolidation pipeline

The consolidation pipeline runs Observer → Reflector → Dropper on `agent_start` and `turn_end` events. Defined in [[src/om/consolidation.ts]].

### Trigger conditions

`anyStageDue()` checks whether any worker should run:

- **Observer due**: Tokens since last observation coverage ≥ `observeAfterTokens`
- **Reflector due**: Tokens since last reflection coverage ≥ `reflectAfterTokens` AND new observations exist
- **Dropper due**: Pool ≥ `max(dropperPressureThreshold, dropperPoolFullnessThreshold) × observationsPoolMaxTokens` OR (new data exists AND pool fullness ≥ `dropperPoolFullnessThreshold`, 10% by default)

In manual mode (`compaction: "manual"`), the branch has no OM markers — pending state provides pool fullness and new-data visibility.

Setting `observeAfterTokens` above `observerChunkMaxTokens` makes every observation pass run as multiple capped + drained batches; the loader warns about that combination (it never clamps your values — see [`CONFIG.md`](CONFIG.md)).

### Scheduling and coalesced rechecks

Lifecycle triggers (`agent_start`, `turn_end`) re-enter the launch policy through the same gates. A trigger that arrives while a pipeline is already running is not lost: it is remembered as a single **coalesced recheck** — one runtime-owned slot scoped to the session generation — and the finishing pipeline consumes it after its busy-flag, phase and tracked-promise cleanup, granting exactly one re-evaluation through `anyStageDue()` and the existing retry, configuration and generation gates.

- Many busy triggers coalesce into one follow-up; a fresh launch supersedes the slot, so rechecks never cascade.
- The latest trigger context decides: an ineligible context (memory disabled, skipped provider, legacy passive) supersedes and invalidates a remembered request from an earlier one.
- Content already covered — for example when the active run's in-run drain observed the backlog — consumes the recheck without launching another worker.
- A no-progress follow-up (e.g. `tool_not_called`) stays stopped until another trigger; pipeline completion alone never relaunches work, so an unusable observer model cannot spin the schedule.
- A session change or disposal invalidates a remembered request via its captured generation; a new session's request is handed to the follow-up when the old pipeline is still unwinding.
- There is no hard bound on how much backlog may accumulate while a pipeline is busy — the recheck closes the wake-up gap (the finishing pipeline reconsiders the branch), it does not cap backlog size.

At session shutdown, regular scheduling is suppressed synchronously — before the bounded shutdown observation runs — so a coalesced recheck can never race the shutdown attempt. The next `session_start` (new/resume/fork) clears the suppression and revives normal consolidation.

### Pipeline execution

`runConsolidationPipeline()` executes stages sequentially:

1. **Observer** — `runObserverStage()`: serialize chunk, cap to `observerChunkMaxTokens`, run observer agent loop, append/save observations
2. **Reflector** — `runReflectorStage()`: collect new observations since last reflection, run reflector agent loop, append/save reflections
3. **Dropper** — `runDropperStage()`: collect active observations, run dropper agent loop, append/save drops

A successful reflector review that emits no reflections writes no reflection entry. When it has observation coverage, it passes that coverage to the dropper in the same run so an older reflection does not hold back dropper progress, even if the dropper keeps every observation.

Each stage clears `failedInCycle` between stages. Cursor state is flushed to pending file after all stages complete.

### Cursor system

Pipeline cursors track progress per stage. Defined in `PipelineCursor` / `PipelineCursors`. States: `initial`, `recorded`, `empty`, `error`, `skipped`, `not_due`.

- Cursors are loaded from pending file once per session (validated against current branch)
- **Cursor validation**: If a cursor's entry ID no longer exists (fork, navigation, compaction), falls back to latest coverage marker
- Cursors are flushed to pending file after all stages complete (async via microtask)

### Measured prompt budget and shrink-to-fit

Before calling each worker, the pipeline estimates the full first-turn input — variable content (chunk text, observation/reflection contents, actual capped summaries) with the CJK-aware estimator, the rendered preamble, measured static overhead (system prompt + the one tool schema + framing: ~3.8k/2.8k/1.6k tokens for observer/reflector/dropper, computed once at import), plus headroom for later tool turns — and checks it against the model's window minus the output allowance (sharing the same window) minus a safety margin. The output allowance is capped at a quarter of the window (floored at zero), so small-context models stay usable instead of computing a negative budget. The stage passes that same allowance as each worker's `maxTokens`, so a prompt that passes the fit check cannot overflow at generation time.

Reflector and dropper turn-cap exhaustion also skips the model only within the current stage, like the observer. This includes a single-item batch that cannot be split further. It never creates a persisted cooldown; incomplete work does not advance coverage, and a later cycle can try the model again. Existing shrink-to-fit retries remain bounded.

An output-length cut in a reflector/dropper batch that cannot be split further is also a size skip, not a model cooldown. A dropper request rejected by the provider as too large takes the bounded batching path even when the estimate said it fit. If the provider rejects a batch as too large, the dropper splits it; if it cannot split further or hits the batch cap, it commits neither partial drops nor coverage.

A model that cannot hold the input is skipped for the rest of the run. A too-small window is not a broken model, so the skip never writes a persisted cooldown — the model stays available for smaller inputs and later cycles.

When no candidate fits anything, the stage shrinks to the largest resolved window instead of aborting — but only on a pure size-mismatch record; any runtime failure keeps error semantics and aborts exactly as before:

- **Observer** — caps the chunk to the window budget and drains the remainder in bounded follow-up batches within the same run.
- **Reflector** — partitions new items into fitting batches, validated upfront (a single oversized item aborts before any model call). All batches complete before the single cursor advance; any batch failure voids the run with the cursor unmoved. New reflections travel whole in every batch.
- **Dropper** — evaluates batches under the same pool-wide pressure numbers, merges the raw proposals, and applies the deterministic ranker + global cap once before the single advance.

## Model resolution

Each worker resolves models in a fallback chain. Defined in [[src/om/runtime.ts]] `Runtime.resolveModel()`.

### Resolution order

For each stage, the runtime builds a candidate list:

1. **Primary stage model** (`observerModel`, `reflectorModel`, `dropperModel`)
2. **Stage fallback models** (`observerFallbackModels`, etc.) — tried in order
3. **Base model** (`model` — shared across all workers)
4. **Session model** (the main conversation model — last resort, never cooled down)

Models with active cooldowns are transparently skipped. Up to 10 model resolutions per stage before giving up (`MAX_STAGE_ATTEMPTS = 10`).

### Session fallback

`sessionFallback: false` (default) skips the stage when all OM candidates are exhausted, so background workers never spend the session model's tokens or bust its prompt cache. Set `true` to opt back in to the session model as a last resort — useful when you would rather a worker run on the main model than not run at all.

This setting governs OM worker stages only: when blackhole yields compaction to Pi (`compactionEngine: "pi-default"`, or `compaction: "manual"`/`"off"`), Pi's own summarizer runs on the active session model regardless of `sessionFallback`.

## Cooldown system

A provider rejection specific to the current request (payload/context too large or an invalid thinking level) skips that identity for the current stage without persisting a cooldown. This applies to configured candidates and the session fallback, including failures after useful work has closed. Classification uses SDK fields or status-framed, specific rejection text; generic 400/422 errors, required provider headers, 401 authentication, provider 404 and transient failures keep their existing behavior.

A content-policy refusal (terms of service, usage policy, content filter, safety/moderation system) is request-content-specific: the next chunk may be fine. It also skips the identity for the current stage only and never writes a cooldown. A refusal is classified before deterministic 4xx detection, so a `400 Bad Request` refusal cannot be mistaken for a configuration error.

Models that fail with a persistent cause are cooled down and skipped in subsequent attempts. The classifier in [[src/om/retryable-error.ts]] picks the policy: rate-limit/quota/billing, configuration/auth and unclassified failures use `cooldownHours`; transient network/overload/5xx failures use `cooldownMinutesTransient` (five minutes by default). Defined in [[src/om/cooldown.ts]].

Local import/programming errors and aborted requests do not show that a provider is unavailable. They skip the failed identity only for the current stage, even if the runtime generation is still active; the next stage or cycle may use it again. Stale-generation guards still discard late errors before any cooldown decision. Network failures (including fetch transport errors) use the short transient window; authentication failures and provider model-not-found errors use `cooldownHours`.

### Persistence

With `debugLog` enabled, each successful cooldown write emits one `model.cooldown_write` event at the persistence owner. It contains the normalized model identity, stage, cause class (`provider_rate_limit`, `provider_configuration`, `provider_transient`, or `unknown`) and a short sanitized reason, not an HTML/JSON response body. The class is the policy that selected the duration; local, request-local and content-refusal failures never write. Failed writes and in-memory-only skips emit no write event.

Cooldowns persist to `~/.pi/agent/pi-blackhole/pi-blackhole-cooldown.json` with ISO 8601 timestamps. Each entry records:

- `modelKey` — `provider/id` identifier
- `until` — expiry timestamp
- `reason` — error message
- `stage` — which stage failed
- `cause` — the classified cause that owns the current expiry (optional on entries written by older versions)

Cooldowns survive Pi restarts. `expireCooldowns()` runs lazily on config load. `isCooldownActive()` reads from disk each call.

### Cooldown policy

`cooldownHours` per stage model config (default: 1 hour) covers rate-limit/quota/billing, configuration/auth and unclassified failures. `cooldownMinutesTransient` (default: 5 minutes) covers network, overload and 5xx failures on configured candidate models; set it to `0` to keep those in-cycle only. Set `cooldownHours` to `0` to disable every persisted cooldown — the model is tracked in-memory for the current stage only (no disk writes), using the `failedInCycle` set. When a stage falls back to the session model, `cooldownHours` also controls that model's configuration/auth cooldown, including on thinking-only entries. Transient failures on the session fallback stay in-cycle only and never write a cooldown.

A new write never shortens an existing longer window: a five-minute transient failure cannot undo an active rate-limit/configuration cooldown. The entry keeps the reason, stage and cause of the cause that owns the longest expiry.

### Failure classification

[[src/om/retryable-error.ts]] classifies the failure before selecting a duration: local execution, content refusal, request-local, rate-limit/quota/billing, configuration/auth, transient, or unknown. Transient matching covers HTTP 5xx/529, overload, timeouts, WebSocket closures, fetch/undici transport errors, connection resets, provider capacity/busy messages and retry-advice wording. Rate-limit matching also covers the plan/subscription wording used by Claude Code (`You've hit your weekly limit`, `5-hour limit reached`), ChatGPT/Codex (`You've hit your usage limit`, `usage_not_included`, spend limits) and OpenCode/OpenAI provider codes (`insufficient_quota`, `credit_balance_exhausted`, `free usage exceeded`, `slow_down`). Content-policy matching includes the structured codes used by those providers (`content_filter`, `ResponsibleAIPolicyViolation`, `content_policy_violation`, `cyber_policy`, `bio_policy`, `refusal`, `DataInspectionFailed`, `blocklist`, `image_safety`). The same module re-exports Pi's `isContextOverflow` for authoritative overflow detection.

## Compaction trigger

Auto-compaction fires on `agent_end` when tokens exceed the effective threshold — `compactAfterTokens`, or a window-derived `compactAfterRatio` / `compactReserveTokens` value (see `docs/CONFIG.md`). Defined in [[src/om/compaction-trigger.ts]].

### Guards

Conditions checked before auto-compaction fires.

- `compaction: "off"` → Skip entirely
- `compaction: "manual"` → Skip auto-trigger
- `compactionEngine: "pi-default"` → Skip (Pi handles timing)
- `memory: false` → No longer blocks compaction (orthogonal)
- Agent retrying (`stopReason: "error"` with retryable error) → Skip (agent hasn't truly finished)

### Idle waiting

After threshold is reached, the trigger waits for the agent to become truly idle before calling `ctx.compact()`:

- Polls `ctx.isIdle()` every 200ms (50ms slices for responsiveness)
- `agent_start` aborts pending wait (new turn starting)
- `session_compact_failed` aborts any pending wait before clearing its controller reference
- Session identity validation — bails if session changed (replaced/reloaded)
- Re-checks token threshold after idle (pressure may have been relieved by another compaction)

### Pi version requirement (#8328)

pi ≥ 0.84.3 is required for overflow auto-compaction to fire after blackhole compactions (upstream fix #8328, commit 4495469a5).

Blackhole compactions produce zero provider usage (the LLM compaction is bypassed). Before the fix, `_checkCompaction` early-returned when no assistant message carried usage data, so pi could never recover from context overflow after a blackhole compaction. The fix falls back to pure message-size estimates when usage is absent. Minimum supported version for correct overflow recovery: pi 0.84.3.

### Compact-failure handling

The `session_compact_failed` event (pi ≥ 0.84.3) gets unified handling in [[src/hooks/compact-failed.ts]].

Before this hook, failure coverage was fragmented: `/blackhole` and the auto-trigger had their own `onError` callbacks, but overflow compaction failures (pi-initiated, mid-turn) were invisible, `/compact` cancelled by our guards was only notified inside the hook, and overflow aborts with retry had no visibility at all. The handler does four things:

1. **Structured trace log** — `compact_failed.received` records reason, aborted, willRetry, fromExtension, errorMessage, and session id.
2. **Defensive `compactInFlight` guard** — on abort or error, aborts any pending idle-wait controller before clearing its reference, then resets `compactInFlight`. This prevents an orphaned wait from launching a second compaction after a later turn.
3. **Overflow-retry visibility** — `reason: "overflow"` + `aborted` + `willRetry` notifies `"blackhole: overflow compaction aborted, retrying turn"` (info).
4. **pi-default noise filter** — failures under `compactionEngine: "pi-default"` that are not ours get only a light `compact_failed.skipped_pi_default` trace; error notifications fire only for failures attributed to blackhole.

#### Attribution fix

Upstream only sets `fromExtension: true` for content-bearing compactions, so hook `{ cancel: true }` returns are mislabeled false; the handler derives the true origin instead.

The derived field is `attributedFromExtension = fromExtension || compactWasPiVcc || lastCompactCancelled`. Both runtime flags are attempt-scoped: each `session_before_compact` overwrites them, success consumes `compactWasPiVcc`, and failure captures then clears both before side effects. This prevents `/blackhole` attribution from leaking into later pi-default failures.

## Manual mode

When `compaction: "manual"`, observations go to per-session disk buffers instead of conversation markers. Defined in [[src/om/pending.ts]].

### Pending state

Each session gets its own `<sessionId>-pending.json` under `~/.pi/agent/pi-blackhole/`. Contains:

- Latest observation/reflection/dropper results (replaced each run)
- Accumulated batches (observationBatches, reflectionBatches, droppedBatches) for LLM context and flush
- Pipeline cursors (persisted across restarts)

### Flush on /blackhole

When `/blackhole` runs in manual mode, pending entries are flushed to the branch via `pi.appendEntry()` and the file is cleared. This eliminates race conditions from concurrent sessions writing to a shared file.

### Stale backup

Before each write, the current pending file is renamed to `<sessionId>-pending.stale.json` as backup. Best-effort — stale backup is optional.

## Render summary

Formats observations and reflections for compaction output. Defined in [[src/om/ledger/render-summary.ts]].

### Output format

```
## Reflections
[m1 @ #134-147] Reflection content...

## Observations
[m2 @ #30,#420-422,#531] 2026-05-23 [high] Observation content...

----
Bracketed ids connect to source session entries...
----
```

Without a render context (worker prompts, legacy callers), the same functions keep the 12-hex line. New compaction summaries use aliases and exact source anchors.

### Sticky aliases

Aliases are one namespace for observations and reflections (`m1`, `m2`, ...). They are derived deterministically from the immutable `om.folded` details of compaction entries on the active lineage: scan in root-to-tip order, render reflections first and observations second, and keep the first assignment. Aliases are never stored on ledger records, renumbered, or reused. A record omitted from the current summary keeps its earlier alias; a record that was never rendered has no alias and is reachable by its native 12-hex id.

### Exact source anchors

`@ #...` is the exact union of cited, lineage-visible source entries. Indices are deduplicated, sorted, and coalesced only where consecutive (`#420-422`). It is not a min/max bounding span. Off-lineage sources and sources without a global `#N` (`branch_summary`, `custom_message`) are excluded; `coversUpToId` is never rendered. When no visible source remains, the record renders alias-only.

### Reflection anchoring

A reflection is anchored to its newest supporting observation by the latest lineage-visible source `#N` (transcript order, not wall-clock timestamp). The reflection renders that observation's full visible source list. Dropped supporting observations still count as candidates; if no support has a visible source, the reflection renders alias-only.

### Pool budgets

Alias and source-anchor text counts against `observationsPoolMaxTokens` and `reflectionsPoolMaxTokens`. Selection uses the full rendered line, including the placeholder alias width for records that have not been assigned one yet. There is no alias-only fallback for an oversized source list: normal pool selection decides whether the record fits. Real aliases are assigned only to records that survive selection and are stored in `om.folded`.

When no observations or reflections exist, only a short recall-guidance footer is appended. The footer instructs the agent on how to use `recall` with an alias or native hex id and `#N:path` drill-down.

## Graceful degradation

If any stage fails (model error, rate limit, timeout), remaining stages are skipped and the full pipeline retries on the next trigger event.

- **30-second retry gate**: After any stage fails completely, `markConsolidationError()` sets a timestamp. `isConsolidationRetryGated()` returns true for 30 seconds.
- **Per-model, per-cause cooldown**: Failed models are cooled down and skipped in subsequent attempts; transient windows are short and content refusals stay in-cycle.
- **Stale context handling**: `agent_end` handlers catch "extension ctx is stale" errors gracefully.

## Observation supersession

The observer's `record_observations` items accept an optional `supersedes` list of
observation ids shown in its CURRENT OBSERVATIONS preamble. Unknown, self or malformed
ids are ignored (debug-logged) without failing the batch. The ids are stored on the new
observation; fold, projection and the live pool treat them as tombstones, so the
resolved/replaced observation leaves the pool, the dropper's candidates and the
compaction summary. No drop marker is written, so dropper cadence is unaffected. Legacy
records without the field load unchanged. It needs no config key.

## Reflection timestamps and supersede notes

New reflection records carry optional `timestamp` and `supersedes` fields. Timestamp
is derived in code from the latest usable supporting observation timestamp, never from
model output. It is stored regardless of display settings; no legacy backfill occurs.

`reflectionTimestamps` defaults to `true`: lines render as `[id] YYYY-MM-DD HH:MM content`.
The full footer says: "When entries conflict, the entry with the latest timestamp
reflects the latest known state." Legacy records without a timestamp render as before.
Observation timestamps remain unconditional. Export prefers a reflection's own time,
falling back to entry time or pending observation time for legacy records.

`reflectionSupersedes` defaults to `false`. When enabled, the reflector may list ids
of earlier reflections shown in its input. Unknown, self and same-run ids are ignored.
The new record alone stores the annotation, displayed as `(supersedes <id>[, <id>])`.
The replaced reflection is retired from compaction projections, the observer preamble
and `/blackhole-memory` views; the ledger, worker input, dropper coverage, export and
recall keep it. Export and recall omit the suffix.
Nothing edits an earlier record or append segment. Toggling changes display at the
next compaction only. Both keys off preserve legacy rendering, prompt and tool schema.

## Reflection relevance marker and bounded pool priority

`record_reflections` accepts an optional `relevance` field reusing the observer's
four-value vocabulary (`low`/`medium`/`high`/`critical`). The reflector is taught to
set `critical` for explicit user restrictions, binding decisions, invariants and
safety constraints, and `high` for durable preferences, corrections and
project-defining choices. The field is never rendered in output text; it exists so the
bounded compaction pool can keep the most binding reflections when it fills.

Selection precedence: the marker is authoritative when present — `critical`/`high`
join the priority tier, `low`/`medium` deliberately downgrade to ordinary. Marker-less
records fall back to the relevance of their live supporting observations (confirmed
ask-user decisions are rated at least `high` by the observer). Priority reflections
claim at most half of `reflectionsPoolMaxTokens` first, ordinary reflections fill the
rest newest-first, leftover budget spills back to priority, and priority reflections
that still cannot fit are reported (debug event plus a one-line compaction-output
notice pointing at their recall ids) instead of silently evicted. Live support means
present in the same projection: a reflection whose supporting observation was
superseded or dropper-pruned is not promoted by the fallback — which is exactly the
case the marker covers. Cancellation remains normal supersession.

Invalid marker values are dropped at record time (the batch survives without the
annotation), and `isReflection` rejects stored records whose `relevance` is not a
valid value. Legacy records without the field load unchanged and keep the
support-based fallback. It needs no config key.
No additional model calls are introduced. Rendered lines count against existing caps.

The observer's normal threshold still defines session-tail coverage: messages below
that threshold may remain unobserved at session end. This reflection feature adds no
shutdown model call and does not make export observe missing raw messages.

## Session shutdown observation

`observeOnShutdown` is opt-in (default `false`, env `PI_BLACKHOLE_OBSERVE_ON_SHUTDOWN`). On quit, new, resume or fork of a persisted session, it waits for in-flight consolidation then makes at most one observer request for an unobserved tail of at least 200 raw tokens. The shared deadline is 20 seconds, including the wait, and the observer gets one turn. The flush launches no request retry, reflector, dropper or multi-chunk drain; previously running consolidation may finish within the shared deadline. The normal observer resolver supplies the model; observations and cursors use normal branch or manual-mode pending storage. If the host session is closed before the flush completes, nothing is written for it (no observation, pending batch or cursor): the tail stays unobserved until a later session observes it. Errors and timeout are debug-logged, and disposal always runs.

Reload, non-persisted sessions, memory-off, skipped providers, legacy passive mode and retry gates skip this work. Forced termination and SDK hosts calling `AgentSession.dispose()` without emitting shutdown are not covered. Persisted child CLI sessions can incur the same exit delay. A capped chunk or partial checkpoint may leave a remainder. Export/project recall can use recorded tail observations, subject to their viability filters. With the setting off, a below-threshold tail remains raw history: `recall` and resumed observation can still see it, but export and project recall cannot until it is observed.

Host limit: the locally inspected `pi-subagents` SDK host emits child shutdown events but disposes after a 3-second host deadline. Its persisted children therefore have no guarantee of completing this 20-second flush; in-memory children are skipped.

### Unobserved raw tail (opt-in)

`tailBehavior: "unobserved"` retains original messages after trustworthy completed OM observation coverage, backing up to a complete user turn to avoid splitting tool interactions. Missing, invalid or disconnected coverage retains extra original history. Compaction and VCC never advance OM coverage. Pending observer input remains the original branch, including across restart and repeated compactions; no blocking observer flush is added.

The default remains `"minimal"`; `"pi-default"` is unchanged. This mode does not truncate retained tool outputs. If the raw tail plus summary cannot fit the model context minus Pi's `reserveTokens`, capacity is unknown, or no useful summary exists, Blackhole explicitly defers compaction rather than dropping the tail or invoking native summarization. Overflow recovery is the exception: after its tool-safe intra-turn cut, an empty unobserved selection retries in-house with the minimal tail cut (Pi's split-turn boundary, or compact-all when Pi offers none), and only if that cannot progress yields to Pi's native summarizer so the same oversized request is not retried unchanged. Token estimates are not a provider acceptance guarantee.
### Reusable VCC pressure fallback (opt-in)

`contextPressureFallback: "vcc"` enables a pressure fallback independently of `tailBehavior`; the default is `"off"`, so existing modes retain their behavior. A preferred context that fits is left alone. Otherwise VCC bridges older retained messages and keeps a recent raw suffix bounded by Pi's `keepRecentTokens`, using the model window minus `reserveTokens` and the current system prompt. Whole user-turn boundaries conservatively keep tool interactions together. If the newest turn cannot fit, capacity is unknown, or no useful summary is available, compaction explicitly defers. No native fallback silently drops the protected backlog.

Compaction records `om.preserveSourceHistory` as continuity intent, not observed coverage. The observer still reads original branch source entries, not VCC summaries, across compactions and restart. Pending work remains eligible even after the opt-in is disabled. No blocking observer flush is added. Estimates do not prove provider acceptance; tool schemas and provider-specific overhead can still cause an overflow.
