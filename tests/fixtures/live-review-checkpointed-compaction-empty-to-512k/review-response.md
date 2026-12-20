## Blocking issues

### 1. The uncovered-tail fallback can be truncated away entirely

`src/hooks/before-compact.ts:1015-1044` first renders and caps the checkpoint summary, then appends `[Fallback Summary]`, and finally caps the combined text again. `fitTextToTokens()` preserves a **prefix** of its input (`src/om/checkpoint/budget.ts:145-171`), so the fallback—being appended last—is the first content discarded.

When a checkpoint summary is near `checkpointSummaryMaxTokens`, entries after the checkpoint have neither checkpoint coverage nor a surviving VCC summary. They disappear from the next model context despite the documented fallback guarantee in `README.md:243`.

**Fix:** reserve a deterministic budget for the fallback before rendering the checkpoint section, rather than appending it after an already-full summary.

**Required regression:** render a near-budget checkpoint plus uncovered entries and assert a unique fallback sentinel survives while the total remains within budget.

### 2. Uncapped checkpoint text can permanently wedge the observer

Checkpoint limits bound list cardinalities, but not string lengths (`src/om/checkpoint/types.ts:168-232,272-295`). Agent `self_compact` narrative is also stored without a length cap (`src/om/checkpoint/types.ts:400-407`; `src/om/checkpoint/store.ts:193-230`). That agent path is not constrained by the observer’s summary-relative output allowance.

`renderObserverPreamble()` emits the latest canonical state plus three complete deltas without a budget (`src/om/checkpoint/render.ts:92-106`). If that preamble consumes the observer window, `usableChunkTokens <= 0` and the pass returns `observer_input_budget_exhausted` before delivering any source (`src/om/checkpoint/observer.ts:405-447`). Because the same oversized checkpoint is reused as prior state, subsequent observer passes cannot recover.

**Fix:** enforce per-string limits at checkpoint creation and render a deterministically bounded observer preamble with explicit omission markers.

**Required regression:** persist an oversized agent checkpoint, then verify a later observer pass with a smaller window still processes source entries instead of returning budget-exhausted.

### 3. The advertised recall fallback cannot recover omitted checkpoint state or history

Both canonical-state truncation and collapsed history direct the reader to `recall` (`src/om/checkpoint/render.ts:70-85,139-181`). However:

- Recall loads only entries where `type === "message"` (`src/core/load-messages.ts:182-205`).
- Global `#N` indices likewise count only message entries (`src/core/global-indices.ts:15-17`).
- Checkpoints are `om.checkpoint.recorded` custom entries.

Consequently, truncated canonical fields and collapsed synthesized deltas—narrative, important events, verification, open questions, and older decisions—are not recoverable through the advertised recall path. Raw source messages may remain searchable, but they do not reconstruct the exact synthesized state or rationale.

**Fix:** make checkpoint custom entries searchable/openable through recall, or provide stable checkpoint-record references and a supported loader.

**Required regression:** collapse/truncate a checkpoint, follow its emitted recall pointer, and recover the omitted delta fields.

## Medium concerns

- **Manual checkpoint scheduling bypasses observer-budget spacing.** Automatic triggering passes `observerSpacingTokens` (`src/om/checkpoint/trigger.ts:140-142`), but manual `/blackhole` calls `nextCheckpointDue()` without it (`src/commands/pi-vcc.ts:214-221`). After fraction slots are exhausted, manual mode can skip a due observer despite a large uncovered backlog.

- **`self_compact` can race a completed observer.** The tool rejects `no_new_content` before threshold handling (`src/om/checkpoint/self-compact.ts:268-283`). If a background observer covers the tip after the preparation notice, the agent’s requested handoff is rejected even though context remains below the hard threshold.

- **Pending self-compaction is not branch-scoped.** It is checked only by `sessionId` (`src/om/compaction-trigger.ts:245-249`), and `Runtime.startSession()` clears it only when session identity changes (`src/om/runtime.ts:388-414`). Same-session `/tree` navigation can therefore leave an old-branch handoff pending; a later boundary applies that summary to the new branch (`src/om/checkpoint/store.ts:193-230`). The exact interactive sequence remains runtime-unverified.

- **Coverage auditing is not fully fail-closed.** `complete` is optional (`src/om/checkpoint/prompt.ts:90-96`) and omission becomes `true` (`src/om/checkpoint/observer.ts:157`). With `complete=true`, coverage and persisted `sourceEntryIds` advance through the entire delivered chunk rather than only model-cited IDs (`src/om/checkpoint/store.ts:171-188`). This conflicts with the “only validated cited source entries” claim in `CHANGELOG.md:5`, although tests intentionally codify full-chunk coverage.

- **Old constraints can disappear without supersession.** `applyStatePatch()` keeps only the newest 24 constraints (`src/om/checkpoint/types.ts:322-357`), while `README.md:218` says constraints cannot be erased unless explicitly superseded. Silent oldest-first eviction needs either documentation or a preservation/overflow policy.

- **File attribution remains heuristic and has a move/recreate edge case.** Move redirects are built for the whole history and applied to every touch (`src/extract/file-touch.ts:1399-1429`). If `A` is moved to `B` and later recreated, subsequent `A` activity is still attributed to `B`. Arbitrary MCP tools and shell forms also remain best-effort rather than exhaustive.

## Test gaps

- No regression coverage for the three blocking scenarios above.
- The hard-threshold `midRunCompaction: "off"` test actually sets `"resume"` (`tests/self-compact-trigger.test.ts:268-275`), so it does not verify the documented off-mode backstop.
- Missing targeted tests for manual observer-spacing parity, observer/self-compact notice races, same-session branch switches with pending intent, omitted `complete`, and move-then-recreate file attribution.
- Legacy usage with partially missing model metadata, virtual-model physical/selection mismatches, and concurrent sessions sharing one `Runtime` remain unverified risks.

## Verdict

**Request changes.** The architecture is directionally sound, but the three blocking issues undermine its core guarantees: uncovered content can lose its fallback summary, an oversized handoff can permanently disable observer progress, and recall cannot recover checkpoint data that rendering deliberately omits.

No tests, shell commands, edits, or writes were run. This was a static, read-only review of `feat/checkpointed-compaction` at `62ec084` against `daea673`; runtime behavior remains unverified.
