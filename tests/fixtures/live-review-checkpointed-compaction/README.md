# Live headless review fixture — checkpointed compaction

Real, read-only `stepfun/step-5` (`thinking: xhigh`) Pi RPC session run against the
`feat/checkpointed-compaction` workspace clone with a project-local config that
lowers the effective compaction threshold to **256,000 tokens** and uses
`stepfun/step-5` (`thinking: low`) for the checkpoint observer.

## What happened

1. **Fresh seeded session (`review-002`, not resumed).** 18 preload batches of
   real repository excerpts were written into 36 synthetic user/assistant
   messages (~220,867 estimated tokens) so the session started above both
   checkpoint fractions (30% = 76,800; 55% = 140,800).
   - Observer notice fired at `+0.7s`.
   - Observer checkpoint `seq=1` (cycle 0) appended at `+9.2s`, covering all 36
     preloaded entries.
   - Observer checkpoint `seq=2` (cycle 0) appended at `+15.8s`, covering 7 new
     entries.
   - Review called `self_compact` alone at `+81.4s`; agent checkpoint `seq=3`
     (cycle 0) appended; compaction #1 ran at `+81.7s`
     (`tokensBefore=317017`, `estimatedTokensAfter=22378`, summary 10,685 chars).
   - Run settled at `+92.4s` with 3 checkpoints, 1 compaction, 0 errors.
2. **Same-session continuation (`continue-check.md`).** Resumed the same session
   file after compaction for a 4s no-tool check; the model recovered its top-3
   blockers, file references, constraints, and next actions from the compacted
   state.
3. **Same-session cycle 2.** Resumed again with ~192k estimated tokens of
   additional repository excerpts; `self_compact` appended agent checkpoint
   `seq=4` (cycle 1) and ran compaction #2 (`Compaction: #2 in session (1 prior)`,
   summary 17,942 chars). In that cycle the observer only became due at first
   `turn_end` concurrently with `self_compact`; inline compaction ran immediately
   and the in-flight observer was aborted when the process settled, so cycle 1
   has no observer checkpoint — live evidence for serializing checkpoint writers
   (and the planned observer grace-timeout behavior in the plan doc).

## Files

- `session.jsonl` — full Pi v3 session after both compactions (seeded context,
  review tool turns, continuation turns, 4 `om.checkpoint.recorded` entries and
  2 compaction entries). Contains no credentials. Copy to a temp path before
  resuming if you do not want to mutate this fixture.
- `config.json` — project-local `.pi/pi-blackhole-config.json` used by the run.
- `review-prompt.md`, `continue-check.md` — prompts used for iteration 1 and the
  short recovery check.
- `review-response.md` — clean extracted first-cycle review response (the
  actual stepfun review output: blockers, medium concerns, test gaps, verdict).
- `transcript-review.md`, `transcript-continue.md`, `transcript-cycle2.md` —
  assistant transcripts from the driver runs.
- `om-entries.md` / `om-entries.json` — output of
  `node scripts/extract-om-entries.mjs` (4 checkpoints).
- `compaction-1.md` / `compaction-2.md` — output of
  `node scripts/extract-compactions.mjs` (2 compactions).

## Reproduce / inspect

```bash
node scripts/extract-om-entries.mjs tests/fixtures/live-review-checkpointed-compaction/session.jsonl /tmp/fixture-om
node scripts/extract-compactions.mjs tests/fixtures/live-review-checkpointed-compaction/session.jsonl /tmp/fixture-compactions
node scripts/review-driver.mjs --workspace <temp-clone> --out-dir <out> \
  --session <copied-session.jsonl> --prompt "Continue review." \
  --model stepfun/step-5 --thinking xhigh --idle-timeout-ms 300000
```

`scripts/review-driver.mjs` enables only `read,grep,find,ls,self_compact,recall`
and clears the inherited `PI_BLACKHOLE_ROOT_SESSIONS` marker so a driver launched
inside another Pi session is treated as an independent main session rather than
a subagent.
