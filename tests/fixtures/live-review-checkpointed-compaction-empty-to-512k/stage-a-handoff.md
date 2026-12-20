The project’s `self_compact` tool is not exposed in this harness, so I cannot execute it. Stopping review work here and providing the handoff only.

## Session State

**Objective**
Complete an independent, critical, read-only review of `feat/checkpointed-compaction` at `62ec084` against `daea673`.

**Next actions**
1. Verify the uncovered-tail truncation finding in `src/hooks/before-compact.ts` and `src/om/checkpoint/render.ts` with exact line references.
2. Verify that unbounded checkpoint scalar/agent narrative text can exceed every future observer input budget, preventing further checkpointing.
3. Confirm the checkpoint-history recall gap: old deltas collapse after `MAX_COLLAPSED_SKELETONS`, while recall loads only message entries and cannot retrieve `om.checkpoint.recorded` custom records.
4. Reconcile `complete=true` coverage semantics with the documented cited-only coverage contract.
5. Check same-session branch-switch semantics against `PendingSelfCompact`, which stores only `sessionId`.
6. Finish with **Blocking issues**, **Medium concerns**, **Test gaps**, and **Verdict**.

**Blockers**
- `self_compact` is unavailable in the exposed tool set.
- No runtime verification has been performed.

**Constraints**
- Read-only review; no edits, shell commands, or tests.
- Use only evidence from files, diff, or recall.
- Clearly distinguish static findings from unverified runtime risks.

**Decisions / rationale**
- Additional recall inspection confirms `loadAllMessages()` filters through `isCountedMessageEntry()` before rendering. Checkpoint custom records are therefore not directly recallable; rendered `@ #N` anchors can retrieve raw source messages, not the synthesized checkpoint delta.
- Do not report generic append-summary quadratic growth as blocking; ordinary rebasing bounds the active chain.
- Treat branch-switch pending-intent behavior as an unverified risk unless host lifecycle evidence confirms it.

**Rejected approaches**
- Do not treat a test named for `midRunCompaction: "off"` as coverage when it actually sets `"resume"`.
- Do not assume custom checkpoint records are recoverable through recall merely because raw source-entry anchors resolve.

## Deterministic State

- Branch: `feat/checkpointed-compaction`
- HEAD: `62ec084`
- Working tree: dirty; `REVIEW_DIFF.patch` untracked
- Review response: not delivered
- Tests and shell commands run: **none**
