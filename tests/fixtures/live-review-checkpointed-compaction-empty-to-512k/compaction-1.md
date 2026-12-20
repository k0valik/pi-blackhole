# Compaction 1 — 7220d875

- Session: session.jsonl
- Compaction ID: 7220d875
- Timestamp: 2026-12-20T21:35:30.933Z
- Line: 103
- Compaction number in session: 1 of 2 (at extraction time)
- firstKeptEntryId: eee2db87
- Summary length: 8606 chars

---

Compaction: #1 in session (first)

[Session State]
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Perform an independent, critical, read-only bug review of the checkpointed-compaction branch and finish with evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict.
Current state: Implementation and focused test survey is complete enough to draft the review, but candidate blocking findings still need exact file/line evidence. Strongest candidates: uncovered-tail fallback can be prefix-truncated away; unbounded checkpoint scalar/agent narrative strings can permanently exhaust future observer input budgets; collapsed old checkpoint decisions/rejected approaches are not recoverable through recall because recall excludes custom checkpoint records. A separate branch-safety concern exists if same-session branch changes do not trigger lifecycle disposal. No runtime verification has been performed.
Next actions:
- Narrowly re-read src/hooks/before-compact.ts summary assembly/fallback/cap order and src/om/checkpoint/render.ts fitTextToTokens usage; verify and line-reference the fallback-truncation finding.
- Narrowly inspect self-compact schema/buildAgentCheckpoint, checkpoint normalization/scalar handling, renderObserverPreamble, and observer input-budget failure path to confirm unbounded narrative/state can wedge later observer passes.
- Inspect renderCheckpointHistory/renderCollapsedHistory and recall loading/search paths to establish whether omitted old deltas have any supported retrieval path; avoid overstating raw source recall as delta recovery.
- Re-read runCheckpointObserverPass/buildCoverageRange and supersession render/store paths; determine whether complete=true through last delivered ID and supersededConstraints persistence match the documented contract.
- Check pendingSelfCompact branch/generation behavior and same-session branch-switch host semantics if source evidence permits; otherwise clearly label it a test gap/unverified risk.
- Gather exact references for medium findings: manual observer spacing bypass, self_compact no_new_content near threshold, model-switch legacy usage handling, global runtime single-flight across sessions, and MCP/path file-attribution limitations.
- Finish tests/docs pass and deliver evidence-backed Blocking issues, Medium concerns, Test gaps, and Verdict; explicitly state no tests/shell commands were run.
Constraints:
- Read-only review of feat/checkpointed-compaction at commit 62ec084 against daea673; REVIEW_DIFF.patch is the branch diff.
- Only read, grep, find, ls, recall, and self_compact are allowed. No shell commands, edits, writes, or tests.
- Verify findings against concrete file/line evidence and distinguish static findings from unverified runtime behavior.
- Final response must contain Blocking issues, Medium concerns, Test gaps, and Verdict, and explicitly state what was not run.
- If compaction is needed, call self_compact alone, never in parallel with another tool call, then continue review to completion.
In progress:
- Confirm candidate blocking issues with narrow source reads and exact line references.
- Verify supersession persistence and observer citation/coverage semantics.
- Check remaining docs/tests for concrete contradictions and test gaps before drafting final review.
Completed:
- Mapped the branch diff and located checkpoint source/tests.
- Read checkpoint types, store, observer, trigger, prompt, render, self-compact, idle, budget, files, eval, and deterministic appendix.
- Read main compaction integrations, append-chain projection, context accounting, and configuration source.
- Reviewed focused checkpoint, self-compact, idle, eval, file-index, recall, digest, and context-accounting tests; most test outputs were truncated and should be re-read narrowly where needed.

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

[Deterministic State]
Timestamp: 2026-12-20 22:35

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

[Files — 20 of 70 touched; relative to /tmp/pi-blackhole-live-v2/workspace; * = git-dirty]
- * REVIEW_DIFF.patch [pinned]
- tests [pinned]
- src/hooks/before-compact.ts [pinned]
- src/om/checkpoint/render.ts [pinned]
- /tmp/pi-blackhole-live-v2/workspace
- docs/observational-memory.md [anchor]
- src/tools/recall.ts
- src/core/recall-service.ts
- tests/self-compact-trigger.test.ts
- docs/APPEND_COMPACTION.md [anchor]
- docs/architecture.md [anchor]
- src/extract/file-touch.ts
- src/om/ledger/aliases.ts
- src/core/render-entries.ts
- src/core/load-messages.ts
- src/core/global-indices.ts
- src/core/source-anchors.ts
- src
- work_docs/plan-checkpointed-compaction-rework.md [anchor]
- work_docs/observations-live-review-checkpointed-compaction.md [anchor]
(+50 more touched; use git status or recall)

----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
