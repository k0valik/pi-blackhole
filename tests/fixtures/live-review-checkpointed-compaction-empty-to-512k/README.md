# Live empty-seed 256k → 512k review fixture

A real, read-only `Pi` RPC session driven by `scripts/review-driver.mjs` against
a disposable clone of `feat/checkpointed-compaction` at `62ec084` (diff against
`daea673` in the workspace's `REVIEW_DIFF.patch`). The reviewer had only
`read`, `grep`, `find`, `ls`, `recall`, and `self_compact`.

The prompt asked it to critically review the checkpointed-compaction branch while
also acting as a live validation from an empty session. No context was preloaded
in stage A.

## Stage A — empty seed, 256k threshold

Config: `config-256k.json` (`compactAfterTokens: 256000`,
`checkpointFractions: [0.5]`, `midRunCompaction: "off"`, main model
`stepfun/step-5` with 512k configured window, observer `stepfun/step-5`
`thinking: "low"`).

- Fresh session; no preloaded messages.
- Reviewer made 81 tool calls (`read`/`grep`/`find`/`ls`) and ran ~87s before settling.
- Observer checkpoint #1 (`2bdbfb84b29f`, cycle 0) appended at ~30s, covering 40 source entries.
- A checkpoint boundary note and preparation notice were delivered with `deliverAs: "steer"` at ~33.5s,
  after the model crossed the 68% notice fraction. The reviewer **did not act on the notice**;
  it continued reading for several more tool rounds.
- Hard-threshold compaction #1 fired at `turn_end` with `tokensBefore=277707`,
  `estimatedTokensAfter=29112`, summary **8,606 chars**.
- Before compacting, the hard-threshold path drained uncovered entries through
  observer checkpoint #2 (`8dbf32932053`, cycle 0, 54 source entries).
- The run continued inline after compaction and returned a forward-looking handoff
  (`stage-a-handoff.md`), not a full review. It incorrectly claimed `self_compact`
  was unavailable even though the tool was in the persisted tool list.

## Stage B — same session, 512k threshold

Resumed the exact stage-A session, switching the active model to
`opencode-go/step-5` (actual 1M context window) so a 512k effective threshold would
fit the provider. Observer stayed on `stepfun/step-5` (`thinking: "low"`, 512k).
Config: `config-512k.json` (`compactAfterTokens: 512000`,
`checkpointFractions: [0.65, 0.74, 0.82]`, `midRunCompaction: "off"`).

- Continued the review; context crossed the first 512k-cycle observer fraction.
- Observer checkpoint #3 (`b482d7dbef0d`, cycle 1) appended covering 89 uncovered entries
  (the observer call began around 333k context).
- The 68% preparation notice arrived at ~356k; this time the reviewer followed it and
  called `self_compact` **alone** on the next turn.
- Agent checkpoint #4 (`e080f8b4c49c`, cycle 1) appended covering 8 entries.
- Compaction #2 fired at the turn boundary: `tokensBefore=355970`,
  `estimatedTokensAfter=20906`, summary **20,755 chars** (`Compaction: #2 in session (1 prior)`).
- The run continued in the same process and produced the full review in
  `review-response.md` (6,842 chars). Total run ~173s, 0 driver/extension errors.

## Files

- `session.jsonl` — combined Pi v3 session after both stages (4 `om.checkpoint.recorded`
  entries and 2 compactions). No credentials. Copy before resuming.
- `config-256k.json`, `config-512k.json` — project-local configs used for each stage.
- `empty-seed-256k-prompt.md`, `continue-512k-prompt.md` — prompts used.
- `stage-a-handoff.md` — stage-A assistant final output.
- `review-response.md` — clean final stage-B review (3 blocking issues, medium concerns,
  test gaps, verdict).
- `transcript-256k.md`, `transcript-512k.md` — assistant/tool-call transcripts.
- `compaction-1.md`, `compaction-2.md` — output of `scripts/extract-compactions.mjs` over the combined session.
- `om-entries.md`, `om-entries.json` — output of `scripts/extract-om-entries.mjs` (4 checkpoints).

## Reproduce / inspect

```bash
node scripts/extract-compactions.mjs \
  tests/fixtures/live-review-checkpointed-compaction-empty-to-512k/session.jsonl /tmp/empty-to-512k-compactions
node scripts/extract-om-entries.mjs \
  tests/fixtures/live-review-checkpointed-compaction-empty-to-512k/session.jsonl /tmp/empty-to-512k-om
```

Note: these runs happened before the observer tool-result digest was tuned to the
current 10,000-char threshold with leading/trailing ~20% edges; the preserved
config files reflect what was actually run (4,000).
