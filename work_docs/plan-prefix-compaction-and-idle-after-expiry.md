# Prefix-cache compaction + after-expiry idle compaction — implementation plan

**Status:** planning draft (2026-12-28). No runtime changes yet.  
**Inputs:** session-log compaction forensics (73 compactions), review of `/tmp/prior-art/{pi-prefix-cache-compaction,pi-cc-compaction,pi-idle-compact,pi-idle-compression,context-reconstructor}`, and user direction captured below.  
**Related plans:** `work_docs/plan-checkpointed-compaction-rework.md` (current checkpointed state model), `work_docs/observations-append-compaction-and-durable-decisions.md` (append-mode segments + overlay), `work_docs/plan-agent-cooperative-compaction.md` (inline/self_compact host constraints).

## Goal

Add two opt-in compaction capabilities around the existing checkpointed pipeline without replacing it:

1. **Prefix compaction / replayable compaction summary**: replay the current session conversation to a configurable compaction model with one summary instruction appended, then merge that agent summary with the checkpoint summary. When the configured model is the active session model, the request keeps the exact cached prefix; when configured to a cheaper secondary model (e.g. `stepfun/step-5`), the same conversation is replayed to that model, accepting that its own prefix cache is cold.
2. **After-expiry idle compaction**: arm an idle timer using estimated prompt-cache expiry (declared TTL if present, otherwise heuristic/configured), inspect pi `cache_warm` usage entries, and compact **after** the cache has expired. No post-compaction 1-token warm-up / pre-warm. The user can still navigate back with `/tree`.

Also adjust the preparation notice from `0.68` to `0.75` of the effective threshold.

Non-goals for this iteration:

- No one-size-fits-all threshold guarantee; small-window (128k/256k) and very large-window (800–900k) users must remain safe via window-aware thresholds/reserves (documented below; tuning can follow).
- No persistence of captured provider payloads to disk in the first cut (in-memory per process). Resume/external-process prefix reuse is a later enhancement.
- No automatic provider swap or hidden fallback to the session model when a configured secondary compaction model fails.

## Settled decisions from review

- **Prefix replay is an appended instruction, not a re-serialized transcript.** Same system prompt/tools/messages/thinking when the target is the session model; append a final user message containing the compaction instruction. That preserves the cached prefix.
- **The replay target model is configurable.** Default/exact mode is the active session model (true prefix-cache reuse). A configured secondary model (e.g. `stepfun/step-5`) is allowed and treated as a cheap compaction model; prefix cache on that model is not expected to be warm. No assumption that the session model and compaction model share a cache.
- **Prefix compaction summary and checkpoint summaries are combined**, not alternatives: checkpoints keep durable canonical state/history/appendix; the prefix replay contributes the agent's own fresh summary/handoff into the rendered compaction output (semantics and exact merge to be settled in Phase 2).
- **Idle compaction fires after cache expiry**, not before. If a declared TTL is available use it; otherwise use an explicit heuristic/config fallback. It still honors pi `cache_warm` entries as cache-use events when computing the deadline.
- **No post-compaction warm-up.** Do not emit a 1-token request after active or idle compaction in this feature. Also avoid letting pi's own idle warming pre-warm the fresh compacted context immediately after idle compaction (coordinate via `cache_warming_decision`; see Phase 3).
- **Preparation notice at `0.75`** of effective threshold (constant `COMPACTION_NOTICE_FRACTION`; update all tests/docs/prompts/status references).
- **Step-5 cache-hit samples are not TTL evidence** (it is used mainly as compaction-only / cold). DeepSeek observed behavior is the current heuristic evidence: usually warm around ~30 minutes, sometimes up to ~1 hour; provider eviction is load-dependent. Treat this as a configurable heuristic, not a hard-coded universal TTL.
- **Users’ model diversity is a first-class constraint**: 128k/256k local models, 1M models compacted at ~350–550k, and rare 800–900k users. Thresholds/fractions must resolve against the resolved provider/model `contextWindow` and `api`, never a single global token number.

## Current code facts to build on

- `src/hooks/before-compact.ts` owns `session_before_compact`; it currently computes VCC `compile()`/checkpoint render and returns custom compaction content. Prefix replay and agent-summary merge must happen inside this hook after the existing guards, cut selection, observer-grace handling, and budget setup.
- `src/om/checkpoint/render.ts` renders canonical state + history + deterministic appendix in append mode; `renderAppendCompactionParts()` produces the delta segment and mutable overlay. New agent-summary output must be placed deliberately and stay within `checkpointSummaryBudgetTokens`.
- `src/om/checkpoint/idle.ts` currently arms on `agent_settled` with a fixed delay from settlement or `model.promptCache` TTL, calls `ctx.compact()` once, and does not scan branch `usage` entries for `cache_warm`.
- `src/om/runtime.ts` tracks `compactInFlight`, pending `self_compact`, active checkpoint observer/grace, generation/session identity. Prefix replay must obey the same serialization/gates.
- `index.ts` registers hooks/triggers; a `before_provider_request` capture hook and `cache_warming_decision` handler would be registered here (or via a new module function).
- Pi extension API provides `before_provider_request` (inspect/replace payload after provider serialization), `session_before_compact` (`cancel` or return `{ compaction: { summary, firstKeptEntryId, tokensBefore, usage } }`), and `cache_warming_decision` (`warm`/`stop`). Pi docs note chained `before_provider_request` order, so capture timing must be handled carefully (see Phase 1).
- Current saved user config has `compactAfterTokens: 420000` + `compactAfterRatio: 0.5`; those are user-specific and must not become global defaults. Existing defaults: `compactionSummaryMode: "append"`, `checkpointFractions: [0.35, 0.55]`, self-compact eligibility `0.50`, notice currently `0.68` in code.

## Phase 0 — Config surface + constants

Proposed keys (names open for review in "Open questions"):

```jsonc
{
  "prefixCompaction": false, // opt-in; adds one summary request when enabled
  "prefixCompactionModel": {
    // optional; unset = active session model
    "provider": "stepfun",
    "id": "step-5",
    "thinking": "medium",
  },

  "idleCompaction": false, // existing toggle
  "idleCompactionMinFraction": 0.85, // existing: fraction of effective threshold floor
  "idleCompactionCacheTtlMs": null, // new/renamed heuristic fallback when model.promptCache is absent
  // existing idleCompactionAfterMs: decide whether to keep as explicit TTL override or alias
}
```

Config requirements:

- Follow existing `UnifiedConfig` / `config-env` / parser / modal-diff conventions: any persisted key must be in `DEFAULTS`, parser normalization/validation must be explicit, env vars declared if exposed (`PI_BLACKHOLE_PREFIX_COMPACTION*`, idle TTL env), `example-config.json` / `docs/CONFIG.md` / `llms.txt` / README / CHANGELOG updated in the same pass.
- `prefixCompaction` validator: boolean; `prefixCompactionModel` uses the existing `parseModel`/`OmModelConfig` validation (provider/id/thinking/cooldown/contextWindow), and an invalid model must fail closed to disabled/deterministic rather than throwing at runtime.
- Decide whether setting `prefixCompactionModel` implies enablement or remains independent; recommend explicit boolean to avoid surprising extra API calls for all existing users.
- `prefixCompaction` must be gated by the same ownership rules as other blackhole compaction (not `compactionEngine: "pi-default"`, not `skipForProviders`, manual only for `/blackhole`, persisted/subagent policies as appropriate). Prefix replay must never run when blackhole is not the compaction owner.
- Keep `idleCompactionAfterMs` backward semantics documented. Recommended clean model for review: treat it as an explicit **assumed cache lifetime** when `model.promptCache` is absent (deadline = lastCacheUse + value), not a delay after settlement. If renaming to `idleCompactionCacheTtlMs` is undesirable, keep the name and update docs/tests to deadline semantics. Because the branch is a clean-cut development branch, renaming is acceptable if clearer.

## Phase 1 — Capture + prefix compaction replay

### 1.1 Provider request capture

New module (e.g. `src/om/prefix-compaction/capture.ts`):

- Listen to `before_provider_request`; capture the final provider payload for the **active session model** only (matching provider/model/api), plus the session/branch identity and leaf entry id.
- Capture must not mutate the live request: return `undefined` after storing a deep-enough snapshot (or structural reference if safe per pi contract; prefer snapshot of payload since replay is later and other handlers could mutate).
- Record only the **last successful, answered** request as the fork point:
  - mark request when captured;
  - mark success on assistant `message_end`/normal completion for that request/model (same provider/model, not `stopReason: error`; aborted requests may count as having written cache per prior-art decisions, but failed/overflow requests must not replace the fork point);
  - clear/invalidate capture on model change, session change, compaction (old prefix invalid), branch switch, and `skipForProviders`.
- `before_provider_request` handler ordering risk: if blackhole registers before another extension that later replaces the payload, capture could be stale. Options to evaluate in implementation: register capture as late as possible, or wrap the extension runner's emit chain as pi-cc-compaction does if the public API does not guarantee post-chain visibility. Must fail closed (disable exact replay) if a provider ignores payload rewrite.
- No disk persistence in first cut. On resume, exact replay is unavailable; secondary-model canonical replay can still work if implemented (Phase 1.3), or fallback to deterministic render.

### 1.2 Fork payload builder (same-model exact path)

New module (e.g. `src/om/prefix-compaction/fork.ts`):

- APIs to support initially, keyed by `model.api` (not provider id):
  - `openai-completions`: append `{ role: "user", content: "<instruction>" }` to `payload.messages`.
  - `openai-responses`: append `{ role: "user", content: [{ type: "input_text", text: "<instruction>" }] }` to `payload.input`.
  - `anthropic-messages`: append the ask as a text block; if the last message is already `user`, merge into its content so existing cache markers stay on their blocks; otherwise append a new user message.
- Do not modify any field before the append. Copy `payload` shallowly before adding the message.
- Invariant check before send: assert the serialized prefix before the ask is byte/structurally identical to captured payload (prior art’s `assertPrefixPreserved` idea); fail closed to deterministic render if not.
- Send through pi’s provider code (like pi-cc-compaction `requestFork`): call `ctx.modelRegistry.complete`/`stream` with a stub context and an `onPayload` rewrite that returns the fork payload. Verify the rewrite actually applied (`applied` flag); without that, fail closed.
- Preserve provider auth/headers/routing/streaming via pi model registry; use the event abort signal and existing timeout/retry policy. Do not add a second hidden retry loop that changes the prefix.
- Response parsing:
  - Require a clean summary response. Instruction should request a bounded structured handoff (same direction as `self_compact` schema) or a tagged `<summary>` fallback; decide exact format in Phase 2.
  - Ignore/reject tool calls from the replay response; if no usable summary, optionally re-ask once with a stricter appended ask on the identical prefix (pi-cc-compaction behavior), then fall back to deterministic checkpoints/VCC.
  - Record usage (input/output/cacheRead/cacheWrite/cost, provider/model/responseModel) on the compaction result/details so session totals and diagnostics are correct.
- Output cap/overflow: if the appended ask overflows, optionally lower only the output-cap field (not part of cached prefix) and retry once, respecting provider/thinking-budget constraints as prior art does; otherwise fall back.

### 1.3 Configurable target model (secondary cheap model)

User requirement: allow the replay request to go to a configured model instead of the active session model, so a cheap/free model (step-5) can do the summary and its own cache can be cold.

Three cases, explicit and fail-closed:

1. **Target == active session model** (same provider, api, model id): use exact captured payload + append ask (true prefix-cache reuse).
2. **Target differs but same wire API** (e.g. active `opencode-go/deepseek-v4.1-flash` → `opencode-go/step-5`, both `openai-completions`): attempt a request to the target model via `modelRegistry.complete(targetModel, ...)` with a fork payload derived from the captured conversation. Override only target-specific top-level fields (`model`, configured thinking/reasoning/sampling if required by target model metadata) and preserve the conversation system/tools/messages as closely as possible. Cache reuse on target is not expected; the value is cheap/free summarization of the same conversation. If target provider/baseUrl differs and payload fields are provider-specific, validate or fall back to case 3.
3. **Target differs and wire API/provider differs** (e.g. `anthropic-messages` session → `openai-completions` step-5): cannot reuse the raw captured payload. Build a canonical request for the target model from the current session projection (same system prompt, tool definitions, conversation messages, images/thinking blocks per target capabilities) through pi’s provider serialization, with the summary ask appended, and send via `modelRegistry.complete`. This is semantically the same conversation replay, but not byte-exact. Decide in review whether this is in-scope for first implementation or fail-closed to deterministic until a later phase.

Additional model-resolution rules:

- Resolve target model from `ctx.modelRegistry` by provider id/name matching existing observer model resolution; if missing/unavailable, skip prefix compaction (no silent fallback to session model when a secondary model was configured).
- Check target `contextWindow`: input tokens (current context + ask) + reserve/max output must fit; if not, skip replay and use deterministic checkpoints/VCC. This matters for step-5 (`models.json` currently declares 512k while OpenRouter store says 1M; do not assume).
- For target == session model exact path, ignore any configured different thinking level (changing thinking can alter the rendered prefix/system prompt and break cache).
- For secondary target, use configured/target model thinking and sampling defaults; document that quality differs from session model.

### 1.4 Capture and replay constraints to test

- Provider request capture happens only for active session model; ignores observer/background worker calls and replay requests themselves (avoid feedback loop).
- Failed/overflow/aborted requests do not become fork point; successful request after failure updates it.
- Prefix invariant: appended ask is the only difference for exact path; assert no mutation of system/tools/messages/thinking/cache markers.
- `openai-completions`, `openai-responses`, `anthropic-messages` payload builders unit-tested (Anthropic last-user merge preserves markers; Responses uses `input`).
- Tool call in replay response rejected / retried / falls back cleanly.
- Secondary target selection resolves model by provider+id and gates context window; same-wire vs cross-wire behavior tested; no fallback to session model on configured-target failure.

## Phase 2 — Merge prefix-compaction summary with checkpoints

### 2.1 Data flow in `session_before_compact`

Inside `before-compact.ts` (after existing guards/cut selection/observer grace, before final summary assembly):

1. Determine if prefix compaction is enabled + eligible for this compaction attempt (owner gates, provider skip, engine, manual/auto path, captured request/model available, target model window fits).
2. Run the replay (async; honor `event.signal`). This is an extra provider call; set/debug telemetry and ensure `compactInFlight`/observer serialization prevents concurrent checkpoint writes.
3. Parse/validate result into an **agent summary contribution** (structured handoff preferred; narrative fallback).
4. Render the final compaction summary from:
   - checkpoint canonical state + bounded checkpoint history + deterministic appendix (existing renderer/append mode),
   - agent summary contribution merged with defined precedence and budget,
   - existing `[Fallback Summary]` for uncovered entries when applicable.
5. Return the standard `{ compaction: { summary, firstKeptEntryId, tokensBefore, usage } }` (or append-mode details shape) so pi persists the compaction exactly as today; include replay provenance/usage in compaction details for recall/debug.
6. If replay fails/returns unusable output, continue with the existing deterministic checkpoint/VCC path. Do **not** fall back to pi-default/step-5/another model implicitly.

### 2.2 Merge semantics (recommended; confirm in review)

- The agent replay receives the full conversation and can emit the same structured `state` / `delta` concept as `self_compact` (including `supersededConstraints`). Treat it as the freshest checkpoint-like handoff:
  - **Preferred:** parse into a `CheckpointDraft`/handoff patch and merge via the existing state-patch rules so durable checkpoint history is preserved and the new handoff updates canonical state/next actions; optionally persist it as a checkpoint record with a source such as `"prefix-replay"` (subject to branch/writer race rules) or keep it in compaction details and feed it into the next cycle's canonical state.
  - **Fallback:** if model output is free text (no structured schema), render it as an `[Agent Summary]` section in the new compaction output/delta segment, clearly secondary/fresh-handoff relative to `[Session State]`, with bounded budget and a recall pointer if truncated.
- Define precedence explicitly in docs/code:
  - Canonical checkpoint state remains authoritative for durable constraints/decisions/rejected approaches unless the agent handoff explicitly supersedes them (`supersededConstraints`) or updates current task state.
  - Agent summary is authoritative for fresh current objective/next actions/recent discoveries.
  - Never silently concatenate contradictory facts without supersession.
- Append mode placement:
  - New agent summary belongs to the **new delta segment** (the part introduced this cycle) and/or updates the mutable bottom overlay canonical state if structured. It must not bloat every old immutable segment.
  - Update `renderAppendCompactionParts()`/details types so `recall`/export parsing remains compatible; existing VCC/append/recall regression tests must pass.
- Budgeting:
  - `checkpointSummaryMaxTokens` total budget must reserve a slice for the agent summary before rendering older checkpoint history collapse. Old collapsed skeletons should be trimmed before dropping the newest agent handoff.
  - Store the raw replay output (if bounded) in compaction details only if recall/export can handle it safely; else keep only rendered bounded form + recall markers.

### 2.3 Self-compact interaction

- If the agent already called `self_compact`, its in-band structured handoff is the agent summary. Generally skip prefix replay in that case unless user wants both (recommended: skip replay to avoid duplicate API call; `self_compact` is the preferred in-band agent summary). Confirm in review.
- If `self_compact` is pending/in-flight, existing writer serialization waits/grace applies; do not launch replay concurrently.
- Manual `/blackhole` path uses the same `session_before_compact` pipeline, so prefix replay + checkpoint merge applies there too when enabled.

## Phase 3 — After-expiry idle compaction + cache_warm awareness

### 3.1 What "cache forwarded to expiry" means

Fire when the session's prompt cache is **estimated to have expired** (plus optional small post-expiry grace), not before expiry and not on a fixed delay from settlement without considering cache use.

Compute from the active branch entries after the latest compaction (and after latest model change boundary):

- `lastCacheUse` = max of:
  - timestamp of the last successful assistant message for the active provider/model on the active branch (request start timestamp, matching pi-idle-compact A2),
  - timestamp of the latest `usage` entry with `kind === "cache_warm"` for the active provider/model on the active branch,
  - maybe latest compaction timestamp baseline if no post-compaction cache use exists (meaning new prefix has not been cached yet; do not use pre-compaction cache entries for the new prefix).
- Filter by active provider/model; ignore other models' requests/refreshes. Aborted replies count as cache use; failed error replies do not. Reset/ignore entries before last compaction.
- `estimatedTtlMs` precedence:
  1. model `promptCache[tier]` (`short` or `long` based on `PI_CACHE_RETENTION`/effective retention; honor `none` as known-disabled);
  2. configured per-model/provider heuristic if added, or global `idleCompactionCacheTtlMs` / `idleCompactionAfterMs` fallback;
  3. otherwise feature remains disabled (fail closed) or use a documented default heuristic? **Open question for review** — proposed explicit config required; if user sets e.g. 30 min for DeepSeek, use it.
- `deadline = lastCacheUse + estimatedTtlMs + postExpiryGraceMs` (grace default 0; maybe small fixed grace like 60s to avoid firing exactly at boundary/racing a last refresh; make constant or config).
- Since we fire after expiry, no lead subtraction (do not reuse pi-idle-compact's `-20s` pre-expiry behavior).
- Step-5/cold compaction-model cache is irrelevant to this deadline; it tracks the active session model's cache. If active session model changes, recompute with new model's TTL/last use.

### 3.2 Timer lifecycle

- Arm on `agent_settled` when enabled, eligible, persisted session, context >= `idleCompactionMinFraction` of effective threshold, and a deadline can be computed. Delay = `max(0, deadline - now)` (+ grace), capped to Node max timer.
- Also inspect branch at fire time: if a newer `cache_warm` (or a new assistant request) moved `lastCacheUse` forward, do **not** compact; re-arm to the new deadline. This lets pi's idle cache warming refresh extend the deadline without needing a dedicated usage event (timer wake-up re-evaluation; optionally also observe `message_end`/session updates if safe).
- Cancel/re-evaluate on `agent_start`, `session_start`/`session_shutdown`, `session_compact`, abort, config/model change, context change, pending/in-flight `self_compact`, observer in-flight (wait grace as today), branch/session generation change. Recompute context pressure/eligibility at fire.
- Fire path: call `ctx.compact()` so the normal hook pipeline runs. With prefix compaction enabled, this can trigger the configured model replay + checkpoint merge; with it disabled or failed, deterministic checkpoint/VCC render only (no extra model call).
- After idle compaction completes:
  - clear timer; do not arm another until a new real request/settle creates a new cache-use baseline for the compacted prefix (or until next user interaction).
  - no 1-token/warm-up request.
- Session open/resume behavior (**open question**): current `idle.ts` clears timer on `session_start` and only arms on `agent_settled`. Decide whether opening/resuming a session whose cache is already estimated expired should compact immediately (prior art pi-idle-compact deliberately avoids compacting on open unless a run settles or a message arrives) or wait for next settle/input. User can `/tree` back; recommend not compacting just for opening a session unless configured, and document.

### 3.3 Pi cache warming interaction

- User intends to enable pi's idle cache warming (`cacheWarming: "idle"`, default), which requires declared `model.promptCache`; for DeepSeek without declared TTL, pi will not warm unless a `modelOverrides.promptCache`/model entry is added. Note this prerequisite in docs; idle deadline can still use heuristic config when promptCache is absent.
- `cache_warm` usage entries must extend `lastCacheUse` (see 3.1). Pi's idle warming stops after up to ~30 minutes between runs; after the last refresh, the deadline continues from that refresh + estimated TTL, so the timer eventually fires after expiry.
- Use `pi.on("cache_warming_decision", ...)` to prevent warming the **new compacted context** after idle compaction until the next real turn (avoid an implicit pre-warm the user rejected). Do not suppress warming during normal idle before compaction. Define exact condition (`idle compaction completed and no real request since`) and test with fake contexts.
- Do not emit our own warm-up request at any point (active or idle) in this plan.

### 3.4 `cache_warm` / deadline tests

- Declared `promptCache` short/long + `PI_CACHE_RETENTION` resolution; `none`.
- No declared TTL + configured heuristic; both unset → not armed.
- Last use from assistant message timestamp vs `cache_warm` entry; other-model entries ignored; entries before compaction ignored; model change resets baseline.
- Timer armed before a `cache_warm` refresh; at fire sees moved deadline and re-arms instead of compacting.
- Fires only after expiry (+ grace), not at/ before; no call when context below `idleCompactionMinFraction`; cancels on turn/session/abort/compact/pending self_compact; generation/session guard; observer grace.
- Idle compaction with prefix compaction enabled calls configured model once (if eligible/window fits) and merges; failure falls back deterministic; with prefix disabled makes no provider call.
- Post-compaction cache warming is stopped until next real request (if implemented via `cache_warming_decision`); no warm-up request is sent.

## Phase 4 — Preparation notice 0.75 and observer scheduling

- Change `COMPACTION_NOTICE_FRACTION` from `0.68` to `0.75` (constant in `src/om/compaction-trigger.ts` / `src/om/checkpoint/trigger.ts` as applicable; single source of truth).
- Update preparation notice text/tests/fixtures/docs/status bar/memory command references; ensure notice is once per session/compaction cycle and steering behavior unchanged.
- Reconcile with `checkpointFractions` default `[0.35, 0.55]`: notice at 0.75 must not race a new automatic observer launch. Suppress new auto observer launches once notice was sent / `self_compact` pending / compaction in flight; already-started observer gets the existing `observerGraceTimeoutMs` treatment.
- Note the 0.75→1.0 headroom in docs: 25% of threshold remains for finishing a safe boundary; hard-threshold backstop still applies mid-run. Keep `self_compact` eligibility at 0.50 unless user wants a change.

## Phase 5 — Window / provider generality (future users)

Not primary tuning targets now, but design must not bake in the author's 1M/420k setup:

- Effective threshold remains `min(compactAfterTokens cap?, ratio × resolvedWindow, resolvedWindow − compactReserveTokens?)`; ratio from explicit `compactAfterRatio` or preset curve. Document that `compactAfterTokens` can only lower, and a global `compactAfterRatio` overrides the window-scaled preset curve for every model (use custom `compactAfterPresets` anchors for heterogeneous windows). Consider per-model threshold overrides later (mirroring pi's `compaction.modelOverrides`).
- Default preset curve already scales: ~128k → ~79%, ~256k → ~70%, 1M → 40%. Verify 128k/256k local models don't suffer from summary/observer/tail budgets or idle floor assumptions; all idle/notice/self-compact fractions should be relative fractions of threshold, never absolute 350k/420k constants.
- 800–900k users on 1M: leave headroom for model max output (e.g. DeepSeek advertises large maxTokens), summary/tail overhead, and one turn's possible tool result/context measurement lag. Recommend explicit `compactReserveTokens`/cap guard and document that a 0.85–0.9 ratio can overflow on big tool results; add validation/warning (not necessarily hard enforce) in config diagnostics.
- Wire-format support is resolved via `model.api` matrix:
  - `openai-completions`: DeepSeek/opencode-go, OpenRouter OpenAI models, many local servers.
  - `openai-responses`: `openai/*`, some opencode-go GPT models.
  - `anthropic-messages`: Anthropic/OpenRouter/opencode Claude models.
  - optionally `openai-codex-responses` / azure variants later; unsupported API fails closed to deterministic compaction.
- Same model id may have different `contextWindow` per provider (e.g. `openai/gpt-6-astra` 272k vs `openrouter/openai/gpt-6-astra` ~1.05M); always use resolved provider/model metadata, never model-id lookup alone.

## Phase 6 — Verification, docs, rollout

- Unit tests per repo T1–T8: config parse/env/DEFAULTS/modal diff; capture success/failure/model-switch; fork payload builders per API; prefix invariant; target model resolution/context-window gate; response parse/retry/fallback; merge/precedence/budget/append/recall compatibility; idle deadline/timer/cache_warm/warming-decision; notice 0.75; no warm-up request assertion.
- Integration-style fake-host tests for `session_before_compact` with prefix replay enabled/disabled/failing, self_compact skip, observer grace, manual `/blackhole`, mid-run inline path, and idle trigger.
- Update docs: `docs/CONFIG.md`, `docs/architecture.md`, `docs/observational-memory.md`, `docs/mid-run-compaction.md`, README, `llms.txt`, `example-config.json`, `CHANGELOG.md` Unreleased. Note new config keys, target-model behavior, idle after-expiry semantics, no warm-up, notice 0.75.
- Soak/live verification remains manual/gated: test against at least one `openai-completions` (DeepSeek/step-5) and one Anthropic/OpenAI-responses model, verify a warm-prefix compaction request reports cached prompt tokens, verify secondary model cold replay, idle timer after expiry with `cache_warm` refreshes, and `/tree` navigation remains intact.

## Open questions for review

1. **Config naming/enablement:** `prefixCompaction: boolean` + `prefixCompactionModel?: OmModelConfig`? Should setting `prefixCompactionModel` auto-enable prefix compaction, or require `prefixCompaction: true`? Default off to avoid surprising API calls, correct?
   - **Agent answered:** use `prefixCompaction: boolean` + `prefixCompactionModel?: OmModelConfig`; require explicit `prefixCompaction: true`; setting the model alone must not enable extra API calls. Default off.
2. **Secondary-model cross-wire scope:** first cut supports same-model exact replay + same-wire secondary-model replay (e.g. DeepSeek → step-5 on opencode-go), and fails closed for cross-wire (Anthropic → OpenAI)? Or implement full canonical rebuild across wire APIs in this iteration?
   - **Agent answered:** exact captured-payload replay only when target == active session provider/model/api. Secondary targets use a canonical session replay built for the target model (not a patched source payload); if canonical rebuild is unavailable or the target window does not fit, fail closed to deterministic checkpoints/VCC. Do not attempt cross-wire raw payload translation.
3. **Agent summary format/merge:** prefer structured `self_compact`-schema handoff merged through `applyStatePatch` with free-text fallback, or always a text `[Agent Summary]` section alongside checkpoints? Should a structured replay result be persisted as a checkpoint record (`source: "prefix-replay"`) or only carried in compaction details/rendered output?
   - **Agent answered:** parse a bounded text/JSON handoff (structured `self_compact`-like fields preferred, free-text `[Agent Summary]` fallback) from the replay reply. In the first cut do **not** persist it as a checkpoint record — checkpoint records carry strict coverage invariants; carry the replay result and provenance in compaction details and rendered output/overlay or delta segment. Merge precedence: canonical checkpoint state remains authoritative for durable constraints/decisions unless explicitly superseded; the agent summary is authoritative for fresh objective/next actions/recent discovery; never silently concatenate contradictions. Reserve a budget slice for the newest agent summary before collapsing old checkpoint history.
4. **Skip prefix replay when `self_compact` already supplied a handoff?** Recommended yes (avoid duplicate model call); confirm.
   - **Agent answered:** yes. If `self_compact` supplied the handoff (or is pending/in-flight), skip the extra replay call.
5. **Idle heuristic config:** name/semantics (`idleCompactionCacheTtlMs` vs redefining `idleCompactionAfterMs` as assumed cache lifetime), default when no declared TTL (disabled vs 30 min vs 45 min), and whether per-model/provider overrides are needed now.
   - **Agent answered:** use `idleCompactionCacheTtlMs` as an explicit assumed cache lifetime used when `model.promptCache` is absent; fail closed when neither declared TTL nor heuristic is configured (no hard-coded default). Keep/migrate `idleCompactionAfterMs` unambiguously (deprecated alias to the assumed TTL, or drop with migration — do not keep two timing meanings). Per-provider/model overrides are desirable for model diversity; structure the config so they can be added without changing semantics.
6. **Idle on open/resume:** should resuming a session whose cache is estimated expired compact immediately, or only arm after a settled run/next input? (Prior art avoids compact-on-open.)
   - **Agent answered:** do not compact merely because a session was opened/resumed (prior art avoids compact-on-open). Idle timers arm only after a settled run/real activity baseline; a first post-expiry input on a reopened session may compact first in a later input-hook path, but that is not part of the initial open/resume behavior.
7. **`cache_warming_decision` gating:** allow pi idle warming to refresh old cache and push the deadline while idle; after idle compaction, stop warming the new compacted context until the next real turn. Confirm desired scope.
   - **Agent answered:** yes. Allow pre-expiry refresh/warming to move `lastCacheUse` and the deadline forward; after idle compaction completes, stop warming the fresh compacted context until the next real turn (clear the stop when the next real user request/run starts). Note pi idle warming requires declared `model.promptCache` metadata and `cacheWarming: "idle"`.
8. **Idle compaction trigger path:** with prefix compaction enabled and cheap secondary model configured, should idle compaction always attempt the replay (one extra API call while idle), or only use deterministic checkpoints when they exist and use replay only when missing/uncovered? User's example suggests replay is acceptable; confirm.
   - **Agent answered:** after-expiry idle compaction must default to deterministic checkpoints/VCC render with no extra provider call. Exact prefix replay cannot produce a cache hit after expiry; a secondary-model replay is a cold full-context send, not prefix reuse. Replay on idle is at most an explicit opt-in, and never silently to the session model; fail closed to deterministic.
9. **Cross-provider/cache capture persistence:** confirm in-memory capture only for first cut; resume exact-prefix replay needs disk persistence later if desired.
   - **Agent answered:** in-memory capture only for the first cut; document that exact replay is unavailable after resume/reload until persistence is added. Secondary canonical replay may still work when implemented.
10. **No warm-up anywhere in first cut** (active or idle) — confirm.
    - **Agent answered:** confirmed. No post-compaction 1-token/pre-warm request anywhere, and gate pi's own idle warming off the fresh compacted context after idle compaction until the next real turn.
