# pi-blackhole

**Deterministic compaction + checkpointed session-state reconstruction for [Pi](https://github.com/earendil-works/pi) — in one unified extension.**

`/blackhole` replaces Pi's LLM-based `/compact` with a deterministic structural summary plus a rolling checkpointed handoff. A structured background checkpoint observer runs as separate billed model calls to maintain canonical state, next actions, constraints, decisions/rationale, and rejected approaches across 4–5+ compactions; the main agent can also submit its own handoff through `self_compact`. Per-worker model fallback chains with persisted cooldowns. One JSON file to configure it all.

> **Branch note:** this branch is actively developing **checkpointed compaction** (observer checkpoints, `self_compact`, forward-looking handoff assembly, composed context accounting, opt-in idle/cache-aware compaction). The dormant Observer → Reflector → Dropper worker runtime and pending-file writers were removed; the historical ledger remains readable for recall/export compatibility. See [`docs/observational-memory.md`](docs/observational-memory.md) and [`work_docs/plan-checkpointed-compaction-rework.md`](work_docs/plan-checkpointed-compaction-rework.md).

> **A note from the maintainer: this is experimental.**
>
> It won't save you tokens by itself. Compacting is free — no model call, just structure. Remembering is not: the background workers wake up as your session grows, read what happened, and write down what seems worth keeping. Those are real billed calls. Untuned, on your main coding model, this costs more than doing nothing. It only earns its keep with the workers on something cheap or free.
>
> It also doesn't solve compaction — nobody has, as far as I know. It takes a different approach ([observational memory](https://mastra.ai/blog/observational-memory), via [pi-observational-memory](https://github.com/elpapi42/pi-observational-memory)) and merges it with [pi-vcc](https://github.com/sting8k/pi-vcc), because the two conflicted when installed together. I merged them and vibeslopped a lot on top: robustness work, new behavior, and bugfixes ported from both upstreams. The recap is pattern-matching, not understanding: it guesses at goals and preferences from their shape. The memory is model-written, so it has the opposite weakness: it can keep what sounds right but isn't. Assume both need the search tool as a backstop.
>
> Want only one half? Use the project that does just that half. No hard feelings.
>
> Scope stays tight on purpose: forks welcome, bug fixes welcome and reviewed, new features only if they serve conversation compaction itself — not the week's AI fad bolted on. Almost everything is a toggle, which I'll admit is tiring; I use a small slice myself. Memory on most days, off some days. Workers on free models, waking rarely, size-based auto-compaction as a backstop. Most days I don't compact at all — fresh sessions beat resumed ones.
>
> Best fit is someone who doesn't count every token: code locally and push the workers to free hosted models, or code on a top model and run the workers on a local card — knowing each worker's different instructions wipe the local prompt cache for the next one. No measurements, no comparisons against other methods. Fast and nearly free the way I run it, good enough for what I need.

---

## Install

```bash
# From npm (recommended)
pi install npm:pi-blackhole

# Or directly from GitHub.
# Requires npmCommand to be set in settings.json, otherwise pi runs
# `npm install --omit=dev`, devDependencies are skipped, and dist/ is not built.
# Example: "npmCommand": ["npm"] in ~/.pi/agent/settings.json
pi install git:github.com/k0valik/pi-blackhole
```

If you have standalone `pi-vcc` or `pi-observational-memory` installed, remove them first — they conflict and will prevent blackhole from loading:

```bash
pi uninstall npm / git:https://github.com/sting8k/pi-vcc
pi uninstall npm / git:https://github.com/elpapi42/pi-observational-memory
```

Then `/reload` or restart Pi. The config file at `~/.pi/agent/pi-blackhole/pi-blackhole-config.json` is created with sensible defaults — no setup required for the default behavior. Config merges global → project → env → session (session is ephemeral). See **[`docs/CONFIG.md`](docs/CONFIG.md)** for tuning or run `/blackhole settings` to open the interactive overlay.

> **Want a guided setup?** Pass [`llms.txt`](llms.txt) to your agent — it will walk you through the interview, including picking cheap fallback models for your providers.

---

## ✨ What's new

> **Latest release: [0.6.0](CHANGELOG.md#060---2026-12-15)**
>
> - **`recall` is rebuilt around refs and scoped search** — `#N`/`#N-M`, `#N:path`/`#N:text`, sticky `mN` aliases, and 12-hex memory/checkpoint record ids share one grammar with refs+scoped search; checkpoint record ids open full persisted state/deltas. `source:file` aggregates touched files, search pages hold 5 hits, refs pages 10 items, and `/blackhole-recall` shares the same service and 48k budget. Removed `scope:`/`mode:` tokens are literal search text.
> - **Recall refuses content already in the current context window** — compaction-aware detection omits live refs and search hits, returns a teaching note when everything is live, and keeps summarized-away or `context_edit`-replaced originals recallable; detection is fail-open.
> - **Search reranks by per-block term coverage and keeps thinking searchable** — assistant thinking is indexed in `source:"all"`, hits rerank after BM25 by distinct query terms inside one independently searchable block, and raw tool output loses ties to conversation and reasoning.
> - **Recall refs, drill-downs and budgets stay accurate under pressure** — malformed ref tokens are tolerated and reported, partial ranges show lineage coverage, drill-downs point at real content with paging headers and continuation hints, and paged/ref responses name exact omitted refs instead of skipping content.
> - **Observer skips Pi's system-prompt entries, and inline compaction survives wrapped `compact()`** — leading `role:"system"` entries no longer trigger observers early, and host discovery accepts delegating `compact()` wrappers without loading a duplicate Pi copy.
> - **Memory entries now record the worker model and usage behind them** — observations and reflections carry optional `model`, `thinking` and `usage` metadata (including batched and fallback runs) without ever leaking into folded worker prompts; `debugLog` adds per-stage `worker.usage` summaries even for empty or failed runs.
>
> See [`CHANGELOG.md`](CHANGELOG.md) for detailed fixes and contribution history.

---

## What it does

Long engineering sessions degrade. Pi's native `/compact` calls an LLM to write a free-form prose summary — then compacts that summary, then compacts the next. After a few cycles, load-bearing details vanish: why a decision was made, which approaches were rejected, what the user clarified early on. The session is still alive; the agent has stopped carrying the real context.

`pi-blackhole` solves this in two complementary ways:

- **Algorithmic compaction** — a deterministic, zero-cost `compile()` pipeline extracts structured sections (goal, files, commits, preferences, brief transcript) and replaces the old conversation with one compact block. No LLM is called for compaction itself.
- **Checkpointed session state** — a structured checkpoint observer runs during the session and maintains a rolling canonical state snapshot plus bounded historical deltas in branch custom entries. Each checkpoint records next actions, blockers, constraints, decisions with rationale, rejected approaches, and verified source coverage; compaction renders canonical state first, with bounded history collapsing deterministically to recall pointers when over budget.

Both halves share a single hook and a single output. Together they keep the agent's context sharp across arbitrarily long sessions — without the cost, drift, or erosion of repeated LLM-based summarization.

Blackhole also preserves confirmed answers from several common question-tool result formats in deterministic compaction and observer context. This is best-effort and shape-guarded: cancellations, drafts, timeouts, and control actions are not treated as user decisions.

---

## Commands

| Command                          | Description & Options                                                                                                                                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/blackhole`                     | Manual compact — runs a due observer checkpoint, renders the deterministic/checkpoint summary, then sends a post-compaction continuation steer (or supplied follow-up prompt)                                                                                   |
| `/blackhole settings`            | Open the configuration overlay _(Alias: `/blackhole configure`)_                                                                                                                                                                                                |
| `/blackhole changelog`           | Open the in-app changelog viewer                                                                                                                                                                                                                                |
| `/blackhole cleanup`             | Remove orphaned historical pending files                                                                                                                                                                                                                        |
| `/blackhole om-off`              | Disable observational memory                                                                                                                                                                                                                                    |
| `/blackhole om-on`               | Enable observational memory                                                                                                                                                                                                                                     |
| `/blackhole-memory`              | Checkpoint/context status; historical legacy ledger counts when present _(Same as `/blackhole-memory status`)_                                                                                                                                                  |
| `/blackhole-memory view`         | Show historical visible observations and reflections (legacy ledger compatibility), copied to clipboard                                                                                                                                                         |
| `/blackhole-memory full`         | Show **all** historical recorded observations and reflections (including dropped observations), copied to clipboard                                                                                                                                             |
| `/blackhole-recall <refs/query>` | Search session history or open refs. Supports `#N`, `#N-M`, `#N:path`/`#N:text`, `mN`, 12-hex memory/checkpoint record ids, `source:file`, `page:N`, regex _(Same implementation as the agent `recall` tool)_                                                   |
| `/blackhole-export`              | Export distilled project memory (observations/reflections across past sessions + pending buffers) to import-ready markdown _(Options: `out:<path>.md` `days:<N>` `mode:distilled\|timeline` — e.g. `days:7 mode:timeline` for the recent chronological stream)_ |

All commands work regardless of `compaction` mode — only _when_ auto-compaction fires changes. See [Compaction modes](#compaction-modes) below.

> `days:N` is a rolling snapshot, not exactly-once replication: the still-active session stays excluded and its memory can age out of the window before it becomes eligible.

Headless runs for cron/systemd timers reuse the same argument grammar: `pi --no-session --blackhole-export "days:7 mode:timeline out:memory/weekly.md" -p` (run from the project root). The summary prints to stdout, parse/IO failures exit non-zero, and the snapshot semantics above apply unchanged. Pass `--no-session` to guarantee no session file is created (message-less probe runs persisted none, but session persistence is host behavior).

<details>
<summary>The `recall` tool (agent-facing)</summary>

The agent gets one unified `recall` tool that handles every form of historical lookup. Searches read the raw session file directly, bypassing compaction.

| Input           | What it does                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `#N` / `#N-M`   | Open exact transcript entries by global index, bounded by the response budget.                                                            |
| `#N:path`       | Drill into file content from a tool call (e.g. `#42:auth.ts`, `#42:auth.ts:30`, `#42:auth.ts:full`).                                      |
| `#N:text`       | Drill into a message body with the same paging (`#42:text`, `#42:text:30`, `#42:text:full`).                                              |
| `mN`            | Open a sticky memory alias from the current/previous compaction summaries. Old 12-hex memory ids and checkpoint record ids still resolve. |
| `[12-char hex]` | Native observation/reflection key; the tool still accepts it in `refs` and as a bare leading query.                                       |
| Free text       | BM25-ranked search across transcript and tool-call content. Rare terms weighted higher.                                                   |
| `refs` + query  | Scoped search: refs form the corpus, with automatic global fallback only when the scope has zero hits.                                    |
| `source:file`   | Without a query, list touched files; with a query, search only write/edit content.                                                        |
| Regex           | Pattern search (e.g. `fork.*pi-vcc`, `hook\|inject`).                                                                                     |

Leading refs are parsed from `query`, so `#42 both cloned learned` opens scoped search around `#42` instead of searching the literal string. A ref-like token after the first text token stays query text (`github issue #123 resolution`).

New compaction summaries render sticky aliases and exact source anchors (`[m12 @ #134-147]`), not bounding spans. When a refs/search result includes transcript entries, related observations and reflections are shown alongside it. Recall refuses refs and search hits already in the model's current context window (compaction-aware, including the kept tail); mixed results show only older history and name the omitted live entries. Detection is fail-open.

Every recall response is capped at `recallResponseMaxChars` (default 48,000 ≈ 12k tokens). Search snippet lines, ref bodies, drill-down bodies, and related observation bodies are clipped to keep a single huge stored message from flooding the context; a truncation marker names the exact omitted entries/hits/refs and how to continue (`#N:text` / `#N:path` / `refs:"#…"` / `page:N` when nothing on the page was skipped). A capped drill-down cuts only at line boundaries and names the first line it did not show, so the next `#N:path:offset:limit` call continues there without skipping or repeating lines.

Search pages hold 5 hits; refs-only pages hold 10 items and cap inline bodies (10k for one entry, 25k shared across a multi-entry page) so a page stays below the host display cap. `page` must be a positive integer. The `/blackhole-recall` command exposes the same service, grammar, and budget to the user. Results are shown as a collapsible message and auto-fed to the agent as context. Removed `scope:`/`mode:` tokens are literal search text.

</details>

---

## Compaction modes

Two modes, one shared goal: keep your agent's context sharp without manual housekeeping. (`compaction: "off"` is a third escape hatch that hands everything back to Pi.)

|                           | Auto (default)                                   | Manual (`compaction: "manual"`)                  | Off (`compaction: "off"`)                                         |
| ------------------------- | ------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------- |
| Checkpoint observer run?  | Yes (at threshold fractions / observer budget)   | Only on `/blackhole` when a checkpoint is due    | No auto checkpoints; `/blackhole` runs due observer if applicable |
| Checkpoints stored in     | Branch custom entries (`om.checkpoint.recorded`) | Branch custom entries                            | Branch custom entries                                             |
| Auto-compact on threshold | Yes — composed auto-compaction threshold         | No                                               | No (Pi handles it)                                                |
| `/compact` (Pi built-in)  | Replaced by blackhole                            | Pi handles                                       | Pi handles                                                        |
| `/blackhole`              | Manual compact using checkpoints/VCC fallback    | **Required** to compact                          | Optional, but works                                               |
| Use case                  | "Install and forget"                             | "I want to control when context gets compressed" | "Let Pi handle it, but I want `/blackhole` when I need it"        |

Manual mode uses the same checkpoint pipeline: `/blackhole` runs a due observer checkpoint when needed, compacts immediately from available checkpoints (or the deterministic VCC fallback), then continues the agent after completion. Old `<sessionId>-pending.json` buffers from previous versions are still read for migration: `/blackhole` flushes them to the branch before compacting, and `/blackhole-export` includes them. No new pending or cursor files are written.

`compaction: "off"` + `memory: false` (or `PI_BLACKHOLE_PASSIVE=true`) completely disables all background workers and blackhole's auto-compaction — useful for debugging or comparing against Pi's native path. Explicit `/blackhole` still works in this mode.

#### Who owns the compaction?

With the default `compactionEngine: "blackhole"`, blackhole's `session_before_compact` hook owns every compaction Pi initiates — threshold auto-compact, overflow recovery, and `/compact` — replacing Pi's LLM summarizer with the deterministic pipeline. The only exception is defensive: if both the VCC summary and the OM projection come up empty (a pathological all-noise transcript), blackhole declines and Pi's native summarizer runs, so you never get a context-free replacement. With `compactionEngine: "pi-default"`, `compaction: "manual"`, or `compaction: "off"`, Pi handles everything except explicit `/blackhole` — and its native summarizer then runs on the active session model, never an OM worker model (`sessionFallback` and OM cooldowns do not apply to that call). See [`docs/CONFIG.md` → `compactionEngine`](docs/CONFIG.md#compactionengine) for the full interaction matrix.

### How does `/blackhole` compare to `/compact`?

- `/compact` calls an LLM to write a free-form summary — costly, lossy, no memory layer.
- `/blackhole` uses algorithmic section extraction (goals, files, commits, preferences…) **plus** injects observations and reflections from the session ledger. No LLM is involved in the compaction itself. Fast, deterministic, memory-preserving - the observational memory pipeline's arrived results apply instantly on compaction.

`/blackhole` is essentially a single `/compact` that just works — especially in manual mode.

---

### Unobserved raw tail (opt-in)

`tailBehavior: "unobserved"` retains original messages after trustworthy completed OM observation coverage, backing up to a complete user turn to avoid splitting tool interactions. Missing, invalid or disconnected coverage retains extra original history. Compaction and VCC never advance OM coverage. Pending observer input remains the original branch, including across restart and repeated compactions; no blocking observer flush is added.

The default remains `"minimal"`; `"pi-default"` is unchanged. This mode does not truncate retained tool outputs. If the raw tail plus summary cannot fit the model context minus Pi's `reserveTokens`, capacity is unknown, or no useful summary exists, Blackhole defers compaction rather than dropping the tail or invoking native summarization. Overflow recovery is the exception: after its tool-safe intra-turn cut, an empty unobserved selection retries in-house with the minimal tail cut (Pi's split-turn boundary, or compact-all when Pi offers none), and only if that cannot progress yields to Pi's native summarizer so the same oversized request is not retried unchanged. Token estimates are not a provider acceptance guarantee.

### Reusable VCC pressure fallback (opt-in)

`contextPressureFallback: "vcc"` enables a pressure fallback independently of `tailBehavior`; the default is `"off"`, so existing modes retain their behavior. A preferred context that fits is left alone. Otherwise VCC bridges older retained messages and keeps a recent raw suffix bounded by Pi's `keepRecentTokens`, using the model window minus `reserveTokens` and the current system prompt. Whole user-turn boundaries conservatively keep tool interactions together. If the newest turn cannot fit, capacity is unknown, or no useful summary is available, compaction explicitly defers. No native fallback silently drops the protected backlog.

Compaction records `om.preserveSourceHistory` as continuity intent, not observed coverage. The observer still reads original branch source entries, not VCC summaries, across compactions and restart. Pending work remains eligible even after the opt-in is disabled. No blocking observer flush is added. Estimates do not prove provider acceptance; tool schemas and provider-specific overhead can still cause an overflow.

## How it works

When `/blackhole` fires (manually or via the auto-trigger):

1. **Checkpoint assembly** renders the latest canonical checkpoint state (next actions, blockers, constraints, decisions/rationale), deterministic `[Latest User Request]`/`[Verification]` sections, bounded checkpoint history (including failures-and-fixes), and the deterministic appendix. In the default `compactionSummaryMode: "append"`, immutable segments carry only unseen checkpoint deltas; the canonical state, deterministic appendix, and full file ranking render once in a mutable bottom overlay, and older segments collapse deterministically to bounded provenance stubs. If no checkpoints exist, the deterministic VCC `compile()` pipeline supplies the summary.
2. **Historical ledger compatibility** still reads legacy `om.observations.*` / `om.reflections.*` records when present in an older session and renders their bounded projection below the summary. New sessions use checkpoints only.

The agent receives a forward-looking handoff plus deterministic repository facts in a single replacement block (or one delta-segment chain plus one bottom overlay in append mode). No LLM is called for the compaction itself; the checkpoint observer is a separate, budgeted worker call when a checkpoint is due.

---

## Quick start config

Defaults target ~128k context models and work out of the box — no tuning required. To keep costs low, set a cheap model for the background checkpoint observer (the only required change for most setups):

```json
{
  "observerModel": { "provider": "openrouter", "id": "qwen/qwen3-next-80b-a3b-instruct:free" }
}
```

Fallbacks (optional): the observer tries `observerModel → observerFallbackModels → base model` (skipping cooled-down models), then stops. The session model is **not** used unless you opt in with `sessionFallback: true` — observer runs on the session model add cost and bust its prompt cache, so the safe default is to configure a cheap observer model (above) and leave it off. See [`docs/CONFIG.md` → Model Configuration](docs/CONFIG.md#model-configuration).

Config file: **`~/.pi/agent/pi-blackhole/pi-blackhole-config.json`**

Full reference — every key, default, and env override — lives in:

- 📘 **[`docs/CONFIG.md`](docs/CONFIG.md)** — authoritative config reference. Start here for tuning.
- 🤖 **[`llms.txt`](llms.txt)** — agent-facing interview. Pass it to your agent for a guided setup.
- 📦 **[`example-config.json`](example-config.json)** — annotated example with fallback rationale and `thinking` levels.

---

## Demo

`/blackhole` collapses ~143k tokens of conversation into a ~6.3k structured summary (YMMV based on your settings). `/blackhole-memory` shows pipeline status. `/blackhole-recall` searches history — the agent can do the same via its `recall` tool.

https://github.com/user-attachments/assets/a7dd804d-6aca-4bdb-8b6e-0dd779363a43

### Checkpointed session state

With `memory: true` (the default), the checkpoint observer runs a constrained single-pass structured call (`record_checkpoint`) at progress checkpoints (`checkpointFractions`, default 35%/55% of the effective threshold, or earlier when uncovered content reaches the observer's usable input budget):

- **Observer** — reads only uncovered conversation entries, updates the canonical state snapshot (objective, current state, ordered next actions, blockers, constraints, milestones), and emits a new delta (decisions/rationale, rejected approaches, durable failures-and-fixes, important events, file pointers, verification, open questions); failures-and-fixes guidance is intentionally narrow (non-obvious errors plus the fix/prevention rule that changes future behavior). `complete` is required and explicit: `true` advances coverage through the entire delivered chunk, `false` advances only over a cited contiguous head prefix, and an incomplete chunk without one fails closed; oversized single entries fail rather than overrun the observer budget. Persisted checkpoint text is preserved verbatim; the observer receives the latest canonical baseline plus all previous checkpoint deltas as clearly separated background-only context (included when they fit, newest kept under pressure with recall markers), and the prompt instructs it not to repeat or re-summarize them and to process only the new slice; on the first checkpoint the background block is omitted and the prompt builds state from the new chunk alone. Observer-only serialization keeps only the leading and trailing ~20% of large tool results (`observerToolResultMaxChars`, default 10000 chars) with omitted counts and `recall` pointers, and collapses repeated large results. Explicit `state.supersededConstraints` retires revoked constraints; state and delta lists are deterministically capped.
- **Canonical rolling state** — checkpoints are immutable branch custom entries (`om.checkpoint.recorded`). The latest `[Session State]` is canonical; earlier completed milestones and constraints are carry-forward merged so a forgetful observer pass cannot erase them unless explicitly superseded or deterministically evicted at the 24-constraint cap (older records remain inspectable via their checkpoint record id). Older deltas collapse deterministically to recall-pointing skeletons under budget — never LLM-summarized summaries. Every checkpoint record's 12-hex id is openable through `recall` to recover full state, deltas, narrative, and verification omitted from compressed summaries. Rendered checkpoint summaries always include the latest user request and latest non-empty verification results when available, and are capped by `checkpointSummaryMaxTokens` (default derives 12% of the effective threshold, clamped 1,500–40,000), with fallback budget reserved before rendering. Opt-in `restoreRecentFiles` (default off) adds bounded cached excerpts of recent successful `read` results without re-reading the filesystem.
- **`self_compact`** — each committed observer checkpoint while the run is still active keeps the TUI saved-checkpoint notification; by default it does **not** inject a model-visible `blackhole-checkpoint` message. Opt-in `checkpointPassiveContext` re-enables that passive harness/environment context message (`display: true`, `triggerTurn: false`, skipped after settle, never triggering a turn). The main agent also receives a preparation notice near 75% of the threshold (delivered as `steer`) and can call `self_compact` (eligible from 50%) to submit its own forward-looking handoff/delta patches. The harness validates eligibility, stores an idempotent branch-scoped pending intent, and compacts at the next safe `turn_end` through the non-aborting inline path so the run continues. If a background observer covers the latest source before the tool call, a prior checkpoint lets the handoff still queue instead of failing with `no_new_content`; same-session branch switches invalidate pending intents. Observer and compaction writers are serialized, waiting up to `observerGraceTimeoutMs` (default 30,000 ms) for an already-started observer before cancelling it. A hard-threshold backstop still compacts without the tool, including under `midRunCompaction: "off"`.
- **Manual `/blackhole`** — runs a due observer checkpoint (including observer-budget spacing) first, compacts immediately using available checkpoints (or VCC fallback), and sends its continuation steer only after `onComplete`; no pre-compaction steering is inserted. With a follow-up argument, that prompt is sent after completion instead.

```
[Conversation turn] ──> checkpoint due (35% / 55% / observer budget)
                            │
                            v
                  checkpoint observer
                  (single structured record_checkpoint call)
                            │
                            v
             om.checkpoint.recorded branch entry
             (canonical state + delta + verified source coverage)
                            │
compaction ──> render: Compaction #N + [Session State] + [Latest User Request]
               + [Verification] + bounded [Checkpoint History]
               + optional [Recent Working Set] + [Deterministic State] + fallback
```

The model for the checkpoint observer uses the `observerModel` / `observerFallbackModels` / base/session fallback chain with persisted cooldowns and budgeted chunk fitting. `idleCompaction` is an opt-in timer (default off) that derives the active model's cache deadline from the last cache use (`assistant` request or pi `cache_warm` entry) plus declared `promptCache` TTL or `idleCompactionCacheTtlMs`, then compacts deterministically **after** expiry near the threshold — no extra LLM call, no prefix replay, and no warm-up. After idle compaction, pi idle warming of the fresh compacted prefix is suppressed until the next real turn.

`prefixCompaction` (default off) optionally adds a prefix-compaction replay summary during active/manual compaction: the last successful provider request is replayed with one summary instruction appended (exact payload on the active model for `openai-completions`, `openai-responses`, and `anthropic-messages`; canonical serialized replay for a configured secondary `prefixCompactionModel`), then merged with checkpoint output as a budgeted `[Agent Summary]` section without becoming a checkpoint record. Stale captures that do not cover the selected cut, replay errors, tool-call replies, `self_compact` handoffs, and idle compaction skip or fall back deterministically.

The legacy Observer → Reflector → Dropper worker runtime and pending writers were removed; the historical ledger and read-only pending parsing remain for compatibility. See [`docs/observational-memory.md`](docs/observational-memory.md) for the full checkpoint architecture and [`docs/CONFIG.md`](docs/CONFIG.md) for settings.

Subagent sessions are detected automatically and run **no OM workers, OM injection, or Blackhole-owned compaction** by default (`subagentMemory: "off"`): auto-compaction triggers skip children and `session_before_compact` yields to Pi's native summarizer (Pi may still compact a child natively at its own threshold). Set `subagentMemory: "inherit"` (or `PI_BLACKHOLE_SUBAGENT_MEMORY=inherit`) to let children follow the main session's `memory` value and Blackhole compaction ownership. Detection is best-effort and fails open to "main session"; a manually resumed session is treated as main unless a known child signal is present, and unsupported runners can add env markers via `PI_BLACKHOLE_SUBAGENT_MARKERS`. See [`docs/CONFIG.md` → subagentMemory](docs/CONFIG.md#subagentmemory).

If an observer attempt fails (model error, rate limit, timeout), the retry loop tries the next configured fallback model and records cooldowns; a failed pass never appends a checkpoint or advances coverage. A 30-second retry gate prevents hammering failing APIs across cycles. If no checkpoint exists at compaction time, VCC `compile()` remains the deterministic fallback; uncovered tail entries alongside checkpoints append a `[Fallback Summary]`.

---

<details>
<summary>What the agent sees after compaction</summary>

After compaction, the agent sees something like this (sections appear only when relevant — a session with no git commits won't show `[Commits]`):

```
[Session Goal]
- Fix the authentication bug in login flow
- [Scope change]
- Also update the session token refresh logic

[Files And Changes]
- Modified: src/auth/session.ts
- Created: tests/auth-refresh.test.ts

[Commits]
- a1b2c3d: fix(auth): refresh token after password reset

[Outstanding Context]
- lint check still failing on line 42

[User Preferences]
- Prefer Vietnamese responses
- Always run tests before committing

[user]
Fix the auth bug...

[assistant]
Root cause is a missing token refresh...
...transcript continues...

---
The conversation before this point has been compacted into the summary above.
Details not captured here — exact code, error messages, file paths — are only recoverable via `recall`.
Use `recall` to search the session history. Do not redo work already completed.

## Reflections
[m1 @ #12-18] User is building Acme Dashboard on Next.js 15 with Supabase auth.

## Observations
[m2 @ #30,#420-422,#531] 2026-05-23 [high] User decided to switch from REST to GraphQL; motivation was reducing over-fetching.
[m3 @ #531] 2026-05-23 [medium] GraphQL migration completed; user confirmed working.

----
Bracketed ids in reflections and observations connect to their source session entries.
These are condensed memories from earlier in this session.
When entries conflict, the entry with the latest timestamp reflects the latest known state.
Use `recall` with an id to retrieve original context.
----
```

> **Note:** The OM injection format uses `## Reflections` and `## Observations` Markdown headers followed by a brief footer. New summaries identify each record with a sticky `mN` alias and exact source anchors; old summaries keep their 12-char hex ids, and the agent (and you, via `/blackhole-recall`) can still resolve them. When no observations or reflections exist, only the short recall-guidance footer is appended.

</details>

---

<details>
<summary>Feature comparison</summary>

|                                             | pi-blackhole | pi-vcc | pi-obs-memory | Pi default |
| ------------------------------------------- | ------------ | ------ | ------------- | ---------- |
| Algorithmic compaction (no LLM cost)        | ✓            | ✓      | —             | —          |
| Deterministic output                        | ✓            | ✓      | —             | —          |
| Structured summary sections                 | ✓            | ✓      | —             | —          |
| Checkpointed canonical state                | ✓            | —      | —             | —          |
| Context survives across compactions         | ✓            | —      | ✓             | —          |
| Structured checkpoint observer              | ✓            | —      | —             | —          |
| Agent `self_compact` handoff                | ✓            | —      | —             | —          |
| Searchable history after compaction         | ✓            | ✓      | partial       | —          |
| Per-worker model config                     | ✓            | —      | —             | —          |
| Fallback model chains + persisted cooldowns | ✓            | —      | —             | —          |
| Manual flush mode (`compaction: "manual"`)  | ✓            | —      | —             | —          |
| Memory toggle (`/blackhole om-off`)         | ✓            | —      | —             | —          |
| Unified single-file config                  | ✓            | —      | —             | —          |
| Historical ledger read compatibility        | ✓            | ✓      | ✓             | —          |

</details>

---

## Uninstall

```bash
pi uninstall git:github.com/k0valik/pi-blackhole
rm -rf ~/.pi/agent/pi-blackhole
```

---

## Documentation map

| Doc                                                          | Audience          | What's in it                                                                              |
| ------------------------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------- |
| **[`README.md`](README.md)**                                 | You, now          | Install, commands, the pitch, the value, the demo.                                        |
| **[`CHANGELOG.md`](CHANGELOG.md)**                           | You               | Every release, what changed, who contributed.                                             |
| **[`CONTRIBUTING.md`](CONTRIBUTING.md)**                     | You, if helping   | Branch model, dev setup, PR description format, docs/changelog gates.                     |
| **[`docs/CONFIG.md`](docs/CONFIG.md)**                       | You, when tuning  | Every config key with type, default, behavior, and env-var overrides.                     |
| **[`llms.txt`](llms.txt)**                                   | Your agent        | Step-by-step guided setup interview, anti-patterns, exact file paths, internal constants. |
| **[`docs/MIGRATION-GUIDE.md`](docs/MIGRATION-GUIDE.md)**     | You, if upgrading | Old → new config key mapping, semantic changes, automatic migration behavior.             |
| **[`docs/OLD_CONFIG.md`](docs/OLD_CONFIG.md)**               | Reference only    | The legacy pi-vcc / pi-observational-memory config surface. Kept for historical context.  |
| **[`example-config.json`](example-config.json)**             | You               | Annotated example config with comments.                                                   |
| **[`docs/APPEND_COMPACTION.md`](docs/APPEND_COMPACTION.md)** | You, if curious   | Rules for `compactionSummaryMode: "append"`.                                              |

> **Note:** All docs except `README.md`, `CHANGELOG.md` (package root, read by `/blackhole changelog`), and `llms.txt` live under `docs/` — product docs (`architecture.md`, `CONFIG.md`, etc.); `archived_docs/` is local-only (gitignored).

---

## Credits

`pi-blackhole` started as a merge of two upstream projects but has since diverged significantly. The codebase still carries DNA from both:

- **[pi-vcc](https://github.com/sting8k/pi-vcc)** by @sting8k — algorithmic conversation compaction (the `compile()` pipeline, section extraction, recall core).
- **[pi-observational-memory](https://github.com/elpapi42/pi-observational-memory)** by @elpapi42 — session-ledger-based observation/reflection capture, memory agents, ledger folding.

What blackhole adds and reworks on top:

- **Checkpoint history** — one JSON file, not two.
- **Per-worker model fallback chains** with persisted cooldowns that survive Pi restarts.
- **Manual checkpoint compaction** — `compaction: "manual"` compacts only on `/blackhole`, using checkpoints or VCC fallback; legacy pending files are read/migrated on demand.
- **Conflict resolution** — OM hooks into vcc's compaction, not Pi's default.
- **Memory toggle** (`/blackhole om-off` / `/blackhole om-on`) — disable the checkpoint observer without uninstalling.
- **Historical ledger compatibility** — old `om.*` records, sticky `mN` aliases, and pending files stay readable through recall/export/view.
- **Custom provider bridge** — background observer agents loaded via jiti can still use provider stream functions registered by other extensions.
- **Per-cause cooldowns** — transient network/overload failures cool for minutes, quota/config failures for the configured hours, and content refusals skip only the current cycle; fallbacks are tried automatically and the 30-second retry gate prevents spam.
- **Structured checkpoint-observer prompt** — forward-looking handoff rules, coverage discipline, constraint supersession, and compact file/commit appendix.
- **OM-recall coupling** — refs and search results can surface related historical observations/reflections; sticky `mN` aliases make memory refs stable across compactions.
- **Thinking level support** — per-model `thinking` field for reasoning effort control, including `max` where supported by the provider.

## Historical reflection display

Legacy `om.reflections.*` lines from older sessions still show their latest supporting observation timestamp by default (`reflectionTimestamps: true`), and optional `reflectionSupersedes: true` displays `(supersedes <id>)` notes and retires replaced legacy reflections from compaction output. These settings apply only to historical ledger rendering; the checkpoint observer uses canonical constraints with `state.supersededConstraints` instead. Neither key adds model calls. Use `PI_BLACKHOLE_REFLECTION_TIMESTAMPS` and `PI_BLACKHOLE_REFLECTION_SUPERSEDES` for environment overrides. Export prefers reflection evidence time but omits notes.

## License

MIT
