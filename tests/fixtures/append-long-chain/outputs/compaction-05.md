# Append fixture — compaction 5

- Observer checkpoints in cycle: 3
- Total checkpoints in branch: 13
- Manual rebase: false
- Chain start: false
- Segment sequence: 2
- Segment coverage: u-C4-CP2..a-final-C5-CP3 (16 messages)
- Checkpoint horizon: #13
- Collapsed stub present: false
- Projected compaction tokens: 10474
- Projected full context tokens: 10496

## Fallback replacement summary (complete rewrite fallback stored on compaction entry)

```
Compaction: #5 in session (4 prior)

[Session State]
Checkpoint record: 01bb39c1369e
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Prepare for and then carry out the upcoming harness review once the user provides the final review instruction after the 18-batch preload.
Current state: The broad implementation map is complete, but no final review findings have yet been verified with exact line references. A likely major concern is append-mode growth: each new checkpoint summary appears to render all branch checkpoints, while compaction-chain replays every active segment. Suspected observer citation-validation and supersession-retention issues also need focused confirmation. Resume with narrow reads/greps of the suspect paths and relevant tests rather than repeating the full initial survey. [fixture C5-CP3]
Next actions:
- Inspect renderCheckpointCompactionSummary/renderCheckpointHistory and before-compact record collection to confirm whether every compaction re-renders all historical checkpoints; inspect buildAppendOnlyDetails/projectAppendOnlyContext to confirm active-segment replay and quantify the quadratic summary-growth risk.
- Inspect runCheckpointObserverPass and buildCoverageRange line by line: test whether complete=true advances to the last delivered source ID even when sourceEntryIds cites only a subset, contradicting cited-only coverage claims.
- Check whether observer state.supersededConstraints is persisted anywhere (record/delta/preamble/render); determine whether retired constraints and supersession rationale survive repeated observer passes and compactions.
- Trace manual /blackhole observer execution, activeCheckpointObserver registration, observerGraceTimeoutMs, cancellation, branch/generation checks, and agent-checkpoint rebasing with exact lines.
- Review threshold accounting, checkpoint scheduling, midRunCompaction:"off" hard backstop, idle cancellation, and config/env validation against their tests.
- Inspect deterministic hot-file ranking, digest truncation, summary/output budgets, and recall compatibility tests.
- Read focused tests to identify gaps and documentation contradictions; do not claim runtime behavior without execution.
- Deliver the required critical review with verified file/line references and explicitly note that no tests or shell commands were run.
- Fixture C5-CP3: inspect tests/source-chunking.test.ts and verify recall pointers
Constraints:
- Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
- Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
- Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
- Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
- If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- Fixture invariant C5-CP3: preserve exact recall anchors and work_docs/observations-live-review-checkpointed-compaction.md
In progress:
- Verifying suspected blocking issues and gathering exact line evidence.
- Checking tests/docs for mismatches and untested lifecycle cases.
Completed:
- Mapped the branch diff and located checkpoint source/tests.
- Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
- Read main compaction integrations, append-chain projection, context accounting, and configuration source.
- Fixture C5-CP3: The broad implementation map is complete, but no final review findings have yet been verified with exact line references. A likely major concern is append-mode growth: each new che
… [seed fixture excerpt truncated: 333 chars omitted]

[Checkpoint History — collapsed]
Older checkpoints were collapsed to deterministic skeletons; use `recall` with a checkpoint record id or the entry ids/anchors to inspect full history.
- 1 older checkpoint collapsed to recall pointers (u-C1-CP1..a-final-C1-CP1; records: f46670b65ce2).
- Checkpoint 2 (observer, u-C1-CP2..a-final-C1-CP2) @ #4-7 [record ee5d7b993baa] — Inspect suspected lifecycle/correctness gaps in checkpoint store/observer/trigger/render/self-compact/idle/eval and compaction-trigger/inline-compaction/runtime integration; validate each suspected issue against exact current lines. [fixture C1-CP2 decision 1]; Check coverage/branch/lineage behavior, pending-intent cancellation/retry/idempotency, hard-threshold backstop, observer budget/context accounting, idle timer ownership and cache-TTL resolution, and fallback behavior. [fixture C1-CP2 decision 2]; Check whether observer state union/carry-forward and bounded deterministic history collapse…
- Checkpoint 3 (observer, u-C1-CP3..a-final-C1-CP3) @ #8-11 [record 4dd39aa1d950] — Review is static/read-only; no tests or commands were run. [fixture C1-CP3 decision 1]; Treat the three highest-risk findings as merge blockers: dishonest partial coverage, concurrent checkpoint writers, and unbounded/contradictory canonical carry. [fixture C1-CP3 decision 2]; Do not recommend deleting legacy code as a fix for these issues; the defects are in the active checkpoint path. [fixture C1-CP3 decision 3]; Rejected treating the five-cycle tests as proof of preservation: their observer is hardcoded by cycle index and the eval runner does not project append-mode context. [fixture C1-CP3…
- Checkpoint 4 (observer, u-C2-CP1..a-final-C2-CP1) @ #12-15 [record f6ade5a20be7] — Review remains static/read-only; no tests were run. [fixture C2-CP1 decision 1]; All three original blockers remain standing after iteration-2 excerpts. [fixture C2-CP1 decision 2]; Legacy OM supersession and oversized-entry tests do not prove equivalent checkpoint-path correctness. [fixture C2-CP1 decision 3]; Do not treat legacy observer fail-closed tests as coverage for checkpoint buildCoverageRange. [fixture C2-CP1 rejected 1]; Do not treat session-generation guards as writer serialization. [fixture C2-CP1 rejected 2]
- Checkpoint 5 (observer, u-C2-CP2..a-final-C2-CP2) @ #16-19 [record 67022e311400] — Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C2-CP2 decision 1]; Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it [fixture C2-CP2 decision 2]; Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional…
- Checkpoint 6 (observer, u-C3-CP1..a-final-C3-CP1) @ #20-23 [record 924cecf0dd96] — Review is static/read-only; no tests or commands were run. [fixture C3-CP1 decision 1]; Treat the three highest-risk findings as merge blockers: dishonest partial coverage, concurrent checkpoint writers, and unbounded/contradictory canonical carry. [fixture C3-CP1 decision 2]; Do not recommend deleting legacy code as a fix for these issues; the defects are in the active checkpoint path. [fixture C3-CP1 decision 3]; Rejected treating append-mode summary growth as an automatic quadratic blocker: ordinary pressure/saving-triggered rebasing bounds the chain. [fixture C3-CP1 rejected 1]; Rejected a…
- Checkpoint 7 (observer, u-C3-CP2..a-final-C3-CP2) @ #24-27 [record 8172769da9e4] — Narrowly re-read `src/hooks/before-compact.ts` around summary/fallback assembly and final `fitTextToTokens` (grep points to summary handling near 1293), plus `src/om/checkpoint/render.ts:329-357` and `src/om/checkpoint/budget.ts:145-171`; cite the exact ordering that can truncate away `[Fallback Summary]`. [fixture C3-CP2 decision 1]; Narrowly read `src/om/checkpoint/types.ts:168-220,340-410` (normalization/caps/narrative), `src/om/checkpoint/render.ts:92-137` (uncapped observer preamble), `src/om/checkpoint/observer.ts` around priorStateText/usableChunkTokens and `budget_exhausted`, and `src/…
- Checkpoint 8 (observer, u-C3-CP3..a-final-C3-CP3) @ #28-31 [record 2fdd1aa44242] — Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C3-CP3 decision 1]; Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it [fixture C3-CP3 decision 2]; Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional…
- Checkpoint 9 (observer, u-C4-CP1..a-final-C4-CP1) @ #32-35 [record a155eed36dc4] — Review remains static/read-only; no tests were run. [fixture C4-CP1 decision 1]; All three original blockers remain standing after iteration-2 excerpts. [fixture C4-CP1 decision 2]; Legacy OM supersession and oversized-entry tests do not prove equivalent checkpoint-path correctness. [fixture C4-CP1 decision 3]; Do not treat legacy observer fail-closed tests as coverage for checkpoint buildCoverageRange. [fixture C4-CP1 rejected 1]; Do not treat session-generation guards as writer serialization. [fixture C4-CP1 rejected 2]

[Checkpoint History]
Latest [Session State] is canonical; newer checkpoints supersede conflicting older deltas.
### Checkpoint 10 (observer) @ #36-39 [record 8f011917e8de]
- Decisions:
  - Inspect suspected lifecycle/correctness gaps in checkpoint store/observer/trigger/render/self-compact/idle/eval and compaction-trigger/inline-compaction/runtime integration; validate each suspected issue against exact current lines. [fixture C4-CP2 decision 1]
  - Check coverage/branch/lineage behavior, pending-intent cancellation/retry/idempotency, hard-threshold backstop, observer budget/context accounting, idle timer ownership and cache-TTL resolution, and fallback behavior. [fixture C4-CP2 decision 2]
  - Check whether observer state union/carry-forward and bounded deterministic history collapse actually preserve constraints, rationale, rejected approaches, blockers, and ordered next actions over multiple cycles; distinguish implementation guarantees from live-quality assumptions. [fixture C4-CP2 decision 3]
- Rejected approaches:
  - Do not report global Runtime single-flight across ordinary Pi sessions as blocking: a Runtime is created per extension factory and normal session replacement reloads extensions; cross-session sharing is unverified. [fixture C4-CP2 rejected 1]
  - Do not report `complete=true` as skipping unseen delivered content: the model receives the full delivered chunk, and tests intentionally cover all delivered IDs. The real issue is false exact-citation claims in docs/anchors. [fixture C4-CP2 rejected 2]
  - Do not report legacy provider usage across normal model switches as confirmed: persisted `model_change` entries invalidate it under documented host behavior. [fixture C4-CP2 rejected 3]
- Important events:
  - Final harness review instruction is now active for experimental branch feat/checkpointed-compaction. REVIEW_DIFF.patch is the full branch diff against daea673; docs/architecture.md, docs/observational-memory.md, and work_docs/plan-checkpointed-compaction-rework.md are design references. Review has started; only initial diff-heading/plan/integration inspection has occurred, with no findings finalized. [fixture C4-CP2 event 1]
  - Host documentation confirms `/tree` navigates within the same session file and does not imply session_start/session_shutdown, while Runtime only disposes pending work on lifecycle/session-identity changes. A pending self_compact left after backoff/failure can therefore survive an idle branch switch and later execute its old-branch handoff on the new branch. Exact interactive sequence remains unverified; report as a lifecycle risk/test gap. [fixture C4-CP2 event 2]
  - The Runtime global-single-flight concern is not established as a production cross-session bug: `index.ts` constructs `new Runtime()` inside the extension factory, and normal Pi session replacement recreates extensions. Runtime slots are shared only within one runtime; mention residual risk/test gap for embeddings that share one, not a confirmed blocker. [fixture C4-CP2 event 3]
  - `complete=true` coverage is intentionally broader than model citations: `buildCoverageRange` uses every delivered source ID, and `tests/checkpoint-observer-pass.test.ts` explicitly codifies full-chunk coverage even when the model cites only the first entry. `CHANGELOG.md:5` nevertheless claims coverage advances only over validated cited entries, and source-anchor docs call anchors exact citations. Treat this as a documentation/auditability mismatch, not proven data loss. [fixture C4-CP2 event 4]
  - Manual `/blackhole` calls `nextCheckpointDue(entries, runtime.config, ctx.model)` without the observer-budget spacing options used by auto trigger (`src/commands/pi-vcc.ts:206-213`). Once fraction slots are exhausted, manual mode can skip checkpointing despite a backlog that automatic spacing would have processed. [fixture C4-CP2 event 5]
- Tests passed: seed-fixture C4-CP2
- Tests not run: No tests or shell commands run: the harness provides read-only tools only.; live-provider-validation C4-CP2
- Open questions:
  - Which suspected correctness/lifecycle issues are confirmed by targeted inspection, and which should be downgraded to test gaps? [fixture C4-CP2 question 1]
  - After final narrow line verification, should the collapsed-history recall gap and oversized-preamble wedge be presented as three blocking findings, with branch-switch and complete/citation mismatch as medium/test-gap items? [fixture C4-CP2 question 2]
  - Does any supported retrieval path outside recall read `om.checkpoint.recorded` custom records? Current evidence says no; final wording should avoid claiming raw source recall can reconstruct synthesized deltas. [fixture C4-CP2 question 3]

### Checkpoint 11 (observer) @ #40-43 [record 1a48f87b172d]
- Narrative: Iteration 2 confirms the original blockers. (1) Partial coverage: prior static evidence at src/om/checkpoint/store.ts:157-170 shows incomplete chunks without a cited head falling back to delivered[0]; legacy fail-closed tests in tests/observer-coverage.test.ts do not cover checkpoint code. (2) Writer races: tests/consolidation-stale-runtime.test.ts covers session-generation invalidation only, not same-session serialization between checkpoint observer snapshots/appends, self_compact, and compaction. (3) Unbounded/contradictory carry: new supersession tests cover legacy observations/reflections, while checkpoint constraints remain append-only per prior src/om/checkpoint/types.ts:234-265 evidence; tests/fixtures/checkpoint-eval-chain.json adds constraints monotonically and never reverses one. Clarification: tests/observer-shrink.test.ts proves legacy single-oversized-entry handling, not the checkpoint observer path, so that medium concern remains unrefuted. No code changed and no tests run. [fixture C5-CP1]
- Decisions:
  - Review is static/read-only; no tests or commands were run. [fixture C5-CP1 decision 1]
  - Treat the three highest-risk findings as merge blockers: dishonest partial coverage, concurrent checkpoint writers, and unbounded/contradictory canonical carry. [fixture C5-CP1 decision 2]
  - Do not recommend deleting legacy code as a fix for these issues; the defects are in the active checkpoint path. [fixture C5-CP1 decision 3]
- Rejected approaches:
  - Rejected treating the five-cycle tests as proof of preservation: their observer is hardcoded by cycle index and the eval runner does not project append-mode context. [fixture C5-CP1 rejected 1]
  - Rejected assuming append-mode automatic rebase bounds memory: rebase uses the same all-checkpoint summary, whose collapsed-skeleton list and canonical arrays are themselves unbounded. [fixture C5-CP1 rejected 2]
  - Rejected reporting cacheRetention config as an idle-TTL bug: blackhole cacheRetention is a worker preference, while idle correctly follows host PI_CACHE_RETENTION. [fixture C5-CP1 rejected 3]
- Important events:
  - Reviewed branch diff and targeted checkpoint, trigger, render, append-context, config, eval, and test excerpts. [fixture C5-CP1 event 1]
  - No repository files were modified. [fixture C5-CP1 event 2]
  - Top blockers: (1) buildCoverageRange falls back to delivered[0] when complete=false cites no head, falsely covering unseen entries (src/om/checkpoint/store.ts:157-170). (2) Checkpoint observer snapshots branch/previous state and later appends without synchronization (observer.ts:302,412-423; store.ts:221), while self_compact appends from live branch and compacts without checking consolidationInFlight (compaction-trigger.ts:235-302); racing writers can regress canonical state and duplicate sequence/cycle. (3) Carry is not session-bounded: render history always retains latest full block and emits one collapsed line per old checkpoint (render.ts:124-140,154-170), canonical completed/constraints are append-only unbounded (types.ts:244-265), and append context replays every segment (compaction-chain.ts:579-603), so per-summary historyBudgetTokens does not bound session memory. Also constraints can never be revoked/superseded, leaving contradictory active constraints. Medium: trimSerializedPrefix always keeps one oversized entry (source-chunking.ts:56-70) but observer pass does not re-check serialized fit, so it can dispatch an over-budget prompt; idleCompactionAfterMs accepts values above Node timer max and setTimeout can fire ~1ms early (config-env.ts:176-183; unified-config.ts:473-475,706-746; idle.ts:235-238); checkpoint observer hardcodes maxTurns:4 instead of configured agentMaxTurns (observer.ts:383). Tests/eval do not exercise no-head partial citations, writer races, constraint reversal, single oversized entries, timer overflow, or append-context growth; goodObserver ignores priorStateText and runEvalChain omits projectAppendOnlyContext, so multi-cycle green tests do not prove production reconstruction. Verdict: not ready to merge. [fixture C5-CP1 event 3]
  - Final harness review instruction is now active for experimental branch feat/checkpointed-compaction. REVIEW_DIFF.patch is the full branch diff against daea673; docs/architecture.md, docs/observational-memory.md, and work_docs/plan-checkpointed-compaction-rework.md are design references. Review has started; only initial diff-heading/plan/integration inspection has occurred, with no findings finalized. [fixture C5-CP1 event 4]
- Tests passed: seed-fixture C5-CP1
- Tests not run: pnpm test (read-only review environment); pnpm typecheck (read-only review environment); Live Pi host and provider evaluation
- Open questions:
  - Live Pi host behavior and real-provider multi-cycle quality remain unverified. [fixture C5-CP1 question 1]
  - Whether constraint reversal should be represented by explicit tombstones or validated full-snapshot replacement needs a design decision. [fixture C5-CP1 question 2]
  - Which suspected correctness/lifecycle issues are confirmed by targeted inspection, and which should be downgraded to test gaps? [fixture C5-CP1 question 3]

### Checkpoint 12 (observer) @ #44-47 [record 72f0d1153b5d]
- Decisions:
  - Review remains static/read-only; no tests were run. [fixture C5-CP2 decision 1]
  - All three original blockers remain standing after iteration-2 excerpts. [fixture C5-CP2 decision 2]
  - Legacy OM supersession and oversized-entry tests do not prove equivalent checkpoint-path correctness. [fixture C5-CP2 decision 3]
- Rejected approaches:
  - Do not treat legacy observer fail-closed tests as coverage for checkpoint buildCoverageRange. [fixture C5-CP2 rejected 1]
  - Do not treat session-generation guards as writer serialization. [fixture C5-CP2 rejected 2]
  - Do not treat legacy observation/reflection supersession or the monotonic five-cycle fixture as checkpoint constraint supersession coverage. [fixture C5-CP2 rejected 3]
  - Do not treat legacy observer-shrink tests as checkpoint observer budget enforcement. [fixture C5-CP2 rejected 4]
- Important events:
  - Reviewed continuation excerpts covering stale runtime guards, legacy observer coverage/shrink, supersession, idle behavior, and the five-cycle eval fixture. [fixture C5-CP2 event 1]
  - No repository files were modified. [fixture C5-CP2 event 2]
  - Iteration 2 confirms the original blockers. (1) Partial coverage: prior static evidence at src/om/checkpoint/store.ts:157-170 shows incomplete chunks without a cited head falling back to delivered[0]; legacy fail-closed tests in tests/observer-coverage.test.ts do not cover checkpoint code. (2) Writer races: tests/consolidation-stale-runtime.test.ts covers session-generation invalidation only, not same-session serialization between checkpoint observer snapshots/appends, self_compact, and compaction. (3) Unbounded/contradictory carry: new supersession tests cover legacy observations/reflections, while checkpoint constraints remain append-only per prior src/om/checkpoint/types.ts:234-265 evidence; tests/fixtures/checkpoint-eval-chain.json adds constraints monotonically and never reverses one. Clarification: tests/observer-shrink.test.ts proves legacy single-oversized-entry handling, not the checkpoint observer path, so that medium concern remains unrefuted. No code changed and no tests run. [fixture C5-CP2 event 3]
- Tests passed: seed-fixture C5-CP2
- Tests not run: pnpm test; pnpm typecheck; Live Pi/provider evaluation
- Open questions:
  - Checkpoint store/observer/render implementations were not included in the new excerpts, so their prior defects remain unrefuted rather than re-verified line-by-line. [fixture C5-CP2 question 1]
  - Live Pi/provider behavior and test results remain unknown. [fixture C5-CP2 question 2]

### Checkpoint 13 (observer) @ #48-51 [record 01bb39c1369e]
- Decisions:
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C5-CP3 decision 1]
  - Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it [fixture C5-CP3 decision 2]
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C5-CP3 decision 3]
- Rejected approaches:
  - Do not claim normal Pi model switches reuse legacy usage: host persists model_change and the code rejects it [fixture C5-CP3 rejected 1]
  - Do not claim observer/self-compact writers are unserialized: grace wait plus branch snapshot checks cover the same-session paths [fixture C5-CP3 rejected 2]
- Important events:
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed. [fixture C5-CP3 event 1]
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed. [fixture C5-CP3 event 2]
- Tests passed: seed-fixture C5-CP3
- Tests not run: No runtime tests, shell commands, edits, or writes have been performed; review is static and read-only.; Review response has not been delivered yet.
- Open questions:
  - No runtime verification has been performed; permitted tools are read-only. [fixture C5-CP3 question 1]

[Deterministic State]
Timestamp: 2026-12-21 02:18

Working directory: /tmp/pi-blackhole-append-fixture-workspace

[Files — 12 of 12 touched; relative to /tmp/pi-blackhole-append-fixture-workspace; * = git-dirty]
- index.ts [pinned]
- src/om/checkpoint/self-compact.ts [pinned]
- src/om/checkpoint/types.ts [pinned]
- src/hooks/before-compact.ts [pinned]
- src/om/checkpoint/deterministic.ts
- /tmp/pi-blackhole-append-fixture-workspace
- src/core/unified-config.ts
- src/core/compaction-chain.ts
- src/core/config-env.ts
- src/pi-base/blackhole-settings.ts
- tests/checkpoint-render.test.ts
- docs/CONFIG.md [anchor]

[Fallback Summary]
[Session Goal]
- # Harness review preload — batch 10/18 (#36)
- ## File: src/om/cooldown.ts (#36)
- Model cooldown persistence. (#36)
- When a model returns a retryable error (429, 5xx, timeout), (#36)
- we record a cooldown so it won't be retried for the configured duration. (#36)
- Cooldowns are persisted to `~/.pi/agent/pi-blackhole/pi-blackhole-cooldown.json`. (#36)

[Files And Changes]
- Read: index.ts, src/om/checkpoint/deterministic.ts, src/om/checkpoint/self-compact.ts, src/om/checkpoint/types.ts

---

...(199 earlier lines omitted)

[assistant]
[fixture C4-CP2] Inspecting tests/checkpoint-multi-cycle.test.ts with read. (#37)
* read "src/om/checkpoint/types.ts" (#37)
[fixture C4-CP2] Preload batch 10/18 received. The final review instruction has arrived and static review is underway.
No findings or edits have been produced. Initial inspection confirms new checkpoint/idle/self-compact registration in
index.ts, checkpoint summary integration in before-compact.ts, and new … [seed fixture excerpt truncated: 182 chars
omitted] (#39)

[user]
# Harness review preload — batch 11/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/ledger/aliases.ts ``` /** * Sticky session aliases for observational memory records. * * Aliases are
derived from the immutable `om.folded` details of compaction * entries on the active lineage. They are never stored on
ledger records and * old compaction entries are never rewritten. */ import { isMemoryDetails, type Entry, type
MemoryDetails, type Observation, type Reflection, } from "./types.js"; export interface AliasMap { readonly byId:
ReadonlyMap<string, string>; readonly nextNumber: number; } export function memoryDetailsFromCompaction(entry: Entry):
MemoryDetails | undefined { if (entry.type !== "compaction") return undefined; if (isMemoryDetails(entry.details))
return entry.details; if (entry.details && typeof entry.details === "object" && !Array.isArray(entry.details)) { const
nested = (entry.details as Record<string, unknown>)["om.folded"]; if (isMemoryDetails(nested)) return nested; } return
undefined; } function aliasNumber(alias: string): number | undefined { if (!/^m[1-9]\d*$/.test(alias)) return undefined;
const number = Number.parseInt(alias.slice(1), 10); return Number.isSafeInteger(number) ? number : undefined; } function
nextNumberFor(byId: ReadonlyMap<string, string>, fallback: number): number { let next = fallback; for (const alias of
byId.values()) { const number = aliasNumber(alias); if (number !== undefined && number >= next) next = number + 1; }
return next; } /** * Build the sticky alias map from compactions already on the active branch. * Render order is
reflections first, then observations. First assignment wins. */ export function buildAliasMap(entries: readonly
Entry[]): AliasMap { const byId = new Map<string, string>(); let nextNumber = 1; for (const entry of entries) { const
details = memoryDetailsFromCompaction(entry); if (!details) continue; for (const reflection of details.reflections) { if
(byId.has(reflection.id)) continue; byId.set(reflection.id, `m${nextNumber}`); nextNumber++; } for (const observation of
details.observations) { if (byId.has(observation.id)) continue; byId.set(observation.id, `m${nextNumber}`);
nextNumber++; } } return { byId, nextNumber }; } /** * Assign aliases to records that survived pool selection. Existing
aliases are * preserved; new records receive the next free numbers in render order. */ export function
assignAliasesForSelection( prior: AliasMap, reflections: readonly Reflection[], observations: readonly Observation[],
):...(truncated) (#40)

[assistant]
[fixture C5-CP1] Inspecting tests/checkpoint-eval.test.ts with read. (#41)
* read "src/om/checkpoint/self-compact.ts" (#41)
[fixture C5-CP1] Preload batch 11/18 received. Review findings ready for final report. (#43)

[user]
# Harness review preload — batch 12/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/ledger/render-summary.ts ``` /** * Summary rendering — formats observations/reflections for compaction
output. * * Upstream: https://github.com/elpapi42/pi-observational-memory (src/session-ledger/render-summary.ts) *
Modified: separator-aware whole-record caps and configurable reflection annotations. */ import type { Observation,
Reflection, Relevance } from "./types.js"; import { MEMORY_ID_PATTERN } from "./types.js"; import { estimateStringTokens
} from "../tokens.js"; import { formatAnchorIndices, formatSourceAnchors, visibleSourceIndices, type
SourceAnchorContext, } from "../../core/source-anchors.js"; /** * Optional render context for alias-based summary
output. Without it, the * legacy 12-hex line is preserved for worker prompt paths and old callers. */ export interface
MemoryRenderContext extends SourceAnchorContext { readonly aliasById: ReadonlyMap<string, string>; /** Full ledger,
including dropped observations, for reflection anchoring. */ readonly observationById: ReadonlyMap<string, Observation>;
/** Budget-only alias width; never stored or rendered by the final pass. */ readonly aliasPlaceholder?: string; } const
OM_INSTRUCTIONS_FULL = `Bracketed ids in reflections and observations connect to their source session entries. These are
condensed memories from earlier in this session. When entries conflict, the most recent observation reflects the latest
known state. Use \`recall\` with an id to retrieve original context, or \`#N:path\` drill-down to explore file content
from referenced entries. When exact source context is needed for precision or traceability, use the \`recall\` tool with
the relevant observation or reflection id. This is especially useful when a reflection materially affects a decision or
is too compressed to continue confidently.`; const OM_INSTRUCTIONS_BASIC = `Use \`recall\` with an id to retrieve
original context, or \`#N:path\` drill-down to explore file content from referenced entries. When entries conflict, the
most recent entry reflects the latest known state.`; export const OM_FOOTER_FULL =
`----\n${OM_INSTRUCTIONS_FULL}\n----`; export const OM_FOOTER_BASIC = `----\n${OM_INSTRUCTIONS_BASIC}\n----`; function
isMemoryRenderContext(value: unknown): value is MemoryRenderContext { return ( !!value && typeof value === "object" &&
"aliasById" in value && "observationById" in value && "indexByEntryId" in value && "lineageEntryIds" in value ); }
function effectiveContext(value: unknown): MemoryRenderContext | undefined { return isMemoryRenderContext(value) ? value
: undefined; }...(truncated) (#44)

[assistant]
[fixture C5-CP2] Inspecting tests/checkpoint-live-eval.test.ts with read. (#45)
* read "src/om/checkpoint/deterministic.ts" (#45)
[fixture C5-CP2] Preload batch 12/18 received. Second-iteration update delivered; awaiting the next review instruction.
(#47)

[user]
# Harness review preload — batch 13/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/prompt-budget.ts ``` /** * Measured worker prompt budget. * * The consolidation preflight used to price
every worker prompt as content + * preamble + system + a flat AGENT_LOOP_RESERVE (8000), ignoring both ends of * the
real first-turn prompt: the static overhead (system prompt + exactly one * tool schema + framing) is far smaller than
8000 — about 3.8k / 2.8k / 1.6k * tokens for observer / reflector / dropper — while the output allowance (up * to
AGENT_LOOP_MAX_TOKENS) shares the same context window and was not priced * at all, so a prompt that "fit" could still
400 on output overflow. * * Static parts are measured once at import from the same objects the agents * send (system
prompts, tool-schema modules); only genuinely unknowable * pre-hoc quantities stay estimated: later-turn tool traffic *
(WORKER_TURN_HEADROOM_TOKENS) and a small safety margin. Variable content * terms (chunk text, observation/reflection
contents) use the same CJK-aware * estimateStringTokens at every fit-check — never a flat chars/4, which * under-prices
CJK ~3x relative to the measured side. (The measured schema * stringifies without typebox's symbol-keyed markers, so it
prices slightly * below what the provider receives — the unsafe direction for a preflight * guard, but the delta is
~zero and the 1024-token safety margin absorbs it. * Host runtimes that shim typebox with callable schemas (omp/omptype)
have * no toJSON, so JSON.stringify would yield `undefined`; schemaStaticJson * prices those at zero — or from
toJsonSchema() when the shim exposes one — * instead of crashing extension load at import (#174).) */ import type {
Model } from "@earendil-works/pi-ai"; import { DROPPER_SYSTEM } from "./agents/dropper/prompts.js"; import {
DropObservationsSchema } from "./agents/dropper/tool-schema.js"; import { OBSERVER_SYSTEM } from
"./agents/observer/prompts.js"; import { RecordObservationsSchema } from "./agents/observer/tool-schema.js"; import {
buildReflectorSystem, REFLECTOR_SYSTEM } from "./agents/reflector/prompts.js"; import { CHECKPOINT_OBSERVER_SYSTEM,
RecordCheckpointSchema } from "./checkpoint/prompt.js"; import { RecordReflectionsWithSupersedesSchema,
RecordReflectionsSchema, } from "./agents/reflector/tool-schema.js"; import { AGENT_LOOP_MAX_TOKENS, boundedMaxTokens }
from "./model-budget.js"; import { estimateStringTokens } from "./tokens.js"; export type WorkerPromptStage = "observer"
| "reflector" | "dropper" | "checkpoint"; /** * Fixed user-text framing...(truncated) (#48)

[assistant]
The core state/store path is mapped. I’m now tracing the actual writer and compaction boundaries, because several
correctness claims depend on timing and ordering that unit tests can easily miss. [fixture C5-CP3] (#49)
* read "index.ts" (#49)
[fixture C5-CP3] Preload batch 13/18 received. The broad implementation map is complete, but no final review findings
have yet been verified with exact line references. A likely major concern is append-mode growth: each new checkpoint
summary appears to render all branch checkpoints, while compaction-chain … [seed fixture excerpt truncated: 253 chars
omitted] (#51)

----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
```

## Provider projection after context hook (compaction stack)

### Message 1: compactionSummary

```
[Blackhole Append Segment 1]
Coverage: u-C1-CP1..a-final-C4-CP1; firstKept=u-C4-CP2; sourceMessages=36; global=#0..#35; checkpointThrough=10
This immutable segment contains only the delta for its slice. The bottom overlay is the canonical current state and supersedes conflicting earlier deltas.

[Checkpoint Delta]
### Checkpoint 9 (observer) @ #32-35 [record a155eed36dc4]
- Narrative: Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed. [fixture C4-CP1]
- Decisions:
  - Review remains static/read-only; no tests were run. [fixture C4-CP1 decision 1]
  - All three original blockers remain standing after iteration-2 excerpts. [fixture C4-CP1 decision 2]
  - Legacy OM supersession and oversized-entry tests do not prove equivalent checkpoint-path correctness. [fixture C4-CP1 decision 3]
- Rejected approaches:
  - Do not treat legacy observer fail-closed tests as coverage for checkpoint buildCoverageRange. [fixture C4-CP1 rejected 1]
  - Do not treat session-generation guards as writer serialization. [fixture C4-CP1 rejected 2]
  - Do not treat legacy observation/reflection supersession or the monotonic five-cycle fixture as checkpoint constraint supersession coverage. [fixture C4-CP1 rejected 3]
  - Do not treat legacy observer-shrink tests as checkpoint observer budget enforcement. [fixture C4-CP1 rejected 4]
- Important events:
  - All 18 preload batches have been received; no final review instruction has followed yet. [fixture C4-CP1 event 1]
  - The final batch's src/core/lineage.ts excerpt is cut off mid-function in the supplied text; use the repository if that file matters during review. [fixture C4-CP1 event 2]
  - Reviewed continuation excerpts covering stale runtime guards, legacy observer coverage/shrink, supersession, idle behavior, and the five-cycle eval fixture. [fixture C4-CP1 event 3]
  - No repository files were modified. [fixture C4-CP1 event 4]
  - Iteration 2 confirms the original blockers. (1) Partial coverage: prior static evidence at src/om/checkpoint/store.ts:157-170 shows incomplete chunks without a cited head falling back to delivered[0]; legacy fail-closed tests in tests/observer-coverage.test.ts do not cover checkpoint code. (2) Writer races: tests/consolidation-stale-runtime.test.ts covers session-generation invalidation only, not same-session serialization between checkpoint observer snapshots/appends, self_compact, and compaction. (3) Unbounded/contradictory carry: new supersession tests cover legacy observations/reflections, while checkpoint constraints remain append-only per prior src/om/checkpoint/types.ts:234-265 evidence; tests/fixtures/checkpoint-eval-chain.json adds constraints monotonically and never reverses one. Clarification: tests/observer-shrink.test.ts proves legacy single-oversized-entry handling, not the checkpoint observer path, so that medium concern remains unrefuted. No code changed and no tests run. [fixture C4-CP1 event 5]
- Tests passed: seed-fixture C4-CP1
- Tests not run: No review, code changes, or tests have been performed; excerpts were explicitly reference-only.; live-provider-validation C4-CP1
- Open questions:
  - Checkpoint store/observer/render implementations were not included in the new excerpts, so their prior defects remain unrefuted rather than re-verified line-by-line. [fixture C4-CP1 question 1]
  - Live Pi/provider behavior and test results remain unknown. [fixture C4-CP1 question 2]

### Checkpoint 10 (observer) @ #36-39 [record 8f011917e8de]
- Decisions:
  - Inspect suspected lifecycle/correctness gaps in checkpoint store/observer/trigger/render/self-compact/idle/eval and compaction-trigger/inline-compaction/runtime integration; validate each suspected issue against exact current lines. [fixture C4-CP2 decision 1]
  - Check coverage/branch/lineage behavior, pending-intent cancellation/retry/idempotency, hard-threshold backstop, observer budget/context accounting, idle timer ownership and cache-TTL resolution, and fallback behavior. [fixture C4-CP2 decision 2]
  - Check whether observer state union/carry-forward and bounded deterministic history collapse actually preserve constraints, rationale, rejected approaches, blockers, and ordered next actions over multiple cycles; distinguish implementation guarantees from live-quality assumptions. [fixture C4-CP2 decision 3]
- Rejected approaches:
  - Do not report global Runtime single-flight across ordinary Pi sessions as blocking: a Runtime is created per extension factory and normal session replacement reloads extensions; cross-session sharing is unverified. [fixture C4-CP2 rejected 1]
  - Do not report `complete=true` as skipping unseen delivered content: the model receives the full delivered chunk, and tests intentionally cover all delivered IDs. The real issue is false exact-citation claims in docs/anchors. [fixture C4-CP2 rejected 2]
  - Do not report legacy provider usage across normal model switches as confirmed: persisted `model_change` entries invalidate it under documented host behavior. [fixture C4-CP2 rejected 3]
- Important events:
  - Final harness review instruction is now active for experimental branch feat/checkpointed-compaction. REVIEW_DIFF.patch is the full branch diff against daea673; docs/architecture.md, docs/observational-memory.md, and work_docs/plan-checkpointed-compaction-rework.md are design references. Review has started; only initial diff-heading/plan/integration inspection has occurred, with no findings finalized. [fixture C4-CP2 event 1]
  - Host documentation confirms `/tree` navigates within the same session file and does not imply session_start/session_shutdown, while Runtime only disposes pending work on lifecycle/session-identity changes. A pending self_compact left after backoff/failure can therefore survive an idle branch switch and later execute its old-branch handoff on the new branch. Exact interactive sequence remains unverified; report as a lifecycle risk/test gap. [fixture C4-CP2 event 2]
  - The Runtime global-single-flight concern is not established as a production cross-session bug: `index.ts` constructs `new Runtime()` inside the extension factory, and normal Pi session replacement recreates extensions. Runtime slots are shared only within one runtime; mention residual risk/test gap for embeddings that share one, not a confirmed blocker. [fixture C4-CP2 event 3]
  - `complete=true` coverage is intentionally broader than model citations: `buildCoverageRange` uses every delivered source ID, and `tests/checkpoint-observer-pass.test.ts` explicitly codifies full-chunk coverage even when the model cites only the first entry. `CHANGELOG.md:5` nevertheless claims coverage advances only over validated cited entries, and source-anchor docs call anchors exact citations. Treat this as a documentation/auditability mismatch, not proven data loss. [fixture C4-CP2 event 4]
  - Manual `/blackhole` calls `nextCheckpointDue(entries, runtime.config, ctx.model)` without the observer-budget spacing options used by auto trigger (`src/commands/pi-vcc.ts:206-213`). Once fraction slots are exhausted, manual mode can skip checkpointing despite a backlog that automatic spacing would have processed. [fixture C4-CP2 event 5]
- Tests passed: seed-fixture C4-CP2
- Tests not run: No tests or shell commands run: the harness provides read-only tools only.; live-provider-validation C4-CP2
- Open questions:
  - Which suspected correctness/lifecycle issues are confirmed by targeted inspection, and which should be downgraded to test gaps? [fixture C4-CP2 question 1]
  - After final narrow line verification, should the collapsed-history recall gap and oversized-preamble wedge be presented as three blocking findings, with branch-switch and complete/citation mismatch as medium/test-gap items? [fixture C4-CP2 question 2]
  - Does any supported retrieval path outside recall read `om.checkpoint.recorded` custom records? Current evidence says no; final wording should avoid claiming raw source recall can reconstruct synthesized deltas. [fixture C4-CP2 question 3]
```

### Message 2: compactionSummary

```
[Blackhole Append Segment 2]
Coverage: u-C4-CP2..a-final-C5-CP3; firstKept=uncovered-5; sourceMessages=16; global=#36..#51; checkpointThrough=13
This immutable segment contains only the delta for its slice. The bottom overlay is the canonical current state and supersedes conflicting earlier deltas.

[Checkpoint Delta]
### Checkpoint 11 (observer) @ #40-43 [record 1a48f87b172d]
- Narrative: Iteration 2 confirms the original blockers. (1) Partial coverage: prior static evidence at src/om/checkpoint/store.ts:157-170 shows incomplete chunks without a cited head falling back to delivered[0]; legacy fail-closed tests in tests/observer-coverage.test.ts do not cover checkpoint code. (2) Writer races: tests/consolidation-stale-runtime.test.ts covers session-generation invalidation only, not same-session serialization between checkpoint observer snapshots/appends, self_compact, and compaction. (3) Unbounded/contradictory carry: new supersession tests cover legacy observations/reflections, while checkpoint constraints remain append-only per prior src/om/checkpoint/types.ts:234-265 evidence; tests/fixtures/checkpoint-eval-chain.json adds constraints monotonically and never reverses one. Clarification: tests/observer-shrink.test.ts proves legacy single-oversized-entry handling, not the checkpoint observer path, so that medium concern remains unrefuted. No code changed and no tests run. [fixture C5-CP1]
- Decisions:
  - Review is static/read-only; no tests or commands were run. [fixture C5-CP1 decision 1]
  - Treat the three highest-risk findings as merge blockers: dishonest partial coverage, concurrent checkpoint writers, and unbounded/contradictory canonical carry. [fixture C5-CP1 decision 2]
  - Do not recommend deleting legacy code as a fix for these issues; the defects are in the active checkpoint path. [fixture C5-CP1 decision 3]
- Rejected approaches:
  - Rejected treating the five-cycle tests as proof of preservation: their observer is hardcoded by cycle index and the eval runner does not project append-mode context. [fixture C5-CP1 rejected 1]
  - Rejected assuming append-mode automatic rebase bounds memory: rebase uses the same all-checkpoint summary, whose collapsed-skeleton list and canonical arrays are themselves unbounded. [fixture C5-CP1 rejected 2]
  - Rejected reporting cacheRetention config as an idle-TTL bug: blackhole cacheRetention is a worker preference, while idle correctly follows host PI_CACHE_RETENTION. [fixture C5-CP1 rejected 3]
- Important events:
  - Reviewed branch diff and targeted checkpoint, trigger, render, append-context, config, eval, and test excerpts. [fixture C5-CP1 event 1]
  - No repository files were modified. [fixture C5-CP1 event 2]
  - Top blockers: (1) buildCoverageRange falls back to delivered[0] when complete=false cites no head, falsely covering unseen entries (src/om/checkpoint/store.ts:157-170). (2) Checkpoint observer snapshots branch/previous state and later appends without synchronization (observer.ts:302,412-423; store.ts:221), while self_compact appends from live branch and compacts without checking consolidationInFlight (compaction-trigger.ts:235-302); racing writers can regress canonical state and duplicate sequence/cycle. (3) Carry is not session-bounded: render history always retains latest full block and emits one collapsed line per old checkpoint (render.ts:124-140,154-170), canonical completed/constraints are append-only unbounded (types.ts:244-265), and append context replays every segment (compaction-chain.ts:579-603), so per-summary historyBudgetTokens does not bound session memory. Also constraints can never be revoked/superseded, leaving contradictory active constraints. Medium: trimSerializedPrefix always keeps one oversized entry (source-chunking.ts:56-70) but observer pass does not re-check serialized fit, so it can dispatch an over-budget prompt; idleCompactionAfterMs accepts values above Node timer max and setTimeout can fire ~1ms early (config-env.ts:176-183; unified-config.ts:473-475,706-746; idle.ts:235-238); checkpoint observer hardcodes maxTurns:4 instead of configured agentMaxTurns (observer.ts:383). Tests/eval do not exercise no-head partial citations, writer races, constraint reversal, single oversized entries, timer overflow, or append-context growth; goodObserver ignores priorStateText and runEvalChain omits projectAppendOnlyContext, so multi-cycle green tests do not prove production reconstruction. Verdict: not ready to merge. [fixture C5-CP1 event 3]
  - Final harness review instruction is now active for experimental branch feat/checkpointed-compaction. REVIEW_DIFF.patch is the full branch diff against daea673; docs/architecture.md, docs/observational-memory.md, and work_docs/plan-checkpointed-compaction-rework.md are design references. Review has started; only initial diff-heading/plan/integration inspection has occurred, with no findings finalized. [fixture C5-CP1 event 4]
- Tests passed: seed-fixture C5-CP1
- Tests not run: pnpm test (read-only review environment); pnpm typecheck (read-only review environment); Live Pi host and provider evaluation
- Open questions:
  - Live Pi host behavior and real-provider multi-cycle quality remain unverified. [fixture C5-CP1 question 1]
  - Whether constraint reversal should be represented by explicit tombstones or validated full-snapshot replacement needs a design decision. [fixture C5-CP1 question 2]
  - Which suspected correctness/lifecycle issues are confirmed by targeted inspection, and which should be downgraded to test gaps? [fixture C5-CP1 question 3]

### Checkpoint 12 (observer) @ #44-47 [record 72f0d1153b5d]
- Decisions:
  - Review remains static/read-only; no tests were run. [fixture C5-CP2 decision 1]
  - All three original blockers remain standing after iteration-2 excerpts. [fixture C5-CP2 decision 2]
  - Legacy OM supersession and oversized-entry tests do not prove equivalent checkpoint-path correctness. [fixture C5-CP2 decision 3]
- Rejected approaches:
  - Do not treat legacy observer fail-closed tests as coverage for checkpoint buildCoverageRange. [fixture C5-CP2 rejected 1]
  - Do not treat session-generation guards as writer serialization. [fixture C5-CP2 rejected 2]
  - Do not treat legacy observation/reflection supersession or the monotonic five-cycle fixture as checkpoint constraint supersession coverage. [fixture C5-CP2 rejected 3]
  - Do not treat legacy observer-shrink tests as checkpoint observer budget enforcement. [fixture C5-CP2 rejected 4]
- Important events:
  - Reviewed continuation excerpts covering stale runtime guards, legacy observer coverage/shrink, supersession, idle behavior, and the five-cycle eval fixture. [fixture C5-CP2 event 1]
  - No repository files were modified. [fixture C5-CP2 event 2]
  - Iteration 2 confirms the original blockers. (1) Partial coverage: prior static evidence at src/om/checkpoint/store.ts:157-170 shows incomplete chunks without a cited head falling back to delivered[0]; legacy fail-closed tests in tests/observer-coverage.test.ts do not cover checkpoint code. (2) Writer races: tests/consolidation-stale-runtime.test.ts covers session-generation invalidation only, not same-session serialization between checkpoint observer snapshots/appends, self_compact, and compaction. (3) Unbounded/contradictory carry: new supersession tests cover legacy observations/reflections, while checkpoint constraints remain append-only per prior src/om/checkpoint/types.ts:234-265 evidence; tests/fixtures/checkpoint-eval-chain.json adds constraints monotonically and never reverses one. Clarification: tests/observer-shrink.test.ts proves legacy single-oversized-entry handling, not the checkpoint observer path, so that medium concern remains unrefuted. No code changed and no tests run. [fixture C5-CP2 event 3]
- Tests passed: seed-fixture C5-CP2
- Tests not run: pnpm test; pnpm typecheck; Live Pi/provider evaluation
- Open questions:
  - Checkpoint store/observer/render implementations were not included in the new excerpts, so their prior defects remain unrefuted rather than re-verified line-by-line. [fixture C5-CP2 question 1]
  - Live Pi/provider behavior and test results remain unknown. [fixture C5-CP2 question 2]

### Checkpoint 13 (observer) @ #48-51 [record 01bb39c1369e]
- Decisions:
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C5-CP3 decision 1]
  - Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it [fixture C5-CP3 decision 2]
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk [fixture C5-CP3 decision 3]
- Rejected approaches:
  - Do not claim normal Pi model switches reuse legacy usage: host persists model_change and the code rejects it [fixture C5-CP3 rejected 1]
  - Do not claim observer/self-compact writers are unserialized: grace wait plus branch snapshot checks cover the same-session paths [fixture C5-CP3 rejected 2]
- Important events:
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed. [fixture C5-CP3 event 1]
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed. [fixture C5-CP3 event 2]
- Tests passed: seed-fixture C5-CP3
- Tests not run: No runtime tests, shell commands, edits, or writes have been performed; review is static and read-only.; Review response has not been delivered yet.
- Open questions:
  - No runtime verification has been performed; permitted tools are read-only. [fixture C5-CP3 question 1]

[Fallback Summary]
[Session Goal]
- # Harness review preload — batch 10/18 (#36)
- ## File: src/om/cooldown.ts (#36)
- Model cooldown persistence. (#36)
- When a model returns a retryable error (429, 5xx, timeout), (#36)
- we record a cooldown so it won't be retried for the configured duration. (#36)
- Cooldowns are persisted to `~/.pi/agent/pi-blackhole/pi-blackhole-cooldown.json`. (#36)

[Files And Changes]
- Read: index.ts, src/om/checkpoint/deterministic.ts, src/om/checkpoint/self-compact.ts, src/om/checkpoint/types.ts

---

...(199 earlier lines omitted)

[assistant]
[fixture C4-CP2] Inspecting tests/checkpoint-multi-cycle.test.ts with read. (#37)
* read "src/om/checkpoint/types.ts" (#37)
[fixture C4-CP2] Preload batch 10/18 received. The final review instruction has arrived and static review is underway.
No findings or edits have been produced. Initial inspection confirms new checkpoint/idle/self-compact registration in
index.ts, checkpoint summary integration in before-compact.ts, and new … [seed fixture excerpt truncated: 182 chars
omitted] (#39)

[user]
# Harness review preload — batch 11/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/ledger/aliases.ts ``` /** * Sticky session aliases for observational memory records. * * Aliases are
derived from the immutable `om.folded` details of compaction * entries on the active lineage. They are never stored on
ledger records and * old compaction entries are never rewritten. */ import { isMemoryDetails, type Entry, type
MemoryDetails, type Observation, type Reflection, } from "./types.js"; export interface AliasMap { readonly byId:
ReadonlyMap<string, string>; readonly nextNumber: number; } export function memoryDetailsFromCompaction(entry: Entry):
MemoryDetails | undefined { if (entry.type !== "compaction") return undefined; if (isMemoryDetails(entry.details))
return entry.details; if (entry.details && typeof entry.details === "object" && !Array.isArray(entry.details)) { const
nested = (entry.details as Record<string, unknown>)["om.folded"]; if (isMemoryDetails(nested)) return nested; } return
undefined; } function aliasNumber(alias: string): number | undefined { if (!/^m[1-9]\d*$/.test(alias)) return undefined;
const number = Number.parseInt(alias.slice(1), 10); return Number.isSafeInteger(number) ? number : undefined; } function
nextNumberFor(byId: ReadonlyMap<string, string>, fallback: number): number { let next = fallback; for (const alias of
byId.values()) { const number = aliasNumber(alias); if (number !== undefined && number >= next) next = number + 1; }
return next; } /** * Build the sticky alias map from compactions already on the active branch. * Render order is
reflections first, then observations. First assignment wins. */ export function buildAliasMap(entries: readonly
Entry[]): AliasMap { const byId = new Map<string, string>(); let nextNumber = 1; for (const entry of entries) { const
details = memoryDetailsFromCompaction(entry); if (!details) continue; for (const reflection of details.reflections) { if
(byId.has(reflection.id)) continue; byId.set(reflection.id, `m${nextNumber}`); nextNumber++; } for (const observation of
details.observations) { if (byId.has(observation.id)) continue; byId.set(observation.id, `m${nextNumber}`);
nextNumber++; } } return { byId, nextNumber }; } /** * Assign aliases to records that survived pool selection. Existing
aliases are * preserved; new records receive the next free numbers in render order. */ export function
assignAliasesForSelection( prior: AliasMap, reflections: readonly Reflection[], observations: readonly Observation[],
):...(truncated) (#40)

[assistant]
[fixture C5-CP1] Inspecting tests/checkpoint-eval.test.ts with read. (#41)
* read "src/om/checkpoint/self-compact.ts" (#41)
[fixture C5-CP1] Preload batch 11/18 received. Review findings ready for final report. (#43)

[user]
# Harness review preload — batch 12/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/ledger/render-summary.ts ``` /** * Summary rendering — formats observations/reflections for compaction
output. * * Upstream: https://github.com/elpapi42/pi-observational-memory (src/session-ledger/render-summary.ts) *
Modified: separator-aware whole-record caps and configurable reflection annotations. */ import type { Observation,
Reflection, Relevance } from "./types.js"; import { MEMORY_ID_PATTERN } from "./types.js"; import { estimateStringTokens
} from "../tokens.js"; import { formatAnchorIndices, formatSourceAnchors, visibleSourceIndices, type
SourceAnchorContext, } from "../../core/source-anchors.js"; /** * Optional render context for alias-based summary
output. Without it, the * legacy 12-hex line is preserved for worker prompt paths and old callers. */ export interface
MemoryRenderContext extends SourceAnchorContext { readonly aliasById: ReadonlyMap<string, string>; /** Full ledger,
including dropped observations, for reflection anchoring. */ readonly observationById: ReadonlyMap<string, Observation>;
/** Budget-only alias width; never stored or rendered by the final pass. */ readonly aliasPlaceholder?: string; } const
OM_INSTRUCTIONS_FULL = `Bracketed ids in reflections and observations connect to their source session entries. These are
condensed memories from earlier in this session. When entries conflict, the most recent observation reflects the latest
known state. Use \`recall\` with an id to retrieve original context, or \`#N:path\` drill-down to explore file content
from referenced entries. When exact source context is needed for precision or traceability, use the \`recall\` tool with
the relevant observation or reflection id. This is especially useful when a reflection materially affects a decision or
is too compressed to continue confidently.`; const OM_INSTRUCTIONS_BASIC = `Use \`recall\` with an id to retrieve
original context, or \`#N:path\` drill-down to explore file content from referenced entries. When entries conflict, the
most recent entry reflects the latest known state.`; export const OM_FOOTER_FULL =
`----\n${OM_INSTRUCTIONS_FULL}\n----`; export const OM_FOOTER_BASIC = `----\n${OM_INSTRUCTIONS_BASIC}\n----`; function
isMemoryRenderContext(value: unknown): value is MemoryRenderContext { return ( !!value && typeof value === "object" &&
"aliasById" in value && "observationById" in value && "indexByEntryId" in value && "lineageEntryIds" in value ); }
function effectiveContext(value: unknown): MemoryRenderContext | undefined { return isMemoryRenderContext(value) ? value
: undefined; }...(truncated) (#44)

[assistant]
[fixture C5-CP2] Inspecting tests/checkpoint-live-eval.test.ts with read. (#45)
* read "src/om/checkpoint/deterministic.ts" (#45)
[fixture C5-CP2] Preload batch 12/18 received. Second-iteration update delivered; awaiting the next review instruction.
(#47)

[user]
# Harness review preload — batch 13/18 These are repository excerpts preloaded for the upcoming review task. Treat them
as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.
## File: src/om/prompt-budget.ts ``` /** * Measured worker prompt budget. * * The consolidation preflight used to price
every worker prompt as content + * preamble + system + a flat AGENT_LOOP_RESERVE (8000), ignoring both ends of * the
real first-turn prompt: the static overhead (system prompt + exactly one * tool schema + framing) is far smaller than
8000 — about 3.8k / 2.8k / 1.6k * tokens for observer / reflector / dropper — while the output allowance (up * to
AGENT_LOOP_MAX_TOKENS) shares the same context window and was not priced * at all, so a prompt that "fit" could still
400 on output overflow. * * Static parts are measured once at import from the same objects the agents * send (system
prompts, tool-schema modules); only genuinely unknowable * pre-hoc quantities stay estimated: later-turn tool traffic *
(WORKER_TURN_HEADROOM_TOKENS) and a small safety margin. Variable content * terms (chunk text, observation/reflection
contents) use the same CJK-aware * estimateStringTokens at every fit-check — never a flat chars/4, which * under-prices
CJK ~3x relative to the measured side. (The measured schema * stringifies without typebox's symbol-keyed markers, so it
prices slightly * below what the provider receives — the unsafe direction for a preflight * guard, but the delta is
~zero and the 1024-token safety margin absorbs it. * Host runtimes that shim typebox with callable schemas (omp/omptype)
have * no toJSON, so JSON.stringify would yield `undefined`; schemaStaticJson * prices those at zero — or from
toJsonSchema() when the shim exposes one — * instead of crashing extension load at import (#174).) */ import type {
Model } from "@earendil-works/pi-ai"; import { DROPPER_SYSTEM } from "./agents/dropper/prompts.js"; import {
DropObservationsSchema } from "./agents/dropper/tool-schema.js"; import { OBSERVER_SYSTEM } from
"./agents/observer/prompts.js"; import { RecordObservationsSchema } from "./agents/observer/tool-schema.js"; import {
buildReflectorSystem, REFLECTOR_SYSTEM } from "./agents/reflector/prompts.js"; import { CHECKPOINT_OBSERVER_SYSTEM,
RecordCheckpointSchema } from "./checkpoint/prompt.js"; import { RecordReflectionsWithSupersedesSchema,
RecordReflectionsSchema, } from "./agents/reflector/tool-schema.js"; import { AGENT_LOOP_MAX_TOKENS, boundedMaxTokens }
from "./model-budget.js"; import { estimateStringTokens } from "./tokens.js"; export type WorkerPromptStage = "observer"
| "reflector" | "dropper" | "checkpoint"; /** * Fixed user-text framing...(truncated) (#48)

[assistant]
The core state/store path is mapped. I’m now tracing the actual writer and compaction boundaries, because several
correctness claims depend on timing and ordering that unit tests can easily miss. [fixture C5-CP3] (#49)
* read "index.ts" (#49)
[fixture C5-CP3] Preload batch 13/18 received. The broad implementation map is complete, but no final review findings
have yet been verified with exact line references. A likely major concern is append-mode growth: each new checkpoint
summary appears to render all branch checkpoints, while compaction-chain … [seed fixture excerpt truncated: 253 chars
omitted] (#51)
```

### Message 3: custom (blackhole-compaction-overlay)

```
Compaction: #5 in session (4 prior)

[Session State]
Checkpoint record: 01bb39c1369e
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Prepare for and then carry out the upcoming harness review once the user provides the final review instruction after the 18-batch preload.
Current state: The broad implementation map is complete, but no final review findings have yet been verified with exact line references. A likely major concern is append-mode growth: each new checkpoint summary appears to render all branch checkpoints, while compaction-chain replays every active segment. Suspected observer citation-validation and supersession-retention issues also need focused confirmation. Resume with narrow reads/greps of the suspect paths and relevant tests rather than repeating the full initial survey. [fixture C5-CP3]
Next actions:
- Inspect renderCheckpointCompactionSummary/renderCheckpointHistory and before-compact record collection to confirm whether every compaction re-renders all historical checkpoints; inspect buildAppendOnlyDetails/projectAppendOnlyContext to confirm active-segment replay and quantify the quadratic summary-growth risk.
- Inspect runCheckpointObserverPass and buildCoverageRange line by line: test whether complete=true advances to the last delivered source ID even when sourceEntryIds cites only a subset, contradicting cited-only coverage claims.
- Check whether observer state.supersededConstraints is persisted anywhere (record/delta/preamble/render); determine whether retired constraints and supersession rationale survive repeated observer passes and compactions.
- Trace manual /blackhole observer execution, activeCheckpointObserver registration, observerGraceTimeoutMs, cancellation, branch/generation checks, and agent-checkpoint rebasing with exact lines.
- Review threshold accounting, checkpoint scheduling, midRunCompaction:"off" hard backstop, idle cancellation, and config/env validation against their tests.
- Inspect deterministic hot-file ranking, digest truncation, summary/output budgets, and recall compatibility tests.
- Read focused tests to identify gaps and documentation contradictions; do not claim runtime behavior without execution.
- Deliver the required critical review with verified file/line references and explicitly note that no tests or shell commands were run.
- Fixture C5-CP3: inspect tests/source-chunking.test.ts and verify recall pointers
Constraints:
- Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
- Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
- Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
- Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
- If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- Fixture invariant C5-CP3: preserve exact recall anchors and work_docs/observations-live-review-checkpointed-compaction.md
In progress:
- Verifying suspected blocking issues and gathering exact line evidence.
- Checking tests/docs for mismatches and untested lifecycle cases.
Completed:
- Mapped the branch diff and located checkpoint source/tests.
- Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
- Read main compaction integrations, append-chain projection, context accounting, and configuration source.
- Fixture C5-CP3: The broad implementation map is complete, but no final review findings have yet been verified with exact line references. A likely major concern is append-mode growth: each new che
… [seed fixture excerpt truncated: 333 chars omitted]

[Deterministic State]
Timestamp: 2026-12-21 02:18

Working directory: /tmp/pi-blackhole-append-fixture-workspace

[Files — 12 of 12 touched; relative to /tmp/pi-blackhole-append-fixture-workspace; * = git-dirty]
- index.ts [pinned]
- src/om/checkpoint/self-compact.ts [pinned]
- src/om/checkpoint/types.ts [pinned]
- src/hooks/before-compact.ts [pinned]
- src/om/checkpoint/deterministic.ts
- /tmp/pi-blackhole-append-fixture-workspace
- src/core/unified-config.ts
- src/core/compaction-chain.ts
- src/core/config-env.ts
- src/pi-base/blackhole-settings.ts
- tests/checkpoint-render.test.ts
- docs/CONFIG.md [anchor]
```

### Message 4: custom (blackhole-compaction-tail)

```
----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
```
