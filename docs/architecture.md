# Architecture

pi-blackhole is a Pi extension that replaces LLM-based context compaction with deterministic assembly plus **checkpointed session-state reconstruction**. This branch (`feat/checkpointed-compaction`) is an experimental rework of the older Observer → Reflector → Dropper observational-memory pipeline. The dormant legacy worker runtime and pending writers were removed; the historical ledger remains read-only for recall/export compatibility.

> **Follow-up design (2026-12-21):** Append-mode semantics are implemented as delta-only immutable segments plus one mutable bottom overlay, with deterministic collapse to bounded provenance stubs. Canonical durable decisions/rejected approaches remain a follow-up. See [`work_docs/observations-append-compaction-and-durable-decisions.md`](../work_docs/observations-append-compaction-and-durable-decisions.md).

The entry point is `index.ts` (default export factory registered via `pi.extensions`).

## Startup loading

Startup registers commands, tools, and lifecycle hooks, scaffolds configuration,
and installs the host inline-compaction adapter before Pi binds the session.
The adapter must remain eager so it can capture the correct host session identity.

Optional implementations load on first use: settings, changelog, and cleanup
modules load when their subcommands run; export modules load after output-path
validation. Normal module caching reuses imports on later calls.

## Current design pillars

1. **Forward-looking handoff** — Compaction output is a note to the assistant's future self, not a changelog or implementation diary. It prioritizes next actions, blockers, constraints, decisions and rationale, rejected approaches, and non-obvious context. Code, diffs, commits, test commands, and changed files can be rediscovered from the repository and `recall`; the deterministic appendix owns those repository facts.
2. **Rolling canonical state** — A single canonical checkpoint state rolls forward across the whole session in branch custom entries (`om.checkpoint.recorded`). Older deltas are bounded history; when they exceed the carry budget they collapse deterministically to recall-pointing skeletons (never LLM-summarized summaries). The latest `[Session State]` is canonical and supersedes conflicting older deltas.
3. **Checkpoint observer** — One structured, single-pass `record_checkpoint` worker runs at configured progress checkpoints (`checkpointFractions`, default 35% and 55% of the effective threshold, or earlier when uncovered content reaches the observer's usable input budget). It returns the updated canonical state, a new delta, explicit `complete`, and exact cited `sourceEntryIds`; `complete=true` advances through the delivered chunk, `complete=false` only over a cited contiguous head prefix, missing `complete` is rejected, and incomplete chunks without a cited head prefix fail closed. The harness unions prior `constraints` and `completed` milestones into observer state so a forgetful pass cannot erase early requirements, while explicit `state.supersededConstraints` retires revoked constraints (including repeated incoming copies). Canonical state and delta lists have deterministic caps; stored strings are preserved. On later checkpoints the observer receives the latest canonical baseline plus all previous checkpoint deltas as background-only sections (window-scaled with at least 25% reserved for the new slice); on the first checkpoint that block is omitted entirely and the single-snapshot prompt says to build state from the new chunk alone. Prompts instruct it to process only the new chunk without repeating or re-summarizing prior checkpoints. Observer-only serialization shortens tool results above 10,000 chars to their leading/trailing ~20% edges and collapses repeated large results with recall pointers, renders images as compact path/MIME references (only matching `read` tool results inherit their call path), observer output is budget-capped, and oversized single head entries fail closed.
4. **Agent-facing cooperative compaction** — The always-registered `self_compact` tool lets the main assistant submit its own ordered handoff. The tool validates eligibility (50% of effective threshold) and runner/adapter/content safety, stores an idempotent pending intent, and executes at the next safe `turn_end` boundary through the non-aborting inline path so the original run continues. A preparation notice fires at 75% of the threshold and is delivered with `deliverAs: "steer"` using a clearly labeled continuation-handoff notice that asks the agent to pause and call `self_compact` without ending the task. A hard-threshold backstop still compacts when the agent never calls `self_compact`, including under `midRunCompaction: "off"` (which suppresses only below-threshold proactive behavior).
5. **Serialized writers and observer grace** — Checkpoint observers and compaction writers are serialized. A compaction waits up to `observerGraceTimeoutMs` (default 30s; `0` cancels immediately) for an already-started observer, lets a completed checkpoint append first, then cancels on timeout and suppresses late appends. Observer snapshots are checked against competing checkpoint/compaction appends and rebased against the live branch before commit. New automatic observer launches are skipped while compaction is in flight or `self_compact` is pending.
6. **Deterministic assembly with fallback** — `session_before_compact` renders a compact top-of-summary `[Checkpoint Timeline]` (one-liners for non-expanded/collapsed or removed checkpoints only: up to 8 recent plus an aggregate older range/record-id line, never duplicating expanded blocks), the latest canonical state, latest user request, latest non-empty verification, bounded checkpoint history (decisions/rejected approaches/failures-and-fixes/events/questions), and a deterministic appendix (plus opt-in cached recent-read working-set excerpts when `restoreRecentFiles` is enabled) (cwd, timestamp, git state, branch-derived `[Files]` hot/pinned/anchor index, and bounded commits). History collapse caps detailed skeletons at 8 plus an aggregate recall-pointer line, with skeleton highlights capped at 600 chars. `checkpointSummaryMaxTokens` (default derive `clamp(12% of threshold, 1500..40000)`, fallback 6000) caps canonical state, full rendered summary, and combined summary + fallback deterministically with a recall marker; fallback budget is reserved (up to 30%) before rendering so uncovered-tail summaries survive near-budget checkpoints, and the observer output allowance shares that cap. Checkpoint record ids open full state/deltas through `recall` (oversized records are clipped with an explicit marker, record id, and `recallResponseMaxChars` hint). For `minimal`/`pi-default` tails, `retainedTailProjection` bounds the provider-visible raw tail to 25% of the effective threshold (strip newest thinking blocks first, middle-truncate tool results oldest-first, omit older non-protected text, middle-truncate tool-call arguments only above 2,000 tokens, then head/tail-truncate last user and last assistant output) and replays in the `context` hook while source entries stay intact; `unobserved`/pressure tails keep their contracts. The top-level `[Checkpoint Timeline]` keeps collapsed or removed checkpoint ranges and record ids visible in both replace and append-overlay summaries. The file index scans tool calls (including Bash, nested calls, and arbitrary path-bearing MCP/custom tools) without materializing read-result bodies, ranks changed/read files with recency and git-dirty signals, protects pinned and early reference-anchor files, caps output with explicit overflow (default 20 paths), uses cwd-relative paths for project files, attaches up to four recent session-global `#N` touch anchors per file, merges duplicate VCC commit anchors onto `Git` recent-commit lines, and resolves move redirects chronologically so recreated old paths remain distinct. In append mode the replacement summary is replaced by immutable delta-only segments (only checkpoints newer than the prior `checkpointThroughSequence` horizon, plus any `[Fallback Summary]` for uncovered entries) followed by one mutable bottom overlay holding the canonical state, latest user request, verification, optional recent working-set excerpts, deterministic appendix, and full replace-mode file index, then one trailing recall/OM suffix; old segments collapse in deterministic batches to bounded provenance stubs while keeping the newest 2–3 full. If no checkpoints exist it falls back to VCC `compileSegment()` for the delta and the stripped compiled summary for the overlay. Uncovered tail entries add a `[Fallback Summary]` to the delta segment. `compactionSummaryMode: "append"` remains the default.
7. **Honest context accounting** — The effective threshold composes `min(cap, ratio × window, window − reserve)` and is re-derived per evaluation/model switch. Usage prefers trusted provider usage for the active model and falls back to a compaction-aware transcript estimator. Observer scheduling uses the observer model's own input budget, independent of the session window.
8. **Opt-in after-expiry idle compaction** — `idleCompaction` (default off) arms a timer after an `agent_settled` run when context is near the threshold. The deadline is last post-compaction cache use (successful/aborted assistant request or pi `cache_warm` usage entry for the active model) plus the declared `model.promptCache` TTL for the effective retention tier or the configured `idleCompactionCacheTtlMs` heuristic (legacy `idleCompactionAfterMs` alias). Unknown TTLs and sessions with no post-compaction cache use stay off. When the cache has expired, the normal deterministic compaction path runs without an extra LLM call or prefix replay; `cache_warm` refreshes re-arm the deadline, turn/session/abort/compaction events cancel it, and post-compaction pi idle warming is suppressed until the next real turn via `cache_warming_decision`. It waits for an active observer within `observerGraceTimeoutMs` before compacting.
9. **Opt-in prefix compaction replay** — `prefixCompaction` (default off) captures the last successful provider request (`before_provider_request`, in memory). During `session_before_compact` it replays the conversation with one appended summary instruction: exact captured payload for same-model `openai-completions`/`openai-responses`/`anthropic-messages` (prefix-cache reuse), or canonical serialized replay for a configured secondary `prefixCompactionModel` (cold cache, target context-window gate). Only captures whose leaf covers the selected cut are used for exact replay; `self_compact` handoffs, idle compaction, malformed/tool-call replies, and failures fall back deterministically. The agent summary merges as a budgeted `[Agent Summary]` section (replace summary or append overlay) and is carried in compaction details, not stored as a checkpoint record. No warm-up request is sent.

## Data flow

```
[Pi session entries]
      │
      ├──> checkpoint trigger (agent_start / turn_end)
      │      configured checkpointFractions or observer-budget spacing due
      │         └─> checkpoint observer (structured record_checkpoint)
      │                └─> om.checkpoint.recorded branch custom entry
      │                       (observer payload never enters live context directly)
      │                       + optional passive checkpoint environment context
      │                         (checkpointPassiveContext, off by default; active run
      │                          only; triggerTurn=false)
      │
      ├──> main assistant may call self_compact(summary, state?, delta?)
      │      └─> pending intent (idempotent, session-scoped)
      │             └─> next safe turn_end → append agent checkpoint + inline compaction
      │
      ├──> hard threshold trigger (turn_end / agent_end)
      │      composed threshold reached → inline or settled ctx.compact()
      │      (midRunCompaction off still runs this hard backstop)
      │
      ├──> idle compaction trigger (agent_settled, opt-in)
      │      cache expiry elapsed (last cache use + TTL) while above idleCompactionMinFraction
      │      → ctx.compact() (deterministic only; no prefix replay/warm-up)
      │
      ├──> manual /blackhole command
      │      wait observer grace → run observer if due → ctx.compact()
      │      → onComplete: follow-up prompt or post-compaction continuation steer
      │
      └──> session_before_compact
             optional prefix-compaction replay → [Agent Summary] contribution
             render canonical state + bounded history + deterministic appendix
             (+ [Fallback Summary] for uncovered tail; VCC compile fallback if no checkpoints)
             → compaction entry (append mode: delta-only immutable segment + mutable bottom overlay + fallback summary)
```

### Lifecycle hooks

- **`session_start` / `session_shutdown`** — Runtime generation lifecycle, subagent detection (which also gates Blackhole compaction ownership under `subagentMemory: "off"`), checkpoint/idle timer reset.
- **`agent_start` / `turn_end`** — Checkpoint scheduling, preparation notice (`steer`), and mid-run/hard-threshold compaction evaluation; `self_compact` intents execute at `turn_end`; observer and compaction writers serialize through observer grace.
- **`agent_end`** — Settled auto-compaction backstop. **`agent_before_settle`** — final actionable boundary that injects one `blackhole-compaction-continue` continuation when a `self_compact` compaction was followed only by a text acknowledgment or no post-compaction work (no user/queued message or tool calls).
- **`/blackhole` command handler** — Manual compaction: waits for an active observer, runs a due observer checkpoint, compacts immediately with existing checkpoints/VCC fallback, then sends the follow-up prompt or post-compaction continuation steer after `onComplete`.
- **`agent_settled`** — Clears leftover `self_compact` continuation markers (including aborted runs) and arms the opt-in idle/cache-aware compaction timer after a fully settled run.
- **`session_before_compact`** — Builds the replacement summary (checkpoint assembly or VCC fallback) and records compaction stats.
- **`session_compact` / `session_compact_failed`** — Display-only copy of dropped output, stats, failure attribution, and in-flight cleanup.
- **`context`** — Append-mode projection of immutable compaction segments plus mutable trailing state.

## Module map

```
index.ts                         # Factory: installs host adapter, registers hooks/commands/tools
src/
  core/                          # VCC deterministic compaction, recall, config, source anchors
    unified-config.ts            # Config loader, defaults, env overrides, validation
    summarize.ts                 # compile() / compileSegment() VCC entry points
    compaction-chain.ts          # Append-mode segment chain + projection
    recall-service.ts            # Unified recall refs/search/budget service
  extract/                       # VCC section extraction (goals, files, commits, preferences)
  hooks/
    before-compact.ts            # session_before_compact: checkpoint renderer + VCC fallback + cut policy
    compaction-context.ts        # context hook: append-mode projection (segments + overlay + stubs)
    compact-failed.ts            # failure visibility / attribution
    cosmetic-output.ts           # display-only pre-compaction output copy
  om/
    checkpoint/
      types.ts                   # CheckpointRecord/State/Delta, patches, validators, pending intent
      store.ts                   # collection, coverage, scheduling, agent/observer checkpoint builders
      prompt.ts                  # observer system prompt + record_checkpoint schemas
      observer.ts                # structured observer agent + observer pass + fallback/cooldown
      budget.ts                  # observer input-budget math (reuses shared prompt-budget)
      render.ts                  # canonical state, bounded/collapsed history, compaction summary
      deterministic.ts           # cwd/time/git, deterministic file index, commits appendix
      files.ts                   # branch-wide file activity, hot/LRU ranking, pinned/anchor tiers, file selection
      trigger.ts                 # lifecycle checkpoint scheduling + preparation notice
      self-compact.ts            # always-registered self_compact tool + eligibility gate
      idle.ts                    # opt-in idle/cache-aware compaction policy + timer
      eval.ts                    # fixture probe scoring + multi-cycle chain metrics harness
    context-accounting.ts        # provider-usage/estimator measurement + threshold diagnostics
    model-budget.ts              # composable threshold resolution, window helpers
    prompt-budget.ts             # measured checkpoint observer static/output budgets
    source-chunking.ts           # salvaged prefix cap / serialized fit helpers
    compaction-trigger.ts        # turn_end/agent_end triggers, self_compact execution, backstop
    inline-compaction.ts         # non-aborting inline compaction adapter + pending-tool guard
    runtime.ts                   # model resolution, cooldown, lifecycle, pending intents
    agents/                      # turn-cap/completion/context helpers
    ledger/                      # historical OM ledger/folding/projection/aliases (read by recall/export)
    provider-stream.ts           # custom provider stream bridge
    cooldown.ts                  # persisted model cooldowns
    worker-usage.ts              # provider usage capture/diagnostics
  commands/                      # /blackhole, /blackhole-memory, /blackhole-recall, export, cleanup
  tools/recall.ts                # Thin wrapper over recall-service
  pi-base/                       # Vendored config manager/settings modal
```

## Key types

### CheckpointRecord

Defined in `src/om/checkpoint/types.ts`.

```typescript
interface CheckpointRecord {
  version: 1;
  id: string;
  source: "observer" | "agent";
  createdAt: string;
  sequence: number;
  cycle: number;
  coversFromId: string;
  coversUpToId: string;
  sourceEntryIds: string[];
  state: CheckpointState;
  delta: CheckpointDelta;
  narrative?: string;
  model?: string;
  thinking?: ModelThinkingLevel;
  usage?: WorkerUsage;
}
```

`CheckpointState` carries objective/currentState plus deterministically capped lists on `completed`, `inProgress`, `blocked`, `nextActions`, and `constraints` (newest kept at caps; oldest evicted). String contents inside checkpoints are preserved verbatim in persisted records; only rendered prompts/summaries are bounded at read time with recall pointers to the intact record. A state patch may also carry `supersededConstraints` to remove exact prior constraints. Deltas carry capped lists of decisions, rejected approaches, important events, file pointers, verification status, and open questions. Validators fail closed; malformed entries are ignored by `collectCheckpoints`, and checkpoint record ids are resolvable through `recall`.

### Context accounting

`measureContextUsage()` returns tokens, usage source, composed threshold, window, threshold candidates/fraction, and self-compact eligibility. Trusted provider usage is only used when it belongs to the active model and no later model change invalidated it. `contextAccountingDebug()` exposes the same values in debug logs and status/command output.

## Legacy / retained modules

The dormant Observer→Reflector→Dropper runtime (`consolidation.ts`, `shutdown-observe.ts`, `agents/{observer,reflector,dropper}/`) and legacy pending/cursor writers were removed. Useful generic helpers were salvaged: `source-chunking.ts` (oldest-prefix token cap and serialized-prefix fit), `prompt-budget.ts` (prices the checkpoint observer prompt/schema), `agents/{agent-context,completion,turn-cap}.ts`, model resolution/cooldown/attempt helpers, and `worker-usage.ts`. The historical ledger (`src/om/ledger/`) and read-only legacy pending parsing (`src/om/pending.ts`) remain for recall, `/blackhole-export`, cleanup, and compatibility tests so old `om.folded` details, sticky `mN` aliases, legacy compaction summaries, and historical pending files keep resolving. See `work_docs/plan-checkpointed-compaction-rework.md` for the remaining cleanup/observability inventory.

## Provider stream bridge

Worker/checkpoint observer agents are loaded via `jiti` with `moduleCache: false`, creating a separate `pi-ai` instance whose `apiProviderRegistry` lacks custom providers registered by other extensions (e.g., `claude-bridge`). The extension captures custom `streamSimple` functions via `registerProvider` wrapping and an `agent_start` scan of `modelRegistry.registeredProviders`, storing them under a `Symbol.for()` global map. `createBridgeStreamFn()` in `src/om/provider-stream.ts` lets observer/agent loops use those providers without depending on pi-ai's registry.

## Upstream lineage

pi-blackhole carries DNA from both upstreams but has diverged significantly. `.pi/skills/lockstep/` classifies upstream changes for porting decisions.

- **From pi-vcc**: deterministic `compile()` pipeline, section extraction, recall core (`src/core/`, `src/extract/`).
- **From pi-observational-memory**: ledger model/folding/aliases, worker loop helpers, provider stream bridge, cooldowns; the active memory architecture is now the checkpoint observer/renderer described above.
- **pi-blackhole additions**: unified config, model fallback chains with persisted cooldowns, checkpointed session-state reconstruction, `self_compact`, composable threshold/context accounting, idle/cache-aware compaction, forward-looking handoff assembly, recall-scoped search/budgeting.
