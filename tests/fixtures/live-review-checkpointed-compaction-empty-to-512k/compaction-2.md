# Compaction 2 — 5b35785c

- Session: session.jsonl
- Compaction ID: 5b35785c
- Timestamp: 2026-12-20T21:39:00.038Z
- Line: 207
- Compaction number in session: 2 of 2 (at extraction time)
- firstKeptEntryId: 8b910c56
- Summary length: 20755 chars

---

Compaction: #2 in session (1 prior)

[Session State]
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Finish independent critical read-only review of feat/checkpointed-compaction at 62ec084 vs daea673
Current state: Static review is substantially complete and ready for final evidence assembly. Three strongest blocking candidates remain: (1) before-compact appends the uncovered-tail VCC fallback after checkpoint rendering and then prefix-truncates the combined summary, allowing a near-budget checkpoint summary to remove the only fallback representation of deleted uncovered entries; (2) checkpoint scalar strings and agent narrative have no character/token caps, so an oversized canonical preamble can make every future observer input budget non-positive and permanently wedge checkpointing; (3) collapsed history discards synthesized deltas while recall cannot retrieve om.checkpoint.recorded custom records, so advertised recall pointers cannot recover decisions/rationale or other omitted fields. Other issues are medium/test gaps, not confirmed blockers.
Next actions:
- Narrowly re-read `src/hooks/before-compact.ts` around summary/fallback assembly and final `fitTextToTokens` (grep points to summary handling near 1293), plus `src/om/checkpoint/render.ts:329-357` and `src/om/checkpoint/budget.ts:145-171`; cite the exact ordering that can truncate away `[Fallback Summary]`.
- Narrowly read `src/om/checkpoint/types.ts:168-220,340-410` (normalization/caps/narrative), `src/om/checkpoint/render.ts:92-137` (uncapped observer preamble), `src/om/checkpoint/observer.ts` around priorStateText/usableChunkTokens and `budget_exhausted`, and `src/om/checkpoint/budget.ts:85-100`; demonstrate why later passes cannot recover.
- Narrowly read `src/om/checkpoint/render.ts:139-230` and `src/core/load-messages.ts:182-210`, `src/core/global-indices.ts:15-18`, and recall source filtering; state precisely that raw message recall cannot reopen custom checkpoint records or reconstruct synthesized deltas.
- Collect final exact references for medium/test-gap items: manual `nextCheckpointDue` call in `src/commands/pi-vcc.ts`; `complete=true` full delivered coverage in observer/store/tests versus `CHANGELOG.md:5`; pendingSelfCompact sessionId-only storage and turn-end execution; `no_new_content` race; `tests/self-compact-trigger.test.ts:146-154` using `resume` rather than `off`.
- Deliver `Blocking issues`, `Medium concerns`, `Test gaps`, and `Verdict`; explicitly say no tests, shell commands, edits, or writes were run and distinguish statically verified findings from runtime risks.
Blocked:
- No runtime verification has been performed; permitted tools are read-only.
- Final review has not yet been delivered; candidate blocking findings still need final narrow source reads with exact line references.
Constraints:
- Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
- Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
- Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
- Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
- If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
In progress:
- Perform final narrow reads to lock exact file/line references for fallback truncation, oversized-preamble observer failure, and collapsed-history/recall loss.
- Verify exact lines for manual spacing bypass, complete/citation doc mismatch, branch-switch pending intent, and hard-backstop test before drafting.
- Draft and deliver the required evidence-backed review.
Completed:
- Mapped the branch diff and located checkpoint source/tests.
- Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
- Read main compaction integrations, append-chain projection, context accounting, and configuration source.
- Reviewed focused checkpoint, self-compact, idle, eval, file-index, recall, digest, and context-accounting tests; most test outputs were truncated and should be re-read narrowly where needed.
- Mapped branch diff and read checkpoint implementation, integrations, scheduling, rendering, storage, recall, context accounting, file attribution, tests, and relevant Pi host docs.
- Confirmed host `/tree` stays within one session without normal session replacement; confirmed Runtime is constructed per extension factory.
- Established that `complete=true` means all delivered entries, not only model-cited IDs, and tests codify this; docs overstate cited-only coverage.
- Identified manual observer-spacing bypass, no_new_content/notice race, stale pending-self-compact branch-switch risk, and hard-backstop test mismatch.

[Checkpoint History]
Latest [Session State] is canonical; newer checkpoints supersede conflicting older deltas.
### Checkpoint 1 (observer) @ #1-40
- Tests not run: No runtime tests, shell commands, edits, or writes have been performed; review is static and read-only.; Review response has not been delivered yet.

### Checkpoint 2 (observer) @ #41-94
- Rejected approaches:
  - Rejected treating append-mode summary growth as an automatic quadratic blocker: ordinary pressure/saving-triggered rebasing bounds the chain.
  - Rejected assuming custom checkpoint records are recallable: load-messages.ts counts only type == message entries, and ledger recall SOURCE_TYPES excludes custom checkpoint records.
- Important events:
  - Static review identified three candidate blocking correctness issues still needing exact line verification: (1) before-compact appends the uncovered-tail fallback after checkpoint/history/deterministic content and then prefix-truncates the whole summary, so a near-budget summary can discard the only fallback representation of deleted uncovered entries; (2) checkpoint scalar strings and agent self_compact narrative have no length caps, so an oversized handoff can make renderObserverPreamble/priorStateText exceed every future observer input budget and permanently wedge checkpointing; (3) history beyond MAX_COLLAPSED_SKELETONS drops older decisions/rejected approaches from the visible summary, while recall loads only message entries and cannot reopen om.checkpoint.recorded custom records, making the advertised recall fallback unable to recover those synthesized deltas.
  - Rejected quadratic append-summary-growth concern: append rebasing normally bounds active segments when chain exceeds floor(W/8) and saving is useful; do not report unbounded quadratic growth without counterevidence.
  - openQuestions
  - rejectedApproaches
  - verification
  - testsFailed
  - testsNotRun
  - testsPassed
- Tests not run: No tests or shell commands were run; all findings remain static.; The test named hard-threshold backstop compacts at turn_end without any self_compact call sets midRunCompaction = 'resume', not 'off', so it does not verify the off hard backstop.
- Open questions:
  - Does the Pi host ever change the branch within the same session ID without a lifecycle/dispose event? PendingSelfCompact stores only sessionId, so if it does, a queued self-compact can execute on a different branch.
  - Is no_new_content self_compact rejection intentional when an observer checkpoint near the threshold already covers all entries? This can prevent cooperative compaction despite the preparation notice.
  - Does observer complete=true intentionally mean coverage through the last delivered entry regardless of which IDs the model cites? Docs call this cited-only coverage, but code/tests need reconciliation.

### Checkpoint 3 (observer) @ #95,#97-184
- Rejected approaches:
  - Do not report global Runtime single-flight across ordinary Pi sessions as blocking: a Runtime is created per extension factory and normal session replacement reloads extensions; cross-session sharing is unverified.
  - Do not report `complete=true` as skipping unseen delivered content: the model receives the full delivered chunk, and tests intentionally cover all delivered IDs. The real issue is false exact-citation claims in docs/anchors.
  - Do not report legacy provider usage across normal model switches as confirmed: persisted `model_change` entries invalidate it under documented host behavior.
- Important events:
  - Host documentation confirms `/tree` navigates within the same session file and does not imply session_start/session_shutdown, while Runtime only disposes pending work on lifecycle/session-identity changes. A pending self_compact left after backoff/failure can therefore survive an idle branch switch and later execute its old-branch handoff on the new branch. Exact interactive sequence remains unverified; report as a lifecycle risk/test gap.
  - The Runtime global-single-flight concern is not established as a production cross-session bug: `index.ts` constructs `new Runtime()` inside the extension factory, and normal Pi session replacement recreates extensions. Runtime slots are shared only within one runtime; mention residual risk/test gap for embeddings that share one, not a confirmed blocker.
  - `complete=true` coverage is intentionally broader than model citations: `buildCoverageRange` uses every delivered source ID, and `tests/checkpoint-observer-pass.test.ts` explicitly codifies full-chunk coverage even when the model cites only the first entry. `CHANGELOG.md:5` nevertheless claims coverage advances only over validated cited entries, and source-anchor docs call anchors exact citations. Treat this as a documentation/auditability mismatch, not proven data loss.
  - Manual `/blackhole` calls `nextCheckpointDue(entries, runtime.config, ctx.model)` without the observer-budget spacing options used by auto trigger (`src/commands/pi-vcc.ts:206-213`). Once fraction slots are exhausted, manual mode can skip checkpointing despite a backlog that automatic spacing would have processed.
  - `self_compact` rejects `no_new_content` when an observer checkpoint covers the tip. A background observer launched after the preparation notice can finish before the agent calls self_compact, making the notice's required action fail even though context remains below the hard threshold.
  - Legacy provider-usage concern is not confirmed under documented Pi semantics: normal model switches persist `model_change`, and current-host assistant messages carry model identity. Residual gaps are partially attributed legacy usage (one of provider/model missing) and virtual models whose assistant usage names the underlying physical model rather than the active virtual identity.
  - File attribution remains heuristic: path-bearing MCP/custom tools and shell/native mutations are covered, but arbitrary tool schemas, indirect mutations, and unsupported shell forms cannot be exhaustively attributed. Keep as a limitation/test gap unless a concrete false attribution is found.
  - The hard-threshold-off test is real but mislabeled relative to prior handoff: `tests/self-compact-trigger.test.ts:146-154` sets `midRunCompaction = "resume"`, not `"off"`; production inline-mode logic appears to allow `off`, so this is a test gap rather than a demonstrated failure.
- Tests not run: No tests, shell commands, edits, or writes were performed; review remains static/read-only.; Final review response has not been delivered.; Exact narrow line-number verification of the three blocking findings is still pending before drafting.
- Open questions:
  - After final narrow line verification, should the collapsed-history recall gap and oversized-preamble wedge be presented as three blocking findings, with branch-switch and complete/citation mismatch as medium/test-gap items?
  - Does any supported retrieval path outside recall read `om.checkpoint.recorded` custom records? Current evidence says no; final wording should avoid claiming raw source recall can reconstruct synthesized deltas.

### Checkpoint 4 (agent) @ #185-192
- Narrative: Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed.
- Decisions:
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk
  - Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it
- Rejected approaches:
  - Do not claim normal Pi model switches reuse legacy usage: host persists model_change and the code rejects it
  - Do not claim observer/self-compact writers are unserialized: grace wait plus branch snapshot checks cover the same-session paths
- Important events:
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed.
- Tests passed: static source/test inspection only — no tests executed

[Deterministic State]
Timestamp: 2026-12-20 22:38

Working directory: /tmp/pi-blackhole-live-v2/workspace

Git:
Branch: feat/checkpointed-compaction
HEAD: 62ec084
Working tree: dirty
Untracked:
?? REVIEW_DIFF.patch
Recent commits:
62ec084 feat(compaction): serialize checkpoints and bound handoff state
7d6f584 feat(compaction): add deterministic hot-file index for checkpoints
6a9b722 docs(review): note image serialization future plan and issue
ee657b6 docs(review): record live checkpoint observations and preserve review response
315a437 docs(changelog): record headless review harness and checkpoint fixture
21fcc26 feat(compaction): add headless review harness and live checkpoint fixtures
ab7d401 feat(compaction): harden self-compact, add idle compaction and eval harness
cf78c8d feat(compaction): show session compaction ordinal and add extraction script

[Files — 20 of 82 touched; relative to /tmp/pi-blackhole-live-v2/workspace; * = git-dirty]
- * REVIEW_DIFF.patch [pinned]
- src/hooks/before-compact.ts [pinned]
- tests [pinned]
- src/om/checkpoint/render.ts [pinned]
- src/om/runtime.ts [pinned]
- tests/self-compact-trigger.test.ts [pinned]
- src/om/checkpoint/observer.ts [pinned]
- src/om/checkpoint/types.ts [pinned]
- index.ts [pinned]
- src/core/global-indices.ts [pinned]
- src/commands/pi-vcc.ts [pinned]
- src/om/compaction-trigger.ts [pinned]
- src/om/checkpoint/self-compact.ts [pinned]
- src/om/checkpoint/budget.ts [pinned]
- src/om/checkpoint/store.ts [pinned]
- src/core/load-messages.ts [pinned]
- /tmp/pi-blackhole-live-v2/workspace
- src/extract/file-touch.ts
- work_docs/plan-checkpointed-compaction-rework.md [anchor]
- work_docs/observations-live-review-checkpointed-compaction.md [anchor]
(+62 more touched; use git status or recall)

----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
