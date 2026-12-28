# Live self-compact fixture — this session (`f5db80f2`)

Real compaction produced by the active `feat/checkpointed-compaction` extension
inside the pi-blackhole development session
`2026-12-28T00-27-25-359Z_01a2ba0b-7f2e-730e-86c6-415de88ca369.jsonl`.

## What happened

1. Observer checkpoint #1 (`e95d46dd95de`) and #2 (`d612632a3f4e`) were
   committed during the long implementation/review turn.
2. The preparation notice arrived; the assistant initially failed to call
   `self_compact` and later retried after rewinding the session.
3. The assistant called `self_compact` alone (queued request
   `sc-my6magso-13864f`). At the next safe turn boundary:
   - agent checkpoint #3 (`cf152e64984b`, `source: "agent"`) was appended,
   - inline compaction ran with `tokensBefore: 389555`,
   - append-mode chain started at segment 1 (`chainStart: true`,
     `summaryMode: "append"`),
   - summary length: 13,735 chars,
   - compaction id `f5db80f2`, entry attached via `session_before_compact`
     (`fromHook: true`).
4. Prefix-compaction replay was skipped (a `self_compact` handoff was already
   supplied), so no `prefixCompaction` details are present.

## Files

- `compaction-entry.json` — the raw `type: "compaction"` entry (full summary,
  append details, overlay, trailing summary, retained-tail projections,
  `om.folded`).
- `session-slice.jsonl` — minimal privacy-reduced slice: session header plus
  lines 322–327 (the `self_compact` tool call, tool result, agent checkpoint,
  compaction entry, and post-compaction assistant ack). Use with
  `scripts/extract-compactions.mjs` / `scripts/extract-om-entries.mjs`.
- `compaction-1.md` — `scripts/extract-compactions.mjs` output for the slice
  (metadata + full rendered summary).
- `om-entries.json` / `om-entries.md` — `scripts/extract-om-entries.mjs`
  output for the agent checkpoint in the slice.

## Why it is useful

This is a real, non-synthetic example of the post-`self_compact` append-mode
compaction payload: agent checkpoint coverage, delta-only immutable segment,
mutable bottom overlay (`[Session State]` + deterministic appendix), trailing
recall/OM suffix, and retained-tail projection fields. The slice is deliberately
small so fixture tests can parse it without embedding the full development
transcript.
