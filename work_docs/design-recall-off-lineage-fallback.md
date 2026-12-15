# Design: Off-lineage recall fallback

**Status:** Proposed — deferred future work; not implemented. Soak active-lineage-only recall first.

**Date:** 2026-12-14

**Baseline:** `feat/recall-surface` at `619cbdf`

**Related:** [Recall tool](../docs/recall.md), [Recall ADR](adr-recall-tool.md), [Recall usage findings](recall-usage-findings.md)

This document records a deliberately deferred design. The current shipped behavior on `feat/recall-surface` is **active-lineage-only search**: `recall` loads only entries on the current branch path and rejects off-lineage refs. Keep that behavior while it is soaked. If user evidence later shows branch erosion is a real problem, implement the fallback below rather than reverting to a general `scope:"all"` mode.

---

## 1. Problem

A Pi session file is an append-only tree. The current `getBranch()` path is the active lineage. Navigating back to an earlier node and continuing creates a side branch; returning to the original tip makes that side branch off-lineage. The side branch remains in the session JSONL, but active-lineage-only recall can never see it.

Advantages of active-lineage-only:

- A rewind/fork usually means the abandoned branch contains rejected plans, stale conclusions, or a different user intent.
- Compaction summaries, OM observations/reflections, coverage markers, and sticky `mN` aliases are branch-scoped. Active-lineage recall keeps raw-history results consistent with the active memory ledger.
- The active timeline is causally coherent; mixing in another branch can pollute the agent's context.

Disadvantages:

- **Silent, permanent loss:** repeated branch-and-return work erodes what recall can find. A fact that exists only in an abandoned branch is unreachable unless it happened to survive in a summary.
- **Global index inconsistency:** session-global `#N` indices already count message entries across the whole JSONL, including off-lineage entries. Filtering them out creates gaps and `off-lineage` ref errors for numbers that appeared in earlier output.
- **For a long-running session (25+ compactions, millions of tokens, multiple projects), users reasonably expect "search the session JSONL", not "search whichever branch happens to be checked out".**

The goal of this design is to recover rare, genuinely useful off-lineage matches **without** letting side branches pollute normal active-lineage recall or compete with active-lineage results.

---

## 2. Non-goals

- Do **not** restore the removed `scope` parameter/token or any user-facing mode switch. The tool surface stays `query`, `refs`, `source`, `page`.
- Do **not** search other session files / `parentSession` forks. This design is only the current session file's tree.
- Do **not** make OM ledger records, compaction summaries, sticky `mN` aliases, or observation/reflection sources cross-lineage. Those stay active-branch scoped.
- Do **not** alter active-lineage search ranking, BM25 statistics, relative-score flooring, caps, or pagination when active results are plentiful.
- Do **not** change the no-arg recent list or the no-query `source:"file"` touched-file aggregate in the first implementation; they remain active-lineage orientation views.
- Do **not** inject off-lineage content automatically into context or compaction. This is recall-only, invoked explicitly.

---

## 3. Proposed behavior

### 3.1 Trigger: sparse active-lineage results only

Free-text search first runs the existing active-lineage search exactly as today (including current `source:"all" | "file"` behavior, current-context guard, coverage/kind/BM25 rerank, relative floor, and cap).

Only when the active-lineage search has **5 or fewer hits** does the service run a separate off-lineage search pass over entries in the current session file that are not on the active lineage.

Let `ACTIVE_HITS_FALLBACK_MAX = 5`:

| Active-lineage hits | Off-lineage pass | Response                                                          |
| ------------------- | ---------------- | ----------------------------------------------------------------- |
| `0`                 | Run              | Off-lineage matches only, always under the warning header         |
| `1–5`               | Run              | All active hits first, then warning header + off-lineage hits     |
| `6+`                | **Never run**    | Existing active-lineage response, byte-for-byte/ranking unchanged |

The threshold counts **matching active-lineage hits**, not the total number of entries in the active lineage. A 10,000-entry active lineage with a query that matches 2 entries is sparse and may fall back; a 20-entry lineage with 7 matching entries must not.

Count active-lineage matches **before** the current-context guard filters live entries. A live match is still active-lineage evidence and must not cause an off-lineage detour. If all active matches are live, currently the response is the existing "all matches already in the current window" teaching path; the off-lineage supplement, if any, must not replace or precede that explanation.

For `refs` + `query`:

1. Scoped search within the active-lineage refs stays authoritative and unchanged.
2. If scoped search has hits, return only those; do not search off-lineage.
3. Only after the existing zero-hit global active-lineage fallback produces `<= ACTIVE_HITS_FALLBACK_MAX` active hits may the off-lineage pass run, under the same active-first rules.

### 3.2 Hard precedence guardrail

**An off-lineage entry must never precede an active-lineage entry in ranking or output, under any circumstance.**

Implementation invariants:

1. **Separate corpus and statistics.** Active-lineage BM25 context (`n`, `avgDl`, `df`, IDF), relative floor, term coverage, reranking, and caps are computed only from active-lineage entries. Off-lineage documents must never enter that corpus or affect active scores/order.
2. **Separate ranking pass.** Off-lineage hits may use the same internal rerank rule among themselves (block coverage > block kind priority > BM25), but their scores are never compared with active-hit scores.
3. **Strict partition.** Output order is always: all active-lineage hits (in existing order) → warning header → off-lineage hits (in their own order). Never interleave, never let higher term coverage/kind/BM25 from a side branch outrank an active hit.
4. **Pagination preserves the partition.** The combined ordered result list is paginated with active hits consuming the earliest slots/pages. If active hits are `1–4`, remaining slots on page 1 may be filled from the off-lineage section only **after** the warning header. If active hits are `5`, page 1 stays active-only and page 2 begins with the warning header + off-lineage results. Every page that contains any off-lineage hit repeats the warning header (a footer on the preceding page should announce that fallback results follow on `page:N`).
5. **Search headers report both scopes separately.** Do not merge `scanned`/match counts into one misleading header. Active hits and off-lineage hits need distinct counts (e.g. `2 active-lineage matches; 3 off-lineage fallback matches in other branches`). Off-lineage hits must not inflate active pagination counts or hide active hits behind a later page.

### 3.3 Warning header and per-hit marking

Whenever any off-lineage hit is rendered, a persistent section header must appear immediately before the off-lineage results, e.g.:

```text
--- Off-lineage matches (not part of this conversation's lineage; may contain stale facts or misleading information) ---
```

Rules:

- Header text must explicitly say both: (a) the entries are outside the conversation's active lineage, and (b) they may be stale/misleading.
- Re-emit the header on every page that contains off-lineage hits; never assume the model saw page 1.
- Mark each off-lineage hit in its formatted line as `[off-lineage]` (e.g. `#123 [off-lineage] [assistant] ...`) in addition to the header. This keeps mixed pages unambiguous and preserves the provenance if a line is copied out of context.
- Do not mark active-lineage hits; they remain unchanged.

### 3.4 Opening off-lineage refs/drill-downs

If fallback search returns an off-lineage `#N`, the result must not be a dead end: opening that exact ref, range member, `#N:text`, or `#N:path` must resolve with the same `[off-lineage]` marker and warning header. Otherwise the model cannot drill into a fallback hit.

Guardrails:

- Explicit refs-only responses with active and off-lineage refs render active refs first, then the warning header + off-lineage blocks. Overriding an active entry never happens.
- Explicit off-lineage refs are allowed by explicit address only; they do not bypass the sparse-search threshold because no search/ranking is happening. Keep rejecting off-lineage refs that are not in the active lineage **only if** the follow-up dead-end issue is solved another way (e.g. have search emit branch-stable non-`#N` handles); the simpler design is to allow explicitly addressed off-lineage refs with warning.
- Ranges that span active and off-lineage entries include both, partitioned active-first with warning; range notes still report off-lineage coverage separately.
- Scoped refs containing only off-lineage entries (when explicitly addressed) follow the same warning rules; memory aliases/hex ids remain active-lineage-only and never resolve to another branch.

### 3.5 Boundaries

- **Current-context guard:** off-lineage entries are never in the active model projection, so they cannot be filtered as live. Active live-context matches still count as active-lineage hits for the `<= 5` gate and continue to produce the existing current-window teaching note.
- **OM:** memory refs, aliases, observations, reflections, drop tombstones, and source anchors stay on the active branch. Search hits from off-lineage entries must not enter OM citations or summaries; `recall` memory output stays active-only.
- **`source:"file"`:**
  - With a query, apply the same sparse active-result fallback and partition/warning rules to file-content hits.
  - Without a query, the touched-file aggregate remains active-lineage-only (orientation view; do not silently add other branches' files).
- **No-arg recent list:** remains active-lineage-only.
- **`/blackhole-recall`:** shares the same service, so it gets the same sparse fallback, header, and partition behavior automatically. No command-only bypass/token.
- **Index space:** `#N` indices stay session-global (`loadAllMessages` counting rule). Off-lineage entries keep their real global `#N`; do not renumber them into the active lineage. This is why follow-up refs/drill-downs must resolve off-lineage entries (see §3.4).

---

## 4. Implementation notes / pitfalls

Current files involved:

- `src/core/lineage.ts` — `getActiveLineageEntryIds()` builds the active entry-id set from `sessionManager.getBranch()`.
- `src/core/load-messages.ts` — `loadAllMessages(sessionFile, full, allowedEntryIds)` scans the JSONL and filters by lineage id set; `entry.index` remains the global message index. To search off-lineage, load all entries unfiltered and partition by `lineageEntryIds`, or refactor the loader to return both sets in one parse.
- **Cache key trap:** `loadAllMessages` caches by `allowedEntryIds` set. Calling the active-filtered load and then an all-entries load for the same file parses the JSONL twice. Prefer one load/parse when fallback is needed or a cache structure that retains both views; respect the 64 MiB per-entry / 128 MiB total cache limits and large-session behavior.
- `src/core/recall-service.ts` — owns `runRecall`, `resolveRefs`, `globalSearch`, `scopedSearch`, `refsOnly`, pagination, and headers. Compute active search first; gate fallback on active raw hit count; pass off-lineage hits through a separate formatter/partition.
- `src/core/search-entries.ts` — owns block extraction, per-block coverage/kind rerank, BM25, relative floor, and cap. Reuse it for the off-lineage pass as a separate call/corpus so off-lineage docs cannot affect active IDF/floor/scores.
- `src/core/context-window.ts` — live projection/current-window guard; off-lineage entries are never live, active live matches still count toward the gate before filtering.
- `src/core/format-recall.ts` — add `[off-lineage]` provenance marker support; keep active output unchanged.
- `src/core/recall-refs.ts` / `docs/recall.md` / tool description — update off-lineage ref teaching language and document the fallback warning/guardrails only after implementation is approved.
- `src/om/ledger/**` — do not modify for this feature; OM remains branch-scoped.

Performance guardrail: off-lineage search/ranking must be skipped entirely when active hits exceed 5. In normal dense searches there should be zero extra scanning/BM25/rerank cost beyond the existing active-lineage path. For huge multi-million-token sessions, measure fallback cost when active hits are sparse; avoid retaining a second full decoded session copy beyond the existing cache budget.

---

## 5. Test checklist for implementation

- Active hits `6+`: off-lineage results never computed/rendered; response and ranking identical to existing active-lineage-only behavior.
- Boundary `0` active hits: off-lineage-only response begins with warning header; every hit has `[off-lineage]`.
- Boundary `1–5` active hits: all active hits render first in unchanged order; warning header + off-lineage section follow; no interleaving.
- Off-lineage hit has higher block coverage, higher kind priority, and higher BM25 than active hit: active hit still renders first.
- Off-lineage corpus does not alter active BM25 IDF/avgDl/relative floor/cap/ordering.
- Pagination when active hits consume page 1 (especially exactly 5): page 2 starts with warning header; every off-lineage page repeats it; active counts and off-lineage counts are separate.
- Current-context guard: live active hits count toward the `<= 5` gate and keep the current-window teaching path; off-lineage hits never get filtered as live.
- `refs`/`refs + query`: scoped hits authoritative; zero-hit global fallback only invokes off-lineage when active global hits `<= 5`; mix active/off-lineage refs renders active first; off-lineage `#N`/`#N:text`/`#N:path` follow-up resolves with marker+header instead of dead-end error.
- `source:"file"` with query follows fallback rules; no-query file aggregate and no-arg recent list stay active-only.
- Memory aliases/12-hex refs stay active-lineage-only; off-lineage search hits never appear in OM source anchors.
- Warning header text appears on every response/page containing off-lineage entries and names stale/misleading risk.
- Large-session cache/performance test: dense active results do not parse/rank off-lineage; sparse fallback respects cache budget.
