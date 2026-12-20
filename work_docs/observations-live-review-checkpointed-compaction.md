# Live headless review observations — checkpointed compaction

**Date:** 2026-12-20  
**Branch:** `feat/checkpointed-compaction`  
**Purpose:** Live-test the experimental checkpoint observer, `self_compact`, compaction rendering, continuation, and extraction scripts with a real provider, while getting an independent read-only review of the branch from `stepfun/step-5`.

**Follow-up design:** [`observations-append-compaction-and-durable-decisions.md`](observations-append-compaction-and-durable-decisions.md) records the later 10-compaction analysis of append-mode duplication and canonical durable decisions.

## Setup

- Temp workspace clone: `/tmp/pi-blackhole-review/workspace` (project-local config, no global config changes).
- Session artifacts: `/tmp/pi-blackhole-review/`; preserved fixture copy committed at `tests/fixtures/live-review-checkpointed-compaction/`.
- Model: `stepfun/step-5`, main review at `thinking: xhigh`.
- Observer: `stepfun/step-5`, `thinking: low` in the experiment config (main was `xhigh`; this distinction matters when interpreting observer latency/quality).
- Tool allowlist: `read,grep,find,ls,self_compact,recall` — no bash/edit/write.
- Project config (`config.json` in fixture): `compaction: "auto"`, `compactionEngine: "blackhole"`, `compactAfterTokens: 256000`, `compactAfterRatio: 0.9`, `compactReserveTokens: 1`, `model.contextWindow: 512000`, `observerModel` stepfun/step-5 (low, 512k), `sessionFallback: false`, `idleCompaction: false`, `midRunCompaction: "off"`.
- `scripts/review-driver.mjs` drives a Pi RPC session and saves raw events, timeline, transcript, and compaction outputs. It clears the inherited `PI_BLACKHOLE_ROOT_SESSIONS` env marker so a Pi session launched from inside another Pi session is treated as an independent main session, not a subagent. Without that, `subagentMemory: "off"` silently disables memory and no observer runs.
- `scripts/seed-review-session.mjs` creates a synthetic v3 session from real repository excerpts for large-context testing; `scripts/extract-om-entries.mjs` and `scripts/extract-compactions.mjs` extract the resulting checkpoints and compactions.

## Run results

### Cycle 1 — fresh seeded session (`review-002`)

- Seed: 18 preload batches → 36 alternating user/assistant messages, ~220,867 estimated tokens, in a fresh session (not resumed).
- Observer notice reached the RPC extension UI at `+0.7s`; the observer call itself completed in ~8.5s (`low` thinking) and appended checkpoint `seq=1` at `+9.2s`, covering all 36 preloaded entries.
- Checkpoint `seq=2` appended at `+15.8s`, covering 7 new entries, because the initial context already exceeded both the 30% and 55% fraction slots.
- Main review ran ~92s and made 47 tool calls despite preloaded context; context reached 317k tokens before the assistant called `self_compact` alone at `+81.4s`.
- `self_compact` appended agent checkpoint `seq=3` and ran compaction #1 at `+81.7s`: `tokensBefore=317,017`, `estimatedTokensAfter=22,378`, summary 10,685 chars, `firstKeptEntryId=470dd318`.
- Run settled at `+92.4s`: 3 checkpoints, 1 compaction, 0 errors.
- Review response: `tests/fixtures/live-review-checkpointed-compaction/review-response.md` (also `transcript-review.md` in the fixture).

### Same-session continuation check

- Resumed the same `review-002` session for a no-tool check after compaction; 4s response reconstructed the branch/task, top-3 blockers with file references, constraints, and next actions from the compacted state.
- This is the strongest live evidence that the handoff/checkpoint state is actually useful rather than merely functional.

### Cycle 2 — same session, config unchanged, large continuation excerpts

- Resumed the same session after compaction with ~192k estimated tokens of additional excerpts in the continuation prompt.
- `self_compact` appended agent checkpoint `seq=4` (cycle 1) and ran compaction #2: summary 17,942 chars, starts with `Compaction: #2 in session (1 prior)`.
- `tokensBefore=225,925`, `estimatedTokensAfter=202,566`: only ~23k tokens freed because the huge final user message (~192k tokens) was retained as the recent tail (host kept 1/21 user turns). The summary itself was fine; a giant pasted prompt is not cheaply compacted by keepRecentTokens logic.
- In this cycle the context was below the checkpoint fraction at `agent_start`; the observer only became due at first `turn_end`, concurrently with the pending `self_compact`. Inline compaction ran immediately, the process settled, and the in-flight observer was cancelled before writing a cycle-1 checkpoint. No observer checkpoint exists for cycle 1 in the fixture.
- Extraction scripts over the final session: 4 `om.checkpoint.recorded` entries (observer seq 1/2 cycle 0, agent seq 3 cycle 0, agent seq 4 cycle 1), 2 compactions.

## Live observations and usefulness assessment

### Working / useful

- The checkpoint handoff survives real compaction: continuation recovered concrete blockers, file references, constraints, and next actions without reading files.
- The observer produces structured state/delta records that are actionable; source-entry coverage and sequence/cycle fields are inspectable.
- Compaction ordinal rendering works (`Compaction: #1/#2 in session (...)`) and both extraction scripts make cross-compaction comparison easy.
- The read-only review itself was substantive: 3 blockers, 3 medium concerns, test gaps, concrete file/line references, and a not-ready verdict. The second iteration rechecked the blockers against new excerpts and correctly noted that legacy OM tests do not prove checkpoint-path behavior.

### Live reviewer findings (full text in fixture)

- **Blocking 1 — partial coverage can claim unseen entries:** `buildCoverageRange` (`src/om/checkpoint/store.ts:157-170`) falls back to `delivered[0]` when `complete=false` has no cited head prefix; coverage can include entries the observer never received. Should fail closed.
- **Blocking 2 — checkpoint writers and compaction are not serialized:** observer snapshot/append (`src/om/checkpoint/observer.ts:302,412-423`) can interleave with self-compaction (`src/om/compaction-trigger.ts:283-300`), regressing canonical state or duplicating sequence/cycle values. The live cycle-2 observer/self_compact race matches this.
- **Blocking 3 — canonical carry is unbounded and cannot supersede constraints:** `applyStatePatch` unions constraints/completed forever (`src/om/checkpoint/types.ts:234-265`); history budget is per-render (`render.ts`), while append-mode context replays segments. Live cycle 2 already showed duplicated/stale preload and review constraints accumulating into an 18k-char summary after only two compactions.
- **Medium:** single oversized source entry bypasses observer chunk budget; `idleCompactionAfterMs` can overflow Node timer delay; observer hardcodes `maxTurns: 4` and ignores `agentMaxTurns`.
- **Gaps:** multi-cycle tests use a fake observer that ignores `priorStateText` and don't run append projection; missing regressions for no-head partial citations, writer races, constraint reversal, oversized entries, timer overflow, long append chains.

### Problems / things that reduce realism

1. **Agent-facing preparation notice did not reach the model mid-run.** The trigger used `pi.sendMessage(..., { deliverAs: "nextTurn" })`, which queues for the next user prompt per Pi docs; the RPC run only showed the UI notification. The model called `self_compact` because the review prompt instructed it, not because it saw the notice. Boundary notes use the same delivery mode. The notice text itself and delivery mechanism need tuning.
2. **Hard threshold did not fire between tool turns in default mode.** With `midRunCompaction: "off"`, `turn_end` skipped threshold compaction; context climbed to 317k (threshold 256k) before the agent's self-compact call at the end. A long autonomous run without `self_compact` can overshoot substantially before settle.
3. **Observer/self_compact concurrency race observed live** in cycle 2 (observer launched at `turn_end`, compaction ran immediately, observer cancelled on shutdown). Useful design response: when `self_compact` is already accepted/emitted while a prior observer call is in flight, let the paid observer finish up to a configurable grace timeout (default ~30s) and append its checkpoint before the agent compaction if it completes in time; after timeout cancel/abort it and prevent overlapping new observer runs. Documented as a future plan in the rework plan.
4. **Canonical state grows and duplicates constraints.** Preload/harness constraints, then review constraints, were all retained without supersession. Two cycles produced a 17.9k-char summary; at 4–5+ cycles with real user corrections this will become noisy or contradictory. Need explicit constraint replacement/supersession, deduplication, and session-wide caps.
5. **Huge final user content remains as tail.** Compaction #2 freed little context because the giant latest user message stayed in the recent tail; for pasted logs/documents, checkpointed summaries alone cannot shrink the live context unless tail retention/omission rules account for oversized user messages.
6. **Observer saw synthetic preload meta as durable state.** `seq=1` recorded “wait for final review instruction” and preload instructions as canonical constraints because the seed batches were before the review prompt. This is partly an artifact of the fixture, but it demonstrates why constraint supersession and prompt instructions to drop obsolete/superseded instructions matter.
7. **Review model still read aggressively.** Despite preloaded excerpts and “keep focused”, xhigh made 47 tool calls and grew context by ~100k tokens before compaction; useful review, but prompt/steering needs to bound exploration if cost/latency matter.
8. **Observer quality comparison is pending.** Observer used `thinking: low`; main review used `xhigh`. We should rerun/tune observer prompt and thinking separately after the structural issues are fixed.

## Current observer serialization and budget notes

Checked current code while planning the next iteration:

- **Readable plaintext is already partly done.** `src/om/serialize.ts` `serializeConversation` / `serializeBranchEntries` renders role-labeled text: `[User @ time]: ...`, `[Assistant @ time]: ...` (including tool calls as `[name(jsonArgs)]` and thinking), and `[Tool result for name @ time]: ...` with decision-projection additions; `serializeSourceAddressedBranchEntries` wraps each rendered block with `[Source entry id: <id>]`. It is not raw JSON conversation shape.
- **Large tool results are not cut out.** Tool results render full `textOnly(msg.content)`; `truncateRecordContent` is not used on the checkpoint observer path. `trimSerializedPrefix`/`capSourceEntriesToTokens` fit chunks by total serialized token budget, and preserve at least one entry (oversized single entries can exceed the budget). A dedicated observer digest/truncation layer (head/tail + pointer/omitted char count per tool result, collapse noisy repeated reads, configurable per-tool cap) is still needed.
- **Summary size is only partially budgeted.** Renderer history has a fixed `DEFAULT_HISTORY_BUDGET_TOKENS = 6_000`; canonical state/deltas/deterministic appendix are not bounded by a session-summary budget, and observer output allowance is derived from the observer model window rather than the session's effective compaction threshold. Current live summaries were 10.7k and 17.9k chars (~2.7k and ~4.5k tokens), but no proportional session-size cap prevents growth. Proposal to evaluate: configurable/derived summary target proportional to effective compaction threshold (so 256k/512k limits can tolerate larger handoffs, while ~128k models get a much smaller cap), applied to observer output allowance, canonical/delta rendering, and total rendered summary; keep hard safety below provider context/reserve.

## Next iteration plan / experiments

1. **Empty-seed baseline at 256k:** begin from a normal small session (not preloaded), use 256k compaction, and run the observer only once near roughly halfway through the threshold; validate natural trigger timing, notice delivery, summary usefulness, and self-compact/hard-threshold behavior. This may require making checkpoint fractions configurable or deriving the schedule from threshold (current hardcoded `[0.30, 0.55]`).
2. **Continue the 256k session into 512k config:** change threshold to 512k on the same session and add observer runs/checkpoints (target ~2–3 observer runs around ~400k), then compare checkpoint usefulness/carry vs a single midpoint checkpoint. Observe history collapse and summary growth across cycles.
3. **Tune observer prompt:** reduce meta/noise, enforce concise canonical state, handle superseded/stale constraints, require useful ordered next actions/blockers/decisions/rejected approaches, and decide how to handle large tool results in serialized input.
4. **Tune agent-facing notice/steering prompt and delivery:** make the preparation notice actually reach the agent mid-run (not `nextTurn` queued for next user prompt), refine wording/timing, and check boundary-note behavior.
5. **Implement observer digest/truncation + threshold-relative summary budget** after comparing baseline output, then evaluate quality/latency/token usage against the preserved fixture.
6. **Address live-confirmed structural issues before relying on multi-cycle quality:** writer serialization/observer grace timeout on self_compact, fail-closed partial coverage, and constraint supersession/session capacity caps.

## Iteration 5 update (2026-12-20)

The structural items above are now implemented in the working tree and covered by unit tests (full verification pending after docs edits):

- **Coverage fail-closed:** incomplete chunks without a cited contiguous head prefix produce no coverage.
- **Writer serialization + observer grace:** active observer runs are tracked; compaction paths wait up to `observerGraceTimeoutMs` (default 30s, 0 cancels immediately), cancel on timeout, reject competing checkpoint/compaction writes, and rebase observer commits against the live branch. A grace-completed observer covering all entries still preserves the queued agent handoff. Overlapping automatic observer launches are suppressed during compaction/pending `self_compact`.
- **Constraint lifecycle + caps:** `state.supersededConstraints` removes exact prior constraints (even if repeated incoming; unknown harmless). Canonical state caps: completed 20 newest, inProgress 8, blocked 8, nextActions 12, constraints 24 newest. Delta caps: decisions 12, rejectedApproaches 8, importantEvents 12 newest, filesChanged 24, openQuestions 8, verification 8 per list newest; enforced for observer and agent checkpoints (agent narrative included in importantEvents).
- **Observer digest + budgets:** `observerToolResultMaxChars` default 10000 (0 disables), results above threshold keep leading/trailing ~20% with omitted counts + recall pointers, repeated large results collapsed; oversized single entry fails with `oversized_source_entry`; observer honors `agentMaxTurns`. `checkpointSummaryMaxTokens` default 0 derives 12% of threshold clamped 1500..40000 (fallback 6000); caps canonical state (~45%), history (~20%, default 6000), total rendered summary/fallback, and observer output allowance. Collapsed history max 8 detailed skeletons + aggregate recall line; highlights 600 chars.
- **Config/schedule/medium fixes:** `checkpointFractions` default [0.35, 0.55] (env override, sorted/deduped); idle/grace timers bounded by Node max; `midRunCompaction: "off"` still runs the hard-threshold inline backstop.
- **Steering/timing:** notice, boundary notes, and continuation use `deliverAs: "steer"` while urgent stop/next-action prompt wording tells the agent to make its next action `self_compact` alone. Manual `/blackhole` waits for an active observer, runs a due observer, compacts immediately with checkpoints/VCC fallback, and sends `blackhole-compaction-continue` (or supplied follow-up prompt) only in `onComplete`; pre-compaction steering and manual self_compact bypass were removed.
- **Still pending live evaluation:** empty-seed 256k baseline, same-session 512k continuation with 2–3 observer runs around ~400k, prompt/thinking/cost tuning, giant latest-user-message tail, image serialization #228, and user-assisted host/rewind/subagent validation.

## Iteration 6 update — empty-seed 256k and same-session 512k live runs (2026-12-20)

- **Stage A (empty seed, 256k):** fresh `stepfun/step-5` review session (`thinking: xhigh`) with read-only tools, `checkpointFractions: [0.5]`, `midRunCompaction: "off"`. The reviewer made 81 tool calls and grew context naturally; observer checkpoint #1 fired at 40 covered entries (~128k threshold), then checkpoint #2 covered 54 entries when the hard threshold triggered inline compaction #1 at `tokensBefore=277,707` → `estimatedTokensAfter=29,112` (summary 8,606 chars, ~87s). The checkpoint/notice steers arrived at ~33.5s but the model ignored them and kept reading until the hard threshold. After compaction it returned a handoff (not a full review) and incorrectly claimed `self_compact` was unavailable although it was in the session tool list.
- **Stage B (same session, 512k):** resumed the stage-A session after switching the active model to `opencode-go/step-5` (1M real window; observer remained `stepfun/step-5` low at 512k) with `checkpointFractions: [0.65, 0.74, 0.82]`. Observer checkpoint #3 covered 89 entries around 333k; the 68% notice arrived at ~356k and this time the reviewer called `self_compact` alone on the next turn. Agent checkpoint #4 covered 8 entries, then compaction #2 ran at `tokensBefore=355,970` → `estimatedTokensAfter=20,906` (summary 20,755 chars, `Compaction: #2 in session (1 prior)`); the run continued inline and produced a full 6,842-char review in ~173s with 0 errors.
- **New reviewer findings preserved in fixture:** uncovered-tail fallback appended after the summary cap can be prefix-truncated away entirely (`before-compact.ts` + `fitTextToTokens`); uncapped checkpoint scalar/narrative text can wedge future observer input budgets; collapsed checkpoint history/truncated state points to `recall`, but `recall` only loads message entries and cannot access `om.checkpoint.recorded` custom records. Medium/test gaps cover manual observer-spacing bypass, `self_compact` racing a completed observer, same-session branch scoping, `complete=true` coverage semantics, silent constraint cap eviction, and move-then-recreate file attribution.
- **Triage resolved in review-hardening pass:** reserved fallback budget (30%) before checkpoint render; window-scaled observer background (no fixed 8k cap; latest canonical baseline + all prior checkpoint deltas as separated background-only context with repeat/resummarize prohibition, background block omitted on first checkpoint with single-snapshot system prompt, 25% new-slice reserve, newest deltas kept under pressure; stored checkpoint strings preserved verbatim after measuring live fixture narrative/event items up to ~2,910 chars); recall opens full checkpoint records by 12-hex record id (rendered state/history emit ids); required explicit `complete`; manual `/blackhole` observer spacing parity; `self_compact` accepts covered-tip handoff when a prior checkpoint exists and pending intents carry branch entry-id snapshots; chronological move redirects; docs clarify oldest-first cap eviction; hard-backstop test fixed to use `midRunCompaction: "off"`.
- **Fixture:** `tests/fixtures/live-review-checkpointed-compaction-empty-to-512k/` (combined session, both configs/prompts, stage-A handoff, final review response, transcripts, 2 compactions, 4 checkpoints, README). Regression test: `tests/live-review-fixture-empty-to-512k.test.ts`.
- **Observer digest correction:** `observerToolResultMaxChars` now defaults to `10000` chars as a threshold (not a hard output cap); results above it keep leading/trailing ~20% edges plus omitted char/token marker and recall pointer. Repeated large results still collapse.

## Future plan: image blocks in observer/worker serialization

Tracked in [#228](https://github.com/k0valik/pi-blackhole/issues/228) (applies to the checkpoint path and legacy Observer/Reflector/Dropper paths on `dev`/`main`).

- Current checkpoint path behavior: `src/om/serialize.ts` `serializeConversation` uses `textOnly()` for user messages and tool results, so image blocks are dropped (bytes and path/mime info disappear); `textAndPlaceholders()` renders assistant/recall/custom-message images as `[non-text content omitted]`; `src/core/normalize.ts` renders user images as `[image: <mimeType>]`. Base64 bytes are therefore not replayed through those paths today, but the image context is lossy and the policy is implicit.
- Desired: worker/observer/reflector/dropper serialization must never include base64 image bytes; replace images with a compact reference, preferring the source path when known (`[image: /path/file.png (image/png)]`), falling back to `[image: image/png]`. Pi's `read` image result currently has a text note plus an image block, while the path lives in the assistant tool-call arguments, so associate `read` result images with that path (or have Pi expose it in details). Keep main-agent conversation images unchanged.

## Saved reviewer output

Yes — the actual review output is preserved in the fixture:

- `tests/fixtures/live-review-checkpointed-compaction/review-response.md` — clean extracted first-cycle review (3 blockers, medium concerns, test gaps, verdict).
- `tests/fixtures/live-review-checkpointed-compaction/transcript-review.md` — full review transcript including tool calls.
- `transcript-continue.md` / `transcript-cycle2.md` — same-session continuation and second-cycle responses.
- `session.jsonl` — full live Pi v3 session with both compactions and all 4 checkpoints (no credentials).
- `compaction-1.md`, `compaction-2.md`, `om-entries.md`, `om-entries.json` — extraction-script outputs.
