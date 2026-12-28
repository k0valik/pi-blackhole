# OM / checkpoint entries — session-slice.jsonl

- Session: session-slice.jsonl
- Extracted entries: 1
- Counts: om.checkpoint.recorded: 1

## 1. om.checkpoint.recorded — entry 7e299acb

- Line: 5
- Entry ID: 7e299acb
- Parent ID: 37a1e6cc
- Timestamp: 2026-12-28T01:47:26.474Z
- Record ID: cf152e64984b
- Sequence: 3
- Source: agent
- Compaction cycle: 0
- Covers from: ec183db0
- Covers up to: 37a1e6cc
- Source entry IDs (14): ec183db0, 7c19bac3, dc8b6867, d2df576b, 8766bbd7, 2f7ab130, d3d44bde, ecee4287, ca81ab33, 97a2998e, 3160390a, 186e59bb, 7db313f2, 37a1e6cc

### Narrative

User asked to validate the self_compact tool directly after we confirmed it was registered all along. The tool is registered unconditionally by registerSelfCompactTool in index.ts; session forensics showed it was in the active system prompt before the handoff, so no code fix is needed. This call is a live test; after it, verify whether the harness accepts the pending intent and compacts at the safe turn boundary.

### State

- **Objective:** Validate self_compact tool call in the active Pi session
- **Current State:** Verified self_compact is registered and present in the active session prompt; now testing an actual self_compact call as requested.
- **Next Actions:**
  - Observe self_compact result/acknowledgment
  - Compact at the safe turn boundary if accepted
- **Constraints:**
  - The user will use this implementation for a few days and review it later; treat the current code as a live-soak candidate, not a finished validated release.
  - Preserve checkpointed compaction as the core architecture; prefix compaction and idle compaction are additive opt-in capabilities.
  - Prefix replay must append one instruction to the captured request without changing system/tools/messages/thinking/cache fields before the instruction. Same-provider/model/API only for exact reuse; resolve wire format by model.api, supporting openai-completions, openai-responses, and anthropic-messages where implemented.
  - Secondary model replay is a cold canonical replay with its own context-window gate and no silent fallback to the session model on failure.
  - No post-compaction 1-token/pre-warm request anywhere. Idle compaction must not prefix-replay after expiry and must suppress pi warming of the new compacted prefix until the next real turn.
  - Idle timing must inspect pi cache_warm usage entries, compute an absolute cache-use + TTL deadline, and re-arm when refreshed; error replies, other models, and pre-compaction entries are ignored.
  - Preparation notice must be 0.75; automatic observer launches stop after notice/self_compact pending. self_compact remains eligible at 0.50.
  - Replay agent summary merges with checkpoint summaries but must not become a checkpoint record; skip replay when self_compact supplied a handoff or on idle compaction. Failures/stale captures fall back deterministically.
  - Support diverse windows safely (128k/256k local and rare 800–900k on 1M); do not bake the user's 420k threshold into defaults. compactAfterTokens is only a cap; compactAfterRatio globally overrides preset curves.
  - Step-5 is free but produces poor compaction and is used mainly as a compaction-only/cold model; its cache-hit samples are not TTL evidence. DeepSeek cache lifetime is best-effort (~30 minutes generally, sometimes ~1 hour, load-dependent eviction).
  - Prior-art repositories may be cloned to /tmp for docs/source inspection only; do not install or execute their code.
  - For the new inspection exercise, the Step-5 reviewer must have no file-editing tools, must work in a temporary safe checkout, and must save its session JSONL in the user's global agents folder.
  - Provide the reviewer with the branch-ahead-of-main changes split into roughly 6–8 diff files; instruct it to inspect actual source/docs, discover implementations and caveats, verify source code, and report suspected bugs from inspection.
  - Copy the user's global blackhole config into the temporary checkout as project-local config and lower trigger thresholds to about 15% so checkpoint observers and eventually self_compact trigger quickly.
  - Treat the checkpoint implementation as a live-soak candidate pending the user's multi-day use and later review, not a finished validated release.
  - Use exact tool behavior; no registration changes needed
- **In Progress:**
  - Calling self_compact to validate runtime acceptance/compaction handoff
- **Completed:**
  - Answered and marked all ten plan questions in work_docs/plan-prefix-compaction-and-idle-after-expiry.md; committed the plan as cut point 353ba30.
  - Implemented and committed prefix replay + after-expiry idle compaction + notice 0.75 as c40674d.
  - Added unit/integration coverage and updated config, example config, README, CONFIG/architecture/observational-memory/mid-run docs, llms.txt, and CHANGELOG.
  - Full local verification passes: typecheck, lint, format check, build, and 3473 tests (1 skipped).
  - Located the existing committed review driver and synthetic session seeder; established the current branch/main merge base and the project-local config path.
  - Confirmed self_compact registration is unconditional in index.ts/self-compact.ts
  - Verified session JSONL line 4 tools section included self_compact before the checkpoint notice

### Delta

- **Important Events:**
  - Confirmed from session JSONL that self_compact was present in the session system prompt before the compaction notice; earlier claim of missing tool was a model misread.
  - User asked to validate the self_compact tool directly after we confirmed it was registered all along. The tool is registered unconditionally by registerSelfCompactTool in index.ts; session forensics showed it was in the active system prompt before the handoff, so no code fix is needed. This call is a live test; after it, verify whether the harness accepts the pending intent and compacts at the safe turn boundary.

