# Stepfun/step-5 live review response

- Session: `review-002` (`tests/fixtures/live-review-checkpointed-compaction/session.jsonl`)
- Model: `stepfun/step-5` (`thinking: xhigh`), read-only tool allowlist
- Source transcript: `transcript-review.md`

---

## Blocking issues

1. **Incomplete chunks can claim coverage for entries the observer never received.**  
   `src/om/checkpoint/store.ts:157-170` walks citations until the first uncited entry. If `complete=false` but no leading prefix is cited, it falls back to `delivered[0]` and constructs a checkpoint covering that entry anyway. For delivered entries `[a,b,c]` with only `b` cited, the checkpoint covers `a`, even though the observer never saw it.  
   **Required fix:** reject coverage unless the cited prefix has a confirmed head; surface a structured incomplete-result error instead of fabricating coverage. Add a regression for `complete=false` with non-prefix or empty citations.

2. **Checkpoint writers and compaction are not serialized.**  
   The observer snapshots `entries` at `src/om/checkpoint/observer.ts:302`, computes previous state and sequence at `:412-423`, then appends. Meanwhile, self-compaction builds and appends a checkpoint from the live branch at `src/om/compaction-trigger.ts:283-300`, checking `compactInFlight` but not `consolidationInFlight` at `:235-261`.  
   Interleaving these paths can:
   - append an older observer state after a newer agent checkpoint, regressing canonical state;
   - assign duplicate sequence/cycle values because both derive them from their own snapshots (`src/om/checkpoint/store.ts:193-194,221-222`);
   - compact against a branch that changed while the final observer pass was running.  
   **Required fix:** serialize all checkpoint/compaction writers, or perform a branch-generation check and atomically rebase sequence/state against the live branch immediately before append.

3. **Canonical carry is neither bounded nor capable of superseding constraints.**  
   `applyStatePatch` unions `completed` and `constraints` indefinitely (`src/om/checkpoint/types.ts:234-265`). A reversed constraint therefore remains active forever; there is no tombstone or supersession operation. This contradicts the design requirement that newer state supersede older deltas.

   Separately, checkpoint history retains one full block and emits one line per collapsed checkpoint (`src/om/checkpoint/render.ts:124-140,154-170`). Append-mode context then replays every segment (`src/core/compaction-chain.ts:579-603`). Automatic rebase does not solve this because it rebuilds an aggregate summary containing the same growing checkpoint history. Thus `historyBudgetTokens` is a per-render budget, not a session-memory bound.  
   **Required fix:** add explicit constraint supersession/replacement semantics and session-wide caps for canonical lists, collapsed skeletons, and aggregate carry.

## Medium concerns

- **An oversized single source entry bypasses the observer’s chunk budget.**  
  `trimSerializedPrefix` always retains at least one entry (`src/om/checkpoint/source-chunking.ts:56-70`), but the observer pass does not recheck whether that remaining serialized entry fits (`src/om/checkpoint/observer.ts:360-384`). A single large entry can therefore produce an over-budget provider request. Add an explicit oversized-entry failure and test a latest entry larger than the usable chunk budget.

- **Idle delay validation permits Node timer overflow.**  
  `idleCompactionAfterMs` accepts any positive integer (`src/core/unified-config.ts:473-475,706-746`; `src/core/config-env.ts:176-183`), then passes it directly to `setTimeout` (`src/om/checkpoint/idle.ts:235-238`). Values above Node’s maximum timer delay can fire almost immediately rather than after the configured delay. Clamp or reject values above the supported maximum.

- **The checkpoint observer ignores `agentMaxTurns`.**  
  It hardcodes `maxTurns: 4` at `src/om/checkpoint/observer.ts:383`, unlike the other memory workers. Either use the configured value or document the checkpoint observer as a deliberate exception.

## Minor / test gaps

- Multi-cycle tests do not exercise production reconstruction: `goodObserver` ignores `priorStateText`, and the eval chain does not apply `projectAppendOnlyContext`. Green cycle tests therefore do not prove that prior reasoning or append-mode capacity survives.
- Missing regressions for no-head partial citations, racing writers, constraint reversal, oversized entries, timer overflow, and long append chains.
- The documentation should explicitly distinguish per-summary history budgeting from session-wide carry limits.

## Verdict

**Not ready to merge.** The partial-coverage bug can silently mark unseen content as observed, writer races can corrupt canonical checkpoint state, and the current carry scheme cannot reliably preserve a bounded, non-contradictory session state over repeated compaction.

Review was static and read-only. Tests, typechecking, live Pi behavior, and real-provider multi-cycle evaluation were not run.
