# Checkpointed compaction rework — implementation plan

**Status:** planning draft (2026-12-19). No runtime changes yet.  
**Input:** `.pi/preplan-rework.md` plus review of blackhole docs/source and `pi-prefix-cache-compaction` (cloned to `/tmp/pi-prefix-cache-compaction`).  
**Related prior art:** `work_docs/plan-agent-cooperative-compaction.md` covers Pi host constraints for tool-triggered mid-run compaction (inline continuation, tool-result pairing, session/branch keying) and should be consulted during Phase 0 and Phase 4, even though this plan replaces the surrounding pipeline.

**Follow-up append-mode / durable-decision design:** [`work_docs/observations-append-compaction-and-durable-decisions.md`](observations-append-compaction-and-durable-decisions.md) records the 10-compaction empirical analysis; the incremental-segment + bottom-overlay append semantics and old-segment coverage stubs are now implemented (see the append semantics rework section at the end), while canonical durable decisions/rejected approaches remain design only.

## Goal

Replace the current observational-memory pipeline (Observer -> Reflector -> Dropper) with checkpointed session-state reconstruction:

- **Drop** the Reflector and Dropper.
- **Rework** the Observer into a checkpoint summarizer that runs at progress checkpoints.
- Give the main agent a `self_compact` tool, a preparation notification, and a harness-controlled compaction path.
- Build compacted context from a canonical current-state snapshot, bounded historical checkpoint deltas, a deterministic runtime appendix, and the retained raw tail.
- Solve degradation across multiple compactions (4-5+): earlier decisions, constraints, rejected approaches, and completed work must survive without being muddled or overwritten by newer summaries.

### Core principle: compaction is a forward-looking handoff

A compaction summary is a handoff note to the assistant's future self after the transcript is gone — not a changelog, audit report, or implementation diary.

- The future assistant can rediscover code, diffs, commits, test commands, and exact changed files from the repository and from `recall` over raw history. Do not spend summary budget restating implementation details that are discoverable there.
- Spend the budget on what cannot be rediscovered: the current objective and orientation, ordered next steps for continuing the work, blockers, active constraints/user corrections, decisions and their rationale, rejected approaches (so they are not retried), non-obvious discoveries, and pointers (paths, commands, commit SHAs, entry ranges) when a pointer is cheaper than the content.
- `state.nextActions` is the heart of the handoff. `state.completed` is a short list of milestones that affect continuation or prevent redoing work, not an inventory of every edit. Historical deltas should preserve why-decisions, rejected approaches, constraints, verification state, and open questions rather than exhaustive file/event logs.
- The deterministic appendix owns repository/git facts (files touched, commits, actual git state, cwd, timestamp). The canonical state should point to it rather than duplicate it.
- This lens applies to the observer prompt/schema, `self_compact` tool wording/schema, the preparation notice, manual `/blackhole` steering text, rendered compaction output ordering, fixture probes, and evaluation scoring.

### Clean-cut rules

This is a clean cut, not a migration project.

- No backward compatibility for old OM config keys, ledger shapes, pending files, or worker internals.
- Deprecation shims, legacy readers, and old-user migration paths are out of scope unless a phase explicitly says otherwise.
- **Hard compatibility constraint:** existing `recall` parsing must not regress — earlier compaction outputs already written to sessions must still parse and resolve correctly. New compaction output should also remain parseable (either in the existing dialect or via an additive parser extension).
- Existing deterministic file/commit/git extraction is still useful. VCC header sections are not a design constraint and may be dropped or reduced to a fallback.

## Iteration 1 status (2026-12-20)

Landed groundwork for Phases 0-4:

- New `src/om/checkpoint/` modules: structured branch checkpoint types/store, rolling canonical-state renderer with bounded deterministic history collapse, deterministic git/files/commits appendix, single-pass structured checkpoint observer with model fallback/cooldowns, lifecycle trigger + preparation notice, and the always-registered `self_compact` tool.
- Branch custom entry `om.checkpoint.recorded`; observer checkpoints at 35%/55% of the effective threshold; `self_compact` at 50%; notice at 68%.
- Agent handoff is a delta/state patch; observer checkpoint commits do not inject model-visible messages into the live run (updated 2026-12-21 after live validation). self_compact executes at `turn_end` via the non-aborting inline path with idempotent pending intent and a one-shot synthetic continuation on settle.
- Compaction summary prefers checkpointed state/history/appendix; VCC `compile()` remains the fallback, with a `[Fallback Summary]` when uncovered source entries remain. `compactionSummaryMode` now defaults to `append`.
- `/blackhole` in manual mode runs the observer when due, otherwise emits the prefix-compaction steering message and waits for the agent/settle fallback. Old pending-flush code is still present for now.
- Offline fixture harness skeleton (`tests/fixtures/checkpoint-eval-chain.json`, `tests/checkpoint-live-eval.test.ts`) with a gated real-provider arm.
- New unit/integration tests cover store/merge, rendering/collapse, observer agent/pass/fallback, trigger/notice, self-compact tool/trigger, manual flow, and before-compact integration.

Still to do in later iterations: delete retired Reflector/Dropper/consolidation runtime and old config surface/docs; implement provider-usage-based composable threshold formula; add multi-cycle live fixture runner with probe scoring; tune observer/checkpoint heuristics from real transcripts; idle-aware compaction (Phase 5); user-assisted live Pi host/rewind validation.

## Iteration 2 status (2026-12-20)

- Forward-looking handoff lens baked into the plan, observer prompt/schema, `self_compact` tool wording, preparation notice, manual `/blackhole` steering, rendered canonical-state ordering (`Next actions` before `Completed`), collapsed-history highlights, and tests. Observer pass now unions prior `completed`/`constraints` onto incoming state so a forgetful model cannot erase early constraints.
- Composable threshold resolution (`min(cap, ratio × window, window − reserve)`) with diagnostics; ratio comes from explicit `compactAfterRatio` or the selected preset curve, while cap/reserve compose by minimum. Docs/config comments updated.
- Added `src/om/context-accounting.ts`: provider-usage measurement for the active model (model-switch safe) plus conservative transcript estimator fallback, threshold candidates/fraction, self-compact eligibility, and debug payloads. Wired into triggers, `self_compact`, checkpoint scheduling, status bar, and `/blackhole-memory`.
- Added `src/om/checkpoint/budget.ts`: shared observer input-budget math (output allowance, static prompt, turn headroom, prior state, safety margin) and observer-budget-aware checkpoint spacing in `nextCheckpointDue`/trigger using the last resolved observer budget or configured observer window.
- Renderer now shows a session compaction ordinal (`Compaction: #N in session (M prior)`), a canonical-state supersession note, deterministic section caps, and keeps git/files/commits in the appendix.
- Added multi-cycle chain, deterministic appendix, context-accounting, observer-budget, observer-pass budget-exhaustion/chunk-fitting, and state carry-forward tests. Added `scripts/extract-compactions.mjs` to extract session compaction summaries to numbered markdown files (current session's first compaction extracted to `/tmp/pi-blackhole-session-compactions/compaction-1.md` for later comparison against the next compaction).
- Still to do: retire old Reflector/Dropper/consolidation runtime and old pending manual flush; decide/wire any remaining old config keys and docs (`observational-memory.md`, `architecture.md`, README/llms worker references, CHANGELOG); Phase 4 validation gaps (pending tool-call rejection/cancellation edge cases, hard-threshold backstop test); Phase 5 idle/cache-aware compaction; Phase 6 live multi-cycle eval and cleanup.

## Iteration 3 status (2026-12-20)

Landed the remaining implementation/validation work without deleting the legacy tree (per user feedback: keep `prompt-budget.ts` usable for observer budgeting; salvage helpers from `consolidation.ts` rather than wholesale deletion; WIP/POC so deprecation cleanup deferred after review):

- **Budget/helper salvage:** extracted `src/om/source-chunking.ts` (`capSourceEntriesToTokens`, `trimSerializedPrefix`) and made `consolidation.ts` import/re-export them; `checkpoint/observer.ts` now uses `trimSerializedPrefix`. Extracted checkpoint observer prompt/schemas into `src/om/checkpoint/prompt.ts`; `prompt-budget.ts` now prices a `"checkpoint"` stage from the real prompt/schema, and `checkpoint/budget.ts` reuses its output/input/reserve math instead of duplicating it. Added `source-chunking` and checkpoint static-budget tests.
- **Phase 4 hardening:** `self_compact` rejects aborted runs, sibling tool calls in the same assistant batch, unavailable inline adapter, and no-new-source-content in addition to the existing engine/provider/eligibility checks. Pending intents now survive transient inline failures with backoff (checkpoint appended once via idempotency marker), clear on cancellation/permanent unavailability, and skip boundaries with an unpaired trailing tool call. `handoff` continuation is one-shot only when the run settles immediately after compaction (a subsequent `turn_end` clears the marker). Added lifecycle tests plus an explicit hard-threshold backstop test with no tool call.
- **Phase 5 idle/cache-aware compaction:** added `src/om/checkpoint/idle.ts` (`evaluateIdleCompaction`, `resolveSessionCacheTtlMs`, `resolveIdleCompactionDelayMs`, `registerIdleCompactionTrigger`). Config surface `idleCompaction` (default `false`), `idleCompactionMinFraction` (default `0.85`), `idleCompactionAfterMs` (unset/0 derives from `model.promptCache` TTL, `PI_CACHE_RETENTION` tier; unknown TTL leaves off); parser/env/example/docs updated. Timer arms on `agent_settled` near threshold, cancels on turn/session/compaction/abort, re-evaluates pressure/ownership/eligibility/generation, and calls `ctx.compact()` through the deterministic hook pipeline (no extra LLM call). Added policy/config/trigger tests with fake timers.
- **Phase 6 evaluation + recall regression:** added `src/om/checkpoint/eval.ts` with normalized probe scoring (required/forbidden), five-cycle fixture chain runner, and usage metrics aggregation (observer runs, provider calls/failures, input/output/cache tokens, latency, cost from model cost rates). Expanded `tests/fixtures/checkpoint-eval-chain.json` to five cycles with cumulative planted facts; `tests/checkpoint-eval.test.ts` exercises good/forgetful offline observers and metrics; `tests/checkpoint-live-eval.test.ts` is the gated multi-cycle live runner plus deterministic VCC baseline comparison. Added `tests/checkpoint-recall-compat.test.ts` proving new checkpoint `@ #N` anchors resolve through recall refs/search while legacy `om.folded` details/aliases and VCC previous-summary merging remain compatible.
- **Docs/plan:** rewrote `docs/architecture.md` and `docs/observational-memory.md` around checkpointed state reconstruction, updated `docs/CONFIG.md`/`docs/mid-run-compaction.md`/`example-config.json`/`llms.txt` for idle compaction, updated README top/high-level sections, and added `## [Unreleased]` CHANGELOG entries.
- **Still open:** run the gated live provider chain to tune prompts/fractions/history budget with real transcripts; performance/quality report and baseline comparison from live data; full Pi host/rewind/subagent validation remains user-assisted; legacy tree cleanup/removal intentionally deferred for review (see inventory below); status bar/O-P gauges, `/blackhole-memory` legacy counters, and `/blackhole` pending flush still expose legacy concepts.

## Iteration 4 status (2026-12-20)

- **Deterministic file index (`src/om/checkpoint/files.ts`):** branch-wide file activity is collected from tool calls (native tools, Bash/shell mutations, codemode/nested calls, and arbitrary path-bearing MCP/custom tools) with lazy result-text handling so large read outputs are never materialized. Entries carry per-operation counts plus first/last touch order.
- **Bounded hot/LRU ranking:** default cap is 20 paths. Up to 4 paths explicitly referenced by the latest canonical checkpoint state are pinned; up to 2 early read-only doc-like files (e.g. a starting `plan.md`) are reserved as anchors regardless of frequency; remaining slots go to log-damped changed/read activity plus recency and current git-dirty signals. Local paths render relative to cwd, outside paths stay absolute, and overflow is explicit (`(+N more touched...)`).
- **Append vs replace (historical — superseded 2026-12-21):** the original append implementation parsed prior segment summaries and skipped already-visible files. The current implementation uses delta-only immutable segments + one mutable bottom overlay with a full replace-mode file ranking rendered once; see the append semantics rework section below.
- **Renderer cleanup:** historical checkpoint deltas no longer repeat `filesChanged[]` in rendered history; the deterministic file section owns file paths, while the latest delta’s `filesChanged` still feeds pinned-path detection and the record remains intact for recall/export.
- **Tests:** added `tests/checkpoint-files.test.ts` and `tests/vcc-file-touch-mcp.test.ts`, plus render/before-compact integration coverage for pinned/anchor/hot/dirty/deleted/MCP/nested/large-result and append-vs-replace behavior.

## Iteration 5 status (2026-12-20)

Structural review findings and follow-up experiments:

- **Fail-closed coverage:** `buildCoverageRange()` now returns `undefined` for an incomplete chunk without a cited contiguous head prefix instead of falling back to `delivered[0]`; regressions cover store and observer pass.
- **Serialized writers + observer grace:** `Runtime` tracks an active observer run; auto/hard-threshold, `self_compact`, idle, and manual `/blackhole` compaction paths wait up to `observerGraceTimeoutMs` (default `30000`, `0` cancels immediately), cancel on timeout, reject competing branch writes, and rebase observer commits against the live branch. Automatic observer launches are suppressed during compaction or pending `self_compact`; a grace-completed observer covering all entries still preserves the agent handoff by rebasing onto existing coverage.
- **Supersession + deterministic bounds:** `state.supersededConstraints` removes exact prior constraints (including repeated incoming copies; unknown entries harmless). Canonical state caps: completed 20 newest, inProgress 8, blocked 8, nextActions 12, constraints 24 newest. Delta caps: decisions 12, rejectedApproaches 8, importantEvents 12 newest, filesChanged 24, openQuestions 8, verification 8 per list newest — enforced for both observer and agent checkpoints, with agent narrative included in importantEvents. Persisted checkpoint strings are preserved verbatim (live fixture narrative/event items reach ~2,910 chars).
- **Review hardening pass:** fallback budget reserved before checkpoint rendering; window-scaled observer background (no fixed 8k cap; latest canonical baseline plus all previous checkpoint deltas as separated background-only sections, at least 25% of usable input reserved for new slice, newest deltas kept with recall markers under pressure; stored checkpoint strings preserved verbatim); observer prompt separation background vs new slice with no-repeat/no-resummarize instructions (background block absent on first checkpoint; system prompt frames call as single snapshot with no live transcript); checkpoint record ids emitted and openable through recall; required explicit `complete`; manual observer-spacing parity; `self_compact` accepts covered-tip handoff when a prior checkpoint exists and tracks branch entry ids (same-session branch switches drop pending); chronological move redirects keep recreated old paths separate; hard-backstop test now actually uses `midRunCompaction: "off"`.
- **Observer digest + summary budgets:** `observerToolResultMaxChars` (default `10000`, `0` disables) keeps the leading/trailing ~20% of observer-only tool results above the threshold with omitted counts and recall pointers, and collapses repeated large results. Oversized single head entries fail with `oversized_source_entry`. `checkpointSummaryMaxTokens` (default `0` derives 12% of effective threshold clamped `1500..40000`, fallback `6000`) bounds canonical state (~45%), history (~20%, default 6000), full rendered summary/fallback, and observer output allowance. Collapsed history keeps at most 8 detailed skeletons plus an aggregate recall line; skeleton highlights cap at 600 chars.
- **Configurable schedule and medium fixes:** `checkpointFractions` default `[0.35, 0.55]` (env `PI_BLACKHOLE_CHECKPOINT_FRACTIONS`, valid fractions sorted/deduped). Observer honors `agentMaxTurns`; `idleCompactionAfterMs`/`observerGraceTimeoutMs` reject/clamp above `2,147,483,647`; `midRunCompaction: "off"` still compacts inline at/above threshold.
- **Steering/prompt timing:** preparation notices and manual continuation use `deliverAs: "steer"` with urgent stop/next-action wording. Manual `/blackhole` now compacts immediately with available checkpoints (running a due observer first), and sends `blackhole-compaction-continue` (or a supplied follow-up prompt) only in `onComplete`, so branch order is tail → compaction summary → continuation steer. Pre-compaction `/blackhole` steering and the `manualCompactionRequest`/manual self-compact bypass were removed. Observer checkpoint commits emit a visible, passive `blackhole-checkpoint` harness/environment context message (`display: true`, `triggerTurn: false`) only while the agent run is active; it is skipped after settle and never interrupts or triggers a turn.
- **Latest verification before docs:** full `pnpm test` passed 216 files / 4000 tests (1 skipped); `pnpm check` passed. Targeted tests after the `/blackhole` and delta-cap follow-ups passed (manual-flow, self-compact-tool, blackhole-command, self-compact-trigger, compaction-trigger, checkpoint-store). Docs/config/changelog/README/llms were updated; final full verification is still to rerun after all doc/test changes.
- **Still open:** empty-seed 256k and 512k continuation live experiments; live prompt tuning/cost comparison; observer thinking-level evaluation; giant latest user-message tail handling; image serialization issue #228; user-assisted Pi host/rewind/subagent validation; deferred legacy cleanup after review.

## Live headless review experiment (2026-12-20)

- **Harness/config:** temp workspace clone at `/tmp/pi-blackhole-review/workspace` with project-local `.pi/pi-blackhole-config.json`: `compaction: auto`, `compactionEngine: blackhole`, `compactAfterTokens: 256000`, `compactAfterRatio: 0.9`, `compactReserveTokens: 1`, `observerModel: stepfun/step-5` (thinking `low`), `sessionFallback: false`, `idleCompaction: false`, `midRunCompaction: off`. Main review model: `stepfun/step-5` at `thinking: xhigh`. Observer fractions in code are `35%` / `55%` of the effective threshold (`0.35` / `0.55`); notice at `68%`; `self_compact` eligible at `50%`.
- **Fresh seeded session run (92s):** `review-002` was seeded with 18 preload batches of real repository excerpts (36 messages, ~220,867 estimated tokens) — not a resumed older session. Because that already exceeded both checkpoint fractions, the observer fired immediately at `agent_start` (notice at +0.7s; observer checkpoint seq1 at +9.2s covering all 36 entries; seq2 at +15.8s covering 7 new entries). The main review called `self_compact` at +81.4s; checkpoint seq3 (agent) was appended and compaction #1 ran: `tokensBefore=317017`, `estimatedTokensAfter=22378`, summary 10,685 chars. Output: 3 checkpoints, 1 compaction, 0 errors; review findings were 3 blockers (fallible partial coverage, unserialized checkpoint writers, unbounded/contradictory carry), 3 medium concerns, and test gaps.
- **Same-session continuation:** resuming the same `review-002` session after compaction produced a 4s recovery answer with the top-3 blockers, file references, constraints, and next actions without tools. A second continuation cycle with large appended excerpts called `self_compact` again: checkpoint seq4 (agent, cycle 1) and compaction #2 (`Compaction: #2 in session (1 prior)`, summary 17,942 chars). `scripts/extract-om-entries.mjs` extracted all 4 checkpoints and `scripts/extract-compactions.mjs` extracted both compactions.
- **Live race observation:** in continuation cycle 1, `agent_start` ran before the large new user prompt was measured, so the observer only became due at the first `turn_end`, concurrently with the pending `self_compact`. Inline compaction ran immediately, the process settled quickly, and the in-flight observer was aborted before producing a cycle-1 checkpoint. This mirrors the static review finding that checkpoint/compaction writers are not serialized.
- **Runner detail:** a Pi session launched from inside another Pi session inherits `PI_BLACKHOLE_ROOT_SESSIONS`, which makes `detectSubagentSession` treat the new session as a subagent and disables memory with the default `subagentMemory: off`. `scripts/review-driver.mjs` deletes that inherited marker for the independent review session. This is a harness detail, not a production defect.
- **Fixtures:** full live session + config/prompts + extracted 4 checkpoints, 2 compactions, and transcripts are preserved under `tests/fixtures/live-review-checkpointed-compaction/`; `tests/live-review-fixture.test.ts` locks the two-cycle checkpoint/compaction ordinal reconstruction.

### Observer grace timeout on `self_compact` (implemented in Iteration 5)

When the agent's `self_compact` has been accepted while an observer call that started earlier is still in flight, the API call is already paid for. Compaction now waits up to `observerGraceTimeoutMs` (default 30s, `0` cancels immediately) for the observer to finish and append its checkpoint before the agent compaction summary. After timeout the observer is aborted and late appends are suppressed; overlapping automatic observer launches are prevented by active-run tracking and writer serialization. This is implemented in `Runtime`/`compaction-trigger.ts`/`checkpoint/observer.ts` with concurrency tests.

## Cleanup status (2026-12-21)

Completed cleanup pass (semantic salvage, not wholesale deletion):

- **Removed dormant runtime:** `src/om/consolidation.ts`, `src/om/shutdown-observe.ts`, `src/om/agents/{observer,reflector,dropper}/`, their legacy-only tests/fixtures, runtime cursor fields/methods (`cursors`, `getCursor`, `advanceCursor`, `loadCursorsFromPending`, `saveCursorsToPending`, `scheduleCursorFlush`, `lastReflectorError`, `lastDropperError`), and legacy cursor persistence.
- **Salvaged shared helpers:** `source-chunking.ts` (prefix cap/serialized fit), `prompt-budget.ts` (trimmed to the active checkpoint stage), `agents/{agent-context,completion,turn-cap}.ts`, `provider-stream.ts`, `worker-attempt.ts`, `worker-cache-key.ts`, `worker-usage.ts`, `retryable-error.ts` (extended framing for `Checkpoint observer:` while keeping historical worker framing classification), model resolution/cooldowns, and `worker-usage` diagnostics.
- **Pending surfaces:** `src/om/pending.ts` is now read-only legacy parsing; no new pending or cursor files are written. `/blackhole` in manual mode still migrates/flushes an existing historical pending file and clears it; `/blackhole cleanup`, `/blackhole-export`, project-recall corpus, and cleanup utilities still read historical pending files.
- **UI/commands:** status bar now renders active checkpoint/context gauges (`O` uncovered observer backlog to next checkpoint target, `S` self-compact readiness, `X` compaction threshold) plus checkpoint observer events. `/blackhole-memory` status reports checkpoint coverage/objective/current state/context/schedule and only appends legacy ledger counts when historical `om.*` records exist; `view`/`full` remain read-only historical ledger views.
- **Config/UI/docs:** removed dead worker knobs (`observeAfterTokens`, `reflectAfterTokens`, `observeOnShutdown`, `observationsPoolTargetTokens`, `reflectorInputMaxTokens`, `dropperInputMaxTokens`, `dropperPressureThreshold`, `dropperPoolFullnessThreshold`, `observerChunkMaxTokens`, `observerPreambleMaxTokens`, `reflectorModel`/`reflectorFallbackModels`, `dropperModel`/`dropperFallbackModels`) from `UnifiedConfig`, defaults, env maps, modal, `example-config.json`, and docs; removed the obsolete `observeAfterTokens > observerChunkMaxTokens` warning. Retained `showWorkerNotifications`/`tryEmitWorkerInfo` for the checkpoint observer's follow-up notification wiring.
- **Retained on purpose:**
  - historical ledger read/fold/projection/aliases/recall/export and `reverse-recall.ts`;
  - `src/hooks/before-compact.ts` legacy OM projection injection for old sessions;
  - legacy ledger rendering keys `observationsPoolMaxTokens`, `reflectionsPoolMaxTokens`, `fullFoldAlways`, `reflectionTimestamps`, `reflectionSupersedes` (documented as historical-rendering compatibility);
  - backward-compat migration keys `overrideDefaultCompaction`, `noAutoCompact`, `passive` and legacy config source fallbacks;
  - existing settled `agent_end` compaction path (still a live backstop, not dead);
  - historical docs (`docs/OLD_CONFIG.md`, `docs/MIGRATION-GUIDE.md`) and legacy ledger compatibility tests.
- **Still deferred:** `src/changelog/migration-notice.ts` TODO(0.5.3) removal; live/provider validation and user-assisted host/rewind/fork/subagent validation; any final release-changelog work.

## Checkpoint observer notifications & telemetry (implemented 2026-12-21)

Completed the post-cleanup observer observability pass:

- [x] Wire routine checkpoint-observer progress through `showWorkerNotifications` / `Runtime.tryEmitWorkerInfo`: observer start on the resolved model (chunk/background/budget), fallback/retry attempts, checkpoint saved (sequence, coverage, model), and routine skips such as no-new-content and input-budget exhaustion. `showWorkerNotifications: false` suppresses only these routine toasts; warnings/errors (oversized source, serialization failure, observer failure, provider/resolve warnings) still use the notice/warning channel so they remain visible.
- [x] Add low-noise lifecycle telemetry for natural-use review: `checkpoint.launch` and `checkpoint.trigger_skip` (trigger origin, session/cycle, uncovered backlog, main-session context accounting), `checkpoint.observer_start` (resolved model/provenance/thinking, main context, prior-state/budget/chunk shape and truncation), `checkpoint.observer_retry`, `checkpoint.observer_complete` (attempt duration and result counts), enriched `checkpoint.observer_attempt_error`, enriched `checkpoint.recorded` (sequence/rebase/live-branch delta/state merge/durations/record sizes), `checkpoint.skip` (reason-specific skips including stale/cancelled/branch-changed/budget/oversize), and `checkpoint.finish` (outcome, duration, attempts, final model/source and finish-time main context). Trigger launch and observer pass share one debug `runId` through the async debug-log context. Runtime resolution logs `model.resolved` with candidate index/fallback provenance and `model.unavailable` reasons; existing cooldown/size-skip diagnostics remain. Existing `self_compact.*`/`compaction_trigger.*` handshake events cover the compaction side.
- [x] Focused tests cover `showWorkerNotifications` on/off, headless mode, failure warnings with notifications off, fallback success, budget-exhausted and oversized skips, no-new-content, stale generation, cancelled runs, trigger launch correlation/shared runId, and runtime model provenance (`tests/checkpoint-observability.test.ts`, `tests/checkpoint-trigger-telemetry.test.ts`).

## Architectural invariants

These are the constraints every phase must preserve. Modules, names, schemas, and internal shapes may change freely as long as these hold.

1. **Append-only history, canonical current state.** Each checkpoint records new deltas and an updated current-state snapshot. The latest snapshot is canonical for the current situation; historical blocks preserve rationale and provenance and must make supersession explicit rather than presenting equal-weight contradictions.
2. **Verified coverage before deletion.** Raw transcript may leave the active context only when it is covered by a validated checkpoint, a validated agent summary, or an explicit final-observer/harness fallback. Coverage cursors advance only over entries actually seen and validated, and remain branch/fork safe.
3. **Independent budgets.** Session model window (`C_s`), observer model window (`C_o`), and observer usable input are separate quantities. Compaction threshold composes cap, window ratio, and reserve (not competing precedence modes) and is re-derived on model switch. Checkpoint spacing respects the observer's real input budget, not only threshold percentages.
4. **Bounded carried memory.** Summary material carried across compaction cycles has a token budget. When exceeded, collapse the oldest blocks to a deterministic skeleton (goal, decisions, files, commits, entry-range pointers usable by `recall`). Never LLM-summarize summaries.
5. **Deterministic runtime appendix.** Files touched, commits, git state, timestamps, and environment details are derived deterministically at compaction time, bounded in size, and keep actual git state separate from transcript-reported activity.
6. **Safe compaction boundary.** A tool handler never mutates session history mid-call. `self_compact` validates eligibility, records an idempotent pending intent, returns an ack, and compacts at a safe turn boundary with paired tool calls. Mid-run requests continue the same run (inline path) unless Phase 0 rejects that.
7. **Fallback chain and hard backstop.** Missing/invalid agent summary falls back to an observer pass over the uncovered delta, then the deterministic/remaining fallback, then Pi's default. The hard threshold always compacts even if the agent never calls `self_compact`.
8. **Fast unit tests, separate live probe harness.** `pnpm test` stays network-free with synthetic entries/fake loops. A fixture-driven live harness with real API calls lives outside CI and is used to evaluate summary quality, cost, and multi-cycle behavior.
9. **Recall compatibility.** Do not break parsing of historical compaction outputs. Provenance/source anchors in new output must remain resolvable by recall.
10. **Forward-looking handoff.** Every summarization surface writes for a future self that can inspect code/git/recall: prioritize next actions, blockers, constraints, rationale, rejected approaches, and non-obvious context over recaps of discoverable implementation details. Render canonical state with next actions before completed milestones, and keep deterministic repository facts in the appendix.

## Phase map

Phases are sequential dependencies, but each is allowed to reshape later-phase assumptions when implementation findings demand it. A phase should leave the repo shippable or clearly behind an opt-in path until the new path owns behavior.

| Phase                                                  | Depends on                       | Behavior change                        | Main outcome                                                                                                                                |
| ------------------------------------------------------ | -------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **0 — Framing, host spike, fixture harness**           | —                                | None                                   | Decisions locked; Pi host semantics verified; live eval/probe harness skeleton runs baseline and candidate on fixture sessions              |
| **1 — Threshold and context accounting foundation**    | 0                                | Diagnostics only                       | Composable threshold, usage/estimator measurement, model-switch recomputation, observer budget math                                         |
| **2 — Checkpoint Observer and structured persistence** | 0, 1                             | New pipeline path                      | Reworked observer emits validated structured checkpoints with branch-safe coverage; Reflector/Dropper path retired                          |
| **3 — Compaction assembly and integration**            | 2                                | Compaction output changes              | Canonical state + bounded deltas + deterministic appendix rendered into compaction; fallback chain and recall/resolution compatibility      |
| **4 — `self_compact`, notice, and hard backstop**      | 3                                | Agent-facing tool + mid-run compaction | Always-registered tool, eligibility gate, preparation notice, pending intent/idempotency, turn-boundary compaction, hard-threshold backstop |
| **5 — Idle/cache-aware compaction**                    | 4                                | Opt-in optimization                    | Cache-retention metadata and idle-gap policy, evaluated last and off by default                                                             |
| **6 — Evaluation, cleanup, release readiness**         | Continuous; final gate after 4/5 | Cleanup                                | Multi-cycle quality comparison, dead code/config removal, docs, soak, release gate                                                          |

---

## Phase 0 — Framing, host spike, fixture harness

**Purpose:** Turn the design discussion into verified host behavior and a repeatable evaluation loop before the pipeline is rewritten.

**Work:**

- Resolve the open architectural questions in this document (or record the chosen answer here).
- Verify on the installed Pi host how a tool-initiated compaction behaves:
  - can `self_compact` run via the existing non-aborting inline adapter at a turn boundary and continue the same run;
  - how tool calls/results in the same assistant message interact with a pending compaction;
  - model switch, session replacement, non-persisted sessions, cancellation, and stale context behavior.
- Define the checkpoint contract at a behavioral level: state snapshot, deltas, coverage range, provenance, supersession, carry/collapse rules, and the cycle model across compactions.
- Define threshold and observer-budget formulas with worked examples for 128k, 256k, and 1M session windows and 128k/256k observer windows.
- Build the fixture/live evaluation harness skeleton:
  - fixture session JSONL/transcripts with planted facts requiring exact recall (decisions + rationale, rejected approaches, constraints, files/identifiers, errors, completed/remaining work);
  - a probe runner that exercises the compaction path with real provider calls (separate from `pnpm test`), or directly invokes pipeline modules depending on the chosen harness layer;
  - metrics for recall correctness, token/cost/latency, and multi-compaction chains (3-5 compactions);
  - baseline arm against the current pipeline/Pi behavior.
- Record the resolved architecture decisions above: rolling canonical state, branch entries, delta+suffix agent handoff, VCC fallback, `/blackhole` manual flow, self-compact inline continuation, and the deferred host validation.

**Exit criteria:**

- Host spike answers are recorded with evidence and any Pi-version caveats.
- Harness can run at least one fixture through the baseline and report metrics reproducibly.
- The phase's chosen contracts are written down clearly enough for Phase 1-2 to start; cheap naming/schema details may remain open.

**Freedom:** Harness implementation shape (direct module invocation vs full Pi SDK/RPC run, or both) is open; prefer the simplest layer that faithfully exercises what is being evaluated, adding a host-level mode only where lifecycle semantics matter.

---

## Phase 1 — Threshold and context accounting foundation

**Purpose:** Establish one truthful, model-aware notion of “how full is the context” and “when should compaction/checkpointing fire,” independent of the pipeline rewrite.

**Work:**

- Replace threshold precedence modes with a composable effective threshold (cap + ratio + reserve, re-derived from the active session model on every evaluation, including mid-session switches).
- Measure current context from provider usage where available, with a conservative estimator fallback; keep diagnostics that expose window, effective threshold, current usage, usage source, and self-compact eligibility.
- Provide the observer input-budget calculation used by checkpoint scheduling and chunking (static prompt/tool overhead, previous state summary, output allowance, safety margin).
- Wire eligibility/progress helpers that later phases can use without duplicating math; remove or replace old threshold/worker accounting once nothing depends on it.
- Define the new clean-cut config surface needed by the rework, if not already finalized in Phase 0.

**Exit criteria:**

- Unit tests cover model windows, config combinations, model switching, usage-present/absent, and boundary cases (tiny windows, 128k/256k/1M).
- Diagnostics show the resolved values; existing compaction behavior remains unchanged except for any Phase 0-approved threshold changes.
- No pipeline worker or observer code has to re-implement token-budget math.

**Freedom:** Keep helper boundaries small and testable; it is fine to retire old threshold helpers rather than preserving wrappers.

---

## Phase 2 — Checkpoint Observer and structured persistence

**Purpose:** Replace Observer/Reflector/Dropper with a checkpoint summarizer that produces validated structured records and honest coverage.

**Work:**

- Rework the observer into a checkpoint worker: input is the uncovered transcript slice (plus previous state/delta context as decided), output is a validated structured checkpoint (state snapshot, deltas, provenance/coverage metadata).
- Prefer a constrained single-pass structured-output call with sequential chunking when the input exceeds observer budget; retain multi-turn/retry/fallback mechanics only where they add value. Treat the thinking-off/single-pass quality claim as something the harness measures.
- Introduce the clean-cut branch persistence/custom entry format for checkpoints and coverage markers, with fork/resume/branch-switch behavior and pending/manual handling according to Phase 0 decisions.
- Implement coverage validation: only seen and validated ranges advance; failures, malformed output, timeouts, and fallbacks leave coverage untouched and are retryable.
- Integrate the observer budget with checkpoint scheduling (more checkpoints/chained batches for smaller observer windows).
- Remove Reflector/Dropper stages and observation-pool logic from the active pipeline once the new path owns behavior; keep only what the new design actually uses.
- Ensure checkpoints can cite entry ranges/source IDs for later `recall` provenance.

**Exit criteria:**

- Unit tests cover structured validation, empty/no-op chunks, malformed output, observer model fallback/cooldown, oversized slices, small observer windows, fork/resume/branch change, and manual mode if retained.
- A checkpoint commits only with verified coverage; failures never silently advance a cursor.
- The old 3-worker pipeline is no longer required at runtime (baseline evaluation may compare against a pinned commit or recorded fixtures).

**Freedom:** Checkpoint schema field names and storage layout may evolve; what matters is the behavioral contract and validator honesty.

---

## Phase 3 — Compaction assembly and integration

**Purpose:** Produce the final compacted context from checkpoints and deterministic state, and make it survive multiple compaction cycles without drift.

**Work:**

- Implement the assembler/renderer:
  - canonical current-state snapshot;
  - bounded historical checkpoint deltas/decisions with explicit supersession;
  - deterministic appendix: touched files, commits, actual git state, timestamp/environment details, bounded and timeout-safe;
  - retained raw tail according to the existing cut policy (or its clean-cut replacement).
- Implement carried-memory budgeting and collapse to deterministic skeletons plus `recall` pointers when old history exceeds budget.
- Define the multi-compaction cycle model: how the compacted summary seeds the next cycle, how observer checkpoints update the canonical state across cycles, and how older history is bounded without LLM re-summarization.
- Wire the new summary into `session_before_compact`, with `compactionSummaryMode: "append"` as the default (reusing append-compaction immutable segment/mutable trailing state concepts).
- Implement the `/blackhole` manual flow: observer when near threshold, otherwise prefix-compaction steering message, wait for agent settle/summary, then compact.
- Implement the fallback chain for missing/invalid summaries and preserve recall parsing/anchoring compatibility for both historical and new compaction output.
- Preserve existing branch/lineage safety for summaries and source anchors.

**Exit criteria:**

- Unit/integration tests cover summary rendering, contradiction/supersession behavior, bounded carry collapse, deterministic appendix size limits, fallback chain, recall parsing of historical outputs, and branch/lineage behavior.
- A multi-compaction fixture chain demonstrates that early decisions/constraints survive several compactions without being overwritten.
- Summary size and tail policy do not exceed context capacity in tested scenarios.

**Freedom:** How the summary is formatted and how much of the existing VCC/append machinery is retained is open as long as recall compatibility, deterministic extraction quality, and fallbacks hold.

---

## Phase 4 — `self_compact`, notice, and hard backstop

**Purpose:** Let the working agent deliberately hand off a summary and compact at a safe boundary, while the harness remains authoritative.

**Work:**

- Register the always-available compaction tool with a static schema/description (cache-safe). Harness—not model-supplied arguments—enforces eligibility (initially ~50% of effective threshold).
- Add the preparation notification at the chosen progress point (~60-75% of threshold or Phase 0 equivalent), instructing forward-looking work focus without mutating cached prefixes unnecessarily.
- Persist a pending compaction intent keyed by session/branch/cycle, return an ack from the handler, execute compaction at a turn boundary, and make duplicate/interrupted calls idempotent.
- Validate and reject unsafe calls (ineligible, other pending tool calls, too little new content, malformed summary), then fall back through the defined chain.
- Define how the agent's submitted summary merges with observer checkpoints (delta-only vs full snapshot as decided) and how its coverage watermark is established.
- Ensure mid-run continuation uses the safe inline path (or the Phase 0-approved equivalent) and preserves tool-call/result pairing.
- Keep the hard-threshold backstop: agents that never self-compact are still compacted, with an observer pass over uncovered delta if needed.
- When the run settles after a compaction instead of continuing, emit a synthetic continuation message (reuse existing resume/steering tooling) so the agent resumes the work.
- Consider the optional text-marker compatibility path only if still desired; the tool path remains primary.

**Exit criteria:**

- Harness tests cover ineligible/duplicate calls, tool-pairing rejection, cancellation/failure recovery, model switch, pending-intent cleanup, observer+agent summary merge, and same-run continuation.
- Live probe harness exercises at least one self-compact fixture end-to-end.
- Hard-threshold path works without any tool call.

**Freedom:** Tool parameter structure and exact summary fields may change; do not weaken harness-side validation, idempotency, or safe-boundary guarantees.

---

## Phase 5 — Idle/cache-aware compaction (deferred to the end)

**Purpose:** Optionally compact while a provider prefix cache is still warm, to avoid a cold full-context prefill later. This is an economic/timing optimization, not cache preservation (compaction replaces the prefix).

**Work:**

- Add provider/model cache-retention metadata and idle-gap tracking; leave disabled when unknown.
- Choose timer vs on-resume policy (or both) based on collected idle-gap data; keep threshold high so compaction is likely needed soon anyway.
- If replaying a captured request is required for warm summary generation, follow the safety properties of `pi-prefix-cache-compaction`: model/branch/freshness checks, prefix-preservation assertion, stale-capture fallback, bounded size, no credentials persisted.
- Log costs/idle gaps so the benefit can be measured; treat any provider-specific wire handling as optional/fallback-safe.
- Keep it opt-in/off by default until data supports enabling it.

**Exit criteria:**

- Safe fallback on missing/stale/mismatched captures and provider errors.
- Unit tests for TTL/idle/threshold decisions; no network-dependent tests.
- Economics/measurement data recorded from fixture or real usage.

---

## Phase 6 — Evaluation, cleanup, release readiness

**Purpose:** Prove the rework solves multi-compaction quality without unacceptable cost, then remove the dead old architecture.

**Work:**

- Run the fixture/live harness across 3-5 compaction chains comparing:
  - prior blackhole pipeline / baseline behavior;
  - checkpoint-only observer assembly;
  - checkpoint + `self_compact`;
  - optionally idle compaction once Phase 5 exists.
- Probe handoff quality and exact recall: whether the future assistant can state the next action and continue without rereading the transcript; decisions with rationale, rejected approaches, user constraints, non-obvious facts, error strings, what remains, and pointers to discoverable files/commits/files via recall or git.
- Measure tokens, calls, latency, cost, and failure/fallback rates.
- Decide defaults from data; tune checkpoint percentages/notification point/carry budget with evidence rather than assumption.
- Remove dead code, old config keys, old pending formats, and unused worker modules; update docs (`architecture.md`, `observational-memory.md`, `CONFIG.md`, README/llms.txt defaults where applicable), `CHANGELOG.md`, and config UI.
- Verify historical compaction outputs still parse via recall; verify new outputs parse and resolve source anchors/aliases.
- Full Pi host/SDK live validation is the final, user-assisted step (manual session rewind, real tokens); do not automate/pretend to reproduce it earlier. Soak-test on real sessions/subagents where host lifecycle behavior changed; record any Pi-version constraints.

**Exit criteria:**

- Evaluation report shows multi-compaction continuity meets agreed quality/cost bar.
- `pnpm check`, full `pnpm test`, and docs consistency pass.
- Recall compatibility regression tests over historical compaction outputs pass.
- No dead Reflector/Dropper/old-pipeline paths remain unless deliberately documented.

---

## Working protocol for implementing agents

- Read this plan's goal and invariants before touching code. The phase objective is the contract; module layout, function names, and exact schemas are implementation choices unless a phase says otherwise.
- Phases may expose findings that invalidate later-phase assumptions. Update this document with the decision and keep moving; do not preserve a bad assumption merely because it is written here.
- Keep `pnpm test` offline and fast. Live fixture/API experiments belong in the separate harness, never in CI tests.
- Preserve recall compatibility for old compaction outputs as a regression test, not just an assumption.
- When changing defaults or config, cross-check README/docs/`llms.txt` against `src/core/unified-config.ts` per project conventions.
- Prefer deleting superseded architecture cleanly over maintaining compatibility layers; this rework is explicitly a clean cut.

## Resolved architectural decisions (2026-12-19)

1. **Rolling canonical state.** One canonical state snapshot rolls forward across the entire session, updated by checkpoints each cycle. Historical deltas are bounded/collapsed deterministically. Reuse the append-compaction document's concepts where they fit (immutable segments + mutable trailing state, prefix-preserving behavior, fallback summaries).
2. **Branch custom entries.** Structured checkpoints and the rolling state live in new branch custom entries (persisted across resume/fork/branch switches, provenance-capable). In-memory-only checkpoint state is not acceptable. Compaction details may still carry a pointer/projection for recall and `/blackhole`.
3. **Agent handoff.** `self_compact` submits a delta state update since the last verified checkpoint; the harness merges it using the covered entry watermark. After an observer checkpoint commits while the run is active, a visible passive harness/environment context message tells the agent what was covered without triggering a turn or interrupting work; it is never delivered after settle.
4. **VCC fallback.** Keep VCC `compile()` as an emergency fallback. If extra observer runs are still available in the fallback case, append their output into the compaction output while retaining deterministic sections. Deterministic files/commits/git extraction remains. Primary summary generation is checkpointed state reconstruction.
5. **Modes and `/blackhole`.** Adapt the command rather than removing it. `compactionSummaryMode: "append"` becomes the default. Manual compaction via `/blackhole` performs a real compaction flow immediately with available checkpoints (or VCC fallback): wait for an already-started observer within grace, fire the observer if due, then compact and render the summary; only after `onComplete` send the continuation steering message (or supplied follow-up prompt). No pre-compaction steering request is inserted, so branch order is tail -> compaction summary -> continuation steer. (Updated in Iteration 5.)
6. **Self-compact continuation.** Accepted mid-run `self_compact` works with `midRunCompaction` and never aborts the run; use the non-aborting inline path and continue the same run. If the agent settles unexpectedly (e.g. misreads the work as finished), emit a synthetic continuation message such as "continue the work started" so the run resumes. Reuse existing resume/steering tooling where possible.
7. **Fixture harness / host validation.** Direct-module fixture evaluation is built during Phase 0 and used throughout. Full Pi host/SDK validation is deferred to the very end and requires user interaction (manual session rewind to avoid burning tokens); do not try to reproduce that live host loop autonomously in early phases.

## Append semantics rework (implemented 2026-12-21)

- **Schema:** `PiVccAppendCompactionDetails` is unversioned; each compaction stores one delta-only immutable `PiVccSegment` (`checkpointThroughSequence`, `checkpointRecordIds`, coverage marker), one mutable `overlaySummary` (canonical state + deterministic appendix + full file ranking), and `trailingSummary` (recall/OM). `isPiVccAppendDetails` fails closed; no legacy append-details compatibility layer is kept on this experimental branch.
- **Rendering:** `renderAppendCompactionParts()` emits only checkpoint deltas newer than prior segments' horizon (+ `[Fallback Summary]` for uncovered entries) for the segment, and renders the bottom overlay once. `before-compact` splits `checkpointSummaryMaxTokens` (~55% overlay, remainder delta segment + fallback reserve) and keeps the stored complete fallback summary as a rewrite-format replacement.
- **Projection:** `projectAppendOnlyContext()` emits collapsed stub → full delta segments → overlay custom message (`blackhole-compaction-overlay`) → trailing custom message (`blackhole-compaction-tail`) → raw tail. Count collapse keeps newest 2–3 segments full (`APPEND_FULL_SEGMENT_LIMIT = 3`, keep 2, batch 2); token budget 16k/12k; stubs preserve entry-id/global coverage, message counts, firstKept, checkpoint horizon, and record ids, bounded to 1.5k tokens with >10 aggregation. Manual `/blackhole`/legacy chain-start rebases reset chain and overlay.
- **Long-chain fixture:** `scripts/generate-append-chain-fixture.mjs` drives the actual `registerBeforeCompactHook`, append renderer, chain builder, agent checkpoint builder, projection, and deterministic file index over 8 compactions with alternating 3/2 observer checkpoints (20 total) plus one main-agent `self_compact` checkpoint per cycle (8 total), manual rebase at compaction 4, and collapse events at compactions 7–8. Uncovered fallback (`--with-uncovered-fallback`) and heavy delta (`--stress-large`) are opt-in edge cases; the default fixture stays on the normal observer + agent handoff path with no `[Fallback Summary]`. Seed prose/messages come from committed live-review fixtures (`--seed-session` can add more); output is committed at `tests/fixtures/append-long-chain/` (session JSONL, `analysis.json`, per-compaction `outputs/compaction-XX.md`, README) and validated by `tests/append-long-chain-fixture.test.ts`.
- **Tests/docs:** `tests/append-delta-semantics.test.ts` covers delta-only segments, overlay/tail ordering, horizon filtering, batch/token collapse, stub aggregation, and bounded markers; docs (`APPEND_COMPACTION.md`, `docs/observational-memory.md`, `docs/architecture.md`, `docs/CONFIG.md`, README) and this plan are updated. Durable decisions/rejected-approach lifecycle remains open.
