# Recall System

The recall system provides searchable session history after compaction. Pi's default compaction discards old messages; blackhole preserves them through the `recall` tool and `/blackhole-recall` command.

Both surfaces share one implementation, `src/core/recall-service.ts`, one grammar, and one response budget. The command is not a separate search path.

## Tool surface

```typescript
recall({
  query?: string,                // free-text / regex search
  refs?: string | string[],      // "#134", "#134-147", "#134:text",
                                 // "#134:path:full", "m12", 12-hex
  source?: "all" | "file",       // default: "all"; case-insensitive
  page?: number,                 // positive integer (1-based)
})
```

Removed: `expand`, `mode`, `scope`, `context`, `touched`. There is no `scope` parameter or token; the active lineage is the only mode and is implicit.

- `query` is search text. It parses only **leading** refs; `github issue #123 resolution` remains a text search.
- `refs` accepts a single string or an array. A string is parsed as a tolerant list: valid refs are processed even when another token is invalid, and the invalid tokens are reported. A JSON-array string produced by a provider is normalized to the same array.
- `source:"all"` searches transcript text and tool-call arguments.
- `source:"file"` with no query returns the touched-file aggregate. With a query it searches write/edit content only. `FILE`, `File`, and `ALL` are accepted.
- `recall()` with no refs and no query returns the most recent 25 active-lineage entries; `page:N` pages further back. Recall's own tool results and recall-only assistant calls are omitted from this orientation list.

## Ref grammar

| Shape | Meaning |
|-------|---------|
| `#123` | Open an exact transcript entry |
| `#123-147` / `#123-#147` | Inclusive entry range |
| `#123:text` | Message-body drill-down (includes bash command/output) |
| `#123:text:full` / `#123:text:offset:limit` | Message-body window |
| `#123:path` / `#123:path:full` / `#123:path:offset:limit` | File-content drill-down |
| `m12` | Sticky memory alias from a compaction summary |
| `a1b2c3d4e5f6` | Native 12-hex observation/reflection id |

Only consecutive leading refs are split out. Separators are whitespace, commas, and semicolons:

| Input | Interpretation |
|-------|----------------|
| `#123 foo` | Ref `#123` + query `foo` |
| `#123, foo` / `#123,foo` | Ref `#123` + query `foo` |
| `#123,#456 foo` | Refs `#123`, `#456` + query `foo` |
| `#123-130,foo` | Range `#123-130` + query `foo` |
| `#123:text foo` | Drill-down + query `foo` |
| `#123:text,#456` | Drill-down `#123:text` + ref `#456` (a separator followed by another ref ends the path) |
| `#123:src/a,b.ts foo` | Drill-down whose path contains a comma + query `foo` |
| `#123foo` | Plain text search |
| `github issue #123 resolution` | Plain text search |
| `#999` (off-lineage) | Teaching error, not a literal search |

Malformed ref-like prefixes (`#-1`, a 13-hex id, `m0`) produce an explicit teaching error. Invalid refs mixed with valid ones are reported while the valid refs are processed, in both the string and array forms. If every ref is invalid, the tool returns an error and does not search. Trailing text such as `refs:"#1 please"` opens #1 and teaches that `please` belongs in `query`; a range copied from an old summary reports its coverage, e.g. `#850-#856: 4 of 7 entries on the active lineage; 3 entries skipped (off-lineage)`.

A refs-only page caps each entry body inline (about 10k chars for a single entry, about 25k shared across a multi-entry page) so a 10-item page cannot be truncated mid-page by the host display limit. The truncation marker points at `#N:text:full` / `#N:path:full`. If the response budget still drops entries, the continuation names the exact omitted refs instead of advancing `page`, which would skip them.

## Drill-downs

`#N:text` renders the entry's own message body. For a bash tool call it renders `$ command`; for a bash tool result it renders the command plus the output. `#N:text:full` and `#N:text:offset:limit` page the body without skipping lines.

`#N:path` renders write/edit content. A single content-bearing call is auto-selected and labeled `Entry #N has 1 file operation: <path>`; multiple calls are listed with `#N:<path>` drill links and a `<path>` placeholder. Paths match by substring/suffix, so a repo-relative path resolves against an absolute stored path.

Read and bash entries point at the entry that actually has the content:

- A read tool call lists `read(<path>) → #R:text`; the read result is the next entry.
- A read result resolves its path from the preceding tool call and points at `#R:text`.
- A bash tool call points at its result's `#R:text`; `#N:text` shows the command.
- A bash result's `#N:text` shows the command and output.
- A user/tool-result entry with text points at `#N:text`; an empty entry says `Entry #N is empty; nothing to drill`.

Drill-down headers include a size preflight (`N lines, M chars`), so `:full` is not an unknown-size request. `#N` and `#N:text` include non-redacted assistant thinking blocks; redacted thinking stays excluded.
## Current-context guard

Recall is for history the model cannot already see. The tool asks pi for the compaction-aware model projection (`buildSessionProjection()`): the newest compaction summary, the kept tail starting at `firstKeptEntryId`, and everything after it, with `context_edit` replacements applied. A projected entry with a non-empty message body is live. A `context_edit` with `replacement: null` has no body and is not live; a non-null `context_edit` replaces the source body, so the original entry remains recallable.

- A transcript ref (`#N`), range, or drill-down that resolves only to live entries returns `This context is already in the current window (#N); recall would only duplicate it. Open an older entry or search older history.`
- Mixed refs render the older entries and add `N entries already in the current window (omitted)` — count only, since those entries are already visible in the model window.
- A query whose hits are all live returns `All matches are already in the current window...`; mixed queries render only older hits and report the omitted live-match count. Search pagination counts only the older hits. All-live teaching notes list at most five live indices, followed by `… +N more`.
- Memory refs (`mN` / 12-hex) are not filtered by this guard. The no-arg recent list and the no-ref `source:file` aggregate are orientation views and are deliberately not filtered.
- A tool result whose body was replaced by Blackhole's retained-tool-output omission marker is not live: the marker tells the model to call `recall #N`, so recall opens the stored body. Only omissions actually applied by replay count; an ambiguous persisted omission that replay skipped stays live.
- Detection is fail-open: if the projection is unavailable or malformed, recall behaves exactly as before. A pi API change must not silently disable recall.

## Scoped search

When `refs` and `query` are combined, refs form the search scope:

- For `m13` or a 12-hex id, the scope is the record's lineage-visible `sourceEntryIds`.
- For `#123-147`, the scope is every active-lineage entry in that range.
- For multiple refs, the scope is the union.
- For a drill-down, the scope is the targeted entry.

Search runs over the scoped corpus first. BM25 is computed from those entries, not by filtering global hits.

- If the scope has one or more hits, only scoped hits are returned. A footer says `N matches within refs; drop refs to search globally.` Search headers name the scanned entry count and the OR terms used.
- If the scope has zero hits, the tool automatically falls back to a global active-lineage search and says so. Page N of the same call is global fallback page N.
- Page 1 renders a compact scope header, for example `Scope: #30,#420-458,#531 (44 entries)`. Ref bodies are not expanded by a refs+query call; call with refs only to open them.
- A page beyond the scoped page count returns a teaching error (`page N exceeds M scoped pages; drop refs to search globally`), not an automatic fallback.
- A drill-down is an explicit content request, so its body is rendered alongside scoped hits. A search hit is suppressed only when its complete drill-down survives the response budget and renders all matching content (the same file or the message body); a failed, clipped, or omitted drill-down, a multi-file list, an `offset:limit` window, or a hit that also matches another file/block keeps the hit visible and does not claim it was shown above.

## Refs-only output

Refs-only output renders memory/drill-down blocks first in request order, then entry refs sorted ascending by `#N`:

- Overlapping ranges are deduped.
- `#N:text` / `#N:path` wins over a plain `#N`; both are not rendered.
- A memory or drill-down block and each entry count as one item toward the 10-item page.
- A single coalesced run longer than 100 entries gets a non-capping teaching note: `Large source range: N entries; use refs+query to search within it, or page 10 at a time.`
- Invalid refs are reported in a short header while valid output still renders; ordinary text in `refs` also gets a "pass search text in query" hint.
- Entry bodies are capped inline and carry a continuation marker to `#N:text:full` / `#N:path:full`.
- A single drill-down-only ref returns its direct capped body; multiple drill-down refs use the 10-item ref pager and one shared response budget.
- When the response budget drops entries, the continuation names the exact omitted refs (coalesced only when consecutive), not a range that includes unrequested refs.
## Memory refs

New compaction summaries render sticky aliases (`m1`, `m2`, ...) instead of 12-hex ids. Aliases are derived from the immutable `om.folded` details of compactions on the active lineage, in render order (reflections, then observations). First assignment wins; aliases are never renumbered or reused.

- Old summaries keep their 12-hex ids; those ids remain resolvable.
- A record with no alias (legacy compaction without `om.folded`) is reachable only by its native 12-hex id.
- If a restored record is no longer in the latest summary, it is marked `[not in current summary]`.
- Dropped records resolve and are marked `[dropped]`; superseded reflections are marked `[retired]`.
- A record outside the active lineage does not resolve.
- If the session has no sticky aliases, an `mN` ref reports that explicitly (`no sticky memory aliases exist in this session`) instead of a generic unknown-alias error.

Memory output includes the record body and its source entries; source entries are annotated with their global `#N` indices. The memory body is budgeted first, while its `Sources` evidence is a separate tail block included only when the remaining budget allows, so oversized evidence cannot evict the record itself.

## Summary rendering

New compaction summaries use an ASCII alias grammar:

```
[m12 @ #134]                 one source entry
[m12 @ #134-147]             a coalesced run of consecutive entries
[m12 @ #30,#420-422,#531]    disjoint exact sources
[m12]                        no lineage-visible source
```

The `@` list is the exact union of cited, lineage-visible source entries, deduplicated, sorted, and coalesced only where indices are consecutive. It is not a min/max bounding span, and there is no source-run cap. Off-lineage sources and sources without a `#N` (`branch_summary`, `custom_message`) are excluded. `coversUpToId` is never rendered.

A reflection is anchored to its newest supporting observation by the latest visible source `#N` (transcript order, not wall-clock time). The reflection renders that observation's full visible source list. Dropped supporting observations still count; if no support has a visible source, the reflection renders alias-only.

Old summaries are immutable and are never rewritten to the alias grammar.

## Pagination and budget

`recallResponseMaxChars` (default 48,000 characters, `0` = unbounded) applies to the tool and `/blackhole-recall`.

| View | Page size |
|------|-----------|
| Search hits | 5 per page |
| Refs-only | 10 items per page |
| `source:"file"` aggregate | Budget-limited; `page` continues at the first omitted file, or reports when the next row cannot fit |

Search is not capped at a fixed hit count: `page` walks the full ranked result set, and the header reports matches, scanned entries, and the OR terms. A hit that matches only some terms carries `(matched/total terms)` on its `#N` line.

Search and refs-only views get the full response budget. Refs-only pages additionally cap each inline body (10k for one entry, 25k shared for multiple) so a 10-item page stays below the host display cap. A refs+query call uses a compact scope header, so search also gets the full budget (the former refs-half-budget rule is gone).

The total-budget assembler drops trailing entries first and keeps the header; the footer names the omitted count and continuation. For search pages, recent history, and refs-only pages, a budget-capped response names the exact omitted refs/hits/entries instead of advancing `page` and skipping them; consecutive ranges coalesce (`#2-4`), disjoint refs stay separate (`#2,#8`). Drill-down bodies are capped together with the response header and page budget (never dropped merely because the header used part of the budget), cut only at line boundaries, and name the exact line to resume at. Related observation/reflection bodies are capped (~1200 chars); full content stays reachable through the memory alias or 12-hex id.

## `source:"file"`

- **No query:** returns all touched files that fit the budget, grouped by path with entry indices, plus `Search again with an additional query term to search write/edit content for these files. Only write/edit tool calls are tracked; bash-applied changes are not.` When capped, the footer names the omitted count and the next `page` continues at the first omitted file; if no row fits or the next file row is larger than the budget, the response reports that and advises increasing `recallResponseMaxChars` or narrowing refs instead of advertising an unreachable page. A page beyond the aggregate names the file count, e.g. `Page 2 is outside the available range 1-1 (1 file touched).` With refs present, each file's entries are filtered to the ref scope and empty files are dropped; the compact scope header is rendered.
- **With query:** searches only write/edit file content, scoped to refs when present, with the same automatic global fallback. A zero-match response says `in write/edit content`, not `in session history`.

## Free text search (BM25)

BM25-ranked OR search across transcript text and/or file content. Assistant thinking blocks are indexed in `source:"all"` (and excluded from `source:"file"`), including for snippets. Rare terms are weighted higher. Because matching is OR, the response header names the terms and each partial hit shows its coverage (`(1/2 terms)`). Defined in [[src/core/search-entries.ts]].

Results are reranked after BM25 scoring by two dimensions:

1. **Block coverage** — the most distinct query terms matched inside one independently searchable block of a conversation entry (user message; one assistant text or tool-call block; one assistant thinking block; one tool result/bash output). Terms matched in separate blocks of the same entry do not combine toward coverage.
2. **Block kind priority** — user message > assistant text/tool-call > assistant thinking > tool result/bash output, so raw tool output loses ties to conversation and reasoning.

BM25 score breaks remaining ties (and the relative-score floor is applied on BM25 before reranking, computed only over recallable non-live hits; live-context hits are tracked separately and cannot raise the floor that drops older matches). File-mode search ranks tool-call content blocks the same way, with BM25 as the tie-breaker.

Constants: `BM25_K = 1.2`, `BM25_B = 0.75`. ~70 English stopwords are filtered from queries.

```
IDF = log((N - df + 0.5) / (df + 0.5) + 1)
TF-Norm = (tf * (K + 1)) / (tf + K * (1 - B + B * dl / avgDl))
Score = sum(IDF * TF-Norm for each term)
```

Each term is classified individually: terms with regex operators (`/[|*+?{}()[\]\\^$]/`) stay patterns, while plain terms — including dotted filenames (`observer.ts`) — match literally. Regex terms are capped at 512 characters and dry-run against the search corpus under a 75 ms timeout; if any term is too long or cannot finish in budget, all regex terms are searched as literal text and the response adds a `searched as literal text` note. A relative floor trims the low-score tail of multi-term OR results; there is no fixed 50-hit ceiling in the recall surface.

### File indicators

`getFileIndicators()` counts lines per file in content-bearing tool calls. `computeFileMatches()` filters lines matching the query with snippets. `getTouchedFiles()` aggregates entries per path for `source:"file"` without a query.

## OM coupling

Search and refs-only entry output automatically look up related observations and reflections from the session ledger. Defined in [[src/om/reverse-recall.ts]].

- `findObservationsForEntryIds()` finds observations whose `sourceEntryIds` intersect the rendered entries.
- `findReflectionsForEntryIds()` finds reflections that support those observations.
- Results are wrapped in try/catch; the branch may not be available in all contexts.
- Dropped observations are included with a `[dropped]` marker.

## `/blackhole-recall`

The command accepts the same leading-ref grammar and modifiers as the tool:

```
/blackhole-recall draft-max
/blackhole-recall #123-147 draft-max
/blackhole-recall m13 draft-max
/blackhole-recall #30,#420-458,#531
/blackhole-recall #30,#420-458,#531 source:file
/blackhole-recall source:file
/blackhole-recall #123:text:full
/blackhole-recall #123:src/a.ts page:2
```

`source:` and `page:` are extracted anywhere in the argument string. The remaining text is parsed exactly as the tool's `query`/`refs`, and the output is the same 48k-budgeted text the agent would receive. Removed `scope:` and `mode:` tokens are literal search text; there is no command-only grammar or `scope:all` escape hatch.

The command sends the service output as a displayed message with `triggerTurn: true`, so the agent receives the same context.

## Session file access

All session access goes through `loadAllMessages()` in [[src/core/load-messages.ts]]. LRU cache:

- Max 3 entries.
- 2-second TTL, actively released by an unref'ed timer (also checked on access).
- Source files above 64 MiB are not cached; recall rescans them on every call.
- Total retained source bytes capped at 128 MiB, evicting the oldest entries first.
- mtime-based invalidation.
- Cache key includes the `allowedEntryIds` set (sorted JSON).
- Parse errors are logged to `~/.pi/agent/pi-blackhole/diag.log` via `diagLog()` but do not throw.

## Content indexing

Write and edit tool-call payloads are indexed for text search: full-file `content`, `edits[].oldText`/`edits[].newText`, and `oldText`/`newText` arguments. Tool-call arguments are capped at 10KB per call in both `source:"all"` and `source:"file"`, so a long write or edit is searchable at the same depth in either mode.

`formatRecallEntry()` in [[src/core/format-recall.ts]] renders entries:

- `shortPath()` shortens paths relative to CWD or shows the last 3 components.
- `formatFileMatch()` shows tool name, path, line count, and an optional snippet.
- `formatTouchedFile()` renders one aggregated file line.

## Removed behavior

The old `scope:lineage|all`, `mode:hybrid|file|touched`, and `expand:[N]` surfaces are gone. Off-lineage history is not transcript-visible through recall. The engine, ledger, native 12-hex keys, dedup, tombstones, and stored `om.folded` projection are unchanged.
