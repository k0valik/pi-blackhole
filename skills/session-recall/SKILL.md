---
name: session-recall
description: >-
  Search and browse your own Pi session history after compaction or
  self_compact: pre-compaction messages, tool output, assistant thinking, and
  checkpoint records. Use when a rendered summary mentions a checkpoint record
  id, #N/#N:path anchor, firstKept, [Checkpoint Timeline], collapsed history,
  or `recall` pointer, or to find where a decision, constraint, blocker, user
  request, or rejected approach came from without reading raw session JSONL.
---

# Session recall / browser

Use the bundled stdlib-only Python script to inspect **your own session**:

```bash
python3 <this-skill-dir>/scripts/session_recall.py outline
```

## Session targeting — important

- The script defaults to **`$PI_SESSION_FILE`** (the current session JSONL).
  Use that default.
- Do **not** search `~/.pi/agent/sessions`, pick session files by timestamp, or
  pass `--session` to browse other sessions unless the user explicitly asks
  you to inspect another session / all sessions.
- If `$PI_SESSION_FILE` is unset, the session is ephemeral/unpersisted. Tell the
  user there is no session JSONL to browse; do not guess another file.

Do not read the command's session JSONL directly with `cat`/`sed`/`head` — a
single JSONL line can be tens of KB. Use `outline` and the ref/query commands.

## Start with `outline`

Default `outline` is a compact **overview** (not a transcript): entry/message
counts, role counts, assistant block counts (text/thinking/toolCall/image),
tool-call counts by tool name, custom entry/message counts, chars, and a short
compaction/checkpoint timeline.

```bash
python3 <this-skill-dir>/scripts/session_recall.py outline
python3 <this-skill-dir>/scripts/session_recall.py outline --json
python3 <this-skill-dir>/scripts/session_recall.py outline --no-timeline
```

Example shape:

```text
Session <id>  cwd=<cwd>  file=<name> (size)
Entries 2586 | messages 2451 (#0–#2450)
Roles: assistant 902, system 5, toolResult 1378, user 166
Assistant blocks: text 1693, thinking 884, toolCall 1378, image 19
Tool calls (1378): bash 1037, edit 143, write 49, …
Compactions 7 | checkpoints 15 (observer 11, agent 4)
…
Timeline:
[2026-12-28T23:36:05] compaction da00c7c2 tokens=411874 summary=22,994ch mode=append chainStart ckpts=…
[2026-12-29T00:11:00] checkpoint 4 observer @ #888-1000 record=bdd34b99bb3b entries=113 model=stepfun/step-5
```

- Timeline lines show compactions and checkpoints in order. Checkpoint lines
  include sequence, source (`observer`/`agent`), `#N` coverage, 12-hex record
  id, and source-entry count. Compaction lines show id, tokens before, summary
  size, mode, checkpoint record ids, `covers=#A-#B`, and `firstKept=#N`.
- `--from`/`--to` switches to a detailed listing of **all message entries** in
  that `#N` range (role, tool calls, clipped text) plus overlapping structural
  events. Keep ranges narrow; output is line-capped.
- `--limit N` / `--all` control timeline or range line caps.
- `#N` is the session-global index of `type:"message"` entries only (the same
  namespace used by compaction summaries and checkpoint anchors).

### The session JSONL is append-only

The file grows while you work: every new assistant/tool/user message is
appended and gets a new higher `#N`. Existing `#N` indices, checkpoint
anchors, and checkpoint record ids stay valid. Each script invocation reads
the file fresh, so the counts/timeline can be larger than they were in an
earlier call — that is expected. Nothing is rewritten in place; this is why
`outline` always shows the current state and why searches omit the live
window by default.

## Recall grammar (semantic parity with the old recall tool)

The script accepts the same leading-ref grammar and search/paging concepts:

```bash
# open entries / ranges
python3 <this-skill-dir>/scripts/session_recall.py '#123'
python3 <this-skill-dir>/scripts/session_recall.py '#123-147'

# message text or tool-call file drill-down
python3 <this-skill-dir>/scripts/session_recall.py '#123:text'
python3 <this-skill-dir>/scripts/session_recall.py '#123:text:0:30'
python3 <this-skill-dir>/scripts/session_recall.py '#123:text:full'
python3 <this-skill-dir>/scripts/session_recall.py '#123:src/app.ts'

# checkpoint records / legacy memory ids / sticky aliases
python3 <this-skill-dir>/scripts/session_recall.py '36282335f63b'
python3 <this-skill-dir>/scripts/session_recall.py 'm12'

# search session history (active lineage, older than live context)
python3 <this-skill-dir>/scripts/session_recall.py 'settlement timing'
python3 <this-skill-dir>/scripts/session_recall.py 'settlement timing page:2'

# search within refs; falls back globally if no scoped hits
python3 <this-skill-dir>/scripts/session_recall.py '#120 settlement timing'

# search only write/edit tool-call content (or list touched files)
python3 <this-skill-dir>/scripts/session_recall.py 'settlement timing source:file'
python3 <this-skill-dir>/scripts/session_recall.py 'source:file'
```

Semantics:

- `#N`, `#N-M`, `#N:text`, `#N:path`, `mN`, 12-hex checkpoint/OM record ids.
- `#N:text` / `#N:path` show a 30-line preview, support `:offset` or
  `:offset:limit` paging, and `:full` for the complete body (50 KB cap).
- Search is case-insensitive OR over whitespace-separated terms (common
  stopwords dropped); operator-bearing terms are regex, plain terms are
  literal. Results rerank by per-block term coverage, then block priority
  (user > assistant > thinking > tool result), then BM25 score.
- `source:file` searches write/edit content for a query and lists touched files
  when there is no query. `page:N` pages results (5 search hits per page,
  10 refs per page, 5 touched files per page).
- Refs-only pages open refs; refs+query searches within those refs first and
  falls back to global results if the scope has no hits.
- Context-window parity: entries already live in the current window are
  omitted with a note, matching the old recall tool's duplicate-avoidance.
  Pass `--include-live` on the command line only when you deliberately need
  a live entry's body via the script.
- Output is budget-capped; follow the pagination/offset hints instead of
  retrying with huge ranges.

## Project-wide search (last resort / historical only)

**Do NOT use this unless you are absolutely lost in your own session, or the
user explicitly asks you to search the whole project for historical mentions.**
It will most likely surface bad, stale, or outdated references from old
sessions — treat results as historical pointers only, not current truth, and
do not spend much time on it.

```bash
# search all main sessions in the project (current session's cwd)
python3 <this-skill-dir>/scripts/session_recall.py search-project 'dcg' --order oldest --limit 20
# or point at a project via a session in it
python3 <this-skill-dir>/scripts/session_recall.py --session /path/to/a/session.jsonl search-project 'dcg' --order oldest
```

`search-project` dedupes mirrored sessions by id, excludes subagents by
default (`--include-subagents` opts in), includes live messages, and prints
session id, `#N`, role, match-source tag, timestamp, and snippet. Use
`--order oldest` only for “when did we first discuss X” questions.

## How to investigate a decision (recommended flow)

1. **Get the map**: run `outline` and find the checkpoint/compaction whose
   summary mentions the decision or context X.
2. **Open the checkpoint**: pass its 12-hex record id to the script. The
   record shows canonical state, delta (`decisions`, `rejectedApproaches`,
   `failuresAndFixes`, ...), narrative, and its exact boundaries:
   `Covers: <id>..<id> @ #596-632,#634-765` and `Source entries: N @ …`.
3. **Search between those boundaries**: pass the range as a leading ref with
   keywords, e.g. `'#596-765 settlement timing'`. Search hits carry a match
   source tag when useful: `(2/2 terms, thinking)` for a thinking block,
   `, toolCall` for tool-call arguments, `, user`, or `, tool_result`.
   A scoped range with no hits falls back globally and says so explicitly;
   narrow or change terms if you want to stay in the range.
4. **Open the match**: `#N` previews the entry, `#N:text` shows the full/preview
   message body (including thinking/tool calls), `#N:path` drills into
   write/edit file content; use `:offset`/`:limit` or `:full` for big bodies.
5. **Navigate forward/backward**: use `outline --from #A --to #B` for a short
   linear range, or open `firstKept=#N` from a compaction timeline line to see
   what survived the cut. The `covers=#A-#B` / checkpoint anchors mark the
   exact summarized spans.
6. **Live window caveat**: entries from the latest compaction's
   `firstKeptEntryId` to now are the live context; refs/search omit them by
   default. If you deliberately need one of those entries through the script,
   add `--include-live` (or read the small range via `outline --from/--to`).

## When to use it

- Right after compaction or when resuming: run `outline`, then open the latest
  checkpoint record id or a recent `#N` entry.
- When a checkpoint summary or timeline points at `[record <id>]`: open that
  record id to recover full persisted state/delta/narrative.
- When you remember doing something earlier but not where: search a couple of
  distinctive terms, or scope a search to a checkpoint's coverage range.
- For file content in an earlier write/edit: use `#N:path` or `#N:path:full`
  rather than `#N:text` (the latter shows the message body, not file content).
