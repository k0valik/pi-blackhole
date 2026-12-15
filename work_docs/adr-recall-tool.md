# ADR: Recall tool surface and memory reference rendering

**Status:** Accepted — semantics frozen after interview round 4; no open design questions.

**Date:** 2026-11-30

**Baseline:** `dev` at `72f1d64`

**Companions:** [Recall usage findings](recall-usage-findings.md), [Recall surface design proposals](recall-design-proposals.md)

**Related:** [Recall tool](../docs/recall.md), [Observational memory](../docs/observational-memory.md), [Append compaction](../docs/APPEND_COMPACTION.md), [Architecture](../docs/architecture.md)

This ADR is the authoritative decision record for the recall-surface work. The two companion documents remain research notes / earlier proposals; where they conflict with this ADR, this ADR wins.

Legend:

- **Accepted** — decided in the interview.
- **Superseded** — an earlier decision replaced during the interview.

---

## 1. Context

The measured usage baseline (1,228 sessions, 503 recall calls):

- 84% of calls are free-text search. Zero sessions start with a typed `#N`; 72 start with text. `#N` and hex ids are second-step drills.
- Once a model starts, it digs: median 3 calls, mean 6, max 38; 372/503 calls are follow-ups within 10 assistant turns.
- 8,474 unique memory ids were rendered in compaction summaries; 7 were ever queried (0.08%). 120/125 sessions with rendered ids never queried one.
- Models already write `#N <terms>`: 28 calls in one session. The tool ran BM25 over the literal string instead of opening `#N`, then paginated over global results and left the referenced entry.
- 60% of observations map to one source; 40% span multiple, mostly ≤20. Reflections span much wider.
- The tool surface leaks: `mode: "transcript"`, `mode: "all"`, quoted scopes, `expand` as a parallel channel.

The intended mental model is a **browser for compacted history**:

1. search finds a scent;
2. a reference opens the exact turn, memory, or source set;
3. scoped search lets the model query around a reference instead of re-reading a span;
4. the model can keep digging without translating between id languages.

### Constraints

- **Clean cut.** No backward-compatibility layer, no deprecated aliases, no dual code paths, no opt-in flag.
- **Keep the engine close to upstream.** The ledger, hash ids, dedup, tombstones, coverage, reflector/dropper contracts, and stored `om.folded` projection stay as they are unless required. Change rendering and the tool surface.
- **Old sessions must still work.** Old summaries contain 12-hex ids; the 12-hex id remains the ledger's native key. That is not a compatibility layer.
- **Compaction entries are immutable.** They are a prompt-cache prefix. A new compaction must never rewrite an earlier compaction entry or its summary.
- **Agent view is lineage-only.** Branches that the agent never saw must not leak through recall.
- **No double maintenance.** `/blackhole-recall` and the agent `recall` tool share the same implementation, grammar, and response budget.

Operational note: this ADR was produced across a branch navigation (the document was written on a parallel branch while the interview continued on another). The on-disk artifact is shared; the session lineage is not. Recall enforces the same rule: off-lineage history is not transcript-visible, even when its artifacts remain on disk.

---

## 2. Identity model

### 2.1 Sticky session aliases

**Accepted.**

- Rendered records use a session alias `m1`, `m2`, … instead of the 12-hex id.
- One namespace for observations and reflections; no `r…`/`o…` split.
- `m321` means **the 321st record ever assigned an alias on the active lineage**, not “generation 3, record 21”.
- Aliases are **sticky**: first assignment wins; never renumbered, never reused.
- Aliases are **not stored as a new ledger field**. They are derived deterministically by scanning `om.folded` details of compaction entries on the active lineage in order, then assigning aliases in render order (reflections first, then observations).
- Only records present in a compaction's rendered `om.folded` projection receive an alias. A record omitted from the current summary keeps its old alias if it was rendered earlier.
- Legacy compactions without `om.folded` details contribute no aliases; those records remain reachable only by their native 12-hex id.
- No generation prefix (`c3:m12`) and no generation-qualified alias syntax. Bare `mN` only.

Consequences:

- A summary may show non-contiguous aliases (`m5`, `m12`, `m13`). That is acceptable: `mN` is an id, not a position.
- A new compaction can render aliases without rewriting old compaction entries.
- Deriving the map requires reading prior compaction details, not changing the ledger schema.

### 2.2 Alias resolution

**Accepted.**

- `recall m12` resolves the record from the current branch ledger.
- If the record is not in the current summary but still exists in the ledger, it resolves and is marked `[not in current summary]`.
- Dropped records resolve and are marked `[dropped]`.
- Superseded/retired records resolve and are marked `[retired]`.
- A record outside the active lineage does not resolve (lineage-only rule).
- A record with no alias (legacy compaction without `om.folded`, or never rendered) can only be addressed by its 12-hex id.

### 2.3 Native hex key

**Accepted.**

- New compaction summaries render aliases only; they do not render 12-hex ids.
- The tool still accepts a 12-hex id in `refs`.
- A bare 12-hex id passed as `query` still routes to memory recall. This routing is deliberately undocumented in the tool description; it exists so old model behavior and old summaries keep working.
- The tool description mentions 12-hex ids only in the `refs` contract, as the native record key.
- When an old summary's hex id is resolved, the record renders as `[mN]` if the record has an alias, otherwise `[<hex>]`.

---

## 3. Summary rendering

### 3.1 Line grammar

**Accepted.**

ASCII only:

```
[m12 @ #134]                 one source entry
[m12 @ #134-147]             a coalesced run of consecutive source entries
[m12]                        unanchored record, no #N-mappable source
```

- `@` separates the record alias from its source anchors.
- A single source is rendered as `#134`, never `#134-134`.
- Ranges use `#start-end`; the parser may also accept `#start-#end`.
- Multiple disjoint source runs are comma-separated with no spaces: `#30,#420-458,#531,#629`.

**Accepted.** The `@` list is the **exact union of cited, lineage-visible source entries**, coalesced only where indices are consecutive. It is not a min/max bounding span. Opening `#30,#420-458` returns exactly those entries, not the `#30-420` gap.

The former “range cap 30” is **superseded**: there is no bounding range to cap. There is also no cap on the number of coalesced runs in a rendered line; the remaining limits are pagination (10 entries/page for refs-only) and the 48k response budget. A single coalesced run longer than 100 entries gets a non-capping teaching note in the tool response (see §4.4); the summary line itself stays clean.

### 3.2 Source computation

**Accepted.**

- Mapping is `sourceEntryIds` → session-global `#N` (message entries in file order), intersected with the active lineage.
- Off-lineage sources are excluded silently; they are never rendered and never opened.
- `coversUpToId` is a batch watermark and is never rendered.
- Sources that have no `#N` (`branch_summary`, `custom_message`) are excluded.
- Deduplicate source indices; sort ascending; coalesce consecutive runs.
- If no lineage-visible source remains, render `[mN]` (alias only).
- Branch summaries (`#bN`) are deferred.

### 3.3 Reflection anchoring

**Accepted.**

- A reflection is anchored to its **newest supporting observation**, not to its transitive support set.
- “Newest” means the supporting observation with the latest lineage-visible source `#N` (transcript order), not wall-clock timestamp. A slow observer must not change the anchor.
- Render that observation's full lineage-visible source list (coalesced per §3.1).
- Walk supporting observations newest → oldest; use the first one with at least one lineage-visible source.
- Dropped supporting observations still count as anchor candidates.
- A supporting observation absent from the current summary but present in the ledger still counts.
- If no supporting observation has a lineage-visible source, render alias only.

### 3.4 Old summaries

**Accepted.**

- Old summaries keep their 12-hex lines; they are immutable and never rewritten.
- New summaries render aliases and source anchors.
- The footer/tool surface changes, but old hex remains resolvable until old sessions age out.
- No migration pass rewrites historical summaries.

---

## 4. Tool surface

### 4.1 Parameters

**Accepted.**

```ts
recall({
  query?: string,                // free-text / regex search
  refs?: string | string[],      // "#134", "#134-147", "#134:text",
                                 // "#134:path:full", "m12", 12-hex,
                                 // comma-separated strings
  source?: "all" | "file",       // default: "all"
  page?: number,                 // 1-based
})
```

Removed: `expand`, `mode`, `scope`, `context`, `touched`.

`refs` accepts a single string as well as an array. A comma-separated string is split into multiple refs. There is no `scope` parameter at all — not even `scope: "lineage"`; the active lineage is the only mode and is implicit.

### 4.2 Search semantics

**Accepted.**

- `query` is search text. It does not parse refs except for the forgiving leading-token rule (§5).
- Search is always over the **active lineage**. There is no `scope` parameter or token, not even `scope: "lineage"`; lineage is implicit.
- `source: "all"` searches transcript text and tool-call arguments.
- `source: "file"` has two behaviors:
  - **no query** → return the touched-file aggregate (the old `mode:touched` view) plus a teaching line such as: “Search again with an additional query term to search write/edit content for these files.” The aggregate returns all touched files that fit the 48k budget; if it is capped, the footer names the omitted count and `page` continues at the first omitted file. There is no fixed 10-file page for the aggregate. If refs are present, render the compact scope header and restrict the aggregate to files touched by entries in the ref scope.
  - **with query** → search only file write/edit content (the old `mode:file` behavior), scoped to refs when present, with the global fallback in §4.3.
- `/blackhole-recall` uses the same implementation, grammar, and 48k budget. There is no command-only grammar, no legacy-token translation, and no `scope` token in any surface; old `scope:`, `mode:`, and `touched:` tokens are literal search text. The human operator loses the command's `scope:all` escape hatch; whole-transcript search is left to other tooling.

### 4.3 `refs` + `query`: scoped-first search

**Accepted.** The model of the original `#195 <terms>` intent:

1. The referenced set is the search scope. For `m13`, the scope is its lineage-visible `sourceEntryIds`; for `#123-147`, the entries in that set; for multiple refs, the union; for a drill-down, the targeted entry.
2. Search the query **within the scope first**. BM25 is computed over the scoped corpus, not by filtering global hits.
3. If the scoped search has **one or more hits**, return only the scoped hits. Do not append global hits. A footer teaches: “N matches within refs; drop refs to search globally.”
4. If the scoped search has **zero hits**, state that clearly and automatically fall back to a global active-lineage search. This is automatic; the agent does not have to issue a second call. Page 1 of the fallback is global page 1; page N of the same call is global fallback page N.
5. Refs+query does not expand the referenced entries, so there is no duplicate block to exclude. All scoped hits render.
6. Page 1 renders a compact scope header only — `Scope: #30, #420-458, #531, #629 (44 entries)` — and does **not** expand the referenced entries. The query is the point; expanding all refs would flood the context and duplicate hits. Search gets the full response budget; the former refs-half-budget rule is superseded.

### 4.4 Pagination

**Accepted.**

- Query-only search: 5 hits/page (unchanged).
- Refs-only: 10 items/page. Explicit ranges such as `#1-1000` are allowed but paged; there is no 30-entry cap. A single coalesced run longer than 100 entries gets a non-capping teaching note in the tool response: “Large source range: N entries; use refs+query to search within it, or page 10 at a time.” The note is not rendered in the compaction summary line.
- Refs-only ordering: memory/drill-down blocks first in request order, then entry refs sorted ascending; overlapping refs are deduped; `#N:text` wins over plain `#N`; a memory/drill-down block and each entry count as one item toward the 10-item page.
- Refs + query: 5 search hits/page. The compact scope header appears only on page 1; later pages say the scope was shown on page 1.
- Scoped pagination stays inside the scoped hit set. A page beyond the scoped page count returns a teaching error (“page N exceeds M scoped pages; drop refs to search globally”), not an automatic global fallback.
- When total scoped hits are zero, the global fallback is paginated as a normal global search; page N of the same call is global fallback page N.
- `source: "file"` with no query: the touched aggregate is budget-limited rather than fixed-page; if capped, the footer names the omitted count and the next `page` continues at the first omitted file, or reports the row cannot fit instead of advertising an unreachable page.

### 4.5 Response budget

**Accepted.**

- `recallResponseMaxChars`, default **48,000 characters**, config key respected.
- Applies to the agent tool and the `/blackhole-recall` TUI output.
- No coupling to Pi's read-tool 50KB/2000-line limit, and no additional line cap.
- Refs + query: the compact scope header is cheap; search gets the full response budget. The former refs-half-budget rule is superseded.
- Refs-only: refs use the full budget; pagination (10 items/page) is the primary navigation mechanism for long ranges.
- `source: "file"` with no query: the touched aggregate uses the full budget; when capped, the footer names the omitted count and `page` continues at the first omitted file, or reports the next row cannot fit under the budget.
- Alias + source-anchor text counts against the OM pool budgets (`observationsPoolMaxTokens`, `reflectionsPoolMaxTokens`), not against `recallResponseMaxChars`. See §7.

### 4.6 Empty call

**Accepted.** A `recall()` with no refs and no query returns the most recent 25 active-lineage entries, preserving the current orientation behavior.

### 4.7 `/blackhole-recall` parity

`/blackhole-recall` is not a separate surface. It accepts the same leading-ref grammar and `source:`/`page:` modifiers as the agent tool and returns the same 48k-budgeted text the agent would receive. Old `scope:`, `mode:`, and `touched:` tokens are literal search text; there is no command-only translation or `scope:all` escape hatch.

---

## 5. Parser grammar

### 5.1 Leading-ref split

**Accepted.**

- Only **leading** refs are split out of `query`. A ref-like token later in the string is ordinary search text.
- Example: `github issue #123 resolution` is a text search, not an open of `#123`.
- Consume **all consecutive leading refs**, with whitespace, commas, and/or semicolons as separators.
- A leading token that does not match the ref grammar is the start of the query.
- A leading ref-like token that is well-formed but does not resolve returns a **teaching error**, not a literal search.
- Comma and semicolon terminate a bare/range/alias/hex ref; period and colon do not. A colon is part of the drill-down grammar. `#123,foo` and `#123-130,foo` split without requiring whitespace; `#123foo` remains text.
- Drill-down paths consume commas until whitespace; `#123:src/a,b.ts foo` is one drill-down ref plus query `foo`. To add a query after a drill-down, separate it with whitespace.
- A comma-separated `refs` string is split on commas before resolution; each resulting token must be a valid ref.

Accepted shapes:

- `#123` — entry
- `#123-147` — range
- `#123:text` / `#123:path` / `#123:path:full` / `#123:path:offset:limit` — drill-down
- `m12` — memory alias
- `a1b2c3d4e5f6` — native 12-hex memory id

Examples:

| Input                          | Interpretation                                                         |
| ------------------------------ | ---------------------------------------------------------------------- |
| `#123`                         | open entry #123                                                        |
| `#123 foo`                     | ref #123 + query `foo`; scoped-first, global fallback                  |
| `#123, foo`                    | ref #123 + query `foo`; scoped search in #123, global fallback if zero |
| `#123,foo`                     | same as above (no-space comma splits)                                  |
| `#123,#456 foo`                | refs #123 and #456 + query `foo`; union scope                          |
| `#123-147 foo`                 | range ref + query `foo`                                                |
| `#123-130,foo`                 | range ref + query `foo`                                                |
| `#123:text foo`                | drill-down ref + query `foo`                                           |
| `#123:src/a,b.ts foo`          | drill-down ref (comma in path) + query `foo`                           |
| `github issue #123 resolution` | plain text search                                                      |
| `#123foo`                      | plain text search                                                      |
| `#999` (unresolved)            | teaching error, not text search                                        |

Punctuation is intentionally limited to comma and semicolon for leading-ref separation; period and colon remain part of ordinary text or drill-down paths.

### 5.2 `refs` array validation

**Accepted.**

- Process valid refs and report invalid ones in the output.
- If all refs are invalid, return a teaching error and do not search.
- If a leading ref list contains valid and invalid refs, the valid refs form the scope and the invalid ones are reported.
- If no leading ref resolves at all, return the teaching error and do not search.
- Invalid refs should include the expected forms and, where relevant, “not on the active lineage”.

### 5.3 Forgiving but explicit

The parser is forgiving about the leading-ref form because the observed models already write `#N <terms>`. It is not forgiving about malformed ref-like prefixes: `#-1`, a 13-hex id, or an unresolved bare `#N` produce an explicit error rather than silently becoming a text search.

---

## 6. Compatibility, non-goals, deferred work

### Compatibility

- Old summaries keep hex; the tool keeps resolving hex.
- New summaries render aliases and source anchors only.
- Old compaction entries are never rewritten.
- No migration of stored ledger records or `om.folded` details.
- No schema change is required for sticky aliases; they are derived.

### Non-goals

- Replacing the ledger's native 12-hex primary key with a positional reference.
- Changing dedup, tombstones, coverage, reflector/dropper contracts, or the stored projection.
- A feature flag or dual old/new tool surface.
- A full transcript browser in the TUI.
- Keeping `expand`, `mode`, `scope`, `context`, or `touched` as aliases on any surface.
- A `scope` parameter or token in any surface, including `scope: "lineage"` and `scope:all`.
- Rendering native hex ids in new summaries.

### Deferred

- `#bN` / branch-summary references. Branch summaries should normally already be in the agent's view as compaction entries; no new address is added in this cut.
- Footer/tool-description copy (to be written after semantics freeze).
- Post-implementation measurement rerun and script counters.

---

## 7. Consequences for implementation

- `renderSummary` needs, in addition to the selected projection:
  - the session-global entry-id → `#N` map,
  - the active-lineage entry-id set,
  - the derived sticky alias map.
- Sticky alias derivation scans `om.folded` in active-lineage compaction order, then assigns in render order. No writes to old entries.
- Source rendering becomes a coalescing function over visible `sourceEntryIds`; no min/max bounding logic.
- The recall tool gains a real ref resolver and a scoped-search path; the current `query`-driven `#N`/hex dispatch is replaced.
- Scoped search builds its BM25 corpus from the scoped entries; global fallback builds the global corpus. Do not filter global hits to fake a scoped result.
- `source: "file"` merges the current `file` and `touched` search paths behind query presence; no-query uses the budget-limited aggregate, with-query uses file-content search.
- `/blackhole-recall` and the tool share the same ref resolver, parser, search core, renderer, and response budget; the command is not a separate search path.
- There is no `scope` parameter or token anywhere. `scope:all` and `scope:lineage` disappear; the active lineage is implicit. Internal test helpers may still accept an unscoped set, but no user-facing surface exposes it.
- Alias + source-anchor text counts against `observationsPoolMaxTokens` / `reflectionsPoolMaxTokens`; the selection renderer must include the full line. `selectPriorObservations` currently hardcodes `observationToSummaryLine` and must take the same renderer parameter as the reflection pool. Do not add an alias-only fallback for oversized source lists; the normal pool selection decides whether the record fits.
- For new records, pool selection reserves a conservative alias-width overhead; real sticky aliases are assigned only to records that survive selection and therefore appear in `om.folded`. This avoids burning alias numbers on records that are never stored.
- Tests must cover: sticky alias stability across 3+ compactions, append chains, fork/branch changes, legacy details without `om.folded`, dropped/superseded/absent marks, exact-source coalescing, no source cap, >100-entry teaching note, reflection anchoring, parser punctuation and partial refs, scoped-first/global-fallback, scoped page overflow, refs-only ordering, `source:file` aggregate, scope absence, tool/command parity, pool-budget accounting, and response-budget trimming.

### Risks

- A long exact source list can produce a long summary line and can crowd out other records because alias + anchors count against the pool budget. No alias-only fallback is added; the normal pool selection may omit the record.
- Sticky alias derivation depends on old `om.folded` details being present on the active lineage. Legacy compactions without them fall back to hex.
- Scoped-first can hide useful global matches when the scope has even one hit. The footer must teach “drop refs to search globally.”
- The human command loses `scope:all`; whole-transcript search moves to other tools. There is no command-only escape hatch.
- Aliases are branch-relative. A record that exists only on another branch does not resolve, by design.
- Compact scope headers mean a refs+query call does not expand the referenced entries. The agent must call refs-only if it wants their bodies. The tool description/footer must make this explicit.

---

## 8. Semantics frozen

No open design questions remain. The decisions above are accepted; the companion research notes remain historical.

Deferred to implementation:

- exact footer and tool-description copy;
- test matrix and implementation slices;
- post-implementation measurement rerun and script counters.

---

## 9. Decision log

| Date       | Decision                                                                                                          | Status                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 2026-11-26 | Research baseline: search is the entry point; `#N`/hex are second-step drills; `#N <terms>` intent is real.       | Accepted                                |
| 2026-11-26 | Clean cut; keep ledger engine; change rendering and tool surface; no compat layer or opt-in flag.                 | Accepted                                |
| 2026-11-30 | Render alias only in new summaries; keep native hex resolvable for old sessions.                                  | Accepted                                |
| 2026-11-30 | Sticky session aliases `m1…mN`; one namespace; first assignment wins; no generation prefix.                       | Accepted                                |
| 2026-11-30 | Derive aliases from immutable `om.folded` details; never rewrite old compaction entries.                          | Accepted                                |
| 2026-11-30 | Resolve old aliases from the ledger; mark `[not in current summary]`, `[dropped]`, `[retired]`.                   | Accepted                                |
| 2026-11-30 | ASCII grammar `[mN @ #a]` / `[mN @ #a-b]` / `[mN]`; source anchors are lineage-visible exact sources.             | Accepted                                |
| 2026-11-30 | Reflection anchors to the newest supporting observation by latest visible `#N`; walk newest→oldest.               | Accepted                                |
| 2026-11-30 | Range cap 30.                                                                                                     | Superseded by “show the ranges, no cap” |
| 2026-11-30 | Forgiving parser only for leading refs; `github issue #123 resolution` stays text.                                | Accepted                                |
| 2026-11-30 | Consume all leading refs; `#123, foo` scoped search in #123 + global fallback.                                    | Accepted                                |
| 2026-11-30 | `refs` + `query` is scoped-first; global fallback only when the scope has zero hits.                              | Accepted                                |
| 2026-11-30 | Tool params: `query`, `refs`, `source: all/file`, `page`; drop `expand`, `mode`, `scope`, `context`, `touched`.   | Accepted                                |
| 2026-11-30 | `source:"file"` no query → touched aggregate + teaching line; with query → file-content search.                   | Accepted                                |
| 2026-11-30 | Agent tool is lineage-only; `scope:all` removed.                                                                  | Accepted                                |
| 2026-11-30 | `/blackhole-recall` shares the same implementation, grammar, and 48k budget.                                      | Accepted                                |
| 2026-11-30 | 48k `recallResponseMaxChars` default; config key respected; no Pi read-cap coupling.                              | Accepted                                |
| 2026-11-30 | Branch summaries / `#bN` deferred.                                                                                | Accepted                                |
| 2026-11-30 | Pagination: 5 search hits/page; 10 ref entries/page; explicit large ranges allowed but paged.                     | Accepted                                |
| 2026-11-30 | Exact source union accepted: source anchors are exact coalesced cited entries, not bounding spans.                | Accepted                                |
| 2026-11-30 | Render `#420-458`; no cap on source runs or total entries; the 30-span cap is superseded.                         | Accepted                                |
| 2026-11-30 | Comma-separated `refs` strings split; `refs` accepts a string or array.                                           | Accepted                                |
| 2026-11-30 | A single coalesced run >100 entries gets a non-capping teaching note in the tool response only.                   | Accepted                                |
| 2026-11-30 | Refs+query renders a compact scope header, not expanded refs; search gets the full budget.                        | Accepted                                |
| 2026-11-30 | Global fallback only when total scoped hits are zero; page beyond scoped pages is a teaching error.               | Accepted                                |
| 2026-11-30 | `source:"file"` no query returns the budget-limited touched aggregate; refs show scope header + scoped aggregate. | Accepted                                |
| 2026-11-30 | Parser: comma/semicolon terminate leading refs; drill-down paths consume commas; no-space comma splits.           | Accepted                                |
| 2026-11-30 | Partial invalid refs: process valid, report invalid; all invalid -> teaching error.                               | Accepted                                |
| 2026-11-30 | Refs-only ordering: memory/drill-down first, entries ascending, dedupe, 10 items/page.                            | Accepted                                |
| 2026-11-30 | Empty call returns recent 25 active-lineage entries.                                                              | Accepted                                |
| 2026-11-30 | Alias + source anchors count against OM pool budgets; no alias-only fallback.                                     | Accepted                                |
| 2026-11-30 | Scope removed entirely from the tool surface; lineage is implicit; no `scope:lineage` or `scope:all`.             | Accepted                                |
| 2026-11-30 | `/blackhole-recall` uses the tool grammar and 48k budget; no command-only grammar, translation, or `scope:all`.   | Accepted                                |
