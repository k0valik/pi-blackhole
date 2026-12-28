# Append Compaction

> **Implemented append semantics (2026-12-21):** Immutable append segments are delta-only increments. The current canonical state, deterministic appendix, whole-branch file index, git state, and timestamp are rendered once in a mutable bottom overlay. Older delta segments collapse deterministically to bounded provenance stubs; see [`work_docs/observations-append-compaction-and-durable-decisions.md`](../work_docs/observations-append-compaction-and-durable-decisions.md) for the measurements behind this design.

`compactionSummaryMode` controls how Blackhole exposes VCC summaries after compaction.

```json
{
  "compactionSummaryMode": "append"
}
```

Values:

- `default` keeps the rewrite behavior. Each compaction exposes one complete replacement summary.
- `append` (default) stores one immutable delta-only segment per automatic or mid-run Blackhole compaction. The `context` hook projects the active chain as: collapsed provenance stubs (when needed) → retained full delta segments (oldest to newest) → one mutable bottom overlay → the mutable recall/OM trailing suffix → the retained raw tail.

## Provider projection

```text
[Earlier Compactions — Collapsed]     optional deterministic provenance stub
[Blackhole Append Segment N-2]        immutable delta-only segment
[Blackhole Append Segment N-1]        immutable delta-only segment
[Blackhole Append Segment N]          immutable delta-only segment (newest)
[bottom overlay]                      mutable: canonical state + deterministic appendix
[trailing suffix]                     mutable: recall note + observational memory
[retained raw tail]
```

### Immutable delta segments

Each segment contains only the slice delta for its coverage range:

- `[Blackhole Append Segment N]` marker with coverage entry ids, optional global `#a..#b` range, `firstKept`, `sourceMessages`, and `checkpointThrough` sequence;
- only checkpoint deltas newer than the prior segments' `checkpointThrough` horizon (or, when no checkpoint deltas exist for the slice, a short deterministic note naming the horizon and latest checkpoint record id);
- when uncovered source entries remain alongside checkpoints, the bounded `[Fallback Summary]` for those entries belongs in the new delta segment.

Segments never contain `[Session State]`, the deterministic runtime appendix, global file lists, `[Checkpoint History]`, prior summary prose, or the mutable recall/OM suffix. For the no-checkpoint fallback path, `compileSegment()` provides the delta and the stripped compiled summary is used as the overlay.

### Mutable bottom overlay and trailing suffix

The latest compaction's details store `overlaySummary` and `trailingSummary`; projection uses only the newest compaction's copies:

- `overlaySummary` is rendered once from the latest canonical `[Session State]`, the compaction indicator, and `[Deterministic State]` (cwd/timestamp/git snapshot, the full bounded `[Files — ...]` ranking, and commits). File ranking is always whole-branch replace mode here; paths are never frozen into immutable segments.
- `trailingSummary` is the current recall note plus observational-memory projection. OM aliases are derived from prior `om.folded` details as before, so superseded reflections retire from the current trailing projection without rewriting immutable segments.

The bottom overlay and trailing suffix are rewritten at each compaction while immutable segments remain byte-identical.

### Collapsing old segments

Immutable segments are retained full while they fit the projection limits. Under pressure, the oldest full segments are replaced in deterministic batches by a `[Earlier Compactions — Collapsed]` stub:

- by default the newest 2–3 delta segments remain full (`APPEND_FULL_SEGMENT_LIMIT = 3`, `APPEND_COLLAPSED_KEEP_SEGMENTS = 2`, `APPEND_COLLAPSE_BATCH_SEGMENTS = 2`);
- a token budget (`APPEND_SEGMENT_TOKEN_BUDGET = 16,000`, target `APPEND_SEGMENT_TARGET_TOKENS = 12,000`) can collapse additional old segments in the same batch size while keeping at least two newest full segments;
- count collapse happens at fixed batch boundaries, so the projected prefix stays byte-stable between collapse events;
- each stub line preserves segment sequence, coverage range (global `#a..#b` when known, otherwise entry ids), source message count, `firstKept`, checkpoint horizon, and checkpoint record ids;
- sets larger than ten collapsed segments aggregate the older lines into one bounded line and cap the stub to `APPEND_STUB_MAX_TOKENS = 1,500` tokens with a recall marker.

All full checkpoint records, source entries, coverage ranges, and recall access remain intact. Collapsing or rebasing only changes the provider projection.

### Rebase and fallback

In append mode, explicit `/blackhole` is a manual rebase. It starts a new chain with one delta-only segment (`sequence: 1`) for the latest slice and a fresh bottom overlay; earlier chain segments disappear from the active segment list but remain on disk and on the branch, and a bounded collapsed provenance of their checkpoint records (record ids, coverage, and decision/rejected-approach highlights) is carried into the new chain-start segment so durable history stays recallable from provider context. Ordinary automatic compaction appends a new segment; pressure/overflow rebase policy still applies when useful reduction is available.

Each compaction also stores one complete fallback summary. If the prior complete summary is unavailable, append details are missing or invalid, the chain is on another branch, or the active fallback message cannot be matched exactly once, Blackhole keeps the normal one-summary fallback path. It does not silently repair a malformed append chain. Append details are not version-numbered; malformed or incomplete details fail closed.

Environment override:

```text
PI_BLACKHOLE_COMPACTION_SUMMARY_MODE=default|append
```

Append-only mode can preserve a longer exact provider-input prefix. It does not guarantee a provider cache hit or reduce logical context size. At an existing compaction, ordinary rebase requires pressure and useful saving: append-chain size above `floor(W / 8)` or estimated full context above `floor(W / 2)`, and saving at least `max(1, min(24000, floor(24000 * W / 272000)))`. At 272k, those values are 34k, 136k and 24k. A 40k chain with only 4k reclaimable stays append under ordinary conditions.

Candidates use identical bounded current memory and kept tail. Rendered chain sizes include coverage markers, delta segments, bottom overlay, and Pi summary wrappers. Full-context estimates reconstruct a compatible trusted usage baseline, retain its fixed residual overhead, and replace visible content with each candidate. Missing evidence leaves totals unknown, never mislabeled chain-only totals. With no supplied finite positive model window, only the 34k/24k chain policy applies.

Explicit `/blackhole` forces rebase; `/compact` does not. Overflow recovery and known capacity pressure (`appendTotal > W - reserveTokens`) choose the smaller valid candidate without the ordinary minimum saving. Diagnostics report insufficient recovery when estimated output still exceeds capacity. Estimates do not prove a future request will fit; Pi's overflow retry/error control remains active.

Observation output defaults to 20,000 rendered-line tokens; reflection output (`reflectionsPoolMaxTokens`) defaults to 8,000. Whole records only, including alias, exact source-anchor text and newline separators. Headings, recall note and footer add separate trailing cost. Compact-all retains eligible bounded memory. Omitted source records remain recallable; worker reflection prompts stay unchanged. Cadence, summary model calls and persisted checkpoint records are unchanged; append compaction entries use the unversioned details shape above.

Reflection timestamps and optional supersede notes live only in the current trailing OM message; immutable append segments remain byte-identical. An annotation is stored only on the new reflection and, when `reflectionSupersedes` is on, retires the replaced reflection from the current trailing projection only.

A reproducible long-chain fixture exercising the actual runtime modules across 8 compactions — 20 observer checkpoints (alternating 3/2 per cycle) plus one main-agent `self_compact` checkpoint per cycle, collapse events, and a manual rebase at compaction 4 — is generated by `node scripts/generate-append-chain-fixture.mjs` into `tests/fixtures/append-long-chain/` and checked by `tests/append-long-chain-fixture.test.ts`. Pass `--with-uncovered-fallback` or `--stress-large` to include the optional fallback/stress edge cases.
