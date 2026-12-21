# Append-mode compaction and durable decisions — observations and follow-up design

**Date:** 2026-12-21  
**Branch:** `feat/checkpointed-compaction`  
**Status:** append-mode redesign implemented 2026-12-21; durable decisions/rejected-approach lifecycle remains design only  
**Related design notes:** [`plan-checkpointed-compaction-rework.md`](plan-checkpointed-compaction-rework.md), [`observations-live-review-checkpointed-compaction.md`](observations-live-review-checkpointed-compaction.md), [`docs/APPEND_COMPACTION.md`](../docs/APPEND_COMPACTION.md), [`docs/architecture.md`](../docs/architecture.md), [`docs/observational-memory.md`](../docs/observational-memory.md)

## Why this note exists

The development session `2026-12-19T22-23-00-370Z_01a29066-b711-7641-a014-2d843c91119a.jsonl` contains 10 built-in Pi compaction summaries. Treating those as a hypothetical append-mode chain makes the append-mode problem concrete:

- Append mode was kept to preserve a stable provider-cache prefix by retaining immutable earlier compaction segments and appending a new one each cycle.
- If each appended segment contains a cumulative summary, old state, old files, and old details, the chain grows unbounded and leaves stale information in the prompt. Ten summaries are already too much for a 256k session to use well.
- The existing checkpoint append path on this branch repeats the same pattern: each segment currently embeds the full `[Session State]`, `[Checkpoint History]`, and deterministic appendix from `renderCheckpointCompactionSummary()`.

This note records the measurements, the semantic diagnosis, and small implementation directions for (1) append-mode semantics and (2) durable decisions. The extracted compactions are temporary learning artifacts under `/tmp/pi-blackhole-session-compactions-current/`; they are not committed.

## Measurements from the 10 built-in compactions

Extraction command:

```bash
node scripts/extract-compactions.mjs \
  /home/k0valik/.pi/agent/sessions/--home-k0valik-projects-pi-blackhole--/2026-12-19T22-23-00-370Z_01a29066-b711-7641-a014-2d843c91119a.jsonl \
  /tmp/pi-blackhole-session-compactions-current
```

| #   | Summary chars | Done | Constraints | Decisions | Unique file paths |
| --- | ------------- | ---- | ----------- | --------- | ----------------- |
| 1   | 18,862        | 12   | 9           | 9         | 31                |
| 2   | 25,562        | 26   | 9           | 15        | 47                |
| 3   | 29,699        | 30   | 11          | 19        | 52                |
| 4   | 22,441        | 31   | 18          | 17        | 66                |
| 5   | 31,985        | 43   | 23          | 28        | 77                |
| 6   | 33,060        | 49   | 20          | 31        | 80                |
| 7   | 36,383        | 44   | 22          | 33        | 80                |
| 8   | 25,516        | 21   | 22          | 27        | 89                |
| 9   | 32,742        | 27   | 24          | 31        | 100               |
| 10  | 28,701        | 22   | 23          | 35        | 115               |

**Totals and composition**

- **284,951 chars (~71.2k tokens)** across the 10 summaries.
- Breakdown:
  - Main updated summary: **183,708 chars (~45.9k tokens)**
  - Split-turn suffix (`Original Request / Progress So Far / Context Needed to Continue`): **51,953 chars (~13.0k tokens)**
  - `<read-files>` / `<modified-files>` tags: **49,240 chars (~12.3k tokens)**
- **All 10 compactions were split-turn compactions.** The split-turn suffix was **12–41%** of each summary.
- File tags grew monotonically: read paths 6 → 24, modified paths 25 → 91, unique paths **31 → 115**. By compaction 10 the file tags alone were ~7.8k chars, and they repeat in every later summary because Pi carries prior file operations forward.
- Repetition was high:
  - Exact long-line overlap with the previous compaction reached **61.6%**.
  - Five-gram overlap reached **56.6%**.
  - 124 non-file lines recurred in at least 4 compactions; 24 decision lines recurred in at least 3.
- The earlier section growth is visible in the counts: `Done` reached 49 items, `Key Decisions` reached 35 items, and `Constraints` reached 24 items before later compactions shortened some sections.

**Semantic drift**

- The built-in update prompt says to preserve all previous information, include previously done items AND newly completed items, preserve all previous decisions, and add new goals if the task expanded. Accumulation is therefore a prompt property, not only a model defect.
- `Goal` grew from a concise project mission into a backlog plus temporary session work (e.g., changing the threshold, committing/pushing, switching review workspaces). Latest subtasks got mixed into the overall objective.
- `Constraints & Preferences` mixed durable user rules with transient operational facts and task setup. Most constraints were rephrased rather than repeated exactly, so exact-string deduplication would not catch them.
- Split-turn suffixes repeat `Original Request / Progress So Far / Context Needed to Continue` sections alongside the main refreshed summary. They are costly and can carry stale sub-task requests forward.

**Our live append fixtures already show the same failure mode at two compactions**

- `tests/fixtures/live-review-checkpointed-compaction/`: compaction summaries are 10.7k and 17.9k chars; **61 of 122** long lines repeat between segments.
- `tests/fixtures/live-review-checkpointed-compaction-empty-to-512k/`: 8.6k and 20.8k chars; **39 of 93** long lines repeat.
- Both immutable segments contain `[Session State]`, `[Checkpoint History]`, `[Deterministic State]`, and `[Files]`. Each segment is a cumulative rendered checkpoint summary rather than an increment.

**Interpretation of the append chain**

- If all 10 built-in summaries were provider-visible append segments, the model would see ~71k tokens of summaries before the raw tail. That is ~15% of a 512k window, and much larger relative to a 256k window.
- Current append rebase policy would eventually reduce this chain by folding to a new rebase segment (at 472k: chain threshold ~59k tokens, minimum useful saving ~24k; rebasing to the latest ~7k-token summary saves ~64k). That bounds the worst case, but it does not make cumulative segments a good design: until rebase, the model sees contradictory/repeated old snapshots and pays for them.

## Direction 1 — change append-mode semantics

**Core rule:** immutable append segments should carry per-compaction increments/provenance, while the cumulative canonical state and deterministic runtime information are rendered **once, at the bottom** of the compacted block, immediately before the retained raw tail — analogous to how an individual compaction presents its summary before the kept tail.

### Target provider projection

```text
[old immutable append segments / deterministic coverage stubs]   (bounded, oldest-first)
[recent immutable delta segments]                               (newest 2–3, full)
[active canonical overlay — rendered once]                      (latest state + appendix)
[trailing recall/OM note]                                       (if any)
[retained raw tail]
```

- **Immutable segments** preserve the cache-friendly prefix: earlier bytes are not rewritten as new compactions happen. Each new compaction appends one new delta segment before the bottom overlay.
- **The bottom overlay** is replaced at each compaction (or generated from the latest active checkpoint state) and appears once. It owns:
  - latest canonical `[Session State]` (objective, current state, next actions, blockers, constraints, durable decisions/rejected approaches),
  - deterministic runtime appendix (`[Deterministic State]`, `[Files]`, `[Commits]`),
  - one current recall/OM note.
- **File lists never live in immutable segments.** The deterministic file index is recomputed from the active branch, bounded (currently 20 paths with pinned/anchor/dirty ranking), and rendered once at the bottom. Older files stay discoverable through git/recall rather than accumulating in summaries.

### What belongs in a delta segment

Each immutable segment should hold only what changed in that covered slice:

- coverage marker (`[Blackhole Append Segment N]` plus coverage range and `firstKeptEntryId`),
- new decisions/rejected approaches/important events/verification/open questions relevant to that slice,
- concise handoff-relevant facts that cannot be rediscovered from code/git/recall,
- optionally a short note for new/unseen files if needed, but not the cumulative ranked file list.

It should **not** contain the latest canonical state, full `[Checkpoint History]`, deterministic appendix, global file lists, or copied prior summary prose. For non-checkpoint fallback, `compileSegment()` is already closer to this model than `renderCheckpointCompactionSummary()`.

### Bounding old segments for 256k and longer sessions

Recent delta segments are useful; a chain of 10+ full segments is not. Use deterministic collapse:

1. Keep the newest **N** delta segments full (candidate: 2–3, tuned against 256k/512k windows and chain token budget).
2. When a segment/chain budget or count is exceeded, collapse the oldest full segments into deterministic **coverage stubs**, never LLM re-summaries. Example shape:
   `[Compaction #1 stub: covered #1-#134 (36 entries); checkpoint records <12-hex ids>; recall #1-...]`
   These retain useful provenance — “compaction 1 covered entries 1–134” and record IDs — at a fraction of the cost.
3. If stubs still exceed budget, aggregate older stubs into one bounded `[Earlier compactions — collapsed]` line with oldest/newest coverage ranges and recallable record IDs.
4. Keep all persisted checkpoint records, branch entries, source anchors, and recall access intact; only the provider projection is collapsed.
5. Keep rebase as an explicit/manual/pressure/overflow path, not the primary mechanism needed to stop cumulative duplication.

Open choices to settle while implementing:

- Whether `[Checkpoint History]` is rendered in the bottom overlay or represented by the recent delta segments plus stubs. Do not render the same deltas twice in both places. A clean split is: **delta segments own recent cycle history; bottom overlay owns canonical state + durable decisions + deterministic appendix**.
- Whether the bottom overlay is stored in the latest compaction's mutable `trailingSummary`/new details field or derived in the `context` hook from the latest checkpoint state. Storing/deriving it at compaction time avoids accidentally including checkpoint coverage that belongs only in the retained raw tail; deriving it in `context` can reflect later state changes but needs a clear coverage horizon.
- How existing v2 details evolve (additive fields vs v3 details), while preserving historical recall parsing and fallback to a complete fallback summary when v2 data is missing or malformed.
- Exact chain budget/count policy and interaction with 256k vs 512k thresholds.

### Cache-prefix property to preserve

The point of append mode is cache preservation, not keeping stale state in the prompt forever:

- Old segments remain byte-identical until a deterministic collapse is required.
- A new compaction appends a new delta segment and updates only the bottom overlay and tail.
- The cached prefix covers the immutable old segments; the mutable bottom overlay and retained tail are recomputed.
- Collapsing old segments or a manual rebase rewrites the earlier projection and is therefore an occasional budget-driven event, not the routine per-cycle behavior.

### Quick validation ideas

- Add a 10-cycle synthetic chain test using delta segments and assert:
  - canonical state and deterministic appendix appear once,
  - file lists never accumulate across segments,
  - older segments collapse to bounded coverage stubs,
  - total projected compaction tokens stay under a threshold-relative cap at 256k and 512k,
  - provider projection preserves old segment bytes until collapse.
- Re-run the extracted 10-summary scenario through the new semantics as a benchmark: with the cumulative text replaced by deltas/stubs, the chain should represent the same provenance and durable state at a small fraction of ~71k tokens.

## Direction 2 — durable decisions

**Answer to “simply just prompt the observer to move blocks?”** Prompting is necessary but not sufficient. We already see forgetful observers and rephrasing drift in the live runs and built-in summaries. Durable decisions should have canonical storage, deterministic carry-forward/supersession, and render ordering, not just a one-time instruction to move text.

### Smallest useful version (mirror the constraint lifecycle)

1. Add canonical fields to `CheckpointState`, e.g.:
   ```ts
   decisions: string[];          // standing decisions with concise rationale
   rejectedApproaches: string[]; // standing rejected approaches with reason
   supersededDecisions?: string[];
   supersededRejectedApproaches?: string[];
   ```
   Keep the existing per-cycle `delta.decisions` / `delta.rejectedApproaches` for what is new in that slice.
2. Observer prompt/schema says:
   - promote durable decisions into `state.decisions` / `state.rejectedApproaches`;
   - preserve still-valid standing items using exact prior wording when possible;
   - put only **new** decisions from this chunk in the delta;
   - when reversing/replacing a prior decision, copy its exact prior text into `state.supersededDecisions` (same for rejected approaches) and put the replacement in the delta/canonical state;
   - transient task commands, progress actions, and implementation details are not standing decisions.
3. Harness `applyStatePatch()` deterministically merges like constraints/completed:
   - carry forward prior canonical decisions/rejected approaches;
   - remove exact superseded items;
   - dedupe exact repeats;
   - apply deterministic caps (candidate starting points: canonical decisions ~16, rejected approaches ~12; delta caps remain 12/8) while keeping full checkpoint records recallable.
4. `self_compact` uses the same state patch fields and supersession rules; agent handoffs cannot accidentally diverge from observer lifecycle.
5. Rendering:
   - show canonical standing decisions/rejected approaches in the bottom `[Session State]` before `Completed`;
   - do not let collapsed checkpoint history hide them — they remain visible because they are canonical state;
   - per-cycle deltas still show new decisions in history before they collapse.
6. Compatibility:
   - old persisted records missing these fields normalize to empty lists, remain valid for recall;
   - observer can promote a still-relevant older decision from prior deltas into canonical state on a later cycle; no bulk migration is required.

### More robust version if rephrasing remains a problem

Strings plus exact supersession have the same weakness as constraints: the observer may rephrase a retained item and create a duplicate, or fail to quote a superseded item exactly. If live evaluation shows that:

- store canonical items as `{ id, text, rationale?, status }` (or `{ id, text, kind }`);
- include stable IDs in the observer's previous-state background and require the observer to keep existing IDs or emit `retireIds`/`supersedeIds` plus new items;
- use deterministic ID preservation and exact string fallback for older records;
- keep `recall` able to resolve the original record IDs.

The string-based version is cheaper for the small `stepfun` observer and can be measured first; IDs are a follow-up if dedupe/supersession mismatch appears in real runs.

### Tests to add when implementing

- a forgetful observer omits a prior decision → canonical carry-forward keeps it;
- repeated identical decision/rejected approach across cycles → no duplicate;
- explicit reversal via `supersededDecisions` removes old from canonical state while the prior checkpoint record stays recallable;
- cap eviction → evicted item still recoverable by checkpoint record id;
- render order shows standing decisions/rejected approaches in `[Session State]`, independent of collapsed history;
- `self_compact` patch can add/replace/retire decisions and rejected approaches;
- old checkpoint records without canonical fields normalize cleanly and historical delta rendering is unchanged.

## Implementation update (2026-12-21)

Direction 1 is implemented on the branch:

- `PiVccAppendCompactionDetails` is unversioned and stores one immutable delta-only `PiVccSegment` (`checkpointThroughSequence`, `checkpointRecordIds`, coverage marker), one mutable `overlaySummary`, and the mutable `trailingSummary` recall/OM suffix.
- `renderAppendCompactionParts()` renders only checkpoint deltas newer than the prior segments' `checkpointThroughSequence` horizon, plus any `[Fallback Summary]`; it renders the canonical state + deterministic appendix + whole-branch replace-mode file index once in `overlaySummary`, never in immutable segments.
- `projectAppendOnlyContext()` projects collapsed provenance stubs → retained full delta segments → one bottom overlay → one trailing suffix → raw tail. `planAppendSegmentProjection()` keeps the newest 2–3 full segments (`APPEND_FULL_SEGMENT_LIMIT = 3`, keep 2, batch 2) under a 16k/12k segment token budget, collapsing older segments in fixed batches to a bounded deterministic stub (1.5k token cap; sets over 10 collapsed entries aggregate older lines).
- Manual `/blackhole` rebase starts a fresh chain with one delta segment (`sequence: 1`) and fresh overlay; automatic compaction appends; malformed append details fail closed to the complete replacement fallback summary; `context` hook replays retained-tail/tool-output projections on top.
- Coverage stubs preserve global `#a..#b` ranges when known, entry-id coverage, source message counts, `firstKeptEntryId`, checkpoint horizons, and checkpoint record ids. Stored records and historical recall access remain intact.
- `tests/append-delta-semantics.test.ts` covers delta-only segments, overlay/tail ordering, batch collapse, token-budget collapse, stub aggregation, bounded markers, and checkpoint-horizon filtering. `tests/append-long-chain-fixture.test.ts` validates the generated 8-compaction fixture (20 observer checkpoints plus one main-agent `self_compact` checkpoint per cycle, rebase at compaction 4, collapse starting at compaction 7, no fallback summary by default). The fixture is generated with actual runtime modules by `node scripts/generate-append-chain-fixture.mjs` into `tests/fixtures/append-long-chain/`; seed prose/messages come from the committed live-review fixtures and can be extended with `--seed-session <path>`. Optional `--with-uncovered-fallback` and `--stress-large` flags exercise those edge cases.

Direction 2 (durable decisions/rejected approaches in canonical state with lifecycle) remains open.

## Open questions / next experiments

1. ~~Settle the exact append split~~ — resolved: delta segments + one bottom canonical state/appendix overlay, no duplicate delta history or file list.
2. ~~Choose chain budgets/collapse thresholds~~ — initial implementation uses newest 2–3 full segments and 16k/12k segment token budget; tune against natural-use telemetry and the long-chain fixture.
3. ~~Decide whether the bottom overlay is frozen in latest compaction details or projected from latest checkpoint~~ — stored in each compaction's `overlaySummary`, with projection using only the newest compaction's copy.
4. Measure whether string-based canonical decisions/supersession is enough for the observer model, or whether stable IDs are needed.
5. Extend the generated long-chain fixture / analyzer with the extracted 10-compaction corpus and compare repeated-line ratio, recall recovery, and provider-chain size over more cycles.
