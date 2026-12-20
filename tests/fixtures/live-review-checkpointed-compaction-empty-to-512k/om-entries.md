# OM / checkpoint entries — session.jsonl

- Session: session.jsonl
- Extracted entries: 4
- Counts: om.checkpoint.recorded: 4

## 1. om.checkpoint.recorded — entry e5cfc00f

- Line: 54
- Entry ID: e5cfc00f
- Parent ID: 86ae634e
- Timestamp: 2026-12-20T21:34:40.389Z
- Record ID: 2bdbfb84b29f
- Sequence: 1
- Source: observer
- Compaction cycle: 0
- Covers from: 0bb42d74
- Covers up to: d4fd11cf
- Source entry IDs (40): 0bb42d74, 6f1f9ca5, 9aebf88e, f6ee7511, f790e216, 461f0d07, 63928f4c, a308ef10, 12fbd95d, 49600f7a, 4ac096da, cfd0eb0c, 22416da6, 8e99b776, d9003681, efee13cb, f3432a13, d615f448, 9ad14dea, afb17e63, c6216e30, 1b478641, aaeb3f93, a0fa9b18, 75b0e36e, 5ab9dff4, 3fcacb1f, a91baa89, aaa4a5c5, 3a3a1849, b12b5546, bba91362, e4881c91, 38c15fce, f626bdae, 308f68be, c5bd8268, b53304e0, d0d1c058, d4fd11cf
- Model: stepfun/step-5
- Thinking: low

### State

- **Objective:** Perform an independent, critical, read-only bug review of the checkpointed-compaction branch and finish with evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict.
- **Current State:** The broad implementation map is complete, but no final review findings have yet been verified with exact line references. A likely major concern is append-mode growth: each new checkpoint summary appears to render all branch checkpoints, while compaction-chain replays every active segment. Suspected observer citation-validation and supersession-retention issues also need focused confirmation. Resume with narrow reads/greps of the suspect paths and relevant tests rather than repeating the full initial survey.
- **Next Actions:**
  - Inspect renderCheckpointCompactionSummary/renderCheckpointHistory and before-compact record collection to confirm whether every compaction re-renders all historical checkpoints; inspect buildAppendOnlyDetails/projectAppendOnlyContext to confirm active-segment replay and quantify the quadratic summary-growth risk.
  - Inspect runCheckpointObserverPass and buildCoverageRange line by line: test whether complete=true advances to the last delivered source ID even when sourceEntryIds cites only a subset, contradicting cited-only coverage claims.
  - Check whether observer state.supersededConstraints is persisted anywhere (record/delta/preamble/render); determine whether retired constraints and supersession rationale survive repeated observer passes and compactions.
  - Trace manual /blackhole observer execution, activeCheckpointObserver registration, observerGraceTimeoutMs, cancellation, branch/generation checks, and agent-checkpoint rebasing with exact lines.
  - Review threshold accounting, checkpoint scheduling, midRunCompaction:"off" hard backstop, idle cancellation, and config/env validation against their tests.
  - Inspect deterministic hot-file ranking, digest truncation, summary/output budgets, and recall compatibility tests.
  - Read focused tests to identify gaps and documentation contradictions; do not claim runtime behavior without execution.
  - Deliver the required critical review with verified file/line references and explicitly note that no tests or shell commands were run.
- **Constraints:**
  - Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
  - Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
  - Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
  - Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
  - If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- **In Progress:**
  - Verifying suspected blocking issues and gathering exact line evidence.
  - Checking tests/docs for mismatches and untested lifecycle cases.
- **Completed:**
  - Mapped the branch diff and located checkpoint source/tests.
  - Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
  - Read main compaction integrations, append-chain projection, context accounting, and configuration source.

### Delta

- **testsNotRun:** No runtime tests, shell commands, edits, or writes have been performed; review is static and read-only.; Review response has not been delivered yet.

## 2. om.checkpoint.recorded — entry 7b36621f

- Line: 102
- Entry ID: 7b36621f
- Parent ID: 36fde5f5
- Timestamp: 2026-12-20T21:35:30.808Z
- Record ID: 8dbf32932053
- Sequence: 2
- Source: observer
- Compaction cycle: 0
- Covers from: f276a776
- Covers up to: 36fde5f5
- Source entry IDs (54): f276a776, cc6973b0, b91cc2ba, ddcdc1d3, 72ba9ae7, 3ade2e79, 86ec6ea6, 291a3f94, 86ae634e, a3e1b01a, d7a83d11, 5e60a0f8, 9b2379e5, e6cf2abe, 26a7dc9c, f8e187a4, af2ff192, c75bd80b, a40b0113, aa8007d1, 3c8e902d, ab5d125f, 346c59c9, dfb82a35, c3fd05d0, ad3ca0cc, 7c3f7a37, 73e550a5, e9cdc580, 7f78c0d0, 1e718933, c9140019, 0fffd0ac, f08a568f, ca166e9b, 7c3caa1b, 1715c3bd, f46f190f, 7b53fd71, f72c587b, 118acf2d, eadf1fc5, 93cd12ac, 40beb12b, edd58e83, eee2db87, d6d2cf9d, 37d14061, f0058ba9, 118c6f48, 7d28a10d, e4a6ddce, 70b3073b, 36fde5f5
- Model: stepfun/step-5
- Thinking: low

### State

- **Objective:** Perform an independent, critical, read-only bug review of the checkpointed-compaction branch and finish with evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict.
- **Current State:** Implementation and focused test survey is complete enough to draft the review, but candidate blocking findings still need exact file/line evidence. Strongest candidates: uncovered-tail fallback can be prefix-truncated away; unbounded checkpoint scalar/agent narrative strings can permanently exhaust future observer input budgets; collapsed old checkpoint decisions/rejected approaches are not recoverable through recall because recall excludes custom checkpoint records. A separate branch-safety concern exists if same-session branch changes do not trigger lifecycle disposal. No runtime verification has been performed.
- **Next Actions:**
  - Narrowly re-read src/hooks/before-compact.ts summary assembly/fallback/cap order and src/om/checkpoint/render.ts fitTextToTokens usage; verify and line-reference the fallback-truncation finding.
  - Narrowly inspect self-compact schema/buildAgentCheckpoint, checkpoint normalization/scalar handling, renderObserverPreamble, and observer input-budget failure path to confirm unbounded narrative/state can wedge later observer passes.
  - Inspect renderCheckpointHistory/renderCollapsedHistory and recall loading/search paths to establish whether omitted old deltas have any supported retrieval path; avoid overstating raw source recall as delta recovery.
  - Re-read runCheckpointObserverPass/buildCoverageRange and supersession render/store paths; determine whether complete=true through last delivered ID and supersededConstraints persistence match the documented contract.
  - Check pendingSelfCompact branch/generation behavior and same-session branch-switch host semantics if source evidence permits; otherwise clearly label it a test gap/unverified risk.
  - Gather exact references for medium findings: manual observer spacing bypass, self_compact no_new_content near threshold, model-switch legacy usage handling, global runtime single-flight across sessions, and MCP/path file-attribution limitations.
  - Finish tests/docs pass and deliver evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict; explicitly state no tests/shell commands were run.
- **Constraints:**
  - Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
  - Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
  - Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
  - Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
  - If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- **In Progress:**
  - Confirm candidate blocking issues with narrow source reads and exact line references.
  - Verify supersession persistence and observer citation/coverage semantics.
  - Check remaining docs/tests for concrete contradictions and test gaps before drafting final review.
- **Completed:**
  - Mapped the branch diff and located checkpoint source/tests.
  - Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
  - Read main compaction integrations, append-chain projection, context accounting, and configuration source.
  - Reviewed focused checkpoint, self-compact, idle, eval, file-index, recall, digest, and context-accounting tests; most test outputs were truncated and should be re-read narrowly where needed.

### Delta

- **Rejected Approaches:**
  - Rejected treating append-mode summary growth as an automatic quadratic blocker: ordinary pressure/saving-triggered rebasing bounds the chain.
  - Rejected assuming custom checkpoint records are recallable: load-messages.ts counts only type == message entries, and ledger recall SOURCE_TYPES excludes custom checkpoint records.
- **Important Events:**
  - Static review identified three candidate blocking correctness issues still needing exact line verification: (1) before-compact appends the uncovered-tail fallback after checkpoint/history/deterministic content and then prefix-truncates the whole summary, so a near-budget summary can discard the only fallback representation of deleted uncovered entries; (2) checkpoint scalar strings and agent self_compact narrative have no length caps, so an oversized handoff can make renderObserverPreamble/priorStateText exceed every future observer input budget and permanently wedge checkpointing; (3) history beyond MAX_COLLAPSED_SKELETONS drops older decisions/rejected approaches from the visible summary, while recall loads only message entries and cannot reopen om.checkpoint.recorded custom records, making the advertised recall fallback unable to recover those synthesized deltas.
  - Rejected quadratic append-summary-growth concern: append rebasing normally bounds active segments when chain exceeds floor(W/8) and saving is useful; do not report unbounded quadratic growth without counterevidence.
  - openQuestions
  - rejectedApproaches
  - verification
  - testsFailed
  - testsNotRun
  - testsPassed
- **Open Questions:**
  - Does the Pi host ever change the branch within the same session ID without a lifecycle/dispose event? PendingSelfCompact stores only sessionId, so if it does, a queued self-compact can execute on a different branch.
  - Is no_new_content self_compact rejection intentional when an observer checkpoint near the threshold already covers all entries? This can prevent cooperative compaction despite the preparation notice.
  - Does observer complete=true intentionally mean coverage through the last delivered entry regardless of which IDs the model cites? Docs call this cited-only coverage, but code/tests need reconciliation.
- **testsNotRun:** No tests or shell commands were run; all findings remain static.; The test named hard-threshold backstop compacts at turn_end without any self_compact call sets midRunCompaction = 'resume', not 'off', so it does not verify the off hard backstop.

## 3. om.checkpoint.recorded — entry 50e95120

- Line: 195
- Entry ID: 50e95120
- Parent ID: 850b1a4a
- Timestamp: 2026-12-20T21:38:52.567Z
- Record ID: b482d7dbef0d
- Sequence: 3
- Source: observer
- Compaction cycle: 1
- Covers from: 0330b23f
- Covers up to: 850b1a4a
- Source entry IDs (89): 0330b23f, 2ff50521, f5c37ea2, 34c65deb, e278560b, 31fca2d1, 34c6b9a5, 71507e23, ed52365d, f30dfd4e, 07a889ac, 61ea3dbf, be925d40, 371e1a64, 657734ad, eae11321, 7bf157fe, 20ad3c07, 21e0d99d, fa16b2c6, 120424b6, 258bf9ef, 878edfc8, 2c040122, 47317d5b, 71de532b, c717976f, 00e58f67, f7a05c00, 36ca3707, 5da99d3c, abc66d0e, 166e4beb, 7eb4af46, bd03e86b, 085a4ed7, 1185896a, 023429a4, 9773f8ec, a3dfa468, 4e81b799, adabc029, 3967d70a, 36131e28, 7a48ee33, bf17c637, 15e2534f, 029cd181, 07f6ee9c, 2aca738f, 29efbae1, d4cc1f22, 7929502e, 7b0be940, d67f78ef, cc56f72b, 0e682c3e, 33bf30bb, 6f7ce472, dd70596b, bc74eef9, 2764d7ea, 9dbe2662, 65232d9e, 6db35bb4, 93664579, 35cf7c38, 5d61bd84, 69a50b66, 31a531f1, 45ef3011, 4c9afaf9, 96f58001, 4159312d, 733f424c, 83918592, de832bad, c4abcbf4, 136cfc51, 47395421, 2a3b65b3, ff1c92a4, f5e72b67, ca4de03b, 10040433, 4a54a8ba, 101d26d0, 9d5c8a7e, 850b1a4a
- Model: stepfun/step-5
- Thinking: low

### State

- **Objective:** Complete an independent, critical, read-only bug review of feat/checkpointed-compaction at 62ec084 against daea673 and deliver evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict.
- **Current State:** Static review is substantially complete and ready for final evidence assembly. Three strongest blocking candidates remain: (1) before-compact appends the uncovered-tail VCC fallback after checkpoint rendering and then prefix-truncates the combined summary, allowing a near-budget checkpoint summary to remove the only fallback representation of deleted uncovered entries; (2) checkpoint scalar strings and agent narrative have no character/token caps, so an oversized canonical preamble can make every future observer input budget non-positive and permanently wedge checkpointing; (3) collapsed history discards synthesized deltas while recall cannot retrieve om.checkpoint.recorded custom records, so advertised recall pointers cannot recover decisions/rationale or other omitted fields. Other issues are medium/test gaps, not confirmed blockers.
- **Next Actions:**
  - Narrowly re-read `src/hooks/before-compact.ts` around summary/fallback assembly and final `fitTextToTokens` (grep points to summary handling near 1293), plus `src/om/checkpoint/render.ts:329-357` and `src/om/checkpoint/budget.ts:145-171`; cite the exact ordering that can truncate away `[Fallback Summary]`.
  - Narrowly read `src/om/checkpoint/types.ts:168-220,340-410` (normalization/caps/narrative), `src/om/checkpoint/render.ts:92-137` (uncapped observer preamble), `src/om/checkpoint/observer.ts` around priorStateText/usableChunkTokens and `budget_exhausted`, and `src/om/checkpoint/budget.ts:85-100`; demonstrate why later passes cannot recover.
  - Narrowly read `src/om/checkpoint/render.ts:139-230` and `src/core/load-messages.ts:182-210`, `src/core/global-indices.ts:15-18`, and recall source filtering; state precisely that raw message recall cannot reopen custom checkpoint records or reconstruct synthesized deltas.
  - Collect final exact references for medium/test-gap items: manual `nextCheckpointDue` call in `src/commands/pi-vcc.ts`; `complete=true` full delivered coverage in observer/store/tests versus `CHANGELOG.md:5`; pendingSelfCompact sessionId-only storage and turn-end execution; `no_new_content` race; `tests/self-compact-trigger.test.ts:146-154` using `resume` rather than `off`.
  - Deliver `Blocking issues`, `Medium concerns`, `Test gaps`, and `Verdict`; explicitly say no tests, shell commands, edits, or writes were run and distinguish statically verified findings from runtime risks.
- **Blocked:**
  - No runtime verification has been performed; permitted tools are read-only.
  - Final review has not yet been delivered; candidate blocking findings still need final narrow source reads with exact line references.
- **Constraints:**
  - Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
  - Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
  - Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
  - Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
  - If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- **In Progress:**
  - Perform final narrow reads to lock exact file/line references for fallback truncation, oversized-preamble observer failure, and collapsed-history/recall loss.
  - Verify exact lines for manual spacing bypass, complete/citation doc mismatch, branch-switch pending intent, and hard-backstop test before drafting.
  - Draft and deliver the required evidence-backed review.
- **Completed:**
  - Mapped the branch diff and located checkpoint source/tests.
  - Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
  - Read main compaction integrations, append-chain projection, context accounting, and configuration source.
  - Reviewed focused checkpoint, self-compact, idle, eval, file-index, recall, digest, and context-accounting tests; most test outputs were truncated and should be re-read narrowly where needed.
  - Mapped branch diff and read checkpoint implementation, integrations, scheduling, rendering, storage, recall, context accounting, file attribution, tests, and relevant Pi host docs.
  - Confirmed host `/tree` stays within one session without normal session replacement; confirmed Runtime is constructed per extension factory.
  - Established that `complete=true` means all delivered entries, not only model-cited IDs, and tests codify this; docs overstate cited-only coverage.
  - Identified manual observer-spacing bypass, no_new_content/notice race, stale pending-self-compact branch-switch risk, and hard-backstop test mismatch.

### Delta

- **Rejected Approaches:**
  - Do not report global Runtime single-flight across ordinary Pi sessions as blocking: a Runtime is created per extension factory and normal session replacement reloads extensions; cross-session sharing is unverified.
  - Do not report `complete=true` as skipping unseen delivered content: the model receives the full delivered chunk, and tests intentionally cover all delivered IDs. The real issue is false exact-citation claims in docs/anchors.
  - Do not report legacy provider usage across normal model switches as confirmed: persisted `model_change` entries invalidate it under documented host behavior.
- **Important Events:**
  - Host documentation confirms `/tree` navigates within the same session file and does not imply session_start/session_shutdown, while Runtime only disposes pending work on lifecycle/session-identity changes. A pending self_compact left after backoff/failure can therefore survive an idle branch switch and later execute its old-branch handoff on the new branch. Exact interactive sequence remains unverified; report as a lifecycle risk/test gap.
  - The Runtime global-single-flight concern is not established as a production cross-session bug: `index.ts` constructs `new Runtime()` inside the extension factory, and normal Pi session replacement recreates extensions. Runtime slots are shared only within one runtime; mention residual risk/test gap for embeddings that share one, not a confirmed blocker.
  - `complete=true` coverage is intentionally broader than model citations: `buildCoverageRange` uses every delivered source ID, and `tests/checkpoint-observer-pass.test.ts` explicitly codifies full-chunk coverage even when the model cites only the first entry. `CHANGELOG.md:5` nevertheless claims coverage advances only over validated cited entries, and source-anchor docs call anchors exact citations. Treat this as a documentation/auditability mismatch, not proven data loss.
  - Manual `/blackhole` calls `nextCheckpointDue(entries, runtime.config, ctx.model)` without the observer-budget spacing options used by auto trigger (`src/commands/pi-vcc.ts:206-213`). Once fraction slots are exhausted, manual mode can skip checkpointing despite a backlog that automatic spacing would have processed.
  - `self_compact` rejects `no_new_content` when an observer checkpoint covers the tip. A background observer launched after the preparation notice can finish before the agent calls self_compact, making the notice's required action fail even though context remains below the hard threshold.
  - Legacy provider-usage concern is not confirmed under documented Pi semantics: normal model switches persist `model_change`, and current-host assistant messages carry model identity. Residual gaps are partially attributed legacy usage (one of provider/model missing) and virtual models whose assistant usage names the underlying physical model rather than the active virtual identity.
  - File attribution remains heuristic: path-bearing MCP/custom tools and shell/native mutations are covered, but arbitrary tool schemas, indirect mutations, and unsupported shell forms cannot be exhaustively attributed. Keep as a limitation/test gap unless a concrete false attribution is found.
  - The hard-threshold-off test is real but mislabeled relative to prior handoff: `tests/self-compact-trigger.test.ts:146-154` sets `midRunCompaction = "resume"`, not `"off"`; production inline-mode logic appears to allow `off`, so this is a test gap rather than a demonstrated failure.
- **Open Questions:**
  - After final narrow line verification, should the collapsed-history recall gap and oversized-preamble wedge be presented as three blocking findings, with branch-switch and complete/citation mismatch as medium/test-gap items?
  - Does any supported retrieval path outside recall read `om.checkpoint.recorded` custom records? Current evidence says no; final wording should avoid claiming raw source recall can reconstruct synthesized deltas.
- **testsNotRun:** No tests, shell commands, edits, or writes were performed; review remains static/read-only.; Final review response has not been delivered.; Exact narrow line-number verification of the three blocking findings is still pending before drafting.

## 4. om.checkpoint.recorded — entry f1113230

- Line: 206
- Entry ID: f1113230
- Parent ID: bc7d9711
- Timestamp: 2026-12-20T21:38:59.940Z
- Record ID: e080f8b4c49c
- Sequence: 4
- Source: agent
- Compaction cycle: 1
- Covers from: 8b910c56
- Covers up to: bc7d9711
- Source entry IDs (8): 8b910c56, 148e8eb1, d282e48c, c791281f, f97d6eb0, 00fb2504, e5d0e57c, bc7d9711

### Narrative

Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed.

### State

- **Objective:** Finish independent critical read-only review of feat/checkpointed-compaction at 62ec084 vs daea673
- **Current State:** Static review is substantially complete and ready for final evidence assembly. Three strongest blocking candidates remain: (1) before-compact appends the uncovered-tail VCC fallback after checkpoint rendering and then prefix-truncates the combined summary, allowing a near-budget checkpoint summary to remove the only fallback representation of deleted uncovered entries; (2) checkpoint scalar strings and agent narrative have no character/token caps, so an oversized canonical preamble can make every future observer input budget non-positive and permanently wedge checkpointing; (3) collapsed history discards synthesized deltas while recall cannot retrieve om.checkpoint.recorded custom records, so advertised recall pointers cannot recover decisions/rationale or other omitted fields. Other issues are medium/test gaps, not confirmed blockers.
- **Next Actions:**
  - Narrowly re-read `src/hooks/before-compact.ts` around summary/fallback assembly and final `fitTextToTokens` (grep points to summary handling near 1293), plus `src/om/checkpoint/render.ts:329-357` and `src/om/checkpoint/budget.ts:145-171`; cite the exact ordering that can truncate away `[Fallback Summary]`.
  - Narrowly read `src/om/checkpoint/types.ts:168-220,340-410` (normalization/caps/narrative), `src/om/checkpoint/render.ts:92-137` (uncapped observer preamble), `src/om/checkpoint/observer.ts` around priorStateText/usableChunkTokens and `budget_exhausted`, and `src/om/checkpoint/budget.ts:85-100`; demonstrate why later passes cannot recover.
  - Narrowly read `src/om/checkpoint/render.ts:139-230` and `src/core/load-messages.ts:182-210`, `src/core/global-indices.ts:15-18`, and recall source filtering; state precisely that raw message recall cannot reopen custom checkpoint records or reconstruct synthesized deltas.
  - Collect final exact references for medium/test-gap items: manual `nextCheckpointDue` call in `src/commands/pi-vcc.ts`; `complete=true` full delivered coverage in observer/store/tests versus `CHANGELOG.md:5`; pendingSelfCompact sessionId-only storage and turn-end execution; `no_new_content` race; `tests/self-compact-trigger.test.ts:146-154` using `resume` rather than `off`.
  - Deliver `Blocking issues`, `Medium concerns`, `Test gaps`, and `Verdict`; explicitly say no tests, shell commands, edits, or writes were run and distinguish statically verified findings from runtime risks.
- **Blocked:**
  - No runtime verification has been performed; permitted tools are read-only.
  - Final review has not yet been delivered; candidate blocking findings still need final narrow source reads with exact line references.
- **Constraints:**
  - Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
  - Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
  - Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
  - Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
  - If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
- **In Progress:**
  - Perform final narrow reads to lock exact file/line references for fallback truncation, oversized-preamble observer failure, and collapsed-history/recall loss.
  - Verify exact lines for manual spacing bypass, complete/citation doc mismatch, branch-switch pending intent, and hard-backstop test before drafting.
  - Draft and deliver the required evidence-backed review.
- **Completed:**
  - Mapped the branch diff and located checkpoint source/tests.
  - Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
  - Read main compaction integrations, append-chain projection, context accounting, and configuration source.
  - Reviewed focused checkpoint, self-compact, idle, eval, file-index, recall, digest, and context-accounting tests; most test outputs were truncated and should be re-read narrowly where needed.
  - Mapped branch diff and read checkpoint implementation, integrations, scheduling, rendering, storage, recall, context accounting, file attribution, tests, and relevant Pi host docs.
  - Confirmed host `/tree` stays within one session without normal session replacement; confirmed Runtime is constructed per extension factory.
  - Established that `complete=true` means all delivered entries, not only model-cited IDs, and tests codify this; docs overstate cited-only coverage.
  - Identified manual observer-spacing bypass, no_new_content/notice race, stale pending-self-compact branch-switch risk, and hard-backstop test mismatch.

### Delta

- **Decisions:**
  - Treat fallback truncation, unbounded observer preamble, and non-recallable collapsed checkpoint deltas as blocking; downgrade cross-session Runtime contention to unverified conditional risk
  - Treat complete=true full-delivered coverage as a documentation/auditing mismatch, not unseen-entry data loss, because the whole chunk was delivered and tests codify it
- **Rejected Approaches:**
  - Do not claim normal Pi model switches reuse legacy usage: host persists model_change and the code rejects it
  - Do not claim observer/self-compact writers are unserialized: grace wait plus branch snapshot checks cover the same-session paths
- **Important Events:**
  - Continue the read-only review to final delivery. Three blocking findings are now statically verified: (1) before-compact appends the uncovered-tail VCC fallback after an already-capped checkpoint summary, then prefix-fits the combined text, so a near-budget checkpoint can discard the only summary of uncovered entries (src/hooks/before-compact.ts:1006-1046; src/om/checkpoint/render.ts:332-359; src/om/checkpoint/budget.ts:145-171); (2) checkpoint scalar/list-item strings and agent narrative have no length bounds (src/om/checkpoint/types.ts:168-232,272-295,400-407), while renderObserverPreamble emits latest state plus three full deltas unbounded (src/om/checkpoint/render.ts:92-106) and observer passes return observer_input_budget_exhausted without trying a larger fallback when the preamble consumes the budget (src/om/checkpoint/observer.ts:405-447), permanently wedging future checkpointing; (3) collapsed history drops all but decisions/rejected approaches and points to recall (src/om/checkpoint/render.ts:139-181), but recall loads only type=message entries (src/core/load-messages.ts:182-205; src/core/global-indices.ts:15-17) and cannot open om.checkpoint.recorded custom records, so synthesized omitted deltas are not recoverable. Next: gather any remaining exact line refs, then deliver Blocking issues, Medium concerns, Test gaps, Verdict, explicitly stating no tests/shell were run. Medium candidates verified: manual /blackhole calls nextCheckpointDue without observerSpacingTokens (src/commands/pi-vcc.ts:214-221), bypassing spacing after fraction slots; self_compact rejects no_new_content before threshold handling (src/om/checkpoint/self-compact.ts:268-283), so a notice can race a completed observer and leave only the hard backstop; same-session /tree emits session_tree rather than session_start/shutdown, while PendingSelfCompact is keyed only by sessionId (src/om/compaction-trigger.ts:221-300; src/om/runtime.ts:388-414), leaving stale-intent branch-switch risk; complete=true stores all delivered IDs rather than exact model citations (src/om/checkpoint/store.ts:171-188; src/om/checkpoint/observer.ts:488-490), contradicting 'exact cited' docs though tests explicitly codify full-chunk semantics; constraints older than the newest 24 are silently evicted without supersession (src/om/checkpoint/types.ts:322-357); file attribution is heuristic and move redirects are applied across all history, potentially misattributing recreated paths. Global Runtime single-flight across sessions is not confirmed as a production bug: index.ts creates a Runtime per extension factory and host session replacement reloads extensions; retain only as a conditional/test-gap risk. Legacy provider usage rejection works for documented model_change entries; partially metadata-less legacy messages and virtual-model physical/selection mismatches remain test gaps. No runtime verification performed.
- **testsPassed:** static source/test inspection only — no tests executed

