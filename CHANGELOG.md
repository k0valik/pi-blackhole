## [Unreleased]

### Added

- **Checkpoint handoff quality and opt-in context controls.** Checkpoint deltas now include a bounded `failuresAndFixes` list (cap 8) with lean observer/`self_compact` guidance for non-obvious errors plus the fix/prevention rule; rendered history, full checkpoint records, and collapsed skeletons include it. Compaction summaries now render deterministic `[Latest User Request]` and `[Verification]` sections (using the latest non-empty verification lists across checkpoints) in both replacement and append-overlay output. Passive model-visible `blackhole-checkpoint` messages are now opt-in via `checkpointPassiveContext` (default `false`), while TUI saved-checkpoint notifications remain; the message still uses `triggerTurn: false` and is suppressed after settle. Added opt-in `restoreRecentFiles` (default `false`) for bounded cached excerpts from up to 3 recent successful `read` results (1,200 tokens/file, 3,600 total), fenced by failed reads and the kept cut point, with no filesystem reads and append-overlay-only placement. Added env overrides `PI_BLACKHOLE_CHECKPOINT_PASSIVE_CONTEXT` and `PI_BLACKHOLE_RESTORE_RECENT_FILES`, plus config/docs/example updates.
- **Checkpointed compaction architecture (experimental branch).** Replaces the active Observer → Reflector → Dropper pipeline with a structured `record_checkpoint` observer that maintains a rolling canonical `[Session State]` (objective/current state, ordered next actions, blockers, constraints, milestones) plus bounded historical deltas in `om.checkpoint.recorded` branch entries. Coverage advances only over delivered source entries with explicit `complete=true` (entire chunk) or a cited contiguous head prefix with `complete=false`; missing/incomplete malformed passes fail closed and never append or advance. Added forward-looking handoff rendering (`Compaction: #N in session (M prior)` indicator, canonical state ordering, supersession note, deterministic collapse of old history to recall pointers, `[Fallback Summary]` for uncovered tails, VCC fallback when no checkpoints exist), and `compactionSummaryMode: "append"` as the default.
- **`self_compact` tool + preparation notice + hard backstop.** Always-registered tool accepting a forward-looking handoff plus optional state/delta patches, harness-side eligibility gate (50% of effective threshold), idempotent pending intent, validation of aborted runs/sibling tool calls/no-new-content/unavailable adapter, safe turn-boundary execution via the non-aborting inline path, one-shot synthetic continuation only when a run settles immediately after compaction, retry/backoff/cancellation handling, and a preparation notice at 82% of threshold. Hard-threshold compaction still runs without tool use.
- **Composable context accounting + observer budgeting.** Effective threshold is `min(cap, ratio × window, window − reserve)` with explicit `compactAfterRatio` replacing the preset ratio; trusted provider usage is used only for the active model and invalidates across model switches, with transcript-estimator fallback. Added shared `prompt-budget.ts` measurement for the checkpoint observer prompt/schema, `checkpoint/budget.ts` usable chunk budget, observer-budget-aware checkpoint spacing, and salvaged `source-chunking.ts` prefix cap/fit helpers from the legacy consolidation pipeline.
- **Opt-in after-expiry idle compaction.** `idleCompaction` (default `false`), `idleCompactionMinFraction` (default `0.85`), and `idleCompactionCacheTtlMs` (assumed prompt-cache TTL when the model declares no `promptCache`; legacy `idleCompactionAfterMs` remains an alias); arms on `agent_settled` when context is near the threshold, derives the deadline from the last post-compaction cache use (successful/aborted assistant reply or pi `cache_warm` usage entry for the active model), re-arms when a refresh moves the deadline, and compacts **after** expiry deterministically without extra LLM calls or warm-up. Failed/error replies and pre-compaction entries are ignored, unknown TTLs stay off, and pi idle cache warming of the fresh compacted prefix is suppressed via `cache_warming_decision` until the next real turn. Env overrides `PI_BLACKHOLE_IDLE_COMPACTION*` added.
- **Opt-in prefix compaction replay.** `prefixCompaction` (default `false`) and optional `prefixCompactionModel` capture the last successful provider request per session (`before_provider_request`), then on `session_before_compact` replay it with one summary instruction appended before the deterministic checkpoint render. Same-model replay uses the exact captured payload for the supported wire APIs (`openai-completions`, `openai-responses`, `anthropic-messages`, keyed by `model.api`) and refuses stale captures that do not cover the selected cut; a configured secondary model uses a canonical serialized replay (cold cache) with its own context-window gate. The agent summary is merged into the compacted summary as a budgeted `[Agent Summary]` section (replace mode and append-mode overlay), never persisted as a checkpoint record, and skipped when `self_compact` already supplied the handoff or on idle compaction. Replay failures fall back deterministically; no post-compaction warm-up request is sent. Added `PI_BLACKHOLE_PREFIX_COMPACTION` and docs/example config.
- **Multi-cycle evaluation harness + recall compatibility tests.** Added fixture probe scoring and `runEvalChain` metrics (observer runs, provider calls/failures, tokens, latency, cost rates) over a five-cycle planted-fact fixture, gated live-provider arm with deterministic VCC baseline comparison, and regression tests that new checkpoint source anchors resolve through recall while legacy `om.folded` details/aliases and VCC previous-summary merging stay compatible.
- **Compaction-history extraction helper.** `scripts/extract-compactions.mjs` extracts session compaction entries to numbered markdown files for comparing handoffs across compaction cycles. Added `scripts/extract-om-entries.mjs` for checkpoint/legacy OM entry inspection, `scripts/seed-review-session.mjs` for large-context session seeding, and `scripts/review-driver.mjs` for read-only headless Pi RPC review runs. Preserved a two-cycle live `stepfun/step-5` review session (4 checkpoints, 2 compactions) under `tests/fixtures/live-review-checkpointed-compaction/` with regression coverage in `tests/live-review-fixture.test.ts`.
- **Deterministic hot-file index for compaction summaries.** `src/om/checkpoint/files.ts` now collects branch-wide file activity from native tools, Bash mutations, nested/codemode calls, and arbitrary path-bearing MCP/custom tools (without materializing large read results), ranks files by damped edit/read activity plus recency and git-dirty status, reserves up to 4 pinned canonical-state paths and 2 early read-only document anchors, caps output at 20 paths with explicit overflow, and renders project-local paths relative to cwd. Append-mode segments skip files already shown in active prior segments and surface unseen ranked files; replace mode re-ranks the whole branch. Historical checkpoint deltas no longer repeat `filesChanged[]` in rendered history; the deterministic file section owns file pointers while the latest delta still feeds pinned detection.
- **Observer checkpoint fractions raised to 35%/55% and made configurable.** Checkpoint scheduling uses `checkpointFractions` (default `[0.35, 0.55]`, validated/sorted/deduplicated; env `PI_BLACKHOLE_CHECKPOINT_FRACTIONS`) of the effective compaction threshold; preparation notice is `0.82` and `self_compact` eligibility is `0.5`. Observer-budget spacing still fires early for small observer windows.
- **Serialized checkpoint/compaction writers with observer grace.** `observerGraceTimeoutMs` (default `30000`, `0` cancels immediately; env `PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS`) lets an already-started observer finish and append its checkpoint before compaction. After timeout the observer is aborted and late appends are suppressed; observer commits reject competing checkpoint/compaction writes and rebase sequence/state on the live branch. Automatic observer launches are suppressed during compaction/pending `self_compact`; a grace-completed observer covering all entries still preserves the queued agent handoff.
- **Explicit constraint supersession and deterministic carry caps.** `state.supersededConstraints` is accepted by the observer and `self_compact` and removes exact prior constraints (even if repeated in incoming constraints; unknown entries are harmless). Canonical state is capped at completed 20 (newest), inProgress 8, blocked 8, nextActions 12, constraints 24 (newest); deltas cap decisions 12, rejectedApproaches 8, importantEvents 12, filesChanged 24, openQuestions 8, and verification 8 per list for both observer and agent checkpoints.
- **Observer input digest and threshold-relative summary budget.** `observerToolResultMaxChars` (default `10000`, `0` disables; env `PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS`) treats observer-visible tool results larger than the threshold as large and keeps only their leading and trailing ~20% edges with omitted counts and recall pointers while collapsing repeated large results. Oversized single head entries fail closed with `oversized_source_entry`; observer honors configured `agentMaxTurns`. `checkpointSummaryMaxTokens` (default `0` derives 12% of effective threshold clamped to 1,500–40,000, fallback 6,000; env `PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS`) bounds canonical state, history, total rendered summary/fallback, and observer output allowance; collapsed history keeps at most 8 detailed skeletons plus an aggregate recall line, highlights capped at 600 chars.
- **Urgent steering wording and delivery.** Preparation notices, boundary notes, and `/blackhole` continuation use `deliverAs: "steer"` so they reach the model after the current tool results rather than waiting for `nextTurn`. Notice/tool prompts tell the agent to pause exploration when a preparation notice arrives and make `self_compact` its next action alone with a forward-looking handoff. Hard-threshold compaction now still runs inline at `turn_end` even when `midRunCompaction: "off"`.

### Fixed

- **Lenient `self_compact` argument salvage.** `self_compact` now accepts calls with a missing or empty `summary` by deriving one from structured state/delta text, and salvages fields placed in the wrong bucket (for example `delta` keys nested under `state`) instead of silently dropping them. The preparation notice now names the `summary` field and `state`/`delta` patch layout. Added regression coverage for misplaced fields, derived summaries, and the combined failure shape.
- **Self-compact continuation survives a text-only post-compaction turn.** The one-shot continuation marker is no longer cleared by the post-`self_compact` assistant acknowledgment's `turn_end` (which previously left the run settling without resuming). At Pi's final actionable `agent_before_settle` boundary, entries after the compaction are inspected: if the model only emitted text with no post-compaction tool work and no user/queued message follows, the harness appends one `blackhole-compaction-continue` custom message and returns `continue: true` for one provider request. The continuation text demands a concrete next action rather than another status acknowledgment; aborted/non-completed boundaries skip it, and `agent_settled` clears leftover markers. Added regression coverage for the exact text-acknowledgment timeline plus tool-work, user-message, queued-message, no-turn, and abort branches.
- **Cleaner checkpoint handoff rendering and guidance.** Deterministic git/file appendix sections are now preserved when a capped replacement summary or append overlay needs to trim model-authored state, instead of being cut off at the end. State/delta list normalization collapses case-, whitespace-, and trailing-punctuation-only duplicates (including constraint patches against existing state), and observer/`self_compact` guidance explicitly rejects tool-reading/search progress in `completed`/`importantEvents`, paraphrased repeat constraints, and dropping continuation-affecting open questions instead of reflecting them in `blocked`/`nextActions`.
- **Review hardening for checkpointed, prefix-replay, and idle compaction.** Append-mode rebases now carry a bounded collapsed provenance of prior checkpoint records (ids, coverage, decision/rejected highlights) into the new chain-start segment instead of dropping earlier deltas silently; append delta segments preserve newest checkpoint blocks under budget and canonical state bounds oversized objective/current-state text so forward-looking lists survive. `self_compact` rejects `memory: false`/disabled-memory sessions and non-`auto` compaction modes (and the trigger cancels stale queued intents), preventing accepted handoffs from falling back outside the checkpointed renderer. Idle compaction clears its timer on `session_tree`, treats `cacheRetention: "none"` as cache-disabled (no heuristic fallback), and secondary prefix replay honors configured target `contextWindow` overrides. Prefix replay rejects truncated (`stopReason: "length"`) replies and skips stale exact captures before paying for the replay request.
- **Checkpointed handoff hardening from live review findings.** Reserved up to 30% of `checkpointSummaryMaxTokens` for uncovered-tail `[Fallback Summary]` before rendering, so near-budget checkpoints can no longer prefix-truncate the fallback away. Persisted checkpoint strings stay intact (live fixture narrative/event items reach ~2,910 chars). Observer input now carries the latest canonical baseline plus every previous checkpoint delta in clearly separated background-only sections (`[Previous Checkpoints — Background Only]`, `[Previous Canonical State — Authoritative Baseline]`, `[Previous Checkpoint Deltas — Background Only]`), included whenever they fit the window-derived budget with no fixed 8k cap; at least 25% of usable input (with a small-window floor) is reserved for the new slice, and under pressure the newest deltas survive while older ones are omitted with record-id recall pointers. Observer prompts explicitly say the prior block is background only, tell the model not to copy/repeat/re-summarize it, and mark the new chunk as the only slice to process. On the first checkpoint the background block is omitted entirely (no placeholder text), the prompt says to build state from the new chunk alone, and the system prompt frames every call as a single snapshot API call with no live transcript. Checkpoint record ids are emitted in rendered state, collapsed-history recall pointers, and truncation markers, and open full persisted state, delta, narrative, and verification through `recall`.
- **Explicit coverage and safer handoff lifecycle.** `record_checkpoint.complete` is required and explicit (`true`/`false`); omission is rejected instead of defaulting to full-chunk coverage. Manual `/blackhole` observer scheduling now applies observer-budget spacing just like automatic triggers. `self_compact` accepts a handoff after a background observer covers the latest source when a prior checkpoint exists, scopes pending intents to the accepted branch entry-id snapshot (same-session `/tree` branch switches drop stale intents), and caps its narrative. File-touch move redirects are chronological so an old path recreated after a move stays distinct from the destination.

### Changed

- **Leaner `self_compact` prompt footprint.** Reduced the always-on `promptGuidelines` from six generic bullets to one concise rule that names `self_compact` (required because Pi appends guidelines flat to `<rules>` without tool labels). Trigger/continuation framing stays in the tool description and prompt snippet; field-specific rules now live with their schema fields and in the preparation notice, including `completed` anti-process-log guidance, exact-wording constraints, and mirroring unresolved questions into `blocked`/`nextActions`.
- **Recall tool no longer registered.** The extension stops registering the `recall` tool, removing its prompt snippet/guidelines and tool schema from every session's tool surface. Session-history browsing is now provided by the companion `session-recall` skill + script; the recall service, `/blackhole-recall`, and legacy modules remain available for manual use and compatibility.
- **Subagent compaction ownership is now gated.** Detected subagent sessions with `subagentMemory: "off"` (default) no longer get compacted by Blackhole: auto-compaction triggers (`turn_end`, `agent_end`, idle) skip them and the `session_before_compact` hook yields to Pi's native summarizer instead of producing a no-memory Astra/checkpoint summary. Pi can still compact a child natively at its own threshold if the runner allows; `subagentMemory: "inherit"` opts a child back into both OM and Blackhole compaction. Added `Runtime.isCompactionEnabled`, hook/trigger/idle gates, tests, and updated README/CONFIG/llms/docs.
- **Commit dedupe and quieter checkpoint history.** The deterministic appendix now filters VCC `[Commits]` entries already present in the `Git` snapshot's `Recent commits` (matching abbreviated SHA prefixes, or subjects for hashless lines), carries their VCC `#N` source anchors onto the matching Git commit line, and omits the `[Commits]` section entirely when fully covered. Detailed `[Checkpoint History]` headings no longer repeat `[record <id>]`; record ids remain in canonical state, collapsed-history recall pointers, and truncation markers, where `recall` can recover persisted detail not present in the rendered block. The state handoff line now explicitly says to use the checkpoint record id with `recall`.
- **File/commit recall anchors, checkpoint timeline, and clearer footer.** `[Files — ...]` entries now render up to four recent session-global `#N` touch anchors (`#421 / #489 / ...`) from the invoking tool-call entries, and `indexByEntryId` threads through deterministic file-index collection/rendering. Matching `Git` recent-commit lines inherit VCC commit `#N` anchors instead of losing them to dedupe. Compaction summaries now render a compact top-level `[Checkpoint Timeline]` block listing only non-expanded checkpoints (collapsed or removed from detailed history/full append segments), as one-liners with sequence, source, coverage anchors, and `[record <id>]`: up to 8 recent ones plus one aggregate older range/record-id line. It appears in replace summaries and append overlays without duplicating expanded blocks, so collapsed or removed segments remain visible and recallable. The recall footer explains that `#N` anchors beside files and commits point to the touching or committing entries and should be recalled or searched around to recover what prompted the change and what happened before/after.
- **Scoped compaction handoff wording.** The always-present `self_compact` description/guidelines now scope the urgent handoff instruction to an actual compaction preparation notice, explicitly say it is not an instruction to stop working, and tell the model to continue the task after compaction. The preparation notice uses the same framing ("COMPACTION PREPARATION NOTICE … not a request to end the user's task") instead of an unconditioned STOP. Added `@gotgenes/pi-subagents` child session-path detection (`<parent-session-basename>/tasks/<child>.jsonl`) alongside its existing ancestry detection.
- **Manual `/blackhole` compaction timing.** Manual mode now serializes with an active observer, runs a due observer checkpoint, and compacts immediately using available checkpoints (or VCC fallback). Its continuation message (`blackhole-compaction-continue`, steer) fires only in `onComplete`, after the compaction summary is rendered; supplied follow-up prompts also send after completion. Removed the pre-compaction `/blackhole` steering request and the manual-request bypass from `self_compact`.
- **Docs/config refreshed for checkpointed compaction.** Added `idleCompaction*` documentation/env tables/example config, rewrote `docs/architecture.md` and `docs/observational-memory.md` around checkpointed session-state reconstruction, and documented the active legacy/deferred-cleanup inventory in the rework plan.

---

## [0.6.0] - 2026-12-15

### Changed

- **Recall search reranks by per-block term coverage and conversation kind.** Assistant thinking blocks are now indexed in `source:"all"` (and omitted from `source:"file"`), and search hits rerank after BM25 by the most distinct query terms matched inside one independently searchable block — user message, assistant text/tool-call block, assistant thinking block, or tool result/bash output — so terms spread across separate blocks no longer stack and raw tool output loses ties to conversation and reasoning. The old `expand`, `mode`, `scope`, and `touched` surfaces stay removed. Context-guard omitted notes now report only the count of live entries already in the window instead of listing their indices, and all-live teaching notes cap index lists at five (`… +N more`). Sessions with no sticky memory aliases now say so explicitly when an `mN` ref is requested instead of suggesting aliases that do not exist.
- **Recall surface rebuilt around refs and scoped search.** `recall` now takes `query`, `refs`, `source: "all"|"file"`, and `page`; `expand`, `mode`, `scope`, `context`, and `touched` are gone. Refs accept `#N`, `#N-M`, `#N:text`/`#N:path`, sticky `mN` aliases, and native 12-hex ids, and leading refs in a query are parsed so `#195 <terms>` searches within `#195` instead of for the literal string. A refs+query call searches the scoped corpus first and falls back to the active lineage only when the scope has zero hits; search pages hold 5 hits, refs-only pages 10 items, and `source:file` without a query returns a budget-limited touched-file aggregate. `/blackhole-recall` shares the same service, grammar, and 48k budget; old `scope:`/`mode:` tokens are literal search text. New compaction summaries render sticky `mN` aliases with exact coalesced source anchors (`[m12 @ #30,#420-422,#531]`); reflection anchors use the newest supporting observation by latest visible `#N`, dropped support still counts, and old hex summaries remain immutable and resolvable. Alias and anchor text counts against the OM pool budgets.
- **Recall refuses live context.** The tool now detects pi's compaction-aware model projection (`buildSessionProjection()`: newest summary, kept tail, post-compaction entries, `context_edit` replacements) and omits refs/search hits whose entries are already in the current window. All-live requests return a teaching note (`This context is already in the current window…`); mixed requests render only older history and name the omitted live entries. Summarized-away entries and original bodies replaced by `context_edit` remain recallable; the no-arg recent orientation list is deliberately unfiltered. Detection is isolated in `context-window.ts` and fail-open, so an unavailable or malformed projection leaves recall unchanged.

### Fixed

- **Recall refs and drill-downs stop losing or misleading content.** String refs now tolerate invalid tokens like arrays (`#1,bogus,#94` opens #1/#94 and reports `bogus`), trailing text teaches `query`, partially off-lineage ranges report coverage (`4 of 7 entries on the active lineage`), and non-positive/fractional pages are rejected instead of silently clamped. Drill-downs suppress a scoped search hit only when their complete body survives the response budget and covers every matching file/block; read/bash/user/empty entries point at the actual `#N:text` content instead of dead ends; multi-file lists use `#N:<path>` and single-file auto-select is labeled. Refs-only pages cap inline bodies (10k single / 25k multi) so a 10-item page stays below the host display cap, and a budget-capped page names the exact omitted refs instead of advancing `page`. Drill-down headers carry `(N lines, M chars)`, `source:file` errors name the file count and write/edit corpus, and `#N:text` on a bash tool call/result now includes the command.
- **Recall review edge cases across live context, refs, search, and summaries.** Retained tool-output omission markers now leave the stored tool result recallable (only omissions actually applied by replay count, ambiguous replay stays live), malformed projection rows fail open, complete-ref separator checks no longer split paths like `src/a,m1.ts`, and command `source:`/`page:` modifiers validate their full values. Non-redacted thinking blocks are openable through `#N`/`#N:text` while redacted thinking stays excluded; regex dedup preserves case-sensitive escapes; cross-block document matches no longer count as single-block coverage; read-result links stay on the active lineage; matching write content wins over read guidance; aliased summaries price unaliased supersedes targets at raw-ID width and cache ledger observation order.
- **Recall response budgeting and paging fixes.** Memory text is budgeted before its separate source-evidence block; search headers reserve space before drill-down blocks are capped; relative BM25 floors ignore live hits; and search, scoped search, recent history, and refs-only continuations name exact omitted refs/hits instead of directing `page:2` past them. Multiple drill-down-only refs use the shared ref pager and total budget; `source:file` with refs filters each file's touches to the referenced scope and reports an oversized/unfitting row with recovery instructions instead of advertising an unreachable page.
- **The observer no longer counts or receives Pi's system-prompt entries.** Pi persists its rendered system prompt as leading `role: "system"` message entries (and later `sections` patches) whose text lives outside `content`. Blackhole counted the leading entry toward observer and compaction thresholds, so a fresh session with an 18k-token system prompt fired the observer on the first small exchange and delivered a garbage tool-result block for the empty-content system message. `role: "system"` message entries are now excluded at both observer source predicates — token accounting, chunk selection, coverage validation, gauges and delivery all skip them — matching Pi's own context math, while `estimateEntryTokens` still prices their sections for provider-capacity checks and recall history rendering is unchanged. Existing ranged coverage markers that start at the leading system entry remain valid rather than re-observing the whole prefix once ([#222](https://github.com/k0valik/pi-blackhole/issues/222)).
- **Inline compaction stays available when another extension wraps `AgentSession.compact()` first.** A thin delegating wrapper installed at extension load (for example pi-subagents' compaction-interruption capture) used to fail the compact-shape check, after which host discovery fell back to the modular `dist/index.js` barrel even when Pi was running from `dist/bundle`. That imported a second, unused copy of Pi (about 1,300 modules, +250 ms startup), patched a class no live session uses, and still reported `supported: true` while the live session stayed unpatched. Host discovery now accepts a delegating `compact()` wrapper while retaining the runtime abort invariant and invokes the live prototype method so wrappers installed before or after Blackhole keep observing the call. Unbundled hosts follow static relative imports from the loaded CLI module to the module defining `AgentSession` instead of loading the barrel, and once a candidate exports `AgentSession` (or the host runs from `dist/bundle`) the fallback barrel is never loaded. An unsupported live class is reported as `supported: false` instead of patching an unused copy. The old Pi 0.81 disconnect/reconnect compact shape support was removed (supported Pi is 1.8+) ([#225](https://github.com/k0valik/pi-blackhole/issues/225)).

---

## [0.5.20] - 2026-11-29

### Added

- **Memory entries record which worker model produced them and what they cost.** `om.observations.recorded`, `om.reflections.recorded`, `om.observations.dropped` and coverage-inert `om.observations.unanchored` entries now carry optional entry-level `model` (`<provider>/<id>`), `thinking` and `usage` (`calls`, `failedCalls`, `durationMs`, input/output/cache-read/cache-write tokens, ordered `modelsTried`) metadata. It is attached where the producing result is committed, so a fallback chain attributes the successful run rather than a stage-wide "last model" guess; batched reflector/dropper runs aggregate the calls behind their single merged entry. The metadata never enters an `Observation`/`Reflection` record, a fold, or a worker prompt, legacy entries without it remain valid, and malformed diagnostics are ignored instead of invalidating the memory record. With `debugLog` enabled, stage starts and `model.resolved` now expose model/thinking, and a `worker.usage` stage summary is emitted for every invocation, including empty and failed runs that write no ledger entry ([#200](https://github.com/k0valik/pi-blackhole/issues/200)).
- **Memory workers send a stage-scoped prompt-cache key.** Observer, reflector and dropper requests now pass `om:<stage>:<sessionId>` as the stream `sessionId`, so pi-ai can emit OpenAI `prompt_cache_key` and Anthropic/OpenRouter session-affinity headers for each stage's stable system-prompt prefix. The key is scoped per stage because the three workers build structurally different prompts, and per session because that is the scope in which a stage's prefix repeats; ids that would exceed OpenAI's 64-character limit are hashed instead of tail-truncated, and a session without an id sends no key. Provider attribution headers (OpenCode `x-opencode-session`) keep using the raw session id, so worker attribution is unchanged. `cacheRetention: "none"` suppresses the key as before ([upstream OM `#114`](https://github.com/elpapi42/pi-observational-memory/pull/114)).

### Changed

- **Session Goal renders up to 10 goals and keeps a long first prompt as a clipped anchor.** The cap moved from 8 to 10 in both extraction and merge. When the first user block has no short goal line — for example a single injected preamble longer than 200 characters — extraction now keeps a prose-like clipped prefix (word-boundary cut with `…`) as the founding goal, with the existing `(#N)` recall ref, instead of emitting no header. The fallback never fires when the same block already has a real short goal, rejects code/path/data lines, and is subject to the same recency cap ([#216](https://github.com/k0valik/pi-blackhole/issues/216)).

### Fixed

- **Unobserved compaction is idempotent and recovers from an oversized active turn.** When every message was observed but the active turn had no user-message boundary to advance `firstKeptEntryId`, empty-fresh compactions merged the full previous summary through the `[Files And Changes]` path, duplicating every section and the brief on each attempt (1→2→4… `[Session Goal]` blocks) until the summary alone exceeded the window. The merge now treats one-sided input as the merge result and drops the structural separator that trailed the recall note, so repeated empty compactions are a fixed point. A no-progress unobserved cut now cancels instead of writing a no-op entry; on `reason: "overflow"` it instead cuts inside the active turn at the first tool-safe boundary (never splitting a tool call from its result), and an empty selection falls through to the overflow-only minimal recovery described below rather than cancelling into the same oversized retry. No config surface changed; non-overflow unobserved compactions keep the whole-user-turn boundary and the deferral policy, and append mode remains compatible ([#215](https://github.com/k0valik/pi-blackhole/issues/215)).
- **Headerless compaction summaries keep their transcript.** When no user line in the window qualified as a goal (for example the only user block was a long code or URL line), the compiled summary had no header block and started straight with the `[user]`/`[assistant]` brief. On the next merge, `briefOf` looked only for the header/brief separator, found none — the only separator preceded the recall note, which `compile` strips — and concluded there was no transcript, dropping all prior context. A headerless fresh window was likewise discarded when merged into a summary that had goals. Headerless summaries are now recognized by the absence of a leading VCC header and carried through as transcript in both directions; repeated merges neither lose nor duplicate them, and header-shaped lines inside a headerless transcript are no longer promoted into merged sections. Headerful summaries are unchanged ([#216](https://github.com/k0valik/pi-blackhole/issues/216)).
- **Overflow recovery tries the minimal tail cut before yielding to Pi.** With `tailBehavior: "unobserved"`, a long autonomous run whose only user message predates the active turn could produce an empty cut: no observed user-turn boundary existed, normal compactions deferred, and overflow recovery either used the first tool-safe unobserved boundary or yielded to Pi's summarizer. When that unobserved cut still selects nothing, overflow now retries in-house with the `minimal` cut — Pi's split-turn boundary, or compact-all when Pi offers none — before the pressure fallback or a native yield. Non-overflow compaction still defers, preserving the unobserved retention contract; the fallback is overflow-only and emits a warning when used. No new config key ([#219](https://github.com/k0valik/pi-blackhole/issues/219)).

### Dependencies

- **Dev dependencies refreshed.** `@earendil-works/pi-*` 1.5.2 → 1.6.1 (the declared peer range is unchanged), plus `vitest` 5.1.2, `oxlint` 1.95.0, `oxfmt` 0.80 and `lint-staged` 17.6.2 ([#213](https://github.com/k0valik/pi-blackhole/pull/213), [#218](https://github.com/k0valik/pi-blackhole/pull/218)). pi-tui 1.6.1 returns `readonly string[]` from component renders; the vendored settings frame accepts readonly lines, with no runtime change.

---

## [0.5.19] - 2026-11-21

### Added

- **Active user restrictions survive a full reflection pool.** The bounded compaction pool used to evict reflections purely by recency, so newer ordinary reflections displaced old still-active user restrictions the moment `reflectionsPoolMaxTokens` filled. Selection is now tiered: `record_reflections` accepts an optional `relevance` marker (the observer's four-value vocabulary — `critical` for explicit user restrictions, binding decisions, invariants and safety constraints, `high` for durable preferences and corrections), and marker-less records fall back to the relevance of their live supporting observations, where confirmed ask-user decisions are already rated at least `high`. The priority tier claims at most half the pool first (critical before high, newest-first within a tier), ordinary reflections fill the rest newest-first, leftover budget spills back to priority, and priority reflections that still cannot fit are reported in a `before_compact.reflection_priority_overflow` debug event plus a one-line compaction-output notice pointing at their recall ids — never silently dropped. The marker is authoritative when present (`low`/`medium` deliberately downgrade), never renders in output text, invalid values are dropped without failing the batch, `isReflection` rejects stored records with a bogus marker, and superseded or dropper-pruned support never promotes a reflection — cancellation stays normal supersession. No new config key: the reserve is a fixed half-pool fraction and the tiering is default-on, a pure reorder within the existing cap; observer and reflector prompt preambles keep plain newest-first selection ([#208](https://github.com/k0valik/pi-blackhole/issues/208)).

- **The Pi summarizer model boundary is now exposed on compaction yields.** Every yield from blackhole's `session_before_compact` hook (`compactionEngine: "pi-default"`, `manual`/`off` modes, the provider-skip shim, the defensive empty-summary decline) hands the summary to Pi's own summarizer, which runs on the active session model — never an OM worker model — and `sessionFallback` plus OM cooldown policy never apply to that call. Each yield now traces `before_compact.yields_to_pi_summarizer` with the reason and session-model identity, the `before_compact.enter` and pi-default `compact_failed` traces carry the model, and blackhole warns once per cooldown window when a yield heads into a session model inside one of its own persisted cooldown windows (switch with `/model`, or set `compactionEngine: "blackhole"` to keep summarization off the session model). The configuration docs state the OM-worker vs Pi-summarizer distinction explicitly, including the upstream status of a dedicated summarizer-model setting ([#207](https://github.com/k0valik/pi-blackhole/issues/207)).
- **Per-cause cooldowns for OM workers.** `cooldownMinutesTransient` (default: 5 minutes) shortens the persisted window for network, overload and 5xx failures: WebSocket errors, `ECONNRESET`/`ETIMEDOUT`, fetch/undici transport failures, `overloaded_error`, 502/503/504/529 and provider “try again”/capacity messages. `cooldownHours` continues to cover rate-limit/quota/billing, authentication/configuration and unclassified failures, and `cooldownHours: 0` remains the master kill switch. The classifier also recognizes the wording used by Claude Code/ChatGPT plan limits and OpenCode provider codes ([#198](https://github.com/k0valik/pi-blackhole/issues/198)).

### Changed

- **Observer no longer observes `custom_message` entries.** Extensions inject recalled memories, subagent rosters, reminders, and one-shot results as `custom_message` entries aimed at the main session model; the observer re-extracted that content into new observations (in a 55-session sample, 16 of 987 observations cited only injected memory) and spent worker tokens on text that is not conversation. `custom_message` is removed from the observer's source-entry definition, so the exclusion applies before all accounting: observer chunks contain only `message` and `branch_summary` entries, trigger thresholds measure the already-cut data, coverage anchors only on delivered conversation, and injected content can no longer feed memory extensions' own recall output back into new observations. Untouched on purpose: recall history search still surfaces raw custom messages, the compaction tail anchor still keeps pending injections in the live window, and provider-context token pricing still counts them (the pressure tail walks real context). Two consequence flips, both consistent with existing behavior: a pressure bridge may now drop custom messages in the bridged range (normal compaction already dropped them unconditionally — only blackhole-authored `branch_summary` entries still block a bridge), and sessions whose pre-upgrade coverage markers anchor at a custom message re-observe that prefix once (markers fail source validation; new markers anchor at messages).

### Fixed

- **Content-policy refusals no longer bench a worker model for an hour.** A refusal of one chunk’s content (terms of service, usage policy, content filter, safety/moderation, `content_filter`, `cyber_policy` and related codes) is now classified before deterministic 4xx detection and skips the model for the current stage only. It never writes a cooldown, so the next chunk can use the same model again. Local and request-local failures keep their in-cycle-only behavior ([#198](https://github.com/k0valik/pi-blackhole/issues/198)).
- **A shorter cooldown can no longer cut an active longer one.** Cooldown writes extend an existing expiry but never shorten it, so a five-minute transient failure cannot undo an active rate-limit/quota/configuration window. New entries record the owning cause; older entries without one still load and expire normally.
- **`showPreCompactionMessage: false` in the config file is honored.** The config loader never read this key from `pi-blackhole-config.json` (global or project-local), so the documented opt-out had no effect and the display-only "Previous output" block kept appearing after every compaction; only the `PI_BLACKHOLE_SHOW_PRE_COMPACTION_MESSAGE` env var could turn it off. The loader now parses the key like every other boolean setting, and the env var still takes precedence.
- **Older answers no longer appear after a retained newer answer.** When compaction kept the latest assistant response, the display-only copy could still restore an older response after it, making two turns appear mixed together. A copy is now added only when the latest eligible response itself was removed from view ([#203](https://github.com/k0valik/pi-blackhole/issues/203)).
- **Running the tests from inside Pi no longer deletes `~/.pi/agent`.** Pi passes its agent directory to child processes, and the test setup kept that inherited value, so suites that delete their scratch directory after each test removed the user's real Pi install, sessions, settings, and credentials. The test setup now always pins `PI_CODING_AGENT_DIR` to a fresh temp dir — the inherited value is never trusted — refuses paths shaped like `.pi/agent` even under the temp dir, and every suite that deletes its agent dir asserts the dir is safe before running ([#202](https://github.com/k0valik/pi-blackhole/issues/202)).

---

## [0.5.18] - 2026-11-11

### Fixed

- **Session Goal no longer freezes after eight entries.** The compaction merge kept the first eight goal lines, so once the section filled, every later goal was appended and immediately truncated — long sessions re-injected their original goals forever and ignored later pivots (renames, new phases). Session Goal now keeps the most recent lines like every other section, and the latest scope change survives the goal cap even when the opening message fills it. Scope-change markers stay attached to the goals they label, and a goal re-asked in the fresh window moves to the recent end before the cap is applied ([#195](https://github.com/k0valik/pi-blackhole/pull/195)).
- **A footer poll against a replaced session no longer kills Pi.** Pi invalidates a captured extension context after `newSession`/`fork`/`switchSession`/`reload` by making every session-bound accessor throw, including `ctx.sessionManager` itself, and subagent detection read that property outside the guard the rest of the probe uses. The status bar's one-second poll therefore threw from a timer, escaped as an `uncaughtException`, and ended the process; the manager read now falls back to an empty probe, so a stale ctx is a skipped gauge update instead of a dead session ([#193](https://github.com/k0valik/pi-blackhole/issues/193)).
- **Coalesced consolidation rechecks — lost wake-ups after a busy pipeline.** A lifecycle trigger (`turn_end`, `agent_start`) arriving while an observer→reflector→dropper pipeline was already running used to be dropped: the pipeline finished, cleared its in-flight flag, and the accumulated backlog sat unobserved until the next user message (observed live as ~37k unobserved tokens against the 15k `observeAfterTokens` threshold). A due trigger that arrives while consolidation is busy is now remembered as a single coalesced recheck scoped to the session generation, and the finishing pipeline re-evaluates the branch exactly once after its cleanup — through the same `anyStageDue`, retry, configuration and generation gates. Busy triggers coalesce into one follow-up; an ineligible context (memory disabled, skipped provider, legacy passive) invalidates a remembered request; content already covered consumes the recheck without another worker; a no-progress follow-up (`tool_not_called`-style empty outcomes) stays stopped until another trigger, so no autonomous retry loop is possible. At session shutdown regular scheduling is suppressed synchronously before the bounded shutdown observation, and the next session start revives it. Workers stay strictly sequential — no new lifecycle launch hook, timer, persisted state or user setting was added.

---

## [0.5.17] - 2026-11-03

### Changed

- **`sessionFallback` is opt-in (default `false`).** Exhausted worker candidates no longer fall back to the session model, which spent main-model tokens and invalidated its prompt cache. Set `sessionFallback: true` to keep it; skipped stages still report why.
- **Production installs build the extension bundle again.** `prepare` became `postinstall` and `tsup`/`typescript` are runtime dependencies, so a `--omit=dev` install (Pi's default for extensions) no longer ends up without `dist/index.js`. Published packages detect their bundled build and skip the rebuild; git installs resolve `tsup` portably instead of relying on `node_modules/.bin`.

### Fixed

- **Scaffolding can no longer replace an existing config** — it creates the file with `O_EXCL` instead of check-then-write, closing the race that truncated a config to defaults.
- **Tests can no longer touch the developer's real config.** `tests/setup.ts` pins `PI_CODING_AGENT_DIR` to a per-process temp dir when the runner leaves it unset.
- **A cooldown-sanitization test asserted against defaults instead of its own config** — `configPath()` resolves through `PI_CODING_AGENT_DIR`, not the mocked `getAgentDir()`, so its `writeConfig` landed where nothing read it.
- **Stage cooldown settings now apply to the session-fallback model**, including thinking-only entries. A `cooldownHours: 0` setting avoids persisted cooldowns and ignores existing ones for that stage; nonzero values control the fallback cooldown duration ([#188](https://github.com/k0valik/pi-blackhole/issues/188)).
- **Observation progress no longer stalls after an interrupted turn.** An aborted turn leaving an empty assistant message (or a message containing only redacted thinking) could make the observer re-read the same chunk indefinitely; with an unobserved tail, compaction could repeat every turn without shrinking context. Coverage now advances past entries omitted from observer input while still requiring every deliverable entry to be covered ([#190](https://github.com/k0valik/pi-blackhole/issues/190)).

---

## [0.5.16] - 2026-10-24

### Added

- **Observational memory is off in subagent sessions by default.** `subagentMemory` (`"off"` | `"inherit"`, default `"off"`; env `PI_BLACKHOLE_SUBAGENT_MEMORY`) skips OM workers and OM injection in detected children while leaving compaction untouched. Detection is centralized in `src/core/subagent-detector.ts`: known runner env markers, runner-owned session paths and custom entries, in-memory `fork`, and a generic ancestry marker (`PI_BLACKHOLE_ROOT_SESSIONS`) registered by each main session, which also covers in-process runners that expose no marker (including `kunkun9527/pi-subagents-lean`). Under `"off"`, an inherited `PI_BLACKHOLE_MEMORY=true` cannot re-enable a child; opt back in per child with `inherit`. `PI_BLACKHOLE_SUBAGENT_MARKERS` accepts extra env names for unsupported runners. A resumed session is treated as main unless a positive child signal is present, and the ancestry registry is pruned at session shutdown (reload excepted). Design, decision order and known blind spots: [`docs/subagent-detection.md`](docs/subagent-detection.md).

### Fixed

- **Subagent detection is logged in a fresh child process.** The `subagent.detect` debug record is written only when `debugLog` is resolved, and a detached child delivers `session_start` before the entrypoint's deferred config load, so that record was silently dropped in exactly the process it was meant to explain. The `session_start` handler now loads config before deciding; gating behavior is unchanged.
- **Recall no longer retains unbounded parses of large sessions.** The session-file cache held up to three complete parses of a JSONL regardless of file size, so distinct recall keys on a 222 MiB session could keep hundreds of MiB of heap alive ([#183](https://github.com/k0valik/pi-blackhole/issues/183)). A source file above 64 MiB is no longer cached (recall rescans it), total retained source bytes are capped at 128 MiB with oldest-first eviction, and expired entries are now released by an unref'ed timer instead of only on the next cache access. The 3-entry limit, 2-second TTL and mtime invalidation are unchanged.
- **Extension loads on omp again.** 0.5.14 built the reflector's supersedes schema by reading `.properties` back from the base schema at import time. Hosts that shim `typebox` with callable schemas (oh-my-pi's omptype) have no `.properties`, so the extension failed to load and `omp plugin install` rejected it, even with `reflectionSupersedes` off; this second failure was reported in [#174](https://github.com/k0valik/pi-blackhole/issues/174). Both reflector schemas now compose from shared field definitions, and the schema pi sends is unchanged.
- **`showPreCompactionMessage` works again after compaction.** The handler scanned the session path in the wrong direction, so the display-only copy was never appended and the last answer or approval question disappeared with the truncated history. It now finds the newest dropped assistant text; model context and retention are unchanged.
- **Background agents survive an uninitialized status-bar theme.** A host UI bridge could expose a theme before it was ready, or one whose `fg` throws only when called, causing Blackhole's footer updates to throw `Theme not initialized. Call initTheme() first.` and terminate the worker from a timer. A render that cannot use the theme now falls back to plain text (recording the failure when `debugLog` is on) and resumes colors on the next render that succeeds.

---

## [0.5.15] - 2026-10-18

### Fixed

- **No `typebox` load warning.** 0.5.14 moved `typebox` from development to runtime dependencies after a plain Node.js `import` of the packed tarball failed with `ERR_MODULE_NOT_FOUND` — but pi does not load the extension that way. Its extension loader supplies `typebox` (and the `@earendil-works/pi-*` packages) to extensions in every load mode, so the runtime dependency installed a second physical copy that pi flags on load: “Host-provided extension packages must be declared in peerDependencies with a `*` range, not dependencies — installed copies can bypass the extension loader and create duplicate runtime modules.” `typebox` is a `peerDependencies` entry with `"*"` again, pinned in `devDependencies` for the build, typecheck and tests, and absent from `dependencies`. The packed tarball was re-verified through pi's own extension loader with no `node_modules` present: no warning, no error.

---

## [0.5.14] - 2026-10-18

Integrates contributor PRs #159–#173 via #177, question-tool compatibility #179, callable-schema support #178, and timeline export #158. Original commits and authorship are preserved; focused reviewer corrections and validation are recorded in the [integration audit](work_docs/batch-pr-159-173-audit.md).

### Added

- **`ask_user_question` answers survive VCC compaction.** The user's answers to a multiple-choice prompt were treated like any other tool output and could vanish from the summary. VCC now adds a deterministic `[User Decisions]` section (`User decided: <question> → <selected labels or custom answer>`, notes verbatim as `user note:`, newest 8 kept), using structured `details` when present and the tool's text format otherwise. No config key or model call.
- **Observer records `ask_user_question` choices as high-relevance observations.** A user's answers to a multiple-choice prompt are their own decisions, but the observer had no rule marking them as such and could skip them as routine tool output. The observer prompt now asks for each selected choice and the meaning of any user note as its own observation citing the result entry, at relevance `high` or above, and never the unselected options. Prompt-only: no schema, config or extra model call.
- **Cooldown writes are diagnosable in the debug log.** With debug logging enabled, successful writes record the model, stage, cause class and a short sanitized reason. Failed writes and in-memory-only skips do not claim a persisted cooldown, and retry policy is unchanged.
- Opt-in `tailBehavior: "unobserved"` preserves original unobserved history and tool outputs, defers oversized tails safely, and keeps pending observer work across compaction and restart.
- Opt-in `contextPressureFallback: "vcc"` bridges older retained context under pressure independently of tail policy, with a bounded recent raw suffix and original-history observer continuity. Default is `"off"`.

- **Reflection timestamps.** New reflections store evidence time from their latest supporting observation. `reflectionTimestamps` (default `true`, env `PI_BLACKHOLE_REFLECTION_TIMESTAMPS`) displays it in compacted memory, worker prompts and `/blackhole-memory`; export prefers that time. Legacy records remain unchanged.
- **Reflection supersession metadata.** `reflectionSupersedes` (default `false`, env `PI_BLACKHOLE_REFLECTION_SUPERSEDES`) lets new reflections identify replaced earlier ids with `(supersedes <id>)`. Active projections retire those replacements as described below; ledger evidence and immutable append segments remain unchanged. Both reflection keys off preserve legacy rendering, reflector prompt and schema. No new model calls.
- Opt-in `observeOnShutdown` (`PI_BLACKHOLE_OBSERVE_ON_SHUTDOWN`, default `false`): persisted sessions can observe their unprocessed tail before quit, new, resume or fork. One observer request at most, a shared 20-second deadline, and a 200-token minimum. Stale host contexts block pending batches and cursor writes, including in-flight consolidation; errors honor `debugLog`. Reload and non-persisted sessions are skipped; no new reflector or dropper is launched.
- **Windowed and chronological `/blackhole-export`.** `/blackhole-export [out:<path>.md] [days:<N>] [mode:distilled|timeline]` — `days:N` scopes the corpus to the last N×24h through either renderer (one captured `now` drives both the window and ranking recency), and `mode:timeline` renders a deterministic chronological stream (exact duplicates only; no viability gate, topic groups, or fuzzy merging) for repeated ingestion elsewhere. Defaults are unchanged. `days:N` is a rolling snapshot, not exactly-once replication: the still-active session stays excluded and can age out of the window before it becomes eligible.
- **Headless `--blackhole-export` flag.** `pi --blackhole-export "days:7 mode:timeline out:memory/weekly.md" -p` (from the project root) reuses the exact slash-command grammar for cron/systemd timers: same shared routine, summary printed to stdout, non-zero exit on parse/IO failures. Pass `--no-session` to avoid session-file side effects.

### Changed

- Best-effort deterministic decision capture now recognizes guarded result shapes from six selected question tools in compaction and observer source text; cancelled, failed, skipped, timeout-selected, and control outcomes are omitted from confirmed decisions.
- **`reflectionSupersedes` now retires the replaced reflection.** Supersede notes were display-only, so a reflection that a newer one replaced stayed in compaction output beside it. With `reflectionSupersedes` on (default `false`, unchanged), the replaced reflection now leaves compaction projections, the observer preamble and `/blackhole-memory` views, while the ledger, worker input, export and recall keep it. The prompt wording, summary footer and setting description follow. No new model calls.

### Fixed

- **Timeline export rejects unsupported day windows.** Oversized or non-finite `days:N` inputs now report a parse error instead of overflowing date formatting.
- **Unobserved-tail compaction progresses across routine and empty observer chunks.** Persist delivered source ranges independently of fact citations, retain ordered manual coverage through restart and flush, and replay gaps without treating cursors or rejected output as completed coverage. Repeated compaction selects only the active window, preventing duplicate summaries and append coverage.
- **Extension loads where the host returns callable tool schemas (omp).** Host runtimes that shim `typebox` with callable schemas (oh-my-pi's omptype facade) made `JSON.stringify` of the worker tool schemas evaluate to `undefined`, and pricing it crashed with `undefined is not an object (evaluating 'e.matchAll')` at module import — the extension never loaded (#174). Static prompt measurement now prices such schemas from their `toJsonSchema()` when the shim exposes one, otherwise at zero, which stays inside the 1024-token safety margin (largest worker schema ≈ 321 tokens); a throwing serializer also degrades to zero instead of killing the import. Real typebox (pi) pricing is unchanged.
- **Production installs include `typebox`.** Move the unchanged `1.3.37` dependency from development to runtime dependencies so the externalized bundle imports work when devDependencies are omitted.
- **Batch review follow-ups.** Preserve confirmed questionnaire answers over previews and cancellation, keep the eight-decision cap across compactions, apply reflection retirement to visible memory views, filter superseded pending worker context, and resume observation after the later recorded coverage when a source cursor is stale.
- **`tailBehavior: "minimal"` keeps a tail in a single long run.** When the live window had no user message after its first one, the minimal cut disabled Pi's own cut, so every such compaction summarized everything and kept no recent messages (about 39% of compactions in a sample of 2,014). Pi's later split-turn cut now applies in that case, as documented; windows with a later user message and compactions with no usable Pi cut behave as before.
- **Compaction memory keeps the pre-cut observations of a batch that straddles the cut.** An observer batch whose coverage ended after the first kept entry was left out of the compacted memory as a whole, so facts already summarized away from the raw transcript had no observation either (37% of 1,979 compactions in a sample, median about 710 observation tokens). The projection now keeps the observations whose cited sources are all at or before the cut and leaves later ones for the compaction that reaches them; observations with unplaceable sources stay out as before.
- **Turn limits no longer bench reflector and dropper models.** Exhausting a worker turn budget now skips that model only for the current stage, including batches that cannot be split further. Incomplete work keeps its coverage unchanged and can retry in a later cycle without waiting for a model cooldown.
- **An unsplittable output-limited batch no longer cools a healthy model.** Reflector and dropper now treat this as a size skip, matching their normal attempt paths. Incomplete batches leave coverage unchanged and can be tried again with a later request.
- **Local failures no longer disable healthy memory models.** Import/programming errors and aborted requests now skip the failed model only for the current stage instead of persisting a cooldown across sessions. Provider authentication, model-not-found and transient network failures keep their existing behavior.
- **Request incompatibility no longer disables a memory model for other inputs.** Recognized payload/context-size and thinking-level rejections now skip only the current stage instead of cooling the provider/model identity across sessions. Authentication, missing-model and transient provider errors retain their existing cooldown policy.

- **Observations can retire the stale observations they replace.** Old and new facts both reached compaction, so "unresolved: build fails" could sit beside "resolved: build fails" and mislead the next session. `record_observations` items now accept an optional `supersedes` list of ids from the observer preamble; those observations leave the pool, dropper candidates and the compaction summary without writing a drop marker. Unknown ids are ignored and legacy records load unchanged. No new config key or model call.
- **Reflector can record corrections of changed facts.** The reflector prompt told the model to emit nothing when a candidate looked like a near-duplicate of an existing reflection, so a fact that had since changed (a blocker resolved, a check now passing) could stay recorded in its stale form. The prompt now allows a correction that states the current fact in full. No schema, config or model-call change.
- **Reflection metadata validation.** Ignore impossible evidence dates and malformed supersede ids; reflection export falls back to legacy dates without changing observation parsing.
- **Reflection prompt budget consistency.** Snapshot annotation settings for each reflector stage so settings reloads cannot change its dispatched prompt/schema after budget measurement.
- **Compaction memory keeps reflections whose evidence lies before the cut.** A reflection run whose coverage ended after the maintenance boundary (the cut with `fullFoldAlways`, otherwise the last full fold) was left out whole, even when every observation it cites was already summarized away. The projection now keeps the reflections whose supporting observations are all placed at or before the boundary; drops past the boundary are still not applied, because a drop may rest on a reflection that is still left out.

---

## [0.5.13] - 2026-10-13

### Changed

- Thinking-only worker models: observerModel/reflectorModel/dropperModel (and model) now accept { "thinking": "<level>" } without provider/id as a pure thinking-level modifier while the worker tracks the session model via sessionFallback (#153).

### Fixed

- **Observer turn-cap keeps partial work instead of cooling the model.** A capped run returns its recorded observations with a cited-prefix checkpoint; the stage commits that prefix, drains the rest in-run, and skips the model in-cycle only. Coverage never advances past a citation. A capped batch with no head-anchored prefix is halved and retried (converging to a single entry) instead of discarded, still with no cooldown.
- **Observer turn-cap keeps prefix-less facts as unanchored instead of discarding them.** A capped run whose citations form no head-anchored prefix returns the batch as `unanchoredObservations`; the stage stores it under the coverage-inert `om.observations.unanchored` key (pool, preamble, and reflector/dropper inputs read it; no cursor or coverage scan does), then halves and retries as before. Manual mode buffers them in pending `unanchoredBatches`, flushed by `/blackhole` under the same key.
- **Resolve-time notices emit once per run with an end-of-run summary.** Per-stage dedupe (capped at five entries), headless-safe, and the checkpoint toast is no longer gated away.
- **The debug log no longer records one line per foreign custom entry.** `foldLedger` skipped third-party session entries (e.g. `pi-cache-turn`) correctly but emitted a `fold.unknown_custom_type` line for each, burying real debug output; unknown custom types are now reported as a single deduplicated `fold.unknown_custom_types` line with per-type counts per fold.

---

## [0.5.12] - 2026-10-08

### Changed

- **Pi 1.x is supported.** The declared peer range for all four `@earendil-works/pi-*` packages widens from `>=0.85.1 <1.0.0` to `>=0.85.1 <2.0.0`, and the dev toolchain moves to `1.1.0`, so Pi 1.0/1.1 installs no longer report an out-of-range peer ([#151](https://github.com/k0valik/pi-blackhole/issues/151)). The extension-API test double picks up the required members Pi 1.1 added (`registerToolRenderer`, `getSettings`, the MCP registrations, and the virtual-model registrations).
- **Toolchain: pnpm 12.10.0.** `packageManager` moves from 11.27.1 to 12.10.0; the lockfile now records pnpm's self-managed package-manager dependencies.
- **Dev-dependency refresh.** The dev-dependencies group is bumped (lint-staged `17.6.0`, oxfmt `0.71.0`, oxlint `1.86.0`, vitest `5.0.3`) ([#145](https://github.com/k0valik/pi-blackhole/pull/145)).

### Fixed

- **CI installs accept the freshly published Pi 1.1.0 set.** The `@earendil-works/pi-*` bump to `1.1.0` crossed pnpm's minimum-release-age gate, so `pnpm install --frozen-lockfile` failed in CI and the publish job; the 1.1.0 packages are now listed in `minimumReleaseAgeExclude`, matching the earlier `0.87.0` exemption ([#151](https://github.com/k0valik/pi-blackhole/issues/151)).
- **Mid-run inline compaction no longer looks like a manual `/compact` to RPC/SDK clients.** Pi's `AgentSession.compact()` hardcodes `reason: "manual"` on `compaction_start`/`compaction_end` (and on compaction-source summarization retries), which RPC frontends read as "the user compacted between runs" — so during an inline compaction they closed the still-open turn and dropped every later event of the run. The adapter now rewrites the label to `"threshold"` for the duration of the inline attempt (a run is always open at an awaited `turn_end`), while a genuine `/compact`/`/blackhole` between runs stays `"manual"` ([#150](https://github.com/k0valik/pi-blackhole/issues/150)).

---

## [0.5.11] - 2026-10-05

### Added

- **Oversized work shrinks to fit instead of stalling.** When no configured model can hold the sized input, the stage re-plans against the largest resolved window and runs that: the observer caps its chunk and drains the remainder in-run, the reflector splits new items into batches that all complete before the single cursor advance, and the dropper evaluates batches under pool-wide pressure and applies the ranker + cap once. A failed batch still voids its run with the cursor unmoved.
- **A warning when `observeAfterTokens` exceeds `observerChunkMaxTokens`.** Every pass then necessarily runs as multiple capped + drained batches. The loader warns (never clamps); skipped when `memory` is off.

### Fixed

- **Observer coverage can no longer skip entries the model never saw.** The cap keeps the oldest contiguous prefix, coverage derives from the ids the serializer actually emitted, and after a recorded or clean-empty close the stage drains the remaining backlog in the same run — a delay, never a loss.
- **Cut-off worker runs no longer count as finished.** `length`, `aborted`, an unexempt terminal `toolUse` — or any other non-`stop` reason — now fail instead of advancing coverage over work that never happened. A run that stopped on its own stays success even if the signal aborted in the settle window, a length cut on a capped turn still reports as the turn cap, and a throwing stream function surfaces as an ordinary worker error instead of hanging the run.
- **Small-context models run instead of silently never running.** The fit check prices the measured prompt (content + summaries + static overhead + turn headroom, all CJK-aware) against window minus output allowance minus margin; the output allowance is capped at a quarter of the window, and a too-small window skips without an hour-long cooldown. The stage dispatches that same allowance as the workers' generation cap, so a fitting prompt cannot overflow at generation time.
- **Compaction no longer freezes on long encoded tool output.** Searching tool results for file paths could spend minutes in a regular expression when output contained a large encoded value, leaving both automatic compaction and `/blackhole` unresponsive. Path scanning now avoids repeated scans and overlapping repetitions while preserving file matching for error retries, and is additionally bounded (head+tail window with a token cap) so multi-megabyte results stay cheap ([#142](https://github.com/k0valik/pi-blackhole/pull/142)).

- **The footer stops promising an observer pass that cannot run.** With `memory: false` the O gauge still filled past `observeAfterTokens` and turned warning/error colored, while `consolidation.ts` hard-returns before launching an observer — in a ~300k-token session it read as "observer full but never fired". `status-bar.ts` now gates rendering on `memory` as well as `statusBar`: O and P are omitted whenever memory is off, so nothing can render as if a note-taking pass were due. The gate is read on every render, so `/blackhole om-off`, `/blackhole om-on`, and settings saves take effect within the bar's 1-second poll (gauges return as soon as memory is re-enabled), the X compaction gauge and worker events are unchanged, and `statusBar: false` / `ctx.hasUI === false` still suppress the whole bar.
- **"Display all settings" no longer credits a tab's value to the layer that overrides it.** A non-winning tab printed `(from <winner>)` next to its own value, so the Global row `on (from Project Local)` claimed Project Local supplied `on` while it actually set `off` — the opposite of the precedence that applied. A higher-precedence winner is now labelled `overridden by <layer>`, and `(from <layer>)` survives only where a lower layer genuinely supplies the value on show; the winning tab still reads `▸ effective`, and layer order, tab order, and the Global-first opening tab are untouched. Edit mode uses the same rule (shared helper), so the scope-locked view no longer prints the old `(from …)` claim for the same key.

---

## [0.5.10] - 2026-09-29

### Fixed

- **`/blackhole` on a branch Pi considers ineligible now reports nothing-to-compact instead of failing.** Pi's `AgentSession.compact()` runs `prepareCompaction()` _before_ it emits `session_before_compact`, so a branch whose entries after the last boundary fit inside `keepRecentTokens` is refused by the host before any blackhole hook can run. The refusal surfaced twice — as Pi's error card (`reason: "manual"` always renders `Compaction failed: …`) and again as `Compaction failed: Nothing to compact (session too small)` from the command's `onError`, whose benign set covered only `Compaction cancelled` and `Already compacted`. The 0.5.4 eligibility fix gated the auto-compaction trigger but not this call site. The command now asks the host's own question via the new `getCompactionIneligibility()` before it mutates anything: an ineligible branch reports `blackhole: nothing to compact yet — Pi's keep-recent budget still covers this branch` (or `already compacted — …`) as information and returns, and the check sits above the pending-observational-memory flush so a refusal no longer appends entries, clears the pending buffer, and announces a flush that never compacted. `onError` keeps the same messages as a backstop for the case where our probe and the host still disagree.
- **The eligibility probe now resolves compaction settings with the session model.** `isCompactionEligible` called `settingsManager.getCompactionSettings()` with no argument, while Pi calls `getCompactionSettings(model)`; Pi resolves `compaction.modelOverrides["<provider>/<id>"]` for `keepRecentTokens` and `reserveTokens` only when handed the model, so the probe was asking a different question than the host — with a per-model override configured it could report a branch eligible that `compact()` then refuses (or the reverse). All four call sites now pass `ctx.model`.
- **A cancelled `/blackhole` no longer adds a second, vaguer toast.** The own-cut guard already names the specific reason (`blackhole: Nothing to compact (no live messages)`, or the `tailBehavior` hint) before returning `{ cancel: true }`, and Pi renders `Compaction cancelled` itself for manual aborts; the command's `onError` was adding a third message on top of those.
- **`/blackhole` loads the config before reading it.** The handler read `runtime.config.compaction` to decide whether to flush pending observational memory, but never called `runtime.ensureConfig`, which only `agent_start` did. When `/blackhole` was the first command of a session, a configured `compaction: "manual"` install read `DEFAULTS` (`"auto"`) and silently skipped the flush, so memory accumulated in the pending file and the summary missed it.
- **An observer stream error no longer counts as a completed chunk.** A provider failure after a recorded batch used to return partial work as success, advancing `coversUpToId` past content that was never observed. `runObserver` now throws a `WorkerStreamError` (message unchanged); the stage keeps the cursor and retries through the fallback chain, logging `discardedCount`. A valid `complete: true` close from a run that recorded something is still kept when a later turn fails: the failure is warned with the error class only (per [#80](https://github.com/k0valik/pi-blackhole/issues/80)), logged as `observer.error_after_close`, and cools the model when deterministic. A run the turn cap cuts off before it closes is treated the same way when it recorded something; a cap firing before anything was recorded is still an empty success. ([#137](https://github.com/k0valik/pi-blackhole/pull/137))
- **A failed reflector or dropper run no longer counts as finished work.** Both stages advance their cursor on success, so a partial result marked that work covered: unreflected observations were never crystallized again, and half-evaluated drop candidates were written under an `OM_OBSERVATIONS_DROPPED` marker. `runReflector` now throws a `WorkerStreamError` unless a valid `complete: true` batch that recorded reflections closed the review (a kept close returns `errorAfterClose`, which the stage cools and warns about exactly like the observer's); `runDropper` always throws, since `drop_observations` has no complete flag to prove the evaluation finished. The turn cap cuts a run that recorded something the same way an error does (a cap before anything was recorded is still an empty success), both stages log `discardedCount`, and neither spends another `agentMaxTurns` budget retrying a session model the cap already exhausted. The cap only reports exhaustion for a turn that did tool work, so a run that stopped naturally on exactly its last allowed turn keeps its result. ([#137](https://github.com/k0valik/pi-blackhole/pull/137))
- **A stream failure that never reaches `agent_end` still reports what it discarded.** When the stream itself breaks, or `result()` rejects, the observer, reflector and dropper rethrow that error with the count of records already written attached, so the stage error logs no longer show `discardedCount: undefined` for the most common way a run dies. The error keeps its own identity — wrapping it would break the stage's stale-context and timeout checks — and a thrown value that cannot carry a property simply loses the count rather than the failure. A run cut off by the hard `workerAttemptTimeoutMs` deadline is the deliberate exception: the deadline rejects immediately with its own error instead of waiting to learn what the worker had recorded, so that path still logs `discardedCount: undefined`. ([#137](https://github.com/k0valik/pi-blackhole/pull/137))

- **A provider body no longer cools a model because the worker framed it as an error.** `isDeterministicError` only accepts a bare 4xx code alongside an error signal word, but the `<worker> API error: ` framing supplied that word on every message the observer, reflector and dropper emit — so a status-shaped token anywhere in a provider body (`processed 401 rows`) counted as a real status and cooled the session model for the default hour. The framing is stripped before the signal-word check, the three workers build their messages from one prefix shared by the throw path and the kept-close path so the two cannot drift, and the reflector's kept-close debug entry now classifies the same framed message it would throw. ([#137](https://github.com/k0valik/pi-blackhole/pull/137))
- **The kept-close toast no longer claims a cooldown that was not recorded.** A session model whose resolved config carries no provider/id never reaches the cooldown file (`recordDeterministicError` keys it on both), yet the warning still said `model cooled down; details in cooldown log`. It now reports only what was written (`deterministic error; no cooldown recorded`), alongside the existing `cooldownHours: 0` branch, which the observer and reflector stages share through one helper. ([#137](https://github.com/k0valik/pi-blackhole/pull/137))
- **Token counts no longer read as retryable provider statuses.** The numeric alternatives in `RETRYABLE_ERROR_RE` matched as substrings, so `1500 tokens`, `5000 rows`, or `14290` classified retryable on the `retryable:`/`cooldownWorthy:` debug axis. The codes (`429`, `500`, `502`–`504`) are now word-boundary anchored; standalone codes and real phrasing (`429 Too Many Requests`, `HTTP 503`) still match. Nothing branches on this axis today (candidate cooldowns are recorded unconditionally), so the change is log-precision only.

---

## [0.5.9] - 2026-09-26

### Added

- **Routine worker notifications are now optional.** New `showWorkerNotifications` boolean (default `true`) gates the observer/reflector/dropper progress toasts — `observer running on ~N-token chunk`, `N observations recorded`, `reflector running`, `dropper running`, and the info-level `no observations` notice. Set it to `false` (settings modal → UI → Worker notifications, `/blackhole configure`, the config file, or `PI_BLACKHOLE_SHOW_WORKER_NOTIFICATIONS`) for quiet sessions. Warnings and errors are unaffected: model fallback/unavailability, context-window skips, no-output warnings, worker failures, compaction notifications, and `/blackhole*` command output stay visible.
- **Hard elapsed timeout for background worker/model attempts.** Optional `workerAttemptTimeoutMs` bounds the complete Observer, Reflector, or Dropper agent loop for one selected model—including response-header waits, streamed heartbeats, tool turns, and final confirmation. Expiry aborts the attempt; configured candidates enter the normal cooldown and fallback chain, while the final session fallback is attempted once per stage without a persisted cooldown. Direct config and environment values above Node's 2,147,483,647 ms timer maximum are rejected. The setting persists through global, project, and session `/blackhole settings` saves and is also configurable via `PI_BLACKHOLE_WORKER_ATTEMPT_TIMEOUT_MS`; foreground Pi chats are unaffected. This is separate from `providerIdleTimeoutMs`, which remains a response-body inactivity timeout and cannot guarantee wall-clock failover.
- **Memory workers end a finished run early and honor a prompt-cache preference.** The observer's `record_observations` and the reflector's `record_reflections` gained an optional `complete` flag: when the final batch is flagged `complete` and that batch rejected nothing, the host sends `terminate`, so a fully-processed run stops instead of spending the rest of its `agentMaxTurns` budget. The gate is per batch, so an incomplete batch — or a complete batch that rejected entries — keeps going and a later corrected batch can still close the run; the refusal is spelled out in the receipt so the model corrects instead of re-sending the same batch, and receipts report recorded/duplicate/rejected run totals. A model that omits the flag loses only the early stop — the batch still records. Closing with an empty `complete: true` batch is the single sanctioned "covered, nothing new" outcome and reports as info (`no_new_content`); both observer prompts instruct it, so a plain-text reply without a tool call stays a warning-level protocol slip. The reflector has no empty close (its batch is `minItems: 1`) and says so in the tool description. A new optional `cacheRetention` (`none` \| `short` \| `long`, unset = inherit pi's effective setting) is forwarded to all three worker streams so prompt caching can be tuned per install — case-insensitive on the file, env, and settings-modal paths, and adapters that do not support a value ignore it. `cacheRetention` is configurable in `/blackhole settings`, the config file, or `PI_BLACKHOLE_CACHE_RETENTION`; all three workers already scope their streams to the consolidation `sessionId`. The observer prompt keeps its append-stable prefix and never reintroduces local time ([upstream OM `#89`](https://github.com/elpapi42/pi-observational-memory/pull/89)).

### Removed

- **The dead `configure-overlay.ts` and `status-overlay.ts` TUI overlays are gone.** Neither had a production caller: `/blackhole configure` has routed to the pi-base settings modal (`/blackhole settings`) since the ConfigManager migration, and nothing ever opened the status overlay. Their test files go with them. User-facing behavior is unchanged — the settings modal is the only config UI, and `key-matcher.ts` (`visibleWidth`) stays for `/blackhole cleanup`.

### Fixed

- **Capped recall drill-downs tell the agent where to continue.** File/message drill-downs (`#N:path`, `#N:text`) returned their expansion uncapped, so a minified bundle or a verbose write dumped the whole payload into context, and the cap that did exist named a non-actionable `#N:path:offset:limit` placeholder. Every drill-down response is now bounded by `recallResponseMaxChars`, and `capDrillDownText()` appends a concrete continuation — `continue at #42:src/auth.ts:412:30` — naming the first line the cap did not show. The cut only ever lands on a line boundary, so following the hint neither skips nor repeats content; a line too big for the budget is named explicitly and paged past, and when no lines remain the footer points at a regex query instead. Paths containing colons round-trip through the parser unchanged.
- **Dropper pool pressure now works end to end.** Pressure uses `observationsPoolMaxTokens` (the footer P-gauge basis), bypasses new-data gates, and evaluates the full live observation pool; `1.0` disables pressure.
- **Git status annotations no longer follow a leaked `GIT_DIR`.** `loadGitFileTags` spawned `git` with the inherited environment, so an exported `GIT_DIR`/`GIT_WORK_TREE` (common when the agent runs inside a worktree) made `rev-parse --show-toplevel` resolve `cwd` but `status` read the _other_ repo's index — wrong [Files And Changes] tags, and on the test side `git config` actually wrote `user.name`/`user.email` into the ambient repo. Both call sites now run with `gitEnv()`, which strips the repo-location variables so discovery is anchored to `cwd`.
- **Global and project `/blackhole settings` saves now persist `providerIdleTimeoutMs`.** The key was missing from the default key set the settings modal iterates for those scopes, so edits were silently dropped; session saves already wrote the full config and were unaffected. The setting now round-trips through save and reload at every scope while still inheriting Pi's global provider timeout when unset.
- **`example-config.json` lists the whole config surface.** The file advertises `_all_settings_in_one_file` but had drifted: `showPreCompactionMessage`, `recallResponseMaxChars`, `compactAfterTokens`/`compactAfterRatio`/`compactReserveTokens`, `fullFoldAlways`, `statusBar`, `showWorkerNotifications`, and `dropperPoolFullnessThreshold` were all missing, so a reader had no reference for them beyond `docs/CONFIG.md`. Every key is now present with its DEFAULTS value, `_notes` and the env-override list cover the additions, and `cacheRetention` stays deliberately unset (documented in `_notes`) because pinning `short` downgrades a host whose effective cache setting is longer. A new `tests/example-config-completeness.test.ts` compares the file against `DEFAULTS`, so a future key cannot land without a reference here.

---

## [0.5.8] - 2026-09-22

### Changed

- **Observation-pool measurement is centralized.** The dropper trigger, `/blackhole-memory` pool lines, and footer P gauge each summed the active pool with their own inline copy; they now share `observationPoolTokens()` (`ledger/progress.ts`), which sums the live active pool plus — always explicitly — manual-mode pending observation batches. `/blackhole-memory` now includes those pending batches in its `Obs pool` / `Dropper:` percentages (so a manual-only user sees the same pool the trigger gates on) and labels the split (`· branch 0 + pending 1,400`); the footer P gauge deliberately stays branch-only. No trigger, threshold, or dropper-candidate behavior changes ([#120](https://github.com/k0valik/pi-blackhole/issues/120)).

- **Pi loads the prebuilt `dist/index.js`.** `pi.extensions` now points at the tsup bundle instead of `./index.ts`, removing jiti transpilation of the whole module graph on startup (measured import 500 to 570 ms down to 350 to 530 ms, factory time unchanged). Registry installs ship `dist/` in the tarball. Git installs need `npmCommand` set so devDependencies install and `prepare` builds `dist/`; when they don't, `scripts/prepare.mjs` now warns that the extension will not load instead of failing silently, documented next to the GitHub install command in `README.md`.

### Fixed

- **`agentMaxTurns` is enforced on Pi 0.87.** The observer, reflector, and dropper capped their loops with `shouldStopAfterTurn`, which 0.87 removed in favour of `finishTurn` (whose `{ action: "end" }` ends the run), so the configured turn budget was silently ignored and a worker could keep running until it stopped naturally, errored, or was aborted. Both hooks are now emitted through `createTurnCap` with independent counters, so the loaded generation picks the one it knows and a host calling both still ends at `maxTurns`; a turn that already hard-exited (`error`/`aborted`) neither decides the run nor spends budget ([upstream OM `#83`](https://github.com/elpapi42/pi-observational-memory/pull/83)).
- **Extension registration survives class-based `ExtensionAPI` hosts.** `registerCompactFailedHook` widened and then invoked `pi.on` detached, so a host whose `on` reads instance state (e.g. oh-my-pi's `ConcreteExtensionAPI`) threw `TypeError: undefined is not an object (evaluating 'this.extension')` during registration and took the rest of the extension's hooks down with it; the handler is now bound to `pi` before the widening cast, a no-op on pi's closure-based API ([#124](https://github.com/k0valik/pi-blackhole/pull/124)).
- **Custom-provider streams keep their receiver when the bridge dispatches them.** Each `streamSimple` handler was stored in the global capture map detached from its provider config, and the api-only fallback for host-aliased provider ids extracted it the same way. A class-based config that reads instance state therefore threw `Cannot read properties of undefined`: the capture-map path crashed the worker stream, while the aliased path swallowed the error and silently degraded to the compat dispatcher. Captured handlers are now bound to their config, and the api-only match is invoked on it ([upstream OM `#80`](https://github.com/elpapi42/pi-observational-memory/pull/80)).

---

## [0.5.7] - 2026-09-21

### Added

- **Footer status bar.** pi-blackhole now shows live state in the pi footer (config key `statusBar`, default on; env `PI_BLACKHOLE_STATUSBAR`): three token gauges — O (transcript since the last observer run), P (observation pool fill), X (context since the last compaction) — plus worker spinners, `✓ +N` completion events, and compaction notes with their trigger reason. Gauges color by fill: dim under 80%, theme warning color from 80%, theme error color at 100%. The bar reads in-process state (`runtime.config`, `model-budget.ts`, `ledger/progress.ts`, `runtime.consolidationPhase`), so its numbers match `/blackhole-memory` status; it adds no file polling and no threshold guessing, only a 1-second in-process poll of the runtime state. If you ran the standalone `blackhole-status.ts` footer extension before, remove it: two writers on the same `setStatus` key race.

### Changed

- **Pi 0.87 is supported.** The `@earendil-works/*` devDependencies move to `0.87.0` in lockstep and the dependabot `>=0.87.0` hold is removed ([#118](https://github.com/k0valik/pi-blackhole/issues/118)). `peerDependencies` (`>=0.85.1 <1.0.0`) is unchanged: the observational-memory system-prompt carrier is probed at runtime, so consolidation keeps its prompt on 0.85/0.86 (legacy `AgentContext.systemPrompt`) and 0.87+ (leading transcript system message) — see Fixed.
- **CI runs on pull requests targeting `dev` too.** `ci.yml` previously triggered only for `pull_request → main`, so PRs merged into the working branch were gated by bot reviews alone. The full gate (build → typecheck → lint → test → format:check) now covers both branches.
- **Installs work under pnpm's built-in minimum-release-age policy.** pnpm 11 enforces a 24-hour minimum release age by default, which rejected the brand-new `@earendil-works/*@0.87.0` set. The toolchain pin moves to `pnpm@11.27.1` and those versions are listed in `minimumReleaseAgeExclude` (the previous pin, `11.2.2`, ignored that list), so `pnpm install --frozen-lockfile`, CI, and git-based extension installs no longer wait out the window.

### Fixed

- **The compact-shape guard follows Pi 0.87's `_refreshFinalizedContext()` indirection.** 0.87 moved the `agent.state.messages` repoint out of `AgentSession.compact()` into a helper, so the guard that requires the write _inside_ `compact()` rejected the class and mid-run inline compaction failed closed on 0.87 ([#117](https://github.com/k0valik/pi-blackhole/issues/117)). The guard now accepts an assignment found one call level deep in one of the class's own prototype methods, and still rejects inherited helpers, deeper indirection, and a helper that only reads the property.
- **Observational-memory consolidation keeps its system prompt on Pi 0.87.** 0.87 removed `AgentContext.systemPrompt` and now carries the prompt as a leading transcript `system` message, so the observer, reflector, and dropper would have silently run without their prompts. They now build whichever carrier the loaded host reads — probed by the presence of Pi 0.87's `createInitialSystemMessage` helper, not a version allowlist — so 0.85/0.86 keep the legacy field and 0.87+ gets the transcript message ([#118](https://github.com/k0valik/pi-blackhole/issues/118)).
- **Discover Pi 0.86's bundled host behind its `createRequire` launcher.** Follow the same-package bootstrap file without executing it before locating the runtime chunk, so inline compaction captures the active `AgentSession` instead of patching the unused modular class and falling back to settled compaction. A bootstrap target that is missing, unreadable, or outside the Pi package now leaves the launcher's own source in place, so the direct-import scan still runs instead of being skipped.
- **Observer preamble cap now applies in auto/off compaction modes.** `observerPreambleMaxTokens` was previously only enforced in manual mode, so auto-mode observer prompts could grow without bound even though the main session prompt stayed capped by `observationsPoolMaxTokens`; the observer now applies the same relevance-ranked selection budget in all modes, defaulting to 30% of `observerChunkMaxTokens` when unset.
- **Observer preamble cap now covers reflections, and the context guard prices the full prompt.** Reflections were never trimmed (no drop entry type exists for them), leaving a permanently growing floor on the observer preamble; each preamble section is now capped at `observerPreambleMaxTokens` (reflections newest-first). The pre-flight `observer.context_window_exceeded` guard previously measured only `chunkTokens + 8000`, so oversized prompts sailed through and failed every attempt with a provider 400; it now accounts for the rendered preamble and the observer system prompt, skipping the model cleanly instead.

---

## [0.5.6] - 2026-09-19

### Added

- **Pre-compaction output stays visible after compaction** ([#103](https://github.com/k0valik/pi-blackhole/pull/103), thanks @sonSunnoi). After a successful Blackhole compaction, the newest assistant text removed from view is re-rendered as a display-only **Previous output — display only** block, so recent work stays readable without opening `/tree`. Bounded and opt-out: 16 KiB UTF-8 cap with a truncation marker, text only (no tool output, thinking, or images), idempotent per compaction, skipped when the newest dropped text is retained; disabled via `showPreCompactionMessage` (default `true`, env `PI_BLACKHOLE_SHOW_PRE_COMPACTION_MESSAGE`).

### Changed

- **Minimum supported Pi raised to 0.85.1; compat-floor CI retired.** The `compat-min-supported` job re-pinned the `@earendil-works/*` peers to the `peerDependencies` floor and typechecked against them, going red every time. The extension now builds against the pinned devDependencies (0.85.1) and the peer floor is set to match; `peerDependencies` remains the single source of truth for the declared minimum.

### Fixed

- **Observer chunk cap now counts every entry type** ([#110](https://github.com/k0valik/pi-blackhole/issues/110)). `capSourceEntriesToTokens` used a hand-rolled type table that had drifted from the trigger's estimator, so `custom_message` entries (text lives in `.content`, not `.summary`) counted as zero tokens and an oversized chunk could exceed `maxTokens`; it now reuses the same `estimateEntryTokens` the trigger uses (CJK-aware), and debug logging exposes the post-cap chunk size and cooldown-skipped models on the normal path.
- **CJK-aware token accounting, text primitives, and extractor language handling** ([#106](https://github.com/k0valik/pi-blackhole/issues/106), [#105](https://github.com/k0valik/pi-blackhole/issues/105)). Script detection is automatic — no new config keys. `estimateStringTokens` counts CJK scripts as ~1 token/char instead of `ceil(chars/4)`, so every budget built on it (OM `tokenCount`, pool caps, `retainedToolOutputMaxTokens`, worker context pre-check) no longer admits ~3× the configured tokens. Clipping recognizes CJK terminators (`。！？；`, fullwidth included) and pause punctuation instead of hard-cutting space-free text. `recall` word-segments CJK queries via `Intl.Segmenter`, restoring per-term BM25 ranking with script-aware document-length normalization. `[User Preferences]` accepts CJK correction anchors (`不要`/`回退`/`错了`…) and `[Outstanding Context]` CJK failure stems (`失败`/`报错`/`错误`…) with benign-compound guards, scanning the whole fresh window instead of the last 20 blocks.
- **`[Files And Changes]` and `[Commits]` now extract what actually happened** ([#105](https://github.com/k0valik/pi-blackhole/issues/105)). File attribution correlates tool calls with results (native path args, anchor-based edits, a bash parser for redirects/`sed -i`/`tee`/`cp`/`mv`/`rm`/`curl -o`), sanitizes arg strings so `src/a.ts:10-40` no longer phantoms next to `/repo/src/a.ts`, and adds git grounding tags (`staged`, `new`, `deleted`, …); the collector runs only at compaction time. `[Commits]` uses a quote-aware token parser with a message-recovery chain (segment-scoped `-m`, `-F -` heredocs, the git success line) and precision guards (`--dry-run`, failed commits, non-`git` commands produce nothing).
- **`[Files And Changes]` display and cross-compaction merge overhauled**. cwd-relative paths, capped counted lists that never shrink after merge, and single-token paths hard-broken by `wrapLongLines` are reassembled; `(#N)` refs on `[Scope change]` and `[Commits]` for `recall` drill-down; session-goal and outstanding-context clips raised to 200.

---

## [0.5.5] - 2026-09-15

### Changed

- **Minimum supported Pi raised to 0.84.3.** The `compat-min-supported` CI job now derives its pin from the `peerDependencies` floor instead of a hardcoded version, so the floor only moves when new Pi APIs are adopted. Fail-closed behavior on older hosts is unchanged.

### Fixed

- **OM workers now send provider-required session headers (OpenCode Go `MissingSessionID`).** Observer/reflector/dropper calls bypass Pi's interactive header pipeline (`mergeProviderAttributionHeaders` + `before_provider_headers` in `sdk.ts`) by invoking `streamSimple` directly, so the OpenCode Go gateway rejected every worker request with `400 MissingSessionID` while Pi's own calls worked. Attribution now happens at a single choke point (`withProviderAttributionHeaders`, pi-core `getSessionHeaders` mirror with exact-hostname matching): the Pi session id travels through standard stream options (`sessionId`) and is materialized both as pre-merged `headers` and as a composed `transformHeaders` (honored by pi-ai `applyAuth` after the auth merge), covering builtin, custom-registered, and future providers without per-stage branching. Reworks PR #95 with the contributor's regression assertions kept verbatim. ([#93](https://github.com/k0valik/pi-blackhole/issues/93))
- **Deterministic 4xx errors now cool models down and engage fallbacks.** A 400-class failure (missing provider-required headers, bad credentials, unknown model) previously retried the same broken session model on every consolidation cycle: `recordRetryableError` is a no-op without a candidate config, and `isRetryableError` gated nothing (debug logging only) — so a deterministic 4xx like `MissingSessionID` never cooled the resolved session model at all. New `isDeterministicError` / `isCooldownWorthyError` classification; deterministic failures persist cooldown (default 1h) including for the resolved session model, so the stage falls through to `*FallbackModels` instead of burning attempts. Transient blips on the main model still only trip the 30s retry gate, never an hour-long cooldown.
- **Surface silently skipped stale-ctx auto-compactions ([#92](https://github.com/k0valik/pi-blackhole/issues/92)).** In-memory subagent/flow sessions are disposed by their parent right after `agent_end`, so the deferred auto-compaction microtask always bails on a stale extension ctx — previously invisible outside `debug.ndjson`, leaving large headless sessions unbounded with no signal. Each skipped compaction is now counted (`Skipped compactions (disposed ctx)` in `/blackhole-memory` status, process-wide so a parent surfaces nested-session skips) and warned once per session (UI notification; stderr for headless runs). Bail behavior itself is unchanged.
- **Reliable mid-run host discovery and recovery.** ([#98](https://github.com/k0valik/pi-blackhole/pull/98), thanks @sonSunnoi) On Pi's unbundled layout (`dist/cli.js` importing `dist/main.js`) a resolved bundled chunk no longer counts as host discovery on its own — each package root now falls back to its `dist/index.js` barrel, so inline (mid-run) compaction works instead of silently staying unavailable. Each discovered host also binds its own `prepareCompaction` helper, so a session never borrows another installed host's helper for eligibility checks. Plus: below-threshold observer content now accumulates instead of being dropped by the not-due cursor advance, stale cursors fall back to the coverage/compaction rule, and the startup adapter probe is carried into the runtime so `resume` mode warns once instead of silently falling back. Closes [#96](https://github.com/k0valik/pi-blackhole/issues/96).
- **Test host doubles without type escapes, and lint-staged tolerates ignored paths.** ([#99](https://github.com/k0valik/pi-blackhole/pull/99), thanks @sonSunnoi) The compaction host test double is now a complete typed `ExtensionAPI` implementation (compile-time contract test included); production code unchanged. Also fixes `lint-staged` failing docs-only commits (`oxfmt --check` on ignored `docs/` paths). Closes [#97](https://github.com/k0valik/pi-blackhole/issues/97).
- **Quitting right after startup no longer kills Pi.** ([#91](https://github.com/k0valik/pi-blackhole/pull/91), thanks @priaculun) The `session_start` migration notice runs behind a dynamic `import()`, so a quit, `/reload`, or `/new` in that window threw on the stale ctx — with no `.catch()`, the throw escaped as an unhandled rejection and terminated the process. The notice is now catch-terminated (best-effort, never fatal).

---

## [0.5.4] - 2026-09-13

### Fixed

- **Skip ineligible proactive auto-compaction before core `prepareCompaction` failure.** When provider context reaches the auto-compaction threshold (e.g. via large system prompts, tool definitions, or memory projections) but available session entries after the latest boundary remain below Pi's configured `keepRecentTokens` budget (default 20,000), `prepareCompaction()` returns `undefined`, which previously caused Pi's `AgentSession.compact()` to throw `"Nothing to compact (session too small)"` before extension hooks ran. Settled (`agent_end`) and mid-run (`turn_end` in resume and pause modes) auto-compaction now evaluate session eligibility using Pi's `prepareCompaction` and the captured `AgentSession`'s effective compaction settings, suppressing premature trigger notices, inline failure backoff loops, and unhandled compaction errors while cleanly resuming once session history grows past the keep budget.
- **Observer now records on sessions that have never compacted.** The observer stage's progress anchor (cursor → observation coverage marker → last compaction entry) zeroed its accumulated-token count when all three were absent — every fresh session, fork, or subagent below the compaction threshold measured 0 tokens and stayed `not_due` forever, while the status line (`anyStageDue`) correctly counted the full history and kept reporting the observer as due. The anchor now falls through to the full-history measurement (`rawTokensAfterIndex` already clamps an index of -1 to index 0), so the observer fires once `observeAfterTokens` accumulate even with no compaction entry in the branch. Sessions with any anchor (compacted, marker-bearing, cursor-bearing) behave identically. Regression from the v0.3.8 cursor work (#28/#29); behavior matches what the trigger path already did. ([#87](https://github.com/k0valik/pi-blackhole/issues/87))

### Dependencies

- Bumped the dev-dependencies group with 9 updates ([#88](https://github.com/k0valik/pi-blackhole/pull/88)). Dependabot now applies a cooldown (2 days default, 7 days for semver-major) so it only opens PRs carrying packages past the 48h `minimumReleaseAge` maturity gate instead of producing lockfiles `pnpm install` rejects.

---

## [0.5.3] - 2026-09-10

### Fixed

- **Recall search no longer misreads filenames as regex.** Any query containing `.` (e.g. `let me check what observer.ts does`) was compiled as one whole-query regex pattern, so natural sentences mentioning a file returned zero hits; bare dotted terms also wildcard-matched (`observer.ts` hit `observerXts`). Queries are now split into terms first: operator-bearing terms (`login|auth`, `Read.*auth`) stay patterns, plain terms match literally, and BM25 ranks the OR of per-term matches (scoring/sort unchanged; single-token regex behavior identical).

- **Recall responses are bounded by a character budget (single expand included).** A five-result search page over long stored lines could exceed 250,000 characters and a 12-entry expansion 600,000, flooding model context: `lineSnippet` had no per-line cap, `expand` rendered fully unbounded, and related observations were appended after pagination with no total limit. New single knob `recallResponseMaxChars` (default 48,000 chars ≈ 12k tokens, `0` = unbounded opt-out; env `PI_BLACKHOLE_RECALL_RESPONSE_MAX_CHARS`): snippet lines clip match-centered at 1000 chars, expanded entries share the budget evenly (never below a 2,000-char readability floor, overhead-reserved so every requested index returns a bounded excerpt), observation/reflection bodies clip at 1200 chars, and an entry-aware assembler drops trailing entries/blocks first — header and `#N` prefixes never cut — with a footer naming the omitted count and continuation (`page:N`, `#N:text`/`#N:path`, 12-hex id). New `#N:text` drill-down pages arbitrary message bodies (user/assistant/toolResult/bash) so clipped content stays fully reachable; when an entry has both message text and `*text*`-named files, the body wins with a note naming the file ops. `/blackhole-recall` command output is intentionally uncapped (renders to the TUI for the human, not into model context). Follow-ups: the budget is resolved per call so settings edits apply without reload; the command also gained the out-of-range page guard and the honest `showing X of Y` truncation note the tool already had (adapted from upstream pi-vcc `f7b80bb`). ([#83](https://github.com/k0valik/pi-blackhole/issues/83))
- **Observation timestamps are now derived in code from the observation's cited source entries.** The observer model no longer types a `timestamp` field or receives a "current local time" fallback in its prompt: each recorded observation's timestamp is the latest supporting source entry's local time (wall-clock fallback only for entries without a usable timestamp), so the recorded time is guaranteed consistent with the cited evidence. Ledger format and downstream consumers (projections, recall, dropper, reflector) are unchanged.
- **Consolidation agent prompts rebuilt around session continuity.** The observer now curates for a future session that has no access to the transcript: a per-candidate survival test ("would a future assistant with only this line make a better decision, avoid redoing work, or avoid violating a user constraint?"), grounding rules that forbid conversation-internal labels ("option B", "D10", "m3") and unresolved pronouns, explicit noise exclusions (workflow narration, stateless transient events, already-answered questions, session-local closure), a semantic dedup rule against reworded duplicates, narration-vs-curation few-shots, and a `high` relevance bar that single tool steps can never reach. The reflector must answer "why, not just what" for pattern/decision reflections and reject near-duplicates of existing reflections; the dropper treats paraphrase duplicates as its top drop priority. All three prompts are domain-agnostic (no coding-language or project-specific assumptions).

- **Recall streams large session files instead of crashing past V8's string limit (adapted from upstream pi-vcc [#26](https://github.com/sting8k/pi-vcc/pull/26)).** `loadAllMessages` read the whole session JSONL into one UTF-8 string, which throws `Cannot create a string longer than 0x1fffffe8 characters` on long-running sessions (verified upstream against a ~700 MB file). Session files are now scanned in 64 KiB chunks with line reassembly across chunk boundaries (`src/core/session-lines.ts`, shared with the global index map); message indices, lineage filtering, malformed-line warnings, and final-lines-without-newline are preserved. This also restores treating a not-yet-written session file as empty history instead of throwing `ENOENT` — a case our divergence had lost. `project-recall/corpus.ts` still reads session files whole and is a known follow-up for the same crash class.
- **Compaction summaries now reference session-global `#N` indices (the recall index space).** Summaries previously numbered the selected window from zero, so after the first compaction or a branch the emitted `(#N)` refs retrieved unrelated operations via recall (or failed lineage checks on branched sessions). The hook now maps each selected entry id to its global message index — shared counting rule with recall in `src/core/global-indices.ts`, aligned through `convertToLlm` per message — and threads it into `compile`/`compileSegment` via `sourceIndices`; unresolvable positions render no ref instead of a wrong one. Covers default and append modes (fresh segments freeze global refs), both tail behaviors, and memory on/off; omission markers and OM `12-hex → #N` annotations already used this space. Summaries minted before this fix keep their window-relative refs until the brief rolls off (default mode) or a `/blackhole rebase` folds them (append segments). ([#82](https://github.com/k0valik/pi-blackhole/issues/82))
- **Project-memory export de-duplication.** Reflections now share the observation fuzzy + Sørensen-Dice clustering, merged variants render as a `+N variants` count instead of sub-bullets, and observations restating a rendered reflection are suppressed (reflection wins); coverage/topic linkage tracks uncapped member ids so citations through hidden variants still count (~+1.4s export ranking on real corpora).
- **Append-mode compaction floor: bounded memory and useful rebases.** Observation and reflection caps count complete rendered lines, including newline separators, skip oversized records, and preserve source order and raw recall history. Reflections default to 8000 tokens (`reflectionsPoolMaxTokens`; `0` disables; env `PI_BLACKHOLE_REFLECTIONS_POOL_MAX_TOKENS`), with matching file, environment and settings-modal handling. Historical compact-all full-fold checkpoints remain valid maintenance boundaries.
- **Comparable append/rebase accounting.** Both candidates use the same bounded memory and retained tail, including persisted tool-output omissions and Pi's provider-visible wrappers. Compatible usage supplies a fixed-overhead residual; missing or inconsistent usage leaves full totals unknown instead of comparing unlike scales. Ordinary rebase requires chain pressure above `floor(W / 8)` or known context pressure above `floor(W / 2)`, plus at least `max(1, min(24000, floor(24000 * W / 272000)))` estimated tokens saved. Manual rebase remains explicit; overflow/capacity recovery selects the smaller candidate without the ordinary saving minimum. Compaction cadence and upstream threshold presets are unchanged. Decision diagnostics report estimates and insufficient recovery; they do not guarantee provider acceptance. Follow-up to [#69](https://github.com/k0valik/pi-blackhole/issues/69).

---

## [0.5.2] - 2026-09-07

### Added

- **One-time migration notice for pinned-threshold users.** On the first session start of the 0.5.2 release, users whose config pins a flat `compactAfterTokens` threshold (the pre-curve legacy behavior) get a single TUI notification explaining that auto-compaction can now derive the threshold from the model's context window and how to switch (`/blackhole settings` → Compaction, or `/blackhole changelog` for details). Users already on a derived knob, the preset curve, manual/off mode, or Pi-default engine are never notified; no state is written to disk (read-only filesystems unaffected), and the notice self-disables from 0.5.3 on. ([#74](https://github.com/k0valik/pi-blackhole/pull/74))

- **Context-window-aware auto-compaction threshold (opt-in).** ([#60](https://github.com/k0valik/pi-blackhole/issues/60)) New `compactAfterRatio` and `compactReserveTokens` config keys let auto-compaction derive its trigger threshold from the **active model's context window** instead of the fixed `compactAfterTokens` default: `ratio` compacts at `floor(window × ratio)` (e.g. 0.65 → ~83k @128k, ~130k @200k, ~650k @1M), `reserve` compacts when only `window − reserve` tokens of headroom remain. The threshold is re-derived on every evaluation, so mid-session `/model` switches take effect on the next check automatically. Precedence: explicit (non-default) `compactAfterTokens` > `compactAfterRatio` > `compactReserveTokens`; when a derived knob is set and `compactAfterTokens` is unset or at its 81000 default, the default is dropped so the derived knob governs (a scaffolded/modal-written default no longer blocks derived mode). Window resolution honors the per-model `contextWindow` override, then Pi's model registry, then a 128k fallback. Env overrides: `PI_BLACKHOLE_COMPACT_AFTER_RATIO`, `PI_BLACKHOLE_COMPACT_RESERVE_TOKENS`. `/blackhole-memory` status shows the effective threshold and its basis; the settings modal exposes both knobs under Compaction (0 = not set).
- **Window-scaled auto-compaction preset curves (out of the box).** Auto-compaction's no-knob default is no longer a fixed 81,000-token threshold: a built-in `default` preset curve derives the trigger from the active session model's context window — compact at `floor(window × ratio)`, 0.90 @ 32,768, 0.80 @ 131,072, 0.70 @ 262,144, 0.40 @ 1,048,576 (piecewise-linear between anchors, constant outside; e.g. 32k → 29,491, 128k → 104,857, 1M → ~0.42 / ~418,530, ≥1,048,576 → exactly 0.40). New `compactAfterPreset` selects the curve (default `"default"`; settings-modal select under Compaction; env `PI_BLACKHOLE_COMPACT_AFTER_PRESET`); new `compactAfterPresets` holds hand-edited preset _definitions_ — name → sorted `{ window, ratio }` anchors (`window` int > 0, `0 < ratio ≤ 1`). Same-name definitions override the built-in curve, new names extend it; invalid anchors are dropped with a warning; an unknown selected name warns once and falls back to the built-in `default`. Spec: `work_docs/proposal-ratio-presets-by-context-window.md`.

### Changed

- **Ledger `entryIndexById` map is cached per entry-ID list** instead of being rebuilt on every call, removing a full-branch O(n) rebuild from the per-turn consolidation and compaction trigger paths. Includes a canary test documenting why upstream OM PR #57's zero-chunk observer backoff (fix 3) is unnecessary in our architecture ([upstream OM `#57`](https://github.com/elpapi42/pi-observational-memory/pull/57)). ([#74](https://github.com/k0valik/pi-blackhole/pull/74))

- **No-config auto-compaction now follows the built-in `default` preset curve (behavior change on upgrade).** Users who never set a numeric knob previously auto-compacted at a flat 81,000 tokens; they now compact at `floor(window × ratio)` under the `default` preset, whose ratio _falls_ as the window grows — small 32k/64k local windows fill to ~90% and now auto-compact mid-session where the flat 81k was unreachable, while 1M-class windows compact early (~0.40) instead of at ~8% full. Config files scaffolded or modal-written before this change that literally contain `"compactAfterTokens": 81000` are auto-migrated: exactly `81000` is treated as legacy scaffold residue (never a deliberate pin) and dropped, so the preset curve / derived knobs govern — unless the value came from the `PI_BLACKHOLE_COMPACT_AFTER_TOKENS` env var, which stays explicit — an exported env var signals deliberate intent to keep the flat threshold, so unset/remove it to take the new curve. Any other explicit value (e.g. 80,000 or 180,000) still pins a fixed threshold; the flat-81k behavior can no longer be pinned by writing exactly `81000`. Spec: `work_docs/proposal-ratio-presets-by-context-window.md`.

### Fixed

- **Compact-all compactions no longer silently drop every OM observation and reflection.** pi-core's compact-all sentinel (`firstKeptEntryId === ""`) resolved the projection boundary to index −1, producing an empty OM summary on single-prompt and no-user-message sessions; the OM fold now covers the whole branch up to the tip. ([#74](https://github.com/k0valik/pi-blackhole/pull/74))
- **Consolidation is cancelled across session reloads.** Reloading or replacing a session during active consolidation could append late observer/reflector output through the stale extension instance while reflection work was lost instead of retried. Observer/reflector/dropper stages, model resolution, and deferred compaction are now guarded by a runtime generation + AbortSignal on `session_start`/`session_shutdown`, and a fresh runtime retries the work without accepting stale output ([upstream OM `#58`](https://github.com/elpapi42/pi-observational-memory/pull/58)). ([#74](https://github.com/k0valik/pi-blackhole/pull/74))
- **Cooldown reasons no longer store HTML error pages and skip toasts no longer dump them.** Cooldown reasons are sanitized to a short `HTTP <status>` line (capped at 200 chars) so an HTML WAF block page never lands in `pi-blackhole-cooldown.json` or the skip toast, which now points at the cooldown log only. ([#80](https://github.com/k0valik/pi-blackhole/issues/80))
- **OM workers resolve `streamSimple` through the model registry for custom providers.** Observer/reflector/dropper were hard-wired to the pi-ai compat `streamSimple`, which cannot dispatch `pi.registerProvider` streams (cursor-sdk, CLIProxyAPI, …), so custom-provider-only setups crashed after a successful turn. Resolution chain: `modelRegistry.streamSimple` (Pi [`#8964`](https://github.com/earendil-works/pi/issues/8964)) → `getRegisteredProviderConfig()` matching `model.provider`, then `model.api` → global `Symbol.for` map → compat fallback. Custom-provider-only setups can now leave `observational-memory.model` unset ([upstream OM `#60`](https://github.com/elpapi42/pi-observational-memory/pull/60), [`#30`](https://github.com/elpapi42/pi-observational-memory/issues/30)). ([#74](https://github.com/k0valik/pi-blackhole/pull/74))

---

## [0.5.1] - 2026-09-06

### Fixed

- **Host inline-compaction adapter now prefers pi's already-loaded bundled runtime chunk over its `dist/index.js` barrel.** Probe on pi 0.85.1 showed the barrel import cost 484ms (fresh graph) while the bundled chunk pi already loaded cost 5ms (cache-hit); the adapter tried the barrel first and kept iterating after a successful chunk patch. Reordered candidates so the chunk is tried first per host path, with the barrel only as a fallback for roots that never resolve a chunk, while still patching every unique host identity. Adapter total 506ms → 16ms, factory ~490ms saved.

---

## [0.5.0] - 2026-09-06

### Added

- **Newest-first retained tool-output budgeting.** At each Blackhole compaction boundary, retained historical tool and shell output text is projected through a dedicated budget (default 20000 tokens) and the resulting omission decisions are persisted with that compaction. Set `retainedToolOutputMaxTokens` to `0` to disable. When enabled, the provider-visible representation remains fixed until the next compaction, while raw session history and compaction inputs remain full fidelity. Pending results and non-text content remain visible, and omitted text points to `recall #N` when a stable transcript index is available. ([#66](https://github.com/k0valik/pi-blackhole/pull/66))
- **`max` thinking level support.** Configured memory models now accept and forward Pi's highest reasoning level where supported by the provider ([upstream OM `e6c0fd9`](https://github.com/elpapi42/pi-observational-memory/commit/e6c0fd9d8e43ffb5d3c1a271bf1ec4a4640bde02)). ([#67](https://github.com/k0valik/pi-blackhole/pull/67))

### Changed

- **Lazy loading of optional command modules and memory workers.** The settings overlay, changelog viewer, cleanup handler, export pipeline, and OM worker imports now load on demand instead of at extension startup, cutting per-session startup cost. ([#71](https://github.com/k0valik/pi-blackhole/pull/71))
- **Recall search now indexes bounded generic tool arguments, filters multi-term BM25 noise, caps results at 50, and reports pagination/truncation accurately — including in `/blackhole-recall`** ([upstream VCC `f7b80bb`, `4bb7115`](https://github.com/sting8k/pi-vcc/commit/f7b80bbbe22315acf9f7925c0c3be2d4ae9feee5)). ([#67](https://github.com/k0valik/pi-blackhole/pull/67))

### Fixed

- **Custom provider streams are now keyed by provider + API, not API alone.** Several extensions can register different providers sharing one wire API (e.g. `anthropic` and a Databricks-hosted Claude both speak `anthropic-messages`); keying by API alone let the first-registered provider hijack every model speaking that protocol, routing requests through the wrong transport/URL/auth. Streams also overwrite on re-registration instead of first-wins. ([#70](https://github.com/k0valik/pi-blackhole/pull/70))
- **OM workers now receive provider environment substitutions, and stale ambient-credential availability snapshots are rechecked before rejecting request-time-signed providers** ([upstream OM `ce9fc98`, `699ccc7`](https://github.com/elpapi42/pi-observational-memory/commit/ce9fc982b3a219a7839f07c9f4a3e054e81a2b21)). ([#67](https://github.com/k0valik/pi-blackhole/pull/67))
- **Empty Blackhole compaction output now delegates to Pi's native summarizer instead of replacing context with an empty summary** ([upstream OM PR #39](https://github.com/elpapi42/pi-observational-memory/pull/39)). ([#67](https://github.com/k0valik/pi-blackhole/pull/67))

---

## [0.4.10] - 2026-08-29

### Changed

- **Upgraded recall & export algorithms (BM25+, SimHash64, c-TF-IDF, and technical density scoring).**
  - Upgraded session history search to **BM25+** with lower-bound delta term ($\delta = 0.5$) preventing length bias against concise observations.
  - Added lightweight morphological stemming (`stemToken`) to `dedup.ts` for higher token-set overlap across grammatical variants.
  - Added 64-bit SimHash locality-sensitive fingerprinting (`computeSimHash64`, `simHashHammingDistance`) and cluster drift guards to speed up pairwise candidate filtering and prevent transitive clustering drift.
  - Added technical entity density scoring (`technicalDensityFactor`) in `format-export.ts` to reward concrete code artifacts (paths, symbols, flags, hashes) over conversational transcripts.
  - Expanded stemming and technical-artifact detection for common software terminology, major language file types, framework constructs, API routes, DevOps/configuration signals, errors, and semantic versions.
  - Topic labels now preserve readable surface words while using stems only for internal matching and scoring.
  - Upgraded topic labeling from standard TF-IDF to **c-TF-IDF** (Class-based TF-IDF with sublinear saturation).
  - Export preamble now shows a best-effort heuristic warning instead of a Key Topics index.

### Fixed

- **Git-based installs no longer require interactive `pnpm approve-builds`.** `simple-git-hooks` is explicitly trusted through pnpm 11's workspace `allowBuilds` configuration, and the prepare lifecycle now initializes hooks and builds the bundle exactly once.
- **Export pipeline hardening for large corpora.** Fixed `token.charCodeAt is not a function` crash caused by `TECHNICAL_ROOTS` prototype pollution on tokens like `constructor`/`toString` (now guarded with `hasOwnProperty`) and added a malformed-token guard in `computeSimHash64`; topic labels now preserve surface forms and the export warning clarifies heuristic ranking.

---

## [0.4.9] - 2026-08-28

### Added

- **Distilled project-memory export (`/blackhole-export`).** ([#65](https://github.com/k0valik/pi-blackhole/pull/65)) New command that scans project-scoped session JSONL files plus global OM pending buffers, deduplicates/clusters observations, and writes a single import-ready Markdown file (tiered as `Reflections → Critical → High → Medium → Low` plus an `Unattributed pending memory` section for orphaned buffers). Scoring is tier-weighted with recency decay, log-scaled recurrence and evidence-mass boosts, consensus rerank, burst penalty and length factor; viability gating keeps low/medium only with multi-session support or length/quality, high/critical always. Hierarchical topic assignment via Sørensen-Dice graph + TF-IDF labeling; three-pass dedup (exact normalized, Levenshtein@0.88 after bigram-Jaccard prefilter, Sørensen-Dice@0.70 with Levenshtein floor). Output parsing via `out:<path>.md` or a timestamped default; deterministic and stateless. New modules `src/project-recall/corpus.ts`, `dedup.ts`, `format-export.ts`, `session-dir.ts` and handler `src/commands/blackhole-export.ts` (wired in `index.ts`). Appendix A slice of the project-recall plan — future project-aware recall search remains out of scope for this release.

### Fixed

- **Capture `AgentSession` from bundled Pi CLI entrypoint.** ([#62](https://github.com/k0valik/pi-blackhole/pull/62), thanks @daoguademeng) `installHostInlineCompactionAdapter` now resolves the host `AgentSession` from the bundled CLI's runtime chunk (when the entrypoint is `dist/bundle/cli.js`) in addition to `dist/index.js`, so inline (mid-run) compaction works when Pi is launched via its bundled CLI instead of silently falling back to settled compaction.
- **Unified `session_compact_failed` handling (pi >=0.84.3).** Ported from [ceblan/pi-blackhole#ceb-dev](https://github.com/ceblan/pi-blackhole/compare/main...ceblan:pi-blackhole:ceb-dev) (thanks @ceblan / Carlos Estrada): new `src/hooks/compact-failed.ts` closes gaps in failure coverage — structured `compact_failed.received` trace with corrected `attributedFromExtension` (`fromExtension || compactWasPiVcc || lastCompactCancelled`), defensive `compactInFlight` + `autoCompactionController` reset (aborts orphaned idle-wait so it cannot launch a second compaction after a later turn), overflow-retry `willRetry` visibility (`"overflow compaction aborted, retrying turn"`), and `compactionEngine: pi-default` noise filtering. `Runtime.lastCompactCancelled` is set on every `{ cancel: true }` from `before-compact` and consumed attempt-scoped with `compactWasPiVcc` (leak-free lifecycle: set at `session_before_compact` start, consumed on `session_compact` success or `session_compact_failed`). Covers pi #8328 overflow path.

---

## [0.4.8] - 2026-08-23

### Added

- **Opt-in append compaction (`compactionSummaryMode`).** New config key (`default` | `append`; `default` is the default) plus `PI_BLACKHOLE_COMPACTION_SUMMARY_MODE` override. In append mode each automatic Blackhole compaction appends one immutable provider-visible segment (`S1 | S2 | …`) while every stored summary stays a complete fallback; `/blackhole` rebases the active chain into one clean segment; a legacy v1 summary enters through one marked rebase. A new `context` hook projects segments before each model call and fails closed to the fallback on any malformed state. When the projected chain passes half of the model's context window, the next automatic compaction folds it back into one segment. Falls back to rewrite surgery once per session when append mode encounters unsupported state. See `docs/APPEND_COMPACTION.md`. ([#58](https://github.com/k0valik/pi-blackhole/pull/58), thanks @sonSunnoi)

### Changed

- **Mid-run compaction failures now use exponential backoff** (1s doubling to a 30s cap) instead of suspending retries until context pressure drops. A single transient failure no longer wedges auto-compaction for the rest of the pressure episode; failure notices now include "retrying in Xs".
- **Permanent inline-compaction unavailability (pi version lacks the adapter API) is now classified once** and reported as a single warning ("using settled compaction fallback") instead of surfacing as a retryable failure every episode. With `midRunCompaction: resume`, later turn-end attempts skip the adapter immediately, and agent start warns once if resume mode is configured against a known-unsupported adapter.
- **Compaction token counting now uses real provider usage when available.** `rawTokensSinceLastCompaction` reads the last valid assistant message's usage (`calculateContextTokens`: `totalTokens` or the input/output/cache component sum) after the latest compaction entry, plus a chars/4 estimate for trailing entries, instead of estimating the whole window from characters. Chars/4 remains the fallback for sessions without usage data. Error/aborted assistant turns are never used as baselines; usage from before the latest compaction is ignored (it reflects the pre-compaction context). Approach from tavasti@360f24a (pi-vcc upstream PR #40); hardened implementation ported from plan-01 of the token-rework work.
- **Minimal tails honor later Pi split-turn boundaries.** An oversized current turn can now be cut at Pi's safe assistant/user boundary instead of being retained whole after compaction.

### Fixed

- **Inline compaction ignores aborted/errored assistant turns.** Assistant messages with `stopReason: "error"` or `"aborted"` are now skipped when checking for trailing in-flight tool calls, matching Pi's own transform-messages behavior.
- **Inline compaction ignores stale tool calls** that reference cleared state from a prior turn ([#57](https://github.com/k0valik/pi-blackhole/pull/57), thanks @daoguademeng)
- **Settings modal footer and key dispatch guard against section rows.** Prevents a crash when the focused row in `/blackhole configure` is a section header instead of an editable field.

---

## [0.4.7] - 2026-08-15

### Fixed

- **Installation from git now works without a prebuilt `dist/`.** The package manifest entrypoint now points at `./index.ts` instead of `./dist/index.js`. Because `dist/` is gitignored, direct Git installs were missing the extension entrypoint and failing to load. Pi can load the TypeScript entrypoint directly, so this restores functionality for `npm install github:k0valik/pi-blackhole` and similar Git-based installs. Registry installs are unaffected (npm/pnpm/bun ship the prebuilt `dist/` bundle).

---

## [0.4.6] - 2026-08-14

### Added

- **Session-local config.** Config values can now be set at session scope via `/blackhole configure` or the config modal's scope selector. Session config is ephemeral — it lives only for the current session and overrides project-local and env values, so you can experiment with settings like `midRunCompaction` or `compactionEngine` without touching files or environment variables.

- **All env overrides are visible in the config modal.** `PI_BLACKHOLE_MID_RUN_COMPACTION`, `PI_BLACKHOLE_COMPACTION`, and `PI_BLACKHOLE_COMPACTION_ENGINE` (alongside existing overrides like `PI_BLACKHOLE_SKIP_PROVIDERS` and `PI_BLACKHOLE_PROVIDER_IDLE_TIMEOUT_MS`) now appear in the env tab of the config modal with their current effective values, so you can see at a glance what the environment is contributing.

### Changed

- **Config modal migrated to the canonical `pi-base` config-rework surface.** The modal now uses the upstream scope-selector and config-flow, replacing the legacy `openSettingsModal` path. The layer precedence is: global → project → env → session, matching pi-utils behavior.

### Removed

- **Dead monolith-era config code.** Removed `src/pi-base/config-settings.ts`, `settings-registry.ts`, `settings-ui.ts`, `registry.ts`, `report.ts`, `llm.ts`, `hash.ts`, `context-provider.ts`, `once.ts`, `debug.ts`, `config-manager-howto.md`, `settings/README.md`, and the obsolete `scope-action.test.ts`. Blackhole-specific wiring (kitty decode, NixOS read-only warnings, key migration, clamping) remains in `blackhole-settings.ts`.

### Fixed

- **Recall drill-down honors lineage scope.** ([#54](https://github.com/k0valik/pi-blackhole/issues/54)) `#N:path` drill-down now checks the active lineage before expanding off-lineage entries, matching every other recall path. Off-lineage indices are blocked under the default `scope:"lineage"` and require `scope:"all"` to access.
- **Inline compaction restores the Working indicator.** ([#52](https://github.com/k0valik/pi-blackhole/pull/52), thanks @daoguademeng) After inline compaction completes, the UI "Working" indicator is restored so the user sees activity resumed.

### Dependencies

- Bumped dev-dependency group across 2 PRs (#45, #53): `@typescript-eslint/eslint-plugin` to `8.66.0`, `eslint` to `10.8.0`, `lint-staged` to `17.3.0`, `typebox` to `1.3.10`, `typescript` to `6.0.3` (pinned for `@typescript-eslint` v8 compatibility), and `vitest` to `4.1.10`.

## [0.4.4] - 2026-08-06

### Added

- **Experimental compatibility shim for pi-codex-compaction coexistence.** ([#47](https://github.com/k0valik/pi-blackhole/pull/47), thanks @danielmrdev) Optional `skipForProviders` (config key or `PI_BLACKHOLE_SKIP_PROVIDERS` env override) makes blackhole step aside entirely — no compaction, no observational-memory consolidation — for listed providers, giving exactly-one-engine semantics when pi-codex-compaction also registers a `session_before_compact` handler. **Niche surface by design**: unsurfaced in README/CONFIG.md until a second consumer exists (see shim notes in `src/core/provider-skip.ts`); surfaced only in example-config.json.

- **Isolated provider idle timeout for background memory jobs.** ([#48](https://github.com/k0valik/pi-blackhole/pull/48), thanks @FelikZ) Optional `providerIdleTimeoutMs` lets observer/reflector/dropper worker HTTP requests tolerate longer silent provider intervals without forcing interactive Pi requests to wait equally long, by wrapping the provider `fetch` with an undici dispatcher that injects `bodyTimeout`. Unset inherits pi's global default; `0` disables; `> 0` sets a millisecond cap. Configurable via config file, `/blackhole configure`, or `PI_BLACKHOLE_PROVIDER_IDLE_TIMEOUT_MS`.

### Fixed

- **Credential-resolved provider endpoints are preserved for observational-memory workers on Pi versions whose registry exposes `getProviderAuth()`.** Observer, reflector, and dropper now use the endpoint selected by Pi's auth resolver, preventing GitHub Copilot Business/Enterprise requests from falling back to the Individual endpoint and returning HTTP 421. On older registries without `getProviderAuth()`, the fix degrades silently to the previous behavior.
- **`midRunCompaction: "resume"` no longer aborts or replaces the active run.** ([#50](https://github.com/k0valik/pi-blackhole/pull/50), thanks @daoguademeng) The old `ctx.compact()` + `blackhole-resume` path propagated a false interrupt to background/subagent extensions and let nested child runners resolve before Blackhole's detached resume run finished. Resume mode now performs Pi's native compaction pipeline inline from the awaited `turn_end` handler, refreshes the next low-level turn from the compacted messages, and continues inside the original `session.prompt()` promise. Completed tool calls remain paired; no synthetic user/custom message is injected. `"resume"` is an **experimental opt-in** — it monkey-patches Pi host internals and can silently deactivate on host drift.
- **Mid-run compaction compatibility fails closed.** A reload-idempotent, weakly referenced runtime adapter recognizes the known Pi 0.81 and 0.84 `AgentSession.compact()` shapes. Unknown internal drift refuses transparent compaction and leaves the active run alive instead of falling back to the unsafe aborting path. External abort/cancellation still passes through normally.

### Testing

- Added adapter contract coverage for Pi 0.81/0.84 compact shapes, no-abort behavior, compacted next-turn context refresh, external cancellation, unpaired-tool rejection, fail-closed drift handling, and reload idempotency. A real `AgentSession` + faux-provider integration test runs on both the 0.81.1 compatibility baseline and 0.84.0 dev baseline, proving the active run signal stays live, the next provider request receives the compacted context, and the original `session.prompt()` remains pending through compaction. Trigger tests prove no `ctx.compact()` or `blackhole-resume` dispatch.

### Dependencies

- Bumped `@earendil-works/pi-*` devDependencies from `0.83.0` to `0.84.0`; the peer range remains `>=0.81.1 <1.0.0`, and the adapter retains a tested legacy-shape path for the minimum supported host.

## [0.4.3] - 2026-08-01

### Added

- **pi-base config modal for `/blackhole configure`.** ([#41](https://github.com/k0valik/pi-blackhole/pull/41)) The hand-rolled configure overlay is replaced with pi-base's ConfigManager + settings modal (vendored into `src/pi-base/`), with scope-aware editing: global config lives at `<agentDir>/pi-blackhole/` (respecting `PI_CODING_AGENT_DIR`), project config overlays `<cwd>/.pi/pi-blackhole-config.json`.

### Changed

- **Number fields edit inline in `/blackhole configure`.** Number fields (e.g. `compactAfterTokens`, `observeAfterTokens`) no longer cycle in fixed steps on every Enter — pressing Enter drops into inline editing where you type the value directly; `←`/`→` still fine-tune by step when not editing.
- **Destructive-action confirmations are safer.** The delete/reset scope confirm now lists **Cancel first (pre-selected)** and shows a warning-color line stating what the action will do — tabbing into the confirm can never land on a destructive action by accident.
- **Custom provider streams discovered through pi's model registry.** ([#42](https://github.com/k0valik/pi-blackhole/pull/42), thanks @FelikZ) The bridge that lets OM agents (observer/reflector/dropper) use custom providers (e.g. claude-bridge) now captures `streamSimple` functions from pi's public registry API (`getRegisteredProviderIds`/`getRegisteredProviderConfig`) on every `agent_start`, instead of wrapping `pi.registerProvider` and reading the private `registeredProviders` field. Works regardless of extension load order and includes providers added after startup; the legacy discovery path remains available for older pi releases.
- **Precompiled extension bundle for faster startup.** The extension now ships a prebuilt `dist/index.js` bundle (tsup/esbuild) instead of being transpiled file-by-file by jiti at startup — module loading drops from ~85 source files to a single ESM file, measured ~1.6–2× faster extension load. The `@earendil-works/pi-*` packages and `typebox` stay external and resolve to the host pi's copies at runtime via its loader aliases. `pnpm build` produces the bundle; `prepare` builds automatically on install. The package manifest points at `./dist/index.js` and falls back to `index.ts` (slow path) when `dist/` is absent, so a fresh checkout still works pre-build.

### Fixed

- **Manual-mode pending files now contain full observation payloads.** ([#41](https://github.com/k0valik/pi-blackhole/pull/41)) The `noAutoCompact` → `compaction:'manual'` migration is completed: `isManualMode()` now checks both keys across all save/load gates, so manual-mode observations are written to the pending file (`savePendingObservation`) instead of falling through to `appendEntry()` (JSONL) — restoring crash-safe mid-run interruption recovery and `/blackhole flush` parity.
- **Config modal could overwrite the user's config with defaults.** `openSettings` did not pass `globalConfigDir` to the settings modal, so the modal initialized every field from the schema default (it read a nonexistent config in the extensions dir) instead of the actual config file. Saving then wrote those defaults over the real values (e.g. `compactAfterTokens` 185000 → 81000) while the runtime kept the correct values in memory — a confusing half-applied state. The modal now initializes from the real config file.
- **Number-field editing could get stuck.** While inline-editing a number field, typing/backspace/escape were swallowed by the step-cycling branch, leaving the modal in an editing state with no way out (Enter showed a cursor but nothing worked, and `ctrl+c` couldn't close it). All editing keys now flow through the inline editor, and `ctrl+c` closes the modal even mid-edit.
- **Typed input failed in Kitty terminals.** Kitty reports printable characters as CSI-u sequences (e.g. `5` arrives as `\x1b[53u`); they were rejected by the input filter — and after the first fix, inserted as raw escape bytes. The input filter and the insert path now decode them, so typing works in Kitty terminals.
- **Config save failures on read-only filesystems are now visible.** `ConfigManager.save()` throws when the write fails (e.g. config managed by Nix), and `/blackhole om-off`/`om-on` surface a warning — previously the failure was silently swallowed while the in-memory runtime state changed, diverging from disk without explanation.
- **`PI_BLACKHOLE_*` env overrides now apply at runtime.** The declarative env map (`memory`, `debug`, `compactAfterTokens`, …) was only honored by the modal path; the runtime config loader ignored it. The env map + application logic moved to a shared module used by both paths, so e.g. `PI_BLACKHOLE_COMPACT_AFTER_TOKENS=200000` now affects the actual compaction threshold, not just the modal display.

### Testing

- **Ported the upstream pi-base test suite (246 tests)** from `pi-utils/packages/pi-base` — config manager, settings modal (buffered mode, smoke, inline-edit, field validation) plus the 4 small modules (env, shell, types, ui) they cover. Only import-path adaptation was needed; zero semantic drift, which also confirms the vendored modal is behaviorally aligned with upstream.
- **New regression tests pin this release's fixes:** config-manager `globalConfigDir` forwarding, number-field inline editing (including a Kitty CSI-u integration case driving the full renderer path), Kitty decode, and runtime env overrides.
- **Tests no longer touch the system clipboard.** The memory-command tests ran the real `copyTextToClipboard` (spawning `wl-copy`/`xclip`/`xsel`) and overwrote the user's clipboard with fixture data; the module is now mocked and the mock's use is asserted so a regression fails the suite instead of mutating the clipboard.

### Dependencies

- **Bumped `@earendil-works/pi-*` devDependencies to `0.83.0`** (agent-core, ai, coding-agent, tui); the peer range stays `>=0.81.1 <1.0.0`. CI re-verifies typecheck + tests against the minimum supported `0.81.1` on every push/PR, so both the oldest and newest supported pi versions stay green.

### Packaging

- **Tolerant `prepare` build hook.** The `prepare` script is now a dependency-free `node scripts/prepare.mjs` that builds `dist/` only when the toolchain is present, and otherwise skips silently — it can never abort an install for git/checkout consumers running npm, pnpm, or bun in any devDependency configuration. Husky hooks install best-effort (dev checkouts only). Registry installs are unaffected (npm/pnpm/bun never run `prepare` on registry packages).
- **npm publishing now uses provenance.** The publish workflow runs `npm publish --provenance` (GitHub OIDC attestation), so every tarball carries a signed signature linking it to this repo + workflow — verifiable with `npm audit signatures` / `gh attestation verify`. The release gate now matches CI (build, typecheck, lint, test, format check).
- **Dev tooling.** Prettier (repo normalized once, enforced via lint-staged), husky pre-commit (lint+format staged files, then typecheck) and pre-push (typecheck + full test suite), ESLint extended to `tests/` and root configs, and CI now runs tests + format check alongside the build.

---

## [0.4.2] - 2026-07-27

### Changed

- **`midRunCompaction` default changed from `"resume"` to `"off"`.** ([#40](https://github.com/k0valik/pi-blackhole/issues/40), thanks @daoguademeng) `ctx.compact()` aborts the active agent operation before compacting, which is not lifecycle-safe at `turn_end` for subagent/background-work extensions: it propagates through the shared `AbortSignal` and cannot be distinguished from user cancellation. This affects both parent-side subagent workflows (active/queued children aborted, parent stalled) and child-side nested sessions (runner terminated, orphan transcript continues, `blackhole-resume` resumes a session the parent already sees as completed). `off` defers compaction to `agent_end`, which is the only currently safe boundary for extension-owned work. `resume` and `pause` are preserved as explicit opt-in for users without subagent workflows.

---

## [0.4.1] - 2026-07-24

### Added

- **Mid-run auto-compaction (`midRunCompaction`).** ([#38](https://github.com/k0valik/pi-blackhole/pull/38), thanks @daoguademeng) The threshold trigger previously only ran on `agent_end`, which never fires while the agent is looping through tool calls — during long runs `compactAfterTokens` could be exceeded many times over without a single evaluation, and the post-run wait was aborted by any new `agent_start`, deferring compaction indefinitely under continuous use. The threshold is now also evaluated at every `turn_end` (after each assistant message + tool executions). New config enum `midRunCompaction: "resume" | "pause" | "off"` (default `"resume"`): `resume` compacts at the threshold and injects a `blackhole-resume` message (`triggerTurn`) so the agent continues the task with the compacted context; `pause` compacts and hands control back; `off` restores the old end-of-run-only behavior. Available in `/blackhole configure`.
- **`/blackhole <text>` follow-up prompt.** After compaction, `/blackhole` optionally sends `<text>` as a follow-up message so the model continues the task without re-typing. Wrapped in `void Promise.resolve(...).catch(() => {})` for robust error handling.
- **Subcommand near-miss detection.** `/blackhole configure foo` now shows a warning instead of silently becoming a follow-up prompt.

- **`/blackhole cleanup` command for orphaned pending files.** Per-session pending files (`*-pending.json`, `*-pending.stale.json`) accumulate when compaction is manual and sessions are abandoned or deleted. The command scans the `pi-blackhole/` directory, cross-references session IDs against all session JSONL files, and provides an interactive TUI picker to safely remove orphaned files. Non-TUI modes (RPC/JSON/print) list orphaned files as a notification without deleting.

### Command formatting cleanup

- `/blackhole` and `/blackhole-memory` subcommands and modes now use `[bracketed]` syntax (e.g. `[om-on]`, `[hybrid]`) with shortened descriptions, making the command palette visually consistent and easier to scan.

### Notification & session goal reorg

- Session goal now derives from the first user message and is persisted at the top across compactions, with `(#N)` entry indexing for traceability.
- OM info notifications are gated to one per phase/turn — warnings and errors still fire immediately.
- Git commit extraction now handles tool_call, bash, and post-convert user-text formats.
- Cooldown skip messages now strip raw JSON from the reason for cleaner display, with a log pointer for debugging.

### Fixed

- **Mid-run compaction failure resilience.** ([#38](https://github.com/k0valik/pi-blackhole/pull/38), thanks @daoguademeng) If the before-compact hook cancels (or compaction errors) after `ctx.compact()` has already aborted the run, resume mode still re-triggers the agent so the task doesn't stall, and further mid-run attempts are suspended until a compaction lowers pressure below the threshold (prevents abort/cancel thrash loops).
- **Early-session reflection/drop starvation on first compaction.** Added `fullFoldAlways` config flag (default `true`). When no prior full-fold boundary exists, reflections and drops now use the observation boundary instead of being excluded. Previously, fresh sessions silently lost all durable memory on the first compaction because there was no full-fold history to anchor the maintenance boundary.
- **`capBrief` omission count now computed after `firstHeader` trim.** Previously the "N earlier lines omitted" header was computed before the section-header anchor trim, so the count was understated when headers caused additional trimming. This matched an upstream bug that was already fixed there.

- **Recall-note bloat across multiple compactions.** `compile()` now strips OM content first, then removes all recall-note paragraphs from the previous summary using paragraph-level matching (instead of only stripping a trailing exact match). After 3+ compactions, the summary no longer accumulates 3+ embedded copies of the recall note.

## [0.4.0] - 2026-07-24

### Added

- **`/blackhole cleanup` command for orphaned pending files.** Per-session pending files (`*-pending.json`, `*-pending.stale.json`) accumulate when compaction is manual and sessions are abandoned or deleted. Provides an interactive TUI picker to safely remove orphaned files. Non-TUI modes (RPC/JSON/print) list them without deleting.
- **`dropperPressureThreshold` in configure overlay.** Already in config schema but missing from `/blackhole configure` TUI. Now editable alongside other OM thresholds.
- **`fullFoldAlways` in TUI overlay.** Added to the configure overlay under Observational Memory section.
- **Session goal from first user message.** Persisted at the top across compactions with `(#N)` entry indexing for traceability.
- **OM info notifications gated to one per phase/turn.** Warnings and errors still fire immediately.
- **Git commit extraction expanded.** Now handles `tool_call`, `bash`, and post-convert user-text formats.
- **Cooldown skip messages strip raw JSON** from the reason for cleaner display, with a log pointer for debugging.
- **`/blackhole` and `/blackhole-memory` subcommands now use `[bracketed]` syntax** (e.g. `[om-on]`, `[hybrid]`) with shortened descriptions for visual consistency.

### Fixed

- **Early-session reflection/drop starvation on first compaction.** Added `fullFoldAlways` config flag (default `true`). When no prior full-fold boundary exists, reflections and drops use the observation boundary instead of being excluded.
- **Recall-note bloat across multiple compactions.** `compile()` strips OM content first, then removes all recall-note paragraphs using paragraph-level matching (instead of only stripping a trailing exact match).
- **OAuth/ADC-backed providers (Vertex, custom OAuth) now accepted by OM pipeline.** `resolveModel` uses `modelRegistry.hasConfiguredAuth()` instead of requiring a truthy `auth.apiKey`. Falls back to legacy behavior on older pi versions. ([#38](https://github.com/k0valik/pi-blackhole/issues/38))
- **`ResolveResult.apiKey` is always a string.** Defaults to `""` instead of casting `undefined`.
- **jiti provider bridge type-safe for pi 0.81.1+.** `pi.registerProvider` wrapper satisfies the overloaded signature in pi-coding-agent 0.81.1.
- **Config overlay blocks save on invalid JSON.** Red error banner and Ctrl+S block prevent wiping model configs on corrupt files. ([#35](https://github.com/k0valik/pi-blackhole/issues/35))
- **Config reloads after overlay save.** `Runtime.reloadConfig()` forces a fresh disk read after `/blackhole configure` saves. ([#36](https://github.com/k0valik/pi-blackhole/issues/36))
- **Invalid JSON warning surfaced via TUI.** Yellow warning notification shown at every config load point instead of only `console.warn`.
- **Defensive null guards for `b.args` and `ui.notify`.** Prevents crashes from stale extension context.
- **`streamSimple` import updated to `pi-ai/compat`.** Removed from main export in pi 0.80.3.
- **Legacy fallback config errors now passed to `onWarn` callback.** JSON parse errors in legacy fallback files (`pi-vcc-config.json`, `settings.json`, `.pi/settings.json`) are surfaced via the warning callback, not just `console.warn`.
- **`saveUnifiedConfig` warns before overwriting corrupt config.** If the config file has invalid JSON, a warning is logged before overwriting.
- **`dropperPressureThreshold` clamped to `[0.01, 1]` in overlay save.** Previously could silently lose value on reload.
- **`deleteOrphanedBatch` reports partial failures.** "Delete all" now shows `Deleted X/Y (Y-X failed)` when individual unlinks fail.
- 4 new tests for `fullFoldAlways` behavior in `buildCompactionProjection`: reflections survive first compaction when enabled, excluded when disabled, full-fold boundary still takes precedence, and post-boundary reflections remain excluded.
- 3 new tests for recall-note deduplication in `compile`: wrapped recall note stripped, OM content stripped before recall note, and three-cycle accumulation produces exactly one recall note.
- 5 new tests for follow-up prompt: extraction, subcommand exclusion, empty-args suppression, send after completion, compaction-failure suppression.
- 6 new tests for CompactionStats population: all fields populated, compactAll flag, totalUserTurns count, keptUserTurns count, compactAll zero kept, and format string coverage.
- 2 new tests for capBrief omission count: header-trimmed count is correct (99 for 200 lines with header at line 100), and no-header fallback still correct.

### Changed

- **New config key:** `fullFoldAlways` (boolean, default `true`). Added to `UnifiedConfig` schema, defaults, and config file parsing.
- **CompactionStats expanded from 3 to 11 fields.** Added `compactAll`, `totalUserTurns`, `keptUserTurns`, `requestedKeepUserTurns`, `keepUserTurnsExplicit`, `keepFallbackToCompactAll`, `smartKeepAdjusted`, `smartFromKeep`. All populated from `buildOwnCut` return data (Bug A fix).
- **Shared `formatCompactionStats` exported.** Both the `/blackhole` command handler and hook's `session_compact` handler now use a single shared formatter, eliminating the duplicate inline toast strings and the private `formatTokens` helper.
- **Dead ternary collapsed.** `effectiveTailBehavior` no longer has an `isPiVcc` branch with identical values on both sides (Bug B fix).
- **Dependencies: bumped `@earendil-works/pi-*` packages to `0.81.1`** (agent-core, ai, coding-agent, tui).
- **Removed 6 unused exports from `om/cleanup.ts`** (`scanPendingFiles`, `findSessionDirs`, `collectAllSessionIds`, `crossReference`, `formatSize`, `formatAge`).

### Tests

- 4 new tests for `fullFoldAlways` behavior in `buildCompactionProjection`.
- 3 new tests for recall-note deduplication in `compile`.
- 6 new tests for OAuth/ADC auth paths.
- Tightened capping assertions in robust tests.
- Added robust coverage for OM and CCC pipelines.

---

## [0.3.9] - 2026-06-24

### Auto-compaction idle race fix (#31, #33)

The auto-compaction trigger used to bail permanently when `ctx.isIdle()`
returned `false` at the first `setTimeout(0)` check after `agent_end`.
When another extension (e.g. pi-rewind) registered an async `agent_end`
handler whose I/O kept the agent state busy past the next macrotask,
the trigger logged `"bail: not_idle"` and never retried — auto-compaction
effectively never fired in this configuration.

**New behavior:** the trigger keeps `compactInFlight = true` and polls
`isIdle()` every 200ms (in 50ms slices) until the agent truly settles,
or one of two cancellation signals:

- `agent_start` fires — the user (or another extension) started a new
  turn. `AbortController.abort()` cancels the wait; the new turn's own
  `agent_end` will re-evaluate and start a fresh wait if still needed.
- Session change (e.g. `/resume`) — detected inside the wait loop.

Only the cell `compaction:auto + compactionEngine:blackhole` is affected.
All other config combinations (off, manual, pi-default) are unchanged.

### CI: fallow audit job

- Added `fallow-audit` CI job (PR only, changed-code audit with compact
  format, review comments, no SARIF)

### Test cleanup

- Removed stale `transcript-mode` tests left orphaned when the feature
  was deliberately dropped in v0.3.7 as redundant with hybrid search.

---

## [0.3.8] - 2026-06-19

### Pipeline progress cursors - fix re-run loop (#28, #29)

The pipeline previously coupled progress tracking to output markers: if a stage
produced empty output or errored, no marker was written, causing the stage to
re-process the same data on every `agent_start`/`turn_end` trigger. In real-world
logs the dropper ran 8,350× vs observer 1,124×, with zero drops selected.

- **Per-stage progress cursors** decouple progress from output. Each stage
  (observer, reflector, dropper) gets a cursor entry ID that advances whenever
  the stage runs - regardless of whether it produced output. "I looked and
  found nothing" is a valid answer that blocks re-processing.
- **Cursor `state` field** (`recorded` | `empty` | `error` | `skipped` | `not_due` | `initial`)
  distinguishes empty runs from skipped stages from actual output.
- **Reflector gates on new data.** If no new `OM_OBSERVATIONS_RECORDED` batches
  exist since the reflector cursor, and `reflectAfterTokens` threshold not met,
  skip entirely - no LLM call.
- **Dropper gates on pressure or new data.** Runs only when pool ≥ 10% fullness AND
  (new data exists OR pool ≥ `dropperPressureThreshold` × `reflectorInputMaxTokens`).
  Previously always returned `not_over_target` with 0 drops - now correctly skipped.
- **Cursor storage:** in-memory primary (zero-I/O gating), async flush to
  `{sessionId}-pending.json` for durability across restarts. Degrades gracefully
  on read-only filesystems.
- **Stale cursor recovery:** if a cursor's entry ID disappears (fork, navigation,
  compaction), falls back to coverage-marker logic for one run, then writes fresh cursors.

### New config key: `dropperPressureThreshold`

- Fraction of `reflectorInputMaxTokens` at which the dropper fires even without
  new data (pressure relief valve). Default `0.70` (70%). Set to `1.0` to disable
  pressure-driven dropper entirely.

### Debug log additions

- `observer.skip`, `reflector.start`, `reflector.skip`, `dropper.start`,
  `dropper.skip`, `cursor.loaded`, `cursor.saved`

### Deferred pipeline concerns (pre-merge review)

Audit surfaced 7 correctness/performance edge cases in the cursor pipeline.
Four were fixed; three were deferred as harmless or cosmetic.

**Fixed:**

- **Session fork cursor bleed (#2).** `cursorsLoaded` was a one-shot boolean
  — on session fork, stale cursors bled into the new branch because
  `validateCursors` was never re-invoked. Now keyed by `cursorsLoadedSessionId`
  so cursors are re-loaded and re-validated whenever the session ID changes.
- **Manual-mode pool fullness underestimation (#1).** `anyStageDue` had no
  visibility into pending observations in `compaction: "manual"` mode (branch
  has no OM markers). Reflector and dropper due checks now accept an optional
  `PendingOMState` so pending batches contribute to new-data scans and pool
  token counts. Prevents the pipeline from stalling after the first run in
  manual mode.
- **foldLedger on every agent_start/turn_end (#3).** `dropperDue` called
  `foldLedger` (O(n) on branch) unconditionally — even when the observer or
  reflector alone made the pipeline due. Now short-circuits: the fold is
  only computed when both observer and reflector are not due.
- **Observer cursor to non-source entry (#6).** When the observer skipped
  (not due), the cursor advanced to `entries.at(-1)` which could be a custom
  OM marker rather than a conversation source entry. Now advances to the
  last source entry (`findLast(isSourceEntry)`).

**Deferred:**

- **"unknown" magic entry ID (#4).** Functional but cosmetic — the sentinel
  triggers fallback on next load. 9 call sites; zero behavioral change.
- **Observer re-checks tokens (#5).** Harmless — only reached when pipeline
  launched for a different stage. Correctly advances cursor to `not_due`.
- **Dropper cursor fallback cascade (#7).** The 4-step `coversUpToId ??`
  `observationCoverageId ?? entries.at(-1)?.id` cascade is already reasonable
  fallback ordering.

### Tests

- 17 new tests for cursor gating, persistence, stale recovery, and debug log events
- 3 new tests for manual-mode pending awareness (reflector, dropper, post-first-run)
- `dropperPressureThreshold` added to config validation tests

# Changelog

## [0.3.7] - 2026-06-10

### Recall tool simplification (#27)

- Dropped `mode:transcript` — strict subset of `mode:hybrid` with no unique capability. (#27)
- Consolidated 5 scattered `promptGuidelines` into 2 focused entries; removed "NOT semantic" redundancy and JSONL implementation leak. (#27)
- Removed internal taxonomy from mode descriptions ("transcript + file indicators" → "all session content"). (#27)
- Added `mode:touched` support to `/blackhole-recall` command (previously only worked via agent tool). (#27)
- Collapsed drill-down examples to `#N:path with optional :offset:limit or :full`. (#27)

### Stale context crash protection (#26)

- Added `getErrorMessage()` to normalize cross-process error serialization (Error objects, plain objects with `message`, arbitrary thrown values). (#26)
- Added `isStaleExtensionContextError()` to detect stale-context error patterns. (#26)
- Added `notifySafely()` wrapper around `ui.notify()` calls to prevent stale-context notification errors from propagating. (#26)
- Wrapped `agent_end` handler, async compaction callbacks (`onComplete`, `onError`), and deferred timer callback to silently bail on stale-context errors. (#26)

### Lockstep sync — 2026-06-05 (#25)

- Ported [pi-observational-memory/58f05fa](https://github.com/elpapi42/pi-observational-memory/commit/58f05fa): remove `Math.min(100)` cap from `pct()` helper so overfull observation pool (>100%) is displayed accurately instead of silently capping at 100%. (#25)
- Skipped [pi-observational-memory/58f05fa](https://github.com/elpapi42/pi-observational-memory/commit/58f05fa) command renames (`/om-status`→`/om:status`, `/om-view`→`/om:view`) — our equivalent commands (`/blackhole-memory`) already use a different naming scheme. (#25)
- Deferred [pi-observational-memory/bf79ff7](https://github.com/elpapi42/pi-observational-memory/commit/bf79ff7) and [pi-observational-memory/52b5844](https://github.com/elpapi42/pi-observational-memory/commit/52b5844): pool metrics extraction + `budgetTokens`→`targetTokens` rename. Blocking branch (`noautocompact-reflector-dropper`) is now stale/dropped, but changes touch heavily diverged files. (#25)

## [0.3.5] - 2026-06-04

### Added

- **`sessionFallback` config option.** When `false`, skip the main session model as last-resort fallback when all OM-specific model candidates are exhausted. Default `true` for backward compatibility. Useful for keeping OM workers on cheaper/faster models. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Session-file LRU cache.** `loadAllMessages` now caches up to 3 session files with mtime + TTL (2s) invalidation. Reduces redundant I/O on repeated recall searches in the same session. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Pending state sanitization.** `readSessionState` now filters corrupted batch entries (missing `coversUpToId` or `data` fields) instead of returning them as-is. Prevents crashes from edge cases like a partial write to `pending.json`. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Shared `isRetryableError` / `RETRYABLE_ERROR_RE`.** Extracted from `cooldown.ts` and `compaction-trigger.ts` into `retryable-error.ts` — single source of truth, re-exports Pi's `isContextOverflow` for provider-specific overflow detection. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Shared provider-stream bridge.** `createBridgeStreamFn` extracted from all three OM agents (observer, reflector, dropper) into `provider-stream.ts`. Custom providers registered by other extensions (e.g., claude-bridge) continue working through jiti-loaded consolidation agents. ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **Async buffered debug logging.** `debugLog()` now buffers JSONL writes in memory and flushes on a 1-second background timer, with synchronous flush on `exit`. Reduces event-loop blocking during high-frequency debug events. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Windows path support in file extraction.** `longestCommonDirPrefix` normalizes backslashes and recognizes `C:\`-style drive letters. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))

### Fixed

- **Context window check uses actual input size, not configured cap.** Observer/reflector/dropper now compute `observerEstimatedInput` from the actual chunk tokens after capping, not from `observerChunkMaxTokens`. More accurate — fewer false "context window exceeded" rejections on smaller-than-cap inputs. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`coversUpToId` now points past capping, not before.** Observer stage captured the last entry ID before capping source entries to `maxChunkTokens`, so the coverage marker could point to an entry that was dropped. Now captured after capping. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`capSourceEntriesToTokens` counts all entry types.** Previously only `"message"` entries counted toward the token budget — custom OM entries (`observations_recorded`, `reflections_recorded`, etc.) and summary-bearing entries were invisible, risking context overflow in the observer. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Reflector/dropper avoid redundant disk reads.** Both stages now use the outer-scope `pending` variable (already read in the `noAutoCompact` block) instead of calling `readPendingState(sessionId)` again inside the for loop. Neutral correctness win. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Observer rejects invalid observation IDs gracefully.** `normalizeSourceEntryIds` now filters out unknown/duplicate IDs instead of returning `undefined` and discarding the entire observation batch. One hallucinated ID from the LLM no longer loses valid observations. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`pendingObservationsCreatedAfter` properly typed.** Changed from `pending: any` to `pending: PendingOMState` — catches type mismatches at compile time. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Section headers in summaries use line-boundary regex.** `sectionOf` and `stripOMContent` now match `## Reflections` / `## Observations` at the start of a line instead of using bare `indexOf`. Prevents false positives when those phrases appear inside file paths or conversation text. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Read+same-path-Modified dedup in file summaries.** `mergeFileLines` now removes a path from `Read` if it also appears in `Modified` — a file that was read then edited shouldn't show twice. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`reverse-recall` outputs related reflections.** The `_reflections` dead parameter is now used — related reflections are shown alongside observations when expanding session entries. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Cooldown reason in UI notification.** The `getCooldownEntry` function now returns the actual entry (with reason), so the status notification shows _why_ a model was cooled down, not just "cooldown active". ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Env override validation.** Invalid `PI_BLACKHOLE_COMPACTION` / `PI_BLACKHOLE_COMPACTION_ENGINE` values now print a warning instead of being silently ignored. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`observerPreambleMaxTokens` accepts 0.** Now uses `nonNegativeInt` validator instead of `positiveInt` — 0 means "auto-compute", which was the intended semantics. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))

### Changed

- **Replaced hand-rolled text wrapping with `wrapTextWithAnsi` from pi-tui.** The custom `wrapLine` function was replaced with `wrapLineWithContinuation` using pi-tui's ANSI-aware wrapping. Handles list continuation indentation and ANSI mid-sequence splits correctly. ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **`visibleWidth` re-exported from pi-tui.** The local CJK-width implementation in `key-matcher.ts` was replaced with a re-export from `@earendil-works/pi-tui`. Fallback note retained if the import fails in overlay context. ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **Bash command compression improved.** Multi-line commands joined with semicolons instead of first-line-only. Pipe tails strip `awk`/`python3`/`node`/`bun` excluded (their output carries semantic meaning). Word-boundary truncation instead of mid-word cut. Up to 10 tail-strip iterations with stability guard. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **`fuzzyMatch` → `prefixMatch`.** The `/blackhole` subcommand filter changed from fuzzy/subsequence matching to simple prefix matching. Predictable narrowing: typing "om" matches "om-on" and "om-off". ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **`read` tool summary field corrected.** `TOOL_SUMMARY_FIELDS` now maps lowercase `read` → `"path"` (not `"file_path"`), matching the actual tool argument. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Tool error blank-line suppression.** `stringifyBrief` now suppresses blank lines between consecutive tool/error summaries (previously only between consecutive tool summaries). ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Recall header distinguishes matches vs expands.** The search result header now shows `"X matches (+ Y expanded)"` when entries were pulled in via `#N` expand rather than matching the query. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Compaction output instructions split into full/basic variants.** `CONTEXT_USAGE_INSTRUCTIONS` shortened to 4 lines (previously 10). When observations/reflections are present, the full version includes the bracketed-ids preamble + recall footer. When none exist (or OM is off), a basic 2-line recall-guidance footer is appended instead. `renderSummary` always returns a footer, and `stripOMContent` handles both variants to prevent compounding. ([#23](https://github.com/k0valik/pi-blackhole/pull/23))

### Removed

- **Dead `loadSettings()` / `PiVccSettings`.** Config loading unified in `unified-config.ts` — the `settings.ts` wrapper had zero callers. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Dead `transcriptEntries` from `SectionData`.** Removed from `sections.ts` and `build-sections.ts`. (dead since v0.3.3) ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Dead toggle helpers.** `toggleCompaction`, `toggleCompactionEngine`, `toggleTailBehavior` removed from `unified-config.ts` (zero callers — toggling is handled by the configure overlay). ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Dead `vcc-report.test.ts`.** Test file was testing a non-existent `src/core/report.js` module. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **Dead `config-simplification.test.ts`.** Tested old config migration that's been stable since v0.3.3. ([#20](https://github.com/k0valik/pi-blackhole/pull/20))

### Docs

- **Renamed example configs.** `example-config-v2.json` → canonical `example-config.json` (new config surface). Old `example-config.json` → `example-config-old.json` (legacy keys). ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **README: updated "What the agent sees" example** to match actual output ordering and expanded RECALL_NOTE text. ([#21](https://github.com/k0valik/pi-blackhole/pull/21))
- **README: added `sessionFallback` to settings table.** ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **example-config.json: added `sessionFallback` field.** ([#20](https://github.com/k0valik/pi-blackhole/pull/20))
- **README: updated "What the agent sees" example** to match the new shorter CONTEXT_USAGE_INSTRUCTIONS text and note about basic footer when OM is off. ([#23](https://github.com/k0valik/pi-blackhole/pull/23))

## [0.3.4] - 2026-06-02

### Added

- **`cooldownHours: 0` disables cooldown without disk writes.** Previously `cooldownHours: 0` was rejected by the positive-int validator and silently replaced with a 1-hour cooldown. Now 0 is a valid value that disables cooldown entirely — no disk writes, no persistent state. Failed models are tracked in-memory within each consolidation stage (via `failedInCycle` set) so the fallback chain still advances past them. ([#16](https://github.com/k0valik/pi-blackhole/issues/16), [#18](https://github.com/k0valik/pi-blackhole/pull/18))
- **Kitty CSI-u keyboard protocol support for overlays.** The configure and status overlays use pi-tui's `matchesKey` (which handles both legacy terminal sequences and Kitty's CSI-u protocol) instead of the homegrown `matchKey`. Digit input uses `decodeKittyPrintable` to decode CSI-u encoded characters. ([#17](https://github.com/k0valik/pi-blackhole/issues/17), [#19](https://github.com/k0valik/pi-blackhole/pull/19))
- **Per-stage failure notification isolation.** When cooldown is disabled, each consolidation stage (observer, reflector, dropper) now shows its own failure notification — observer failure no longer suppresses reflector/dropper notifications. ([#19](https://github.com/k0valik/pi-blackhole/pull/19))

### Fixed

- **Keyboard freeze in `/blackhole configure` on Kitty terminal.** The homegrown `matchKey` function did not recognize Kitty's CSI-u keyboard protocol sequences (used by Kitty, WezTerm, and other modern terminals). Switched to pi-tui's `matchesKey` which supports both legacy and CSI-u input. ([#17](https://github.com/k0valik/pi-blackhole/issues/17), [#19](https://github.com/k0valik/pi-blackhole/pull/19))
- **Config error notifications no longer downgraded to info.** When a session model has no API key configured, the notification correctly shows a "warning" level message instead of the misleading "info" message previously shown when `failedInCycle` was non-empty. ([#16](https://github.com/k0valik/pi-blackhole/issues/16), [#18](https://github.com/k0valik/pi-blackhole/pull/18))

### Changed

- **Removed `key-matcher.ts` `matchKey` export** (replaced by pi-tui's `matchesKey`). The `visibleWidth` export is retained.

## [0.3.3] - 2026-06-02

### Added

- **New config surface:** `compaction` (`"auto"` | `"manual"` | `"off"`), `compactionEngine` (`"blackhole"` | `"pi-default"`), `tailBehavior` (`"pi-default"` | `"minimal"`). These replace the old `overrideDefaultCompaction`, `noAutoCompact`, and `passive` keys. See [`MIGRATION-GUIDE.md`](MIGRATION-GUIDE.md) for the full mapping. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Config overlay (`/blackhole configure`):** interactive TUI with ↑↓ navigation, Enter to edit/toggle, Ctrl+S to save. 17 fields across 3 sections (Compaction, Observational Memory, Debug) with inline help text. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Status overlay (`/blackhole-memory`):** new render with compaction config readout, OM pipeline state, and inline actions (configure, om-off/on). ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Tail behavior control:** `tailBehavior: "minimal"` keeps only the last user message (aggressive pi-vcc cut, default); `tailBehavior: "pi-default"` keeps Pi's ~20k token tail visible (opt-in). Both auto-triggered and `/blackhole` now default to `"minimal"`. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **12 permutation tests** covering all compaction × memory × threshold combinations for the new config keys. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Documentation:** CONFIG.md (new reference), OLD_CONFIG.md (legacy docs), MIGRATION-GUIDE.md (migration path from old keys), README.md and llms.txt updated for the new surface. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Per-model context window override:** `OmModelConfig` now supports an optional `contextWindow` field. When set on any stage model or fallback, it overrides Pi's model registry value for the context window check. Unset models inherit from Pi normally. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Context window pre-check:** before calling each OM stage agent (observer, reflector, dropper), the estimated input tokens (stage cap + 8K reserve for system prompt/tools/turns) are checked against the model's effective context window. If the input exceeds the window, the model is skipped and the next fallback is tried. If all models are exhausted, a warning is shown. Strictly opt-in — with default caps (40K–80K) and typical models (128K+), the check is a no-op unless a `contextWindow` override is explicitly set. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **8 tests** covering context window parsing from config, priority resolution, rejection of invalid values, and `effectiveContextWindow` logic. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))

### Changed

- **`memory: false` no longer blocks auto-compaction.** Memory and compaction are now truly independent — `memory: false` stops OM workers but compaction still runs. Use `compaction: "manual"` or `compaction: "off"` to control compaction separately. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **`compaction: "off"` semantics refined:** blocks blackhole's auto-trigger and returns early from the before-compact hook for auto-triggered compactions (letting Pi handle them), but explicit `/blackhole` still uses blackhole's pipeline. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Config migration is automatic:** old keys (`overrideDefaultCompaction`, `noAutoCompact`, `passive`) are migrated to new keys in memory at load time. The on-disk file is never mutated. New keys take priority when present. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Permutation tests updated** to reflect the new behavior: `overrideDefaultCompaction` now gates the legacy trigger path, `memory` no longer gates the trigger, and the 16-permutation matrix uses the correct formula. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))

### Fixed

- **Save error handling:** `save()` returns boolean and wraps writes in try/catch — read-only filesystems (e.g., Nix-managed config) no longer crash with an unhandled exception. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Number input restriction:** configure overlay now only accepts digits for number fields, preventing garbage values from being entered. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Defensive bounds:** section header pads in configure-overlay and status-overlay use `Math.max(0, ...)` / `Math.max(2, ...)` to prevent negative `.repeat()` counts on tiny terminals. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Config save failure warning:** `/blackhole configure` now shows a "warning" notification when the config file can't be written instead of a misleading "info" notification. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **Legacy config tests:** updated `config.test.ts` to check new config keys (`compaction`, `compactionEngine`, `memory`) instead of deleted legacy fields (`passive`, `overrideDefaultCompaction`), fixing 10 pre-existing test failures. ([#14](https://github.com/k0valik/pi-blackhole/pull/14))
- **pi-default non-message firstKeptEntryId resolution:** when Pi's `firstKeptEntryId` points to a non-message entry (e.g., OM metadata or compaction), `buildOwnCut` now resolves to the next actual message entry instead of falling through to the minimal cut. ([#15](https://github.com/k0valik/pi-blackhole/pull/15))
- **Array micro-optimization in buildOwnCut:** replaced `branchEntries.slice(cutInBranch + 1).find()` with `branchEntries.find()` using an index check, avoiding a temporary array allocation. ([#15](https://github.com/k0valik/pi-blackhole/pull/15))

## [0.3.2] - 2026-06-01

### Fixed

- **Auto-compaction gating:** added explicit guard at the top of the compaction trigger that returns early when `overrideDefaultCompaction` is `false` (the default). Previously, blackhole would still evaluate token thresholds and call Pi's default compaction hook even when not opted in — causing confusing log entries and unnecessary evaluations. Now blackhole stays completely out of Pi's compaction unless the user explicitly opts in. ([#13](https://github.com/k0valik/pi-blackhole/pull/13))

### Added

- **README top banner:** prominent NOTE at the top instructing users to set `"overrideDefaultCompaction": true` for blackhole to handle compaction automatically. Existing config matrix in the IMPORTANT section retained for reference.

## [0.3.1] - 2026-05-31

### Fixed

- **Auto-compaction idle detection timing:** changed compaction scheduling from `queueMicrotask` to `setTimeout(..., 0)`. The microtask fired before Pi completed its post-response processing cycle, causing `ctx.isIdle()` to always return `false` and compaction to be deferred indefinitely. `setTimeout` yields to the event loop, allowing Pi to mark itself idle before the callback runs. ([#13](https://github.com/k0valik/pi-blackhole/pull/13))

### Added

- **Debug logging for compaction pipeline:** structured `debugLog` instrumentation at every decision point — guard checks, token threshold evaluation, branch entry inspection, session identity validation, idle check, and compaction completion/error. Opt-in via `"debugLog": true` in config, zero overhead otherwise. ([#13](https://github.com/k0valik/pi-blackhole/pull/13))
- **Permutation test suite:** 36 new tests covering all 16 configuration knob combinations for auto-compaction trigger behavior. ([#13](https://github.com/k0valik/pi-blackhole/pull/13))

## [0.2.4] - 2026-05-29

### Recall: progressive discovery

- **Touched mode (`mode:touched`):** aggregate view of all files written/edited across the session, grouped by path with entry indices. Accessible via `recall` tool and `/blackhole-recall` command. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))
- **Drill-down (`#N:path`):** read file content from tool call arguments in any transcript entry. Supports `#42:auth.ts` (preview first 30 lines), `#42:auth.ts:full` (all lines), `#42:auth.ts:offset:limit` (paged). Path auto-selects when unique; ambiguous paths list options. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))
- **Search mode filtering (`mode:file`, `mode:transcript`, `mode:hybrid`):** `mode:file` searches only write/edit file content; `mode:transcript` searches only conversation text; `mode:hybrid` (default) searches both. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))
- **Merged expand + search:** `#N` expand entries are now merged into search results (rather than being mutually exclusive), with proper pagination and sorting. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))
- **`scope` parameter as `StringEnum`:** tool schema now uses `StringEnum` (strict literal union) instead of `Type.Union` for `scope` and `mode` parameters. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))

### Fixed

- **Null-safe entry IDs in `load-messages.ts`:** gracefully handles entries with `null` IDs instead of crashing with `String(null)` → `"null"`. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))
- **`formatRecallOutput` preserves legacy `files:[...]` format:** the expand-only path (no query) was silently dropping file info from entries that have the `files` field but no `fileMatches` — now falls back to the old `files:[path1, path2]` suffix. ([#12](https://github.com/k0valik/pi-blackhole/pull/12))

### Crash protection — jiti bridge, EACCES guards, config safety

- **Jiti bridge for custom providers:** `index.ts` now wraps `pi.registerProvider` to capture `streamSimple` functions into a `Symbol.for()` global, and scans `modelRegistry.registeredProviders` once on `agent_start`. This prevents crashes when consolidation agents (loaded via jiti with `moduleCache: false`) resolve a custom provider like `claude-bridge` — previously the jiti-loaded pi-ai instance had an empty `apiProviderRegistry` and threw `"No API provider registered"`. ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **Lazy bridge evaluation:** the bridge stream function now checks the provider map at call time instead of at import time, fixing an IIFE race condition where the bridge was permanently disabled because provider registration hadn't happened yet at module load. ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **Always-run fallback scan:** replaced `providerStreams.size > 0` guard with a dedicated `hasScannedFallback` flag — the fallback scan now always runs once regardless of how many providers the wrapper already captured, handling extensions that register before blackhole loads. ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **EACCES guards:** `writeCooldownMap()` and `writeSessionState()` now wrapped in try/catch. Prevents process crash on read-only filesystems (e.g., Nix-managed config). Cooldown loss is advisory (slightly more API traffic); pending state loss is safe (idempotent re-processing). ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **Numeric config validation:** all numeric fields are validated at load — NaN, infinity, and negative values are reset to defaults. Prevents silent math errors in pipeline logic. ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **`observerPreambleMaxTokens=0` explicitly allowed** in numeric validation (means "auto-compute"). ([#11](https://github.com/k0valik/pi-blackhole/pull/11))
- **Better error messages for config save failures:** `/blackhole om-on` / `om-off` now use `"warning"`-level notification with an explanation about read-only filesystems when the config save fails, instead of a misleading `"info"`-level "Failed to save config.". ([#11](https://github.com/k0valik/pi-blackhole/pull/11))

## [0.2.3] - 2026-05-27

### Lockstep sync — 2026-05-27

- Ported upstream OM prompt refinements: coverage tiers in dropper prompt, "highest-resistance" critical framing in observer, coverage stewardship in reflector (#safe)
- Ported upstream debug logging: `dropper.agent_start`, `dropper.tool_call`, `dropper.result` with full coverage/relevance diagnostics (#d6b02c0)
- Ported upstream coverage-aware pruning: new `coverage.ts` module, drop candidate sort by coverage→relevance→age, critical observations no longer hard-rejected (#e00363a)
- Adapted config: added `observationsPoolTargetTokens` as forward-compat no-op (upstream 52b5844 budgetTokens→targetTokens rename)
- Skipped upstream pool refactor (bf79ff7) and rename (52b5844): kept our ratio-based urgency algorithm
- Recovered output cap from feat/compaction-output-cap: `buildCompactionProjection` now caps rendered observations to `observationsPoolMaxTokens` budget via relevance+recency scoring

## [0.2.2] - 2026-05-26

### Added

- `/blackhole-memory` pipeline display reworked: renamed "Coverage" to "Pipeline", replaced percentage-based metrics with `X tokens (triggers at Y)` format to eliminate false-alarm 100% readings, added `[auto-disabled]` annotation for compaction in noAutoCompact mode, and show preamble cap in Pending section ([#7](https://github.com/k0valik/pi-blackhole/pull/7))
- Default `observeAfterTokens` increased from 10,000 to 15,000 and `reflectAfterTokens` from 20,000 to 25,000 for better cost-efficiency on mid/high context sessions ([#7](https://github.com/k0valik/pi-blackhole/pull/7))
- Observer preamble cap in noAutoCompact mode: the observer stage's `CURRENT OBSERVATIONS` preamble is now capped to prevent unbounded prompt growth from accumulated observation batches. High-relevance observations are always kept; medium and low observations are scored by relevance tier and relative recency (array position, not wall-clock time), with the best-scoring kept within the token budget. Reflections are never trimmed. The cap is governed by the new `observerPreambleMaxTokens` config setting (default `0` = auto-compute 30% of `observerChunkMaxTokens`). Only applies in `noAutoCompact` mode — the auto-compact path is unchanged. ([#7](https://github.com/k0valik/pi-blackhole/pull/7))
- Accumulated batch history for noAutoCompact mode: the observer, reflector, and dropper stages now feed accumulated pending.json batches (observationBatches/reflectionBatches) to the LLM instead of reading from the (empty) branch. This restores the same historical context the pipeline receives in autoCompact mode — prior observations/reflections, existing summaries — but without writing markers to the visible branch. Each pipeline run appends its output batch to the pending store; on /blackhole flush, all accumulated batches are written as separate branch markers, preserving per-run coverage. ([#7](https://github.com/k0valik/pi-blackhole/pull/7))
- Accumulated dropper batches (`droppedBatches`) in pending.json so that earlier dropper runs are not lost when a subsequent cycle overwrites `pending.dropped` before a /blackhole flush. The flush now writes all accumulated dropper batches to the branch, preventing observations dropped in earlier cycles from being "un-dropped" on compaction. ([#7](https://github.com/k0valik/pi-blackhole/pull/7))

### Fixed

- Reflector and dropper now read from `pending.json` in `noAutoCompact` mode instead of scanning the branch for observation markers that are never written there. Previously the early-exit gates in both stages returned immediately because `latestCoverageMarkerId(entries, OM_OBSERVATIONS_RECORDED)` found nothing in the branch (observations are saved to pending only). This caused the reflector and dropper to skip entirely, leaving the pipeline half-functional — no reflections were ever generated, the dropper never pruned, and the display showed misleading pool values. The fix adds `noAutoCompact`-aware early-exit gates that check `pending.observation`, `pending.reflection`, and `pending.dropped` state, using their `coversUpToId` values to calculate token gaps and gate correctly on `reflectAfterTokens`. Observations and reflections are fed from pending data instead of the empty branch. The notification token-adjustment logic (which already existed for all three stages) is now effective because the stages actually run. ([#6](https://github.com/k0valik/pi-blackhole/pull/6))

## [0.2.1] - 2026-05-24

### Fixed

- Prevent repeated `Intl.Segmenter` constructor fallback retries on unsupported runtimes ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- `/blackhole-memory` accumulated token counts now factor in pending `coversUpToId` as virtual coverage markers in `noAutoCompact` mode ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Pipeline notifications (observer/reflector/dropper) show accurate accumulated values accounting for pending coverage ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- `stageThinkingLevel()` resolves per-model thinking config instead of using the primary stage model's setting for all fallback attempts ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Move `@earendil-works/*` packages to `peerDependencies` (provided by pi host at runtime), `typebox` to `devDependencies` (import type only) ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Dead code removal: deleted `src/om/compaction-hook.ts` and `src/core/report.ts` ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Module-level state leak: compaction stats moved to `Runtime` instance for session isolation ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Unified config loading: removed dual `loadSettings` path, `ensureConfig` called at handler start ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Stale context in deferred compaction: replaced `setTimeout(..., 0)` with `queueMicrotask` and session ID validation ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Silent JSON parse failures in `load-messages.ts` — now logged ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Silent `scaffoldConfig` errors — now logged ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- `visibleProjection` falls through to `fullProjection` when no compaction has run ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- `renderMessage` calls in `report.ts` and test types missing required `Message` properties ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- CI publish workflow uses `npm` instead of `pnpm` (not available in runner) ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- Added `typescript` devDependency for CI `tsc` check ([#5](https://github.com/k0valik/pi-blackhole/pull/5))

### Changed

- Improved model fallback: `resolveModel` iterates fallback chain (stage → fallbacks → base → session), records per-model cooldown on retryable errors ([#5](https://github.com/k0valik/pi-blackhole/pull/5))

### Added

- Bi-directional recall coupling: `#N` transcript expansion shows related OM observations/reflections; OM hex-id recall shows `#N` entry index annotations ([#5](https://github.com/k0valik/pi-blackhole/pull/5))
- `id` field on `RenderedEntry` for cross-referencing with session entries ([#5](https://github.com/k0valik/pi-blackhole/pull/5))

## [0.2.0] - 2026-05-24

### Added

- Initial release: unified compaction (pi-vcc) + observational memory (pi-observational-memory)
- `/blackhole` command for manual compaction with OM content injection
- `/blackhole-memory` command for pipeline status display
- `/blackhole-recall` command for unified recall (transcript + OM)
- Three-stage consolidation pipeline: observer → reflector → dropper with fallback retry
- Per-session pending file isolation
- Model cooldown persistence across restarts
- CI/CD publish workflow for npm
