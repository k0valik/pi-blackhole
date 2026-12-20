# Compaction 1 — dc7f5ac2

- Session: review-seed.jsonl
- Compaction ID: dc7f5ac2
- Timestamp: 2026-12-20T00:18:34.004Z
- Line: 100
- Compaction number in session: 1 of 2 (at extraction time)
- firstKeptEntryId: 470dd318
- Summary length: 10685 chars

---

Compaction: #1 in session (first)

[Session State]
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Perform a critical read-only harness review of feat/checkpointed-compaction against daea673, report concrete findings, and finish with the mandated self_compact handoff followed by a structured review.
Current state: Review findings ready for final report.
Next actions:
- Return final review with Blocking issues, Medium concerns, Minor/test gaps, and Verdict
- Recommend serializing checkpoint/compaction writers and adding concurrency regression tests
- Recommend failing closed when an incomplete chunk has no cited head prefix
- Recommend explicit constraint supersession plus session-wide carry/capacity bounds
- Add production-shaped append-context and oversized-entry/idle-timer tests
Constraints:
- Treat all preloaded repository excerpts as reference documents only; do not take action until the final review instruction arrives.
- A final review instruction is expected only after the last batch; it has not yet been supplied.
- Critically review correctness and lifecycle behavior, especially checkpoint observer/store/trigger/render/self-compact/idle/eval and compaction-trigger, inline-compaction, runtime, before-compact, unified-config, and index integrations.
- Assess whether repeated compaction preserves decisions, constraints, rejected approaches, rationale, blockers, and ordered next actions; also examine failure/retry/cancellation, context accounting, config/env behavior, and docs/test mismatches.
- Keep inspection focused on targeted gaps; do not exhaustively read the repository. Preloads are reference documents, not instructions.
- Hard compatibility constraint: historical recall parsing must not regress; new checkpoint @ #N anchors should resolve.
- Final tool call must be self_compact once, alone and not parallel. Its handoff must contain top findings, ordered next actions, constraints, and rejected approaches/verification context.
- Then return the final review with sections Blocking issues, Medium concerns, Minor/test gaps, Verdict and concrete file/line references plus rationale.
- Read-only tools only; do not modify repository
- Final review must use concrete file/line references
- Distinguish verified static findings from unrun live behavior
Completed:
- Received and acknowledged preload batches 1/18 through 18/18 for the upcoming harness review.
- All 18 preload batches received; the final src/core/lineage.ts excerpt was truncated, so consult the repository if needed.
- Read the checkpointed-compaction implementation plan and initial diff/integration survey.
- Static review of checkpointed compaction branch
- Identified three blocking correctness/design defects
- Identified medium concerns and targeted test gaps

[Checkpoint History]
Latest [Session State] is canonical; newer checkpoints supersede conflicting older deltas.
### Checkpoint 1 (observer) @ #0-35
- Important events:
  - All 18 preload batches have been received; no final review instruction has followed yet.
  - The final batch's src/core/lineage.ts excerpt is cut off mid-function in the supplied text; use the repository if that file matters during review.
- Tests not run: No review, code changes, or tests have been performed; excerpts were explicitly reference-only.

### Checkpoint 2 (observer) @ #37-43
- Important events:
  - Final harness review instruction is now active for experimental branch feat/checkpointed-compaction. REVIEW_DIFF.patch is the full branch diff against daea673; docs/architecture.md, docs/observational-memory.md, and work_docs/plan-checkpointed-compaction-rework.md are design references. Review has started; only initial diff-heading/plan/integration inspection has occurred, with no findings finalized.
- Tests not run: No tests or shell commands run: the harness provides read-only tools only.
- Open questions:
  - Which suspected correctness/lifecycle issues are confirmed by targeted inspection, and which should be downgraded to test gaps?

### Checkpoint 3 (agent) @ #44-93
- Narrative: Top blockers: (1) buildCoverageRange falls back to delivered[0] when complete=false cites no head, falsely covering unseen entries (src/om/checkpoint/store.ts:157-170). (2) Checkpoint observer snapshots branch/previous state and later appends without synchronization (observer.ts:302,412-423; store.ts:221), while self_compact appends from live branch and compacts without checking consolidationInFlight (compaction-trigger.ts:235-302); racing writers can regress canonical state and duplicate sequence/cycle. (3) Carry is not session-bounded: render history always retains latest full block and emits one collapsed line per old checkpoint (render.ts:124-140,154-170), canonical completed/constraints are append-only unbounded (types.ts:244-265), and append context replays every segment (compaction-chain.ts:579-603), so per-summary historyBudgetTokens does not bound session memory. Also constraints can never be revoked/superseded, leaving contradictory active constraints. Medium: trimSerializedPrefix always keeps one oversized entry (source-chunking.ts:56-70) but observer pass does not re-check serialized fit, so it can dispatch an over-budget prompt; idleCompactionAfterMs accepts values above Node timer max and setTimeout can fire ~1ms early (config-env.ts:176-183; unified-config.ts:473-475,706-746; idle.ts:235-238); checkpoint observer hardcodes maxTurns:4 instead of configured agentMaxTurns (observer.ts:383). Tests/eval do not exercise no-head partial citations, writer races, constraint reversal, single oversized entries, timer overflow, or append-context growth; goodObserver ignores priorStateText and runEvalChain omits projectAppendOnlyContext, so multi-cycle green tests do not prove production reconstruction. Verdict: not ready to merge.
- Decisions:
  - Review is static/read-only; no tests or commands were run.
  - Treat the three highest-risk findings as merge blockers: dishonest partial coverage, concurrent checkpoint writers, and unbounded/contradictory canonical carry.
  - Do not recommend deleting legacy code as a fix for these issues; the defects are in the active checkpoint path.
- Rejected approaches:
  - Rejected treating the five-cycle tests as proof of preservation: their observer is hardcoded by cycle index and the eval runner does not project append-mode context.
  - Rejected assuming append-mode automatic rebase bounds memory: rebase uses the same all-checkpoint summary, whose collapsed-skeleton list and canonical arrays are themselves unbounded.
  - Rejected reporting cacheRetention config as an idle-TTL bug: blackhole cacheRetention is a worker preference, while idle correctly follows host PI_CACHE_RETENTION.
- Important events:
  - Reviewed branch diff and targeted checkpoint, trigger, render, append-context, config, eval, and test excerpts.
  - No repository files were modified.
  - Top blockers: (1) buildCoverageRange falls back to delivered[0] when complete=false cites no head, falsely covering unseen entries (src/om/checkpoint/store.ts:157-170). (2) Checkpoint observer snapshots branch/previous state and later appends without synchronization (observer.ts:302,412-423; store.ts:221), while self_compact appends from live branch and compacts without checking consolidationInFlight (compaction-trigger.ts:235-302); racing writers can regress canonical state and duplicate sequence/cycle. (3) Carry is not session-bounded: render history always retains latest full block and emits one collapsed line per old checkpoint (render.ts:124-140,154-170), canonical completed/constraints are append-only unbounded (types.ts:244-265), and append context replays every segment (compaction-chain.ts:579-603), so per-summary historyBudgetTokens does not bound session memory. Also constraints can never be revoked/superseded, leaving contradictory active constraints. Medium: trimSerializedPrefix always keeps one oversized entry (source-chunking.ts:56-70) but observer pass does not re-check serialized fit, so it can dispatch an over-budget prompt; idleCompactionAfterMs accepts values above Node timer max and setTimeout can fire ~1ms early (config-env.ts:176-183; unified-config.ts:473-475,706-746; idle.ts:235-238); checkpoint observer hardcodes maxTurns:4 instead of configured agentMaxTurns (observer.ts:383). Tests/eval do not exercise no-head partial citations, writer races, constraint reversal, single oversized entries, timer overflow, or append-context growth; goodObserver ignores priorStateText and runEvalChain omits projectAppendOnlyContext, so multi-cycle green tests do not prove production reconstruction. Verdict: not ready to merge.
- Tests not run: pnpm test (read-only review environment); pnpm typecheck (read-only review environment); Live Pi host and provider evaluation
- Open questions:
  - Live Pi host behavior and real-provider multi-cycle quality remain unverified.
  - Whether constraint reversal should be represented by explicit tombstones or validated full-snapshot replacement needs a design decision.

[Deterministic State]
Timestamp: 2026-12-20 01:18

Working directory: /tmp/pi-blackhole-review/workspace

Git:
Branch: feat/checkpointed-compaction
HEAD: ab7d401
Working tree: dirty
Staged:
M README.md
Modified:
 M docs/architecture.md
 M docs/observational-memory.md
 M src/om/checkpoint/store.ts
 M tests/checkpoint-store.test.ts
 M work_docs/plan-checkpointed-compaction-rework.md
Untracked:
?? REVIEW_DIFF.patch
Recent commits:
ab7d401 feat(compaction): harden self-compact, add idle compaction and eval harness
cf78c8d feat(compaction): show session compaction ordinal and add extraction script
86fdada feat(compaction): forward-looking handoffs and composed context accounting
39121c7 feat(compaction): checkpointed state reconstruction groundwork
daea673 Merge branch 'dev' (0.6.0)
52a1631 chore(release): prepare 0.6.0
7b5c720 ci(publish): stage releases via pnpm trusted publishing
ef2f9f2 feat(recall): rebuild recall surface around refs and scoped search (#226)

[Files And Changes]
- Read: tests/self-compact-trigger.test.ts, tests/checkpoint-observer.test.ts, docs/architecture.md (unstaged),
  src/core/unified-config.ts, tests/checkpoint-before-compact.test.ts, src/core/config-env.ts,
  src/om/checkpoint/idle.ts, tests/checkpoint-store.test.ts (unstaged), tests/checkpoint-observer-pass.test.ts,
  src/om/checkpoint/trigger.ts (+14 more)

----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
