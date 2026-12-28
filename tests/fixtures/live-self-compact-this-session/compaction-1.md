# Compaction 1 — f5db80f2

- Session: session-slice.jsonl
- Compaction ID: f5db80f2
- Timestamp: 2026-12-28T01:47:26.595Z
- Line: 6
- Compaction number in session: 1 of 1 (at extraction time)
- firstKeptEntryId: 8766bbd7
- Summary length: 13735 chars

---

Compaction: #1 in session (first)

[Session State]
Checkpoint record: cf152e64984b
Handoff: Continue from Next actions; inspect code/git or use recall for details not repeated here.
Objective: Validate self_compact tool call in the active Pi session
Current state: Verified self_compact is registered and present in the active session prompt; now testing an actual self_compact call as requested.
Next actions:
- Observe self_compact result/acknowledgment
- Compact at the safe turn boundary if accepted
Constraints:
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
In progress:
- Calling self_compact to validate runtime acceptance/compaction handoff
Completed:
- Answered and marked all ten plan questions in work_docs/plan-prefix-compaction-and-idle-after-expiry.md; committed the plan as cut point 353ba30.
- Implemented and committed prefix replay + after-expiry idle compaction + notice 0.75 as c40674d.
- Added unit/integration coverage and updated config, example config, README, CONFIG/architecture/observational-memory/mid-run docs, llms.txt, and CHANGELOG.
- Full local verification passes: typecheck, lint, format check, build, and 3473 tests (1 skipped).
- Located the existing committed review driver and synthetic session seeder; established the current branch/main merge base and the project-local config path.
- Confirmed self_compact registration is unconditional in index.ts/self-compact.ts
- Verified session JSONL line 4 tools section included self_compact before the checkpoint notice

[Checkpoint History]
Latest [Session State] is canonical; newer checkpoints supersede conflicting older deltas.
### Checkpoint 1 (observer) @ #1-75,#127-287 [record e95d46dd95de]
- Decisions:
  - Prefix replay exactness applies only when target == active provider/model/api; secondary targets use canonical serialized replay and are treated as cold, never patched cross-provider payloads. Rationale: cross-provider payload fields are incompatible and there is no cache benefit.
  - Idle compaction fires after estimated cache expiry and is deterministic-only: no LLM call, no prefix replay, no warm-up. Deadline is last post-compaction cache use (assistant request or cache_warm) plus declared promptCache TTL or idleCompactionCacheTtlMs heuristic; cache_warm refreshes re-arm it.
  - No post-compaction warm-up anywhere. After idle compaction, cache_warming_decision stops pi warming the fresh compacted prefix until the next real turn.
  - Preparation notice moved from 0.68 to 0.75; new automatic observer launches are suppressed once the notice is sent or self_compact is pending/in flight.
  - Replay agent summaries are not checkpoint records (coverage invariants would break); they are budgeted [Agent Summary] sections in replace/append overlay and persisted as compaction details/provenance.
  - No one-size-fits-all threshold: resolve against provider/model contextWindow and API. compactAfterTokens only lowers the threshold; a global compactAfterRatio overrides the window-scaled preset curve.
  - Step-5 samples were excluded from TTL inference because it is used mainly for cold, compaction-only calls; free/bad-quality step-5 summaries remain acceptable as an explicit secondary path, not as prefix reuse.
- Rejected approaches:
  - Do not preserve the old main-session cache across compaction: the projection necessarily changes, so only the compaction request itself can benefit from prefix reuse; the post-compaction prefix is necessarily new.
  - Do not patch a captured payload merely by changing model/provider for secondary replay; use canonical target serialization instead.
  - Do not fire idle compaction before expiry merely to warm/reuse a prefix: if the idle path is deterministic, waiting until expiry avoids breaking a still-warm cache on early return.
  - Do not reset a fixed idle delay from cache_warm refreshes; compute and re-arm an absolute deadline from the latest cache-use timestamp.
  - Do not persist a replay summary as a normal checkpoint record in this cut; keep it in compaction details/rendered output to preserve coverage invariants.
  - Do not compact merely on session open/resume; initial implementation only arms after settled activity. A later pre-message/input-hook path may be needed for returning users after expiry.
  - Do not install or execute the prior-art repositories; inspection only.
- Important events:
  - Session forensics across 36 JSONL files (15 with compactions) found 73 compactions: median tokensBefore 380,042, mean 384,360, p25 279,350, p75 471,778, p90 515,977, max 720,991; 44/73 (60%) in the user's 350–550k band, 24 below 300k, 3 above 550k. DeepSeek main-session cache was generally warm through ~30–60 minutes and cold by 1–2 hours; 12/73 compactions occurred after >10 minutes idle, so idle compaction is only a safety net.
  - The saved user blackhole config had compactionEngine: pi-default, memory: false, idleCompaction: false, compactAfterTokens: 420000 and compactAfterRatio: 0.5 (effective 420k at 1M); enabling checkpointed/idle/prefix features requires blackhole ownership and memory enabled.
  - Five prior-art repositories were cloned only to /tmp/prior-art for inspection and were not installed or executed: context-reconstructor, pi-prefix-cache-compaction, pi-cc-compaction, pi-idle-compact, and pi-agent-extensions/pi-idle-compression.
  - Plan/open questions were committed as branch cut point 353ba30; implementation was committed as c40674d.
- Tests passed: pnpm typecheck; pnpm lint; pnpm fmt:check; pnpm build; pnpm test: 195 test files passed; 3473 tests passed, 1 skipped
- Tests not run: Live provider/API replay verification with the user's extension set; Multi-day live soak and later user review
- Open questions:
  - Live behavior with the user's loaded extension set remains unverified, especially whether before_provider_request capture sees the final payload after later extension rewrites.
  - Live provider validation is still needed for at least one OpenAI-completions target and one Anthropic/OpenAI-responses target, plus idle cache_warm re-arm behavior.
  - The user intends to use the implementation for a few days and review results later; no review findings are available yet.

### Checkpoint 2 (observer) @ #288-296 [record d612632a3f4e]
- Decisions:
  - Use the already-committed `scripts/review-driver.mjs` and `scripts/seed-review-session.mjs` as the starting point, adapting them rather than recreating the inspection harness.
  - Run the reviewer in a temporary safe checkout with a project-local copied blackhole config, using roughly 15% compaction thresholds to trigger observer/self_compact behavior without filling a 500k context.
  - Package the branch's commits ahead of `main` into about 6–8 grouped diff files and provide those alongside the actual source/docs for inspection.
- Important events:
  - `scripts/review-driver.mjs` and `scripts/seed-review-session.mjs` already exist and are committed; `review-driver.mjs` launches Pi RPC with `--no-extensions -e <blackhole build>`, defaults to `stepfun/step-5`/`xhigh`, allows only `read,grep,find,ls,self_compact,recall`, logs events/timeline/transcript/checkpoints, and records the resulting session file. It drops inherited `PI_BLACKHOLE_ROOT_SESSIONS`.
  - Current branch is `feat/checkpointed-compaction`; merge base with `main` is `daea673c8651c09e69daf7aca586401bd7378fe1`, with HEAD still `c40674d`.
  - Project-local blackhole config is resolved from `<cwd>/.pi/pi-blackhole-config.json` (`src/core/unified-config.ts`).
  - The new inspection run has not yet been prepared or launched; no workspace, grouped diffs, adjusted config, prompt, or resulting session exists from this slice yet.
- Tests not run: Inspection-session preparation and live Step-5 run; Any code changes or verification for adapting the existing scripts
- Open questions:
  - Which directory is the user's intended global agents folder, and how should the run's session JSONL be placed there explicitly?
  - Should the reviewer read the grouped diffs naturally, also use the existing synthetic preload seeder, or combine both?
  - Which exact project-config threshold fields/values best implement the requested approximately 15% trigger without accidentally disabling checkpoint features?

### Checkpoint 3 (agent) @ #297-310 [record cf152e64984b]
- Narrative: User asked to validate the self_compact tool directly after we confirmed it was registered all along. The tool is registered unconditionally by registerSelfCompactTool in index.ts; session forensics showed it was in the active system prompt before the handoff, so no code fix is needed. This call is a live test; after it, verify whether the harness accepts the pending intent and compacts at the safe turn boundary.
- Important events:
  - Confirmed from session JSONL that self_compact was present in the session system prompt before the compaction notice; earlier claim of missing tool was a model misread.

[Deterministic State]
Timestamp: 2026-12-28 02:47

Working directory: /home/k0valik/projects/pi-blackhole

Git:
Branch: feat/checkpointed-compaction
HEAD: c40674d
Working tree: clean
Recent commits:
c40674d feat(compaction): add prefix replay and after-expiry idle compaction
353ba30 docs(compaction): record prefix compaction and idle-after-expiry plan
143175a feat(compaction): add visible passive checkpoint context
a51c964 fix(compaction): keep checkpoint commits out of live model stream
f46549d fix(compaction): exercise observer and self_compact append chains
fdbfc06 feat(compaction): make append segments delta-only with bottom overlay
10a5ae7 feat(compaction): add checkpoint observer telemetry and notices
b05d225 refactor(config): trim legacy worker settings and refresh docs

[Files — 17 of 17 touched; relative to /home/k0valik/projects/pi-blackhole; * = git-dirty]
- work_docs/plan-prefix-compaction-and-idle-after-expiry.md [pinned]
- /tmp/inspect-current.jsonl
- tests/prefix-compaction.test.ts
- src/om/prefix-compaction/index.ts
- src/om/prefix-compaction/replay.ts
- src/om/prefix-compaction/capture.ts
- src/om/prefix-compaction/fork.ts
- src/om/checkpoint/idle.ts
- src/om/runtime.ts
- src/core/config-env.ts
- src/core/unified-config.ts
- example-config.json
- package.json
- ~/.pi/agent/pi-blackhole/pi-blackhole-config.json
- ~/.pi/agent/settings.json
- /home/k0valik/projects/pi-utils/.pi/skills/session-forensics/SKILL.md [anchor]
- /home/k0valik/.pi/agent/skills/pi-docs/SKILL.md [anchor]

[Commits]
- docs(compaction): record prefix compaction and idle-after-expiry plan (#144)
- feat(compaction): add prefix replay and after-expiry idle compaction (#282)

----
Use `recall` with an id to retrieve original context, or `#N:path` drill-down to explore file content from referenced entries.
When entries conflict, the most recent entry reflects the latest known state.
----
