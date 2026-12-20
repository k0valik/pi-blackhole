
---
## Assistant (2026-12-20T00:17:16.298Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: grep({"pattern":"^diff --git|^@@","path":"REVIEW_DIFF.patch","limit":400}), read({"path":"work_docs/plan-checkpointed-compaction-rework.md"}), grep({"pattern":"checkpoint|self_compact|idleCompaction|compactionEngine|preserveSourceHistory","path":"src/hooks/before-compact.ts","context":6}), grep({"pattern":"checkpoint|self_compact|idleCompaction|preserveSourceHistory|lastObserverBudget","path":"index.ts","context":8}), grep({"pattern":"checkpoint|self_compact|idleCompaction|preserveSourceHistory|compactionEngine","path":"src/core/unified-config.ts","context":4})


---
## Assistant (2026-12-20T00:17:22.936Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: read({"path":"src/hooks/compaction-context.ts"}), read({"path":"src/hooks/before-compact.ts","offset":489,"limit":160}), read({"path":"src/hooks/before-compact.ts","offset":850,"limit":240}), read({"path":"src/om/checkpoint/eval.ts","offset":210,"limit":120}), read({"path":"src/commands/pi-vcc.ts","offset":160,"limit":110}), read({"path":"docs/observational-memory.md"})


---
## Assistant (2026-12-20T00:17:29.131Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: read({"path":"tests/checkpoint-render.test.ts"}), read({"path":"tests/checkpoint-multi-cycle.test.ts"}), read({"path":"tests/checkpoint-eval.test.ts"}), read({"path":"tests/checkpoint-live-eval.test.ts"}), read({"path":"tests/idle-compaction.test.ts"}), read({"path":"src/hooks/before-compact.ts","offset":649,"limit":205})


---
## Assistant (2026-12-20T00:17:35.846Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: read({"path":"src/hooks/before-compact.ts","offset":1090,"limit":330}), read({"path":"src/om/checkpoint/trigger.ts"}), read({"path":"src/om/checkpoint/observer.ts","offset":280,"limit":225}), read({"path":"src/om/checkpoint/render.ts","offset":120,"limit":115}), read({"path":"src/core/summarize.ts","limit":260}), grep({"pattern":"checkpoint|idleCompaction","path":"src/pi-base/blackhole-settings.ts","context":4})


---
## Assistant (2026-12-20T00:17:42.108Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: read({"path":"tests/checkpoint-store.test.ts","offset":130,"limit":130}), read({"path":"tests/checkpoint-observer-pass.test.ts"}), read({"path":"tests/checkpoint-before-compact.test.ts"}), read({"path":"src/core/unified-config.ts","offset":870,"limit":100}), read({"path":"src/core/config-env.ts","offset":150,"limit":80}), read({"path":"src/om/checkpoint/idle.ts","offset":170,"limit":225})


---
## Assistant (2026-12-20T00:17:50.351Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: read({"path":"src/core/unified-config.ts","offset":320,"limit":80}), read({"path":"tests/self-compact-trigger.test.ts","offset":1,"limit":300}), read({"path":"tests/checkpoint-observer.test.ts"}), read({"path":"docs/architecture.md"}), grep({"pattern":"compactAfterTokens|compactionSummaryMode|idleCompaction","path":"docs/CONFIG.md","context":3}), grep({"pattern":"compactAfterTokens|compactionSummaryMode|idleCompaction","path":"README.md","context":2})


---
## Assistant (2026-12-20T00:17:59.647Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: grep({"pattern":"if \\(!endId\\) endId|const previousState|sequence: \\(previous|runtime.compactInFlight|consolidationInFlight|appendEntry\\(OM_CHECKPOINT_RECORDED",…[199 chars]), grep({"pattern":"const pendingSelfCompact|if \\(runtime.compactInFlight\\)|buildAgentCheckpoint|ensureCheckpointCoverageBeforeCompaction","path":"src/om/compaction-t…[183 chars]), grep({"pattern":"blocks.length > 1|const latest = records|records.slice\\(-3\\)|collectCheckpoints\\(input.entries\\)|renderCheckpointHistory\\(records","path":"src/…[197 chars]), grep({"pattern":"const chain = chain.segments|segmentMessages|projectAppendOnlyContext","path":"src/core/compaction-chain.ts","context":4}), grep({"pattern":"constraints: appendUnique|appendUnique\\(base.constraints|function applyStatePatch","path":"src/om/checkpoint/types.ts","context":5}), grep({"pattern":"promptCache|PI_CACHE_RETENTION|setTimeout|maxTurns: 4|maxTurns","path":"src/om/checkpoint","context":3})


---
## Assistant (2026-12-20T00:18:23.476Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: grep({"pattern":"agentMaxTurns","path":"docs/CONFIG.md","context":2}), grep({"pattern":"agentMaxTurns","path":"README.md","context":2}), grep({"pattern":"function positiveInt|positiveInt|idleCompactionAfterMs","path":"src/core/unified-config.ts","context":3,"limit":30}), grep({"pattern":"appendEntry\\(OM_CHECKPOINT_RECORDED|runtime.compactInFlight = true","path":"src/om/compaction-trigger.ts","context":6}), grep({"pattern":"lines.push\\(|for \\(const item of items\\)|renderCanonicalState|const state = latest","path":"src/om/checkpoint/render.ts","context":3,"limit":40})


---
## Assistant (2026-12-20T00:18:33.730Z) stop=toolUse stepfun/step-5

(no text)

Tool calls: self_compact({"delta":{"decisions":["Review is static/read-only; no tests or commands were run.","Treat the three highest-risk findings as merge blockers: dishonest partial …[4286 chars])


---
## Assistant (2026-12-20T00:18:44.558Z) stop=stop stepfun/step-5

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

