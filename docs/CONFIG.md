# Configuration Reference — New Config Surface

> **Checkpointed-compaction branch note:** The active memory path on this branch is the structured checkpoint observer + `self_compact` + forward-looking compaction assembly (`docs/observational-memory.md`). Legacy worker keys (`observeAfterTokens`, `reflector*`, `dropper*`, pool caps, etc.) remain documented while old modules are pending cleanup; the checkpoint observer uses `observerModel`/`observerFallbackModels`, `cacheRetention`, `providerIdleTimeoutMs`, `workerAttemptTimeoutMs`, `agentMaxTurns`, and the active checkpoint keys documented below (`checkpointFractions`, `observerGraceTimeoutMs`, `observerToolResultMaxChars`, `checkpointSummaryMaxTokens`) plus `idleCompaction*`. `compactionSummaryMode` defaults to `"append"`.

Pi-blackhole's configuration lives at `~/.pi/agent/pi-blackhole/pi-blackhole-config.json`. This document describes the new unified config keys introduced by the config simplification.

## Config file safety

The config file must contain **valid JSON**. A trailing comma, partial write, or sync-conflict copy will cause the entire file to be rejected — the loader reports the failure instead of silently replacing your config with defaults.

**Current behavior:**
- Invalid JSON is surfaced as a yellow TUI warning — `Config file "pi-blackhole-config.json" is Invalid JSON: <parse error>. Using defaults.`
- `/blackhole settings` (alias `/blackhole configure`) still opens and shows defaults for the unreadable file — the modal does not block on the parse error
- Saves are diff-based against the file: only fields you actually changed are written, and unknown keys outside the schema (hand-edited extras) are preserved
- Changes take effect **immediately** — no session restart needed (the runtime reloads config from disk after save)

**If your config gets corrupted:** fix the JSON syntax directly in the file *before* saving from the modal. An unreadable file reads back as empty, so a `global`/`project` save has nothing to diff against and rewrites the file with exactly what the modal is showing (defaults, plus any env overrides) — everything the broken file held is gone. A `session`-scope save writes the session JSONL instead and leaves the file untouched.

## Quick Reference

```jsonc
{
  // ── Compaction ──
  "compaction": "auto",           // "auto" | "manual" | "off"
  "compactionEngine": "blackhole", // "blackhole" | "pi-default"
  "tailBehavior": "minimal",   // "pi-default" | "minimal" | "unobserved"
  "contextPressureFallback": "off", // "off" | "vcc"
  "showPreCompactionMessage": true, // Copy the latest assistant output only if dropped (max 16 KiB)
  "midRunCompaction": "off",    // "resume" | "pause" | "off" (default: off)
  "idleCompaction": false,       // opt-in idle/cache-aware compaction (default: false)
  "idleCompactionMinFraction": 0.85, // arm idle timer at this fraction of the effective threshold
  "idleCompactionAfterMs": 0,    // explicit idle delay in ms; 0/unset derives from model.promptCache TTL
  "checkpointFractions": [0.35, 0.55], // observer checkpoint schedule fractions of the effective threshold
  "observerGraceTimeoutMs": 30000, // wait for an already-started observer checkpoint before compacting; 0 cancels immediately
  "observerToolResultMaxChars": 10000, // observer-only tool-result truncation threshold; keeps leading/trailing ~20%; 0 disables
  "checkpointSummaryMaxTokens": 0, // rendered checkpoint summary cap; 0 derives 12% of threshold clamped to 1500..40000
  "compactionSummaryMode": "append", // "default" | "append" (default: "append")
  "compactAfterTokens": 0,        // Optional absolute cap for the composed threshold. 0 = not set. Never exactly 81000 (legacy residue — dropped)
  "compactAfterRatio": 0,         // OPT-IN: explicit ratio bound for the active model's context window (0 = not set; overrides preset ratio)
  "compactReserveTokens": 0,      // OPT-IN: optional window−reserve bound composed by minimum (0 = not set)
  "compactAfterPreset": "default",// Preset-curve selection knob (default "default" — 0.90 @32k → 0.40 @1M). Supplies the ratio bound when compactAfterRatio is unset
  "compactAfterPresets": {        // Hand-edited preset DEFINITIONS (name → window/ratio anchors) — NOT a settings-modal field
    "default": [                  // Same-name entries override the built-in curve; shown here for reference
      { "window": 32768, "ratio": 0.9 },
      { "window": 131072, "ratio": 0.8 },
      { "window": 262144, "ratio": 0.7 },
      { "window": 1048576, "ratio": 0.4 }
    ],
    "early-1m": [                 // User-added name — must be selected via the knob; single anchor = constant ratio
      { "window": 131072, "ratio": 0.6 }
    ]
  },
  "retainedToolOutputMaxTokens": 20000, // 0 = disabled; otherwise full historical tool-output budget
  "recallResponseMaxChars": 48000,      // recall response cap; 0 = unbounded; derived per-entry/line shares

  // ── Observational Memory ──
  "memory": true,                 // Enable OM workers + content injection
  "subagentMemory": "off",        // "off" = no OM in detected subagents, "inherit" = follow memory
  "sessionFallback": false,       // Opt in to the session model as last-resort fallback (costs main-model tokens, busts its prompt cache)
  "reflectionTimestamps": true,  // Show reflection evidence time
  "reflectionSupersedes": false, // Replacement notes; replaced reflections leave compaction output
  "observeOnShutdown": false,    // One bounded observer attempt before session exit
  "fullFoldAlways": true,         // Treat first compaction as full-fold boundary
  "statusBar": true,              // Footer token gauges (O/P/X) + worker events
  "showWorkerNotifications": true, // Routine observer/reflector/dropper progress toasts
  "observeAfterTokens": 15000,    // Token threshold for observer runs
  "reflectAfterTokens": 25000,    // Token threshold for reflector + dropper
  "observationsPoolMaxTokens": 20000, // Full-fold pressure + rendered observation-line cap
  "reflectionsPoolMaxTokens": 8000, // Rendered reflection-line cap
  "observationsPoolTargetTokens": 10000, // Target after dropper prune (no-op)
  "reflectorInputMaxTokens": 80000, // Reflector prompt token cap
  "dropperInputMaxTokens": 80000,  // Dropper prompt token cap
  "observerChunkMaxTokens": 40000, // Max source tokens per observer chunk
  "observerPreambleMaxTokens": 0,  // Preamble budget (0 = auto 30% of chunk)
  "dropperPressureThreshold": 0.70, // Pool-pressure relief valve
  "dropperPoolFullnessThreshold": 0.10, // Min pool fullness before dropper runs
  "agentMaxTurns": 16,            // Max turns per memory agent
  "providerIdleTimeoutMs": 0,     // Background provider body-idle timeout in ms (0 = disabled, unset = inherit pi default)
  "workerAttemptTimeoutMs": 0,    // Hard elapsed deadline per worker/model attempt (0 or unset = disabled)
  // "cacheRetention": "long",    // Optional worker prompt-cache retention: "none" | "short" | "long" (omit = inherit pi's effective setting)

  // ── Model configs (edit by hand) ──
  "model": { "provider": "...", "id": "..." },
  "observerModel": { "provider": "...", "id": "..." },
  "reflectorModel": { "provider": "...", "id": "..." },
  "dropperModel": { "provider": "...", "id": "..." },
  "observerFallbackModels": [ { "provider": "...", "id": "..." } ],
  "reflectorFallbackModels": [ { "provider": "...", "id": "..." } ],
  "dropperFallbackModels": [ { "provider": "...", "id": "..." } ],

  // ── Debug ──
  "debug": false,                 // Write debug snapshots to /tmp
  "debugLog": false               // Write debug JSONL to agent directory
}
```

## Compaction Section

### `compaction`

Controls when compaction triggers. Replaces the old `noAutoCompact` and partially replaces `passive`.

| Value | Auto-trigger | `/compact` (Pi built-in) | `/blackhole` |
|-------|:---:|:---:|:---:|
| `"auto"` | blackhole fires at the auto-compaction threshold ✓ | blackhole handles | blackhole handles |
| `"manual"` | skipped | Pi handles ✓ | blackhole handles |
| `"off"` | skipped (Pi handles) | Pi handles ✓ | blackhole handles |

**Examples:**

```jsonc
// Auto-compact (default)
{ "compaction": "auto" }

// Manual only — /compact falls through to Pi, /blackhole uses blackhole pipeline
{ "compaction": "manual" }

// Blackhole skips auto + /compact (Pi handles both), /blackhole still works
{ "compaction": "off" }
```

### `compactionEngine`

Controls which engine generates compaction summaries. Only meaningful when `compaction: "auto"` — for `"manual"`/`"off"` the engine is irrelevant because blackhole's hook lets Pi handle everything except `/blackhole`.

Replaces the old `overrideDefaultCompaction`.

| Value | Behavior |
|-------|----------|
| `"blackhole"` | Blackhole's `compile()` generates a structured summary and injects OM content (default). |
| `"pi-default"` | Pi handles ALL compaction (timing + execution). Blackhole's trigger skips entirely. Blackhole only activates for `/blackhole` command. |

**Interaction matrix:**

| `compaction` | `compactionEngine` | Auto-trigger | `/compact` | `/blackhole` |
|:---:|:---:|---|---|---|
| auto | blackhole | blackhole fires at the auto-compaction threshold ✓ | blackhole handles | blackhole handles |
| auto | pi-default | trigger skips (Pi decides when) | Pi handles | blackhole handles |
| manual | (any) | skipped | Pi handles ✓ | blackhole handles |
| off | (any) | skipped | Pi handles ✓ | blackhole handles |

**Which model summarizes on a yield?** Whenever blackhole steps aside — the `pi-default` engine row above, `manual`/`off` `/compact`, or the defensive empty-summary decline — Pi's own summarizer runs on the **active session model** (the model selected in the session, resolved at request time when it is virtual/routed). No observational-memory worker model is ever used for that summary, and `sessionFallback` plus OM cooldown policy do not apply to it: the OM worker chain and Pi's summarizer are separate ownership domains. With `compactionEngine: "blackhole"` no model is called for the summary at all — it is deterministic VCC extraction plus the ledger projection. Each yield emits a `before_compact.yields_to_pi_summarizer` debug trace with the reason and session-model identity, and blackhole warns once per cooldown window when a yield heads into a session model inside one of its own persisted cooldown windows. If your session model is unavailable or must not be used for summarization, switch it (`/model`) or set `compactionEngine: "blackhole"`. A pi-side setting that pins a dedicated summarizer model does not exist today (a `compaction.model` proposal was declined upstream; a configurable compaction model/thinking level is under discussion in [earendil-works/pi#7553](https://github.com/earendil-works/pi/issues/7553) / [#11255](https://github.com/earendil-works/pi/pull/11255)), and blackhole deliberately does not substitute OM worker models into that call.

### `tailBehavior`

Controls how much of the recent transcript stays *visible* after compaction. Only applies when `compactionEngine: "blackhole"`.

| Value | Behavior |
|-------|----------|
| `"pi-default"` | Use Pi's `firstKeptEntryId` — respects Pi's `keepRecentTokens` (~20k tokens kept). Messages before Pi's cut are compiled into the summary and removed from view. |
| `"minimal"` | Keep only the last user message, unless Pi provides a later safe split-turn boundary for an oversized current turn. Everything before the chosen boundary gets compiled and removed (default for both auto-triggered and manual `/blackhole`). When the live window has no user message after its first message (one long run), Pi's cut applies; with no usable Pi cut (for example overflow recovery that finds none), everything is compiled and no tail is kept. |
| `"unobserved"` | Keep original context after completed observer coverage, backing up to a safe user-turn boundary. Unknown or incomplete coverage keeps extra context; an oversized protected tail defers compaction. During overflow recovery, a tool-safe intra-turn cut runs first; if it still selects nothing, the minimal tail cut is tried, and only then a yield to Pi's summarizer replaces the deferral. Opt-in; default stays `"minimal"`. |

**Visual comparison:**

```
pi-default (Pi's cut at m3):
  Branch:  [m1] [m2] [m3] [m4] [m5] [m6]
            ──compiled──  ─────visible─────
                          (Pi's keepRecentTokens)

minimal (last user at m5):
  Branch:  [m1] [m2] [m3] [m4] [m5] [m6]
            ─────compiled──────  ─visible─
                                 (last user only)
```

**Effective behavior (how the hook resolves it):**

| Invocation | `tailBehavior` config | Effective |
|------------|:--------------------:|:---------:|
| Manual `/blackhole` | not set | `"minimal"` (aggressive) |
| Manual `/blackhole` | `"pi-default"` | `"pi-default"` |
| Auto-triggered | not set | `"minimal"` (aggressive) |
| Auto-triggered | `"minimal"` | `"minimal"` |
| Manual or auto-triggered | `"unobserved"` | `"unobserved"` |

**Examples:**

```jsonc
// Always use aggressive cut (both auto and manual — default)
{ "tailBehavior": "minimal" }

// Use Pi's gentler cut for both auto and manual
{ "tailBehavior": "pi-default" }
```

### `contextPressureFallback`

Default: `"off"`. Set `"vcc"` to bridge older retained context with a deterministic summary when the preferred projection does not fit, keeping a recent raw suffix bounded by Pi's `keepRecentTokens`. This works independently of `tailBehavior`. The observer still reads original history; fallback summaries never establish observation coverage. Unknown capacity or an oversized newest turn defers compaction. See [pressure fallback details](#reusable-vcc-pressure-fallback-opt-in).

```json
{ "contextPressureFallback": "vcc" }
```

### `showPreCompactionMessage`

Default `true`. After a successful Blackhole compaction, append a display-only copy of the **latest eligible assistant output**, but only if the cut removed it from view, so the terminal keeps showing the answer you were reading.

| Value | Behavior |
|-------|----------|
| `true` | If the latest eligible assistant text was dropped, copy up to 16 KiB into a plain `blackhole-pre-compaction-output` session entry, rendered as `[Previous output — display only]` below the retained tail and above the compaction card. |
| `false` | No copy; the compaction card appears alone (pre-0.5.x behavior). |

The copy is **cosmetic**: Pi renders the entry but never sends it to the model (`sessionEntryToContextMessages` returns nothing for plain `custom` entries), and Blackhole's own serializers only read `message` and `branch_summary` entries. It does not change `firstKeptEntryId`, the summary, or the auto-compaction threshold.

When the latest eligible answer is already retained by the cut (the common `minimal` case), nothing is copied; older answers are not reinserted after the retained answer. Compact-all with no retained tail copies the latest eligible answer.

Things that stay out of the copy: tool output, thinking blocks, images, and exact card layout. The copy is truncated at 16 KiB with a `[Copy truncated]` marker; each eligible compaction adds one entry to the session file (a bounded disk and redraw cost, not a token cost).

```jsonc
// Default: copy the latest answer only when the cut dropped it
{ "showPreCompactionMessage": true }

// Plain compaction card only
{ "showPreCompactionMessage": false }
```

### `midRunCompaction`

Controls the **mid-run** auto-compaction trigger. Pi's `agent_end` event only fires when a run exits — during long tool loops (agent calling tools turn after turn) the threshold would otherwise never be evaluated, and accumulated tokens could blow far past the auto-compaction threshold before compaction had any chance to run. This trigger evaluates the threshold at every `turn_end` (after each assistant message + tool executions) while the agent is still working.

Only applies when `compaction: "auto"` and `compactionEngine: "blackhole"`.

Full mechanism, history, and debugging guide: [mid-run-compaction.md](mid-run-compaction.md).

| Value | Behavior |
|-------|----------|
| `"resume"` *(experimental)* | Compact transparently at an awaited `turn_end`, then continue inside the **same** agent run and outer `session.prompt()` promise. No run abort and no synthetic continuation message. |
| `"pause"` | Use Pi's native interrupting `ctx.compact()` at the threshold, then stop. The user continues manually. |
| `"off"` | No proactive mid-run evaluation below the threshold; at/above the threshold a hard-threshold backstop still compacts transparently inline at `turn_end` (default). Non-persisted sessions resolve all modes to the inline path. |

`"resume"` reuses Pi's native summary, `session_before_compact`, session-entry, and context-rebuild pipeline. Blackhole's runtime adapter suppresses only the compaction method's initial internal `abort()`, then refreshes the low-level loop from the compacted `agent.state.messages` before another provider request. Completed tools stay paired, the active run signal is not aborted, background agents do not receive a false interrupt, and nested runners keep awaiting their original prompt promise.

**Compatibility is fail-closed.** The adapter recognizes the current Pi compact contract, including a thin `compact()` wrapper installed by another extension (such as pi-subagents) as long as it delegates to the captured method. If Pi internals drift, `"resume"` refuses the mid-run attempt, leaves the current run alive, reports the incompatibility, and suspends retries at that pressure level. It never falls back to the old abort + `blackhole-resume` path.

`"pause"` is intentionally different: it calls public `ctx.compact()`, which aborts the active run by design. That abort may propagate to extensions which treat the run signal as user cancellation, so use `"resume"` for transparent/subagent workflows.

**Non-persisted sessions (subagents, SDK/flow runners).** In-memory sessions (`SessionManager.inMemory()`) are typically disposed by their parent right after `agent_end`, so the deferred `agent_end` compaction reliably loses that race and bails on a stale extension ctx ([#92](https://github.com/k0valik/pi-blackhole/issues/92)); and `"pause"`'s run-interrupting `ctx.compact()` has no user to hand control back to. Non-persisted sessions therefore resolve **all three** `midRunCompaction` values to the transparent inline path at `turn_end` — same-run continuation, no abort, runner lifecycle untouched. Persisted sessions (TUI, file-backed) keep the configured semantics exactly. Fail-closed: when the inline adapter is unsupported for the host, non-persisted sessions skip mid-run compaction entirely — surfaced once per process via the `agent_start` warning; per-turn skips are debug-logged only (they are not counted, since the skip fires every turn while over threshold and would inflate a counter denominated in scheduled compactions). Separate visibility: every *scheduled* auto-compaction skipped because the ctx went stale is counted (`Skipped compactions (disposed ctx): N` in `/blackhole-memory` status, process-wide so a parent surfaces nested-session skips) and warned once per session (UI notification, or stderr for headless runs). Adapter-unavailable warnings are UI-only by design — headless sessions get no `console.warn` (it would leak into the subagent transcript) and the parent cannot be reached without knowing the subagent host, so headless operators watch `debug.ndjson` instead. The `agent_end` deferral remains as a backstop for persisted sessions and for pressure that only crosses the threshold on a run's final turn; non-persisted sessions with an unsupported adapter skip the settled path too (fail-closed).

**Re-trigger safety:** after a successful compaction, accumulated tokens are counted from the fresh compaction entry. Failed or cancelled attempts are suspended until pressure drops below the threshold.

```jsonc
// Default: no proactive below-threshold evaluation; hard-threshold backstop still compacts inline
{ "midRunCompaction": "off" }

// Opt in to transparent same-run compaction during long tool loops
{ "midRunCompaction": "resume" }

// Interrupt the run, compact, and hand control back to the user
{ "midRunCompaction": "pause" }
```

### `idleCompaction`, `idleCompactionMinFraction`, `idleCompactionAfterMs`

Opt-in **idle/cache-aware compaction** (default off). When a run has settled and the measured context is at or above `idleCompactionMinFraction` (default `0.85`) of the effective auto-compaction threshold, Blackhole arms a timer. If the session stays idle for the required delay, it compacts using existing checkpoints/VCC fallback without making another model call. The next real request then starts from the smaller compacted context instead of paying a cold full-context prefill after the provider prompt cache has expired.

The delay prefers an explicit `idleCompactionAfterMs`; when unset it uses the active model's `promptCache` TTL for the effective retention tier (`PI_CACHE_RETENTION=long` selects the long tier, `none` disables; otherwise short). If neither is known, idle compaction remains off. Explicit delays above Node's maximum timer delay (`2,147,483,647` ms) are rejected by config/env parsing and runtime delay resolution clamps to that bound. Any turn start, session switch, abort, or successful compaction cancels the timer. It honors the normal compaction ownership gates (`compaction: "auto"`, `compactionEngine: "blackhole"`, skipped providers, persisted sessions, pending `self_compact` intents), waits for an already-started observer checkpoint within `observerGraceTimeoutMs`, and re-evaluates context pressure before firing.

```jsonc
// Default: off
{ "idleCompaction": false }

// Opt in, firing after the model prompt-cache TTL elapses
{ "idleCompaction": true, "idleCompactionAfterMs": 0 }

// Explicit 10-minute idle delay near 90% of the effective threshold
{ "idleCompaction": true, "idleCompactionAfterMs": 600000, "idleCompactionMinFraction": 0.9 }
```

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `idleCompaction` | boolean | `false` | Opt-in; no extra LLM call is made by the idle trigger |
| `idleCompactionMinFraction` | number | `0.85` | Must be in `(0, 1]`; fraction of the effective threshold |
| `idleCompactionAfterMs` | number | unset (`0` = unset) | Optional explicit delay in ms; unset derives from model prompt-cache TTL; max `2,147,483,647` |

### `checkpointFractions`

Observer checkpoint schedule within each compaction cycle, expressed as fractions of the effective compaction threshold. Default `[0.35, 0.55]`. Values must be numbers in `(0, 1]`; the loader filters invalid entries, deduplicates, and sorts ascending. Each committed checkpoint in a cycle consumes the next fraction slot; once all slots are consumed, the background trigger can still run early when uncovered tokens reach the observer's usable input budget (`observerSpacingTokens`). The preparation notice stays at `0.68` and `self_compact` eligibility at `0.50` (code constants, not part of this array). Automatic checkpoint scheduling is suppressed in `compaction: "manual"`/`"off"` and `compactionEngine: "pi-default"`; manual `/blackhole` runs the observer first when `nextCheckpointDue` reports due, then compacts with available checkpoints (or VCC fallback).

| Type | Default | Range |
|------|---------|-------|
| number[] | `[0.35, 0.55]` | valid values in `(0, 1]`, sorted and deduplicated |

Environment override `PI_BLACKHOLE_CHECKPOINT_FRACTIONS` accepts comma-separated fractions (for example `0.35,0.6`); invalid/empty values fall back to the configured/default value.

### `observerGraceTimeoutMs`

Milliseconds compaction waits for an already-started checkpoint observer to finish before cancelling it and continuing. Default `30000`; `0` cancels an active observer immediately. Non-negative integer up to `2,147,483,647`; larger direct file/env values are rejected. While waiting, the observer can still append its validated checkpoint; if the grace timeout fires, its abort signal trips and late appends are suppressed. On timeout or branch change the compaction proceeds with whatever checkpoints already exist. Observer runs and compaction writers are serialized: new automatic observer launches are suppressed while compaction is in flight or a `self_compact` intent is pending, and an observer whose result races a competing checkpoint/compaction discards its result.

| Type | Default | Range |
|------|---------|-------|
| number | `30000` | `0` or positive integer ≤ `2,147,483,647` |

Environment override: `PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS`.

### `observerToolResultMaxChars`

Character threshold for the **observer-only** serialization path. Default `10000`; `0` disables truncation. Tool results larger than the threshold are shortened to their leading and trailing ~20% (roughly 15–20% from each end, preserving the beginning and ending where important context usually lives), with an omitted character (~token) count and a `recall` pointer between the kept edges. Identical large tool results repeated within the same serialized observer chunk are collapsed to an omission marker instead of duplicated bytes. Main-session serialization is unchanged. The observer still checks the serialized chunk against its usable budget and rejects an oversized single head source entry with `oversized_source_entry` rather than dispatching an over-budget prompt.

| Type | Default | Range |
|------|---------|-------|
| number | `10000` | `0` (disabled) or positive integer |

Environment override: `PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS`.

### `checkpointSummaryMaxTokens`

Hard budget for the rendered checkpoint compaction summary. Default `0` derives `clamp(floor(0.12 × effectiveThreshold), 1500, 40000)`; if the threshold is unknown the fallback is `6000`. An explicit positive integer overrides the derived value.

- Canonical `[Session State]` is capped at ~45% of the summary budget; `[Checkpoint History]` uses the explicit `historyBudgetTokens` when supplied, else ~20% of the summary budget (or `6000` when no summary cap is set).
- The full rendered summary and the combined summary + `[Fallback Summary]` in `before-compact.ts` are capped to the budget with deterministic prefix fitting and a truncation marker pointing to `recall`.
- The observer's output allowance is capped by the same summary budget (bounded by the observer model's own output allowance).

Exceeded budgets truncate deterministically rather than calling another model; trailing sections may be omitted when the combined output exceeds the cap. Historical checkpoints collapse to at most 8 detailed skeletons plus an aggregate older-checkpoint recall line, with skeleton highlights capped at 600 chars.

| Type | Default | Range |
|------|---------|-------|
| number | `0` (derive) | `0` or positive integer |

Environment override: `PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS`.

### `compactAfterTokens`

Absolute **cap** for the composed auto-compaction threshold. Optional — unset (or `0`) by default. The effective threshold is `min(cap, ratio × window, window − reserve)`: setting a cap can only move compaction earlier, never push it past the ratio or reserve bounds. When `compaction: "auto"` and measured context (trusted provider usage for the active model, else a transcript estimate) reaches the effective threshold, compaction triggers automatically — both mid-run (see `midRunCompaction`) and when the agent finishes a run. If the engine is `pi-default`, blackhole's trigger returns early before checking tokens.

| Type | Default |
|------|---------|
| number | unset (`0` = not set) |

**Legacy `81000` residue (migration):** Configs scaffolded by earlier versions, or written by the settings modal before the preset-curve release, literally contain `"compactAfterTokens": 81000` — the old fixed default posture, never a deliberate user pin. The loader treats exactly `81000` as that residue and drops it, so the selected preset curve (or a window-derived bound) governs. The drop does **not** apply to a value set via the `PI_BLACKHOLE_COMPACT_AFTER_TOKENS` env var — env overrides are always explicit. To set a deliberate cap, use any *other* value (e.g. `80000` or `180000`); the flat-81k behavior can no longer be reproduced by writing exactly `81000`.

**The interaction with Pi's threshold:** Pi has its own `keepRecentTokens` default (~20k tokens). Blackhole's threshold is independent — it's the trigger point, not the keep point. When blackhole's trigger fires, `tailBehavior` determines how much is actually kept visible.

### `retainedToolOutputMaxTokens`

Set to `0` to disable the budget entirely (opt-out). By default a 20000-token budget is applied.

Dedicated token budget for historical `toolResult` text and shell output retained by a Blackhole compaction. At the compaction boundary, Blackhole scans the retained tail newest-first, retaining each full text output while it fits. The text crossing the budget and all older text outputs are represented by compact markers that point to `recall #N` when a stable transcript index is available. That representation is persisted with the compaction and stays unchanged during ordinary provider calls until the next Blackhole compaction. Non-text parts such as images are preserved and do not count against this budget.

This only changes the retained context sent to the provider. Session JSONL, compaction summaries' source messages, and recall data remain full fidelity. Trailing results that have not yet been consumed by an assistant response are protected even when they exceed the budget; they can become eligible when a later compaction constructs a new retained representation.

| Type | Default | Range |
|------|---------|-------|
| number | 20000 | `0` (disabled) or positive integer |

### `recallResponseMaxChars`

Set to `0` to disable the budget entirely (opt-out). Default 48000 characters (~12k tokens).

Bounding cap on any single `recall` tool / `/blackhole-recall` response. A huge stored message (long tool-result line, large ref body, giant observation body) must never flood the agent's context. Per-entry and per-line allocations are derived internally from this one knob:

- Search snippet lines capped (~1000 chars) with the match kept visible.
- Refs-only entry bodies are capped inline (10k for one entry, 25k shared across a multi-entry page); a truncated body carries a continuation marker to `#N:text:full` / `#N:path:full`. Multiple drill-down refs share the page's total budget; memory text is budgeted before its separate source-evidence block.
- Related observation/reflection bodies capped (~1200 chars); full content stays reachable via the sticky `mN` alias or native 12-hex id.
- Search pages hold 5 hits; refs-only pages hold 10 items. `page` must be a positive integer; non-positive or fractional values are rejected. A refs+query call uses a compact scope header, so the search gets the full budget. Drill-down bodies are capped after reserving the search header/page budget.
- Total budget enforced entry-aware (trailing entries dropped before the header, footer names the omitted count + continuation; search/recent/ref continuation names the exact omitted refs instead of advancing `page`).

Session JSONL and the complete stored content are never modified — only what a single recall response renders is bounded. Multi-line payloads stay reachable via `#N:text:full` / `#N:path:full` or paged drill-downs (`#N:text:offset:limit` / `#N:path:offset:limit`). Because clipping is line-based, a single line longer than the effective response budget cannot be recovered in full by any view while the cap is below that line length; raise `recallResponseMaxChars` above the line length (or set it to `0`) and retry.

| Type | Default | Range |
|------|---------|-------|
| number | 48000 | `0` (unbounded) or positive integer |

### `compactAfterRatio` *(context-window-aware ratio bound, opt-in)*

Explicit ratio bound derived from the **active session model's context window**: the ratio candidate is `floor(contextWindow × compactAfterRatio)`. When set, it replaces the ratio supplied by the selected preset curve; the final threshold still composes with any `compactAfterTokens` cap and `compactReserveTokens` bound by minimum. The threshold is re-derived on every evaluation, so switching models mid-session (`/model`) takes effect on the next check automatically.

| Type | Default |
|------|---------|
| number (0, 1] | unset |

Examples on common windows at `0.65`:

```text
128k model → ~83k   200k model → ~130k   1M model → ~650k
```

**How the window is resolved** (see `model.contextWindow` below): per-model config override → Pi's model registry → 128k fallback. If Pi doesn't know your custom-provider model's window, set `contextWindow` on its model entry in this config so the ratio targets the real window.

### `compactReserveTokens` *(context-window-aware headroom bound, opt-in)*

Optional headroom bound: the reserve candidate is `contextWindow − compactReserveTokens` (clamped to ≥ 1), composed with the cap and ratio bounds by minimum. Because the preset curve also participates, a modest reserve only binds when it is tighter than the curve (e.g. at 1M the default curve fires around 418k, well before 1M − 32,768).

| Type | Default |
|------|---------|
| positive integer | unset |

```text
Reserve candidate: 200k window − 32k reserve → 168k    1M window − 32k reserve → 968k
```

**Composition & enabling:** the effective threshold is the minimum of all configured bounds: `min(compactAfterTokens?, ratio × window, compactReserveTokens ? window − reserve : ?)`. The ratio bound comes from explicit `compactAfterRatio` when valid, otherwise from the selected preset curve (`compactAfterPreset`, default `"default"`). An unset/invalid/zero knob is ignored. A file value of exactly `81000` is legacy scaffold residue and is dropped (see `compactAfterTokens`).

**Settings modal:** the numeric knobs appear under **Compaction** in `/blackhole settings` and are always visible — they use `0` to mean *not set*. Type a real value (e.g. `0.65`, `32768`) to engage the knob; set it back to `0` to disable. The **Compaction threshold preset** select sits alongside them and picks the ratio curve used when `compactAfterRatio` is unset. The loader treats a file value of `0` exactly like an absent key.

**Example:**

```jsonc
// Use an explicit ratio bound (128k → 83k, 200k → 130k, 1M → 650k)
{ "compactAfterRatio": 0.65 }

// Add a 32k headroom bound; min() with the preset/ratio curve still applies
{ "compactReserveTokens": 32768 }

// Cap compaction at 180k tokens; min() with the ratio/reserve bounds applies
{ "compactAfterTokens": 180000, "compactAfterRatio": 0.65 }
```

### `compactAfterPreset` *(preset-curve selection knob)*

Names which curve in the effective preset table supplies the ratio bound when `compactAfterRatio` is unset. The selected curve still composes with `compactAfterTokens` (cap) and `compactReserveTokens` (reserve) by minimum. Options = the built-in `default` curve plus any names you added in `compactAfterPresets`; the **Compaction threshold preset** select in `/blackhole settings` lists exactly those names, so the options and runtime resolution cannot disagree.

| Type | Default |
|------|---------|
| string | `"default"` |

An unknown name (typo, or a preset that was dropped for invalid data) warns once and falls back to the built-in `default` curve — resolution always returns a positive threshold, never an error.

Env override: `PI_BLACKHOLE_COMPACT_AFTER_PRESET`.

### `compactAfterPresets` *(preset curve definitions — hand-edited JSON only)*

Defines the window → ratio anchor lists that `compactAfterPreset` selects. **Not a settings-modal field and not a defaults key**: it is hand-edited JSON that config saves carry verbatim, so the modal can never diff, normalize, or clobber it. Built-in definitions ship in code; a same-name entry in this file overrides the built-in curve, and a new name extends the table.

Each preset is a name → ordered array of anchors, `{ "window": <int > 0>, "ratio": <0 < ratio ≤ 1> }`. The ratio at a window is **piecewise-linear interpolation** in window space between the surrounding anchors, and constant outside the anchor range; the effective threshold is `floor(window × ratio)` (minimum 1). A single-anchor preset degenerates to a constant ratio — effectively a global-ratio curve. Anchors are validated at parse time: `window` must be a positive integer and `ratio` in `(0, 1]`; the list is sorted ascending by `window` (a duplicate window keeps the last entry); a preset left with no valid anchors is dropped with a console warning.

Direction of the built-in curve is intentional: the ratio **falls** as the window grows. Small windows fill to ~90% (cheap to send, maximum usable history); huge windows compact early (paid per-token context cost, higher-quality summaries, sharper working set).

**Built-in `default` preset** (curve data is user-tunable — edit the `default` entry below to re-shape it):

| window | ratio | effective threshold (`floor`) | headroom |
| ------ | ----- | ----------------------------- | -------- |
| 32,768 | 0.90 | 29,491 | 3,277 |
| 131,072 | 0.80 | 104,857 | 26,215 |
| 262,144 | 0.70 | 183,500 | 78,644 |
| 1,048,576 | 0.40 | 419,430 | 629,146 |

Worked examples: 65,536 → ~0.867 (fires ~56,797); 200,000 → ~0.747 (fires ~149,482, ≈75% full); 1,000,000 → ~0.419 (fires ~418,530); 1,048,576 and above → exactly 0.40 (constant extrapolation); below 32,768 → 0.90 (constant).

**Example:**

```jsonc
{
  "compactAfterPreset": "default", // knob: options = built-in names + names defined below
  "compactAfterPresets": {
    "default": [
      // Same-name override of the built-in curve — anchor values may be tuned
      { "window": 32768, "ratio": 0.9 },
      { "window": 131072, "ratio": 0.8 },
      { "window": 262144, "ratio": 0.7 },
      { "window": 1048576, "ratio": 0.4 }
    ],
    "early-1m": [
      // User-added name (must be selected via the knob) — single anchor = constant 0.6 ratio
      { "window": 131072, "ratio": 0.6 }
    ]
  }
}
```

**Migration:** out of the box (no config) the built-in `default` curve supplies the ratio bound. A scaffolded/modal-written `"compactAfterTokens": 81000` from before this change is dropped at load (see `compactAfterTokens` above). You only need `compactAfterPresets` when you want to tune a curve or add presets of your own.

## Observational Memory Section

### `memory`

Controls whether observational memory workers run and whether OM content is injected into compaction summaries. **Notably, `memory: false` no longer blocks auto-compaction** — compaction and memory are truly orthogonal.

| Value | Behavior |
|-------|----------|
| `true` | OM workers run (observer, reflector, dropper). OM content injected into compaction summaries (default) |
| `false` | No OM workers. No OM content. Compaction still runs normally |

**Examples:**

```jsonc
// Full OM (default)
{ "memory": true }

// Compaction only, no OM workers
{ "memory": false, "compaction": "auto", "compactionEngine": "blackhole" }
```

### `subagentMemory`

Controls observational memory in sessions detected as subagents. Compaction is unaffected: children keep whatever `compactionEngine` their config resolves to.

| Value | Behavior |
|-------|----------|
| `"off"` | No OM workers and no OM injection in detected children (default) |
| `"inherit"` | Children follow the same `memory` value as the main session |

Detection is centralized in `src/core/subagent-detector.ts`: runner env markers (`PI_SUBAGENT_*`, `GENTLE_PI_AGENTS_*`), runner-owned session paths/custom entries, in-memory `fork`, and a generic ancestry marker (`PI_BLACKHOLE_ROOT_SESSIONS`) that every main session registers for its children. Unknown sessions are treated as main. `/resume` is ambiguous: a resumed session is treated as main unless a positive child signal is present. The ancestry registry is pruned at session shutdown (reload excepted) so a later main session in the same host is not mistaken for a child. For an unsupported runner, list extra env names in `PI_BLACKHOLE_SUBAGENT_MARKERS` (comma-separated).

Full mechanism, decision order, known blind spots and debugging: [subagent-detection.md](subagent-detection.md).

Precedence: `memory: false` still disables OM everywhere. Under `"off"`, a detected child stays off even if an inherited `PI_BLACKHOLE_MEMORY=true` resolved `memory` to true; to opt one child back in, set `PI_BLACKHOLE_SUBAGENT_MEMORY=inherit` (or the config value) for that child. Set `PI_BLACKHOLE_SUBAGENT_MEMORY=off` to force the default when the file says `inherit`.

```jsonc
{ "subagentMemory": "off" }      // default: no OM in subagents
{ "subagentMemory": "inherit" }  // run OM in subagents too
```

### `sessionFallback`

Defaults to `false`: when all OM model candidates are exhausted, the stage is **skipped** instead of falling back to the main coding (session) model. Set to `true` to opt in to the session model as a last resort — useful when you would rather a worker run on the main model than not run at all, but note that worker runs on the session model add cost and bust its prompt cache.

`sessionFallback` governs OM worker stages only. It does **not** change which model summarizes when blackhole yields compaction to Pi (`compactionEngine: "pi-default"` or `compaction: "manual"`/`"off"`): that summary always runs on the active session model. See [`compactionEngine`](#compactionengine) for the full boundary.

| Type | Default |
|------|---------|
| boolean | `false` |

### `reflectionTimestamps`

Boolean, default `true`. Show evidence time on reflection lines in compaction memory,
worker prompts, and `/blackhole-memory`. New reflections always store the latest usable
supporting observation timestamp, derived in code, even when display is off. Legacy
reflections without timestamps remain unchanged. Export prefers stored evidence time.

### `reflectionSupersedes`

Boolean, default `false`. Allow the reflector to cite earlier shown reflection ids
that a new fact replaces. The new line displays `(supersedes <id>)` and the replaced
reflection is retired from compaction projections and the observer preamble. Retired
reflections stay in the ledger, worker inputs, coverage, export and recall. Only the new reflection stores the annotation. Export and recall do not display
the suffix. With both reflection keys off, rendering, reflector prompt and tool schema
match the legacy output. Toggle changes affect the next compaction, not stored segments.

### `observeOnShutdown`

Default: `false`. Env: `PI_BLACKHOLE_OBSERVE_ON_SHUTDOWN`.

When enabled, persisted sessions get at most one observer request on quit, new, resume or fork. The unobserved tail must contain at least 200 raw tokens. A shared 20-second deadline covers waiting for in-flight consolidation and the observer request (`maxTurns: 1`). These bounds are code constants, not settings. The first model returned by normal observer resolution is used; request errors do not trigger a fallback or retry. No new reflector or dropper is launched. Reload, memory-off, skipped providers, legacy passive mode and retry-gated sessions are skipped. Cursors and observations use normal branch or manual-mode pending persistence. If the host session is closed before the flush completes, nothing is written for it (no observation, pending batch or cursor): the tail stays unobserved until a later session observes it. Shutdown always disposes the runtime, including on error or timeout.

Exit can be delayed up to 20 seconds. Forced termination, direct SDK disposal without a shutdown event and non-persisted sessions are not covered. A large tail is limited to one normal observer chunk; turn-cap checkpoints may cover only its cited prefix. This is best-effort, not a guarantee that the whole tail appears in export (export viability filters still apply).

### `fullFoldAlways`

Treat every compaction as a full-fold boundary so early reflections/drops survive the first compaction in a fresh session.

| Type | Default |
|------|---------|
| boolean | `true` |

### `observeAfterTokens`, `reflectAfterTokens`

Token thresholds that control when the OM pipeline runs. Unchanged from the previous config.

| Key | Default |
|-----|---------|
| `observeAfterTokens` | 15000 |
| `reflectAfterTokens` | 25000 |

Setting `observeAfterTokens` above `observerChunkMaxTokens` makes every observation pass run as multiple capped batches; the loader warns about that combination (it never clamps your values).

### `observationsPoolMaxTokens`

Stored observation-token pressure threshold for full-fold maintenance, plus a hard cap on estimated rendered observation lines in compaction output. IDs, timestamps, relevance labels and newline separators count. High/critical observations are preferred newest-first, then medium/low by relevance and recency. Oversized records are skipped; selected records stay whole and return to source order. Source history is not deleted.

| Type | Default |
|------|---------|
| number | 20000 |

### `reflectionsPoolMaxTokens`

Hard cap on estimated rendered reflection lines in compaction output. Selection is tiered before recency: reflections carrying a critical/high `relevance` marker, else a live critical/high supporting observation, form a priority tier that claims at most half the pool first (critical before high, newest-first within a tier); ordinary reflections fill the rest newest-first, and any leftover budget spills back to priority so the pool is never wasted. Whole records only, output restored to source order. Live support means present in the same projection — superseded, dropped or out-of-boundary support never promotes a reflection. Priority reflections that still cannot fit the whole pool are reported in a `before_compact.reflection_priority_overflow` debug event and a one-line notice in the compaction output instead of being silently evicted. IDs and newline separators count. Non-negative finite integer; `0` disables the cap. Invalid file values use the default. This does not limit worker prompts or raw/view lookups (observer and reflector preambles keep plain newest-first selection), and omitted source records remain available through `recall`.

| Type | Default |
|------|---------|
| non-negative integer | 8000 |

Both output budgets use the project's chars/4 estimate, not an exact provider tokenizer. Section headings, recall note and footer add tokens outside these line budgets; total trailing memory is not exactly 28,000 tokens. Compact-all retains eligible bounded memory and applies recorded drops.

### `observationsPoolTargetTokens`

Target token budget the dropper aims for after pruning. **Currently a no-op** in the pool algorithm. If unset or `>= observationsPoolMaxTokens`, the loader silently resets it to `floor(observationsPoolMaxTokens / 2)`.

| Type | Default |
|------|---------|
| number | 10000 |

### `reflectorInputMaxTokens`

Rolling window cap for reflector prompt tokens. The reflector only sees **new** observations plus a summary budget, capped at this value.

| Type | Default |
|------|---------|
| number | 80000 |

### `dropperInputMaxTokens`

Rolling window cap for dropper prompt tokens.

| Type | Default |
|------|---------|
| number | 80000 |

### `observerChunkMaxTokens`

Max source-entry tokens sent to the observer per chunk. The chunk is the oldest contiguous prefix of unobserved entries; overflow stays in the backlog and drains in bounded follow-up batches (same run, at most 3), so the coverage cursor never advances past entries the model was not shown.

| Type | Default |
|------|---------|
| number | 40000 |

### `observerPreambleMaxTokens`

Max preamble tokens per section (`CURRENT REFLECTIONS` / `CURRENT OBSERVATIONS`) in the observer prompt. Default `0` means auto-compute from `observerChunkMaxTokens` (30%). Applied in both auto/manual compaction modes so the observer prompt does not grow without bound as the session accumulates memory: observations are relevance-ranked, reflections newest-first. The pre-flight context guard prices the full prompt (chunk + rendered preamble + system prompt), so an oversized prompt skips the model cleanly instead of failing every attempt with a provider 400.

| Type | Default |
|------|---------|
| number | 0 |

### `dropperPressureThreshold`

Fraction of `observationsPoolMaxTokens` at which the dropper runs without new data. The pool must also clear `dropperPoolFullnessThreshold`; `1.0` disables pressure.

| Type | Default | Range |
|------|---------|-------|
| number | 0.70 | (0, 1] |

### `dropperPoolFullnessThreshold`

Minimum observation-pool fullness (fraction of `observationsPoolMaxTokens`) before the dropper may run. Prevents the dropper from churning a nearly empty pool. Once the pool passes this threshold, the dropper runs when enough new transcript accumulates (`reflectAfterTokens`) with new observations/reflections. Lower it (e.g. `0.05`) to have the dropper prune more eagerly on lean pools.

| Type | Default | Range |
|------|---------|-------|
| number | 0.10 | (0, 1] |

- **0.70** (default): pressure-driven dropper runs when the observation pool reaches 70% of `observationsPoolMaxTokens`
- **Higher** (e.g. 0.90): waits until the observation pool is fuller before pressure-driven pruning
- **Lower** (e.g. 0.50): starts pressure-driven pruning at lower observation-pool fullness
- **1.0**: disable pressure-driven dropper entirely — dropper only runs when new observation/reflection data exists AND pool fullness reaches `dropperPoolFullnessThreshold` (10% by default)

### `agentMaxTurns`

Shared turn cap for background memory agents. The active checkpoint observer passes `runtime.config.agentMaxTurns` (default `16`, falling back to `4` only if the runtime value is unset) to its agent loop, capping retry/reasoning iterations within one observer execution. Legacy observer/reflector/dropper workers use the same setting when run.

| Type | Default |
|------|---------|
| number | 16 |

### `cacheRetention`

Provider-neutral prompt-cache retention preference forwarded to the observer, reflector, and dropper worker streams. Unset defers to pi's effective setting (its provider default is `short`). Adapters that do not support a value ignore it, so `long` is opt-in rather than our default.

- **unset** — inherit pi's effective setting (its provider default is `short`).
- **`none`** — no prompt caching where the adapter supports it.
- **`short`** — short-lived retention, pi's provider default.
- **`long`** — extended retention where supported.

Accepted via plain config, `/blackhole settings`, or `PI_BLACKHOLE_CACHE_RETENTION`; values are case-insensitive on every path, so `"LONG"` resolves to `long`. The settings modal shows an explicit `unset` option so an untouched field never pins a value, and switching back to `unset` removes a stored value from the file; invalid file or env values are dropped at load and the previous value stays. The setting only affects memory workers, never foreground Pi chat requests.

Worker requests also carry a derived cache/routing key as the stream `sessionId`: `om:<stage>:<sessionId>`, scoped per stage because the three workers build structurally different prompt prefixes. Session ids long enough to exceed OpenAI's 64-character `prompt_cache_key` limit are hashed instead of tail-truncated, and a session without an id sends no key. `none` suppresses the key along with provider-side caching. Provider-required attribution headers (e.g. OpenCode `x-opencode-session`) still use the raw session id.

| Type | Default | Values |
|------|---------|--------|
| string | unset | `none` \| `short` \| `long` |

### `providerIdleTimeoutMs`

Body-idle timeout for background provider streams (observer/reflector/dropper worker HTTP requests). Higher values let background memory jobs tolerate longer silent provider intervals without forcing interactive Pi requests to wait equally long. Applied by wrapping the provider `fetch` with an undici dispatcher that injects `bodyTimeout`.

- **unset** — inherit pi's global provider timeout (no wrapper applied).
- **`0`** — explicitly disabled (no wrapper applied).
- **`> 0`** — allow at most this many milliseconds between response-body chunks.

This is not a hard request deadline: waiting for response headers, streamed heartbeat bytes, and later agent-loop turns can keep a worker alive longer. Use `workerAttemptTimeoutMs` when fallback must happen by a wall-clock deadline.

Accepted via plain config or `PI_BLACKHOLE_PROVIDER_IDLE_TIMEOUT_MS`. Negative values are rejected. WebSocket transports are not affected.

| Type | Default | Range |
|------|---------|-------|
| number | unset | `0` or positive integer |

### `workerAttemptTimeoutMs`

Hard elapsed deadline for one worker/model attempt. It covers the complete observer, reflector, or dropper agent loop for the selected model: response headers, streamed bodies and heartbeats, tool turns, and final confirmation. When the deadline expires, Blackhole aborts that attempt. A timeout is a transient failure, so a configured candidate gets the short `cooldownMinutesTransient` window and the next fallback is resolved immediately with a fresh deadline. The final session-model fallback behaves differently: it is attempted once per stage, and a timeout there records no cooldown and ends the stage's model search instead of retrying the same session model up to ten times.

- **unset** or **`0`** — disabled.
- **`> 0`** — abort one model attempt after this many milliseconds.

Accepted via plain config, `/blackhole settings`, or `PI_BLACKHOLE_WORKER_ATTEMPT_TIMEOUT_MS`. Settings-modal saves persist the key correctly at global, project, and session scope. Direct config and env values must not exceed 2,147,483,647 ms (Node's maximum timer delay); larger values are rejected. The settings UI caps edits at 3,600,000 ms. It only affects Blackhole workers, never foreground Pi chat requests.

| Type | Default | Range |
|------|---------|-------|
| number | unset | `0` or positive integer |

## Model Configuration

Model overrides are **first-class config keys**, not "unknown keys". They are fully parsed and validated by `loadUnifiedConfig()` and are **only editable via direct file edit** (the `/blackhole configure` overlay preserves them but does not surface them).

### Primary models

| Key | Description |
|-----|-------------|
| `model` | Base model override for all memory workers. Tried after stage-specific models and fallbacks. |
| `observerModel` | Primary observer model (most frequent worker). |
| `reflectorModel` | Primary reflector model (synthesizes durable facts). |
| `dropperModel` | Primary dropper model (prunes observations). |

### Fallback arrays

| Key | Description |
|-----|-------------|
| `observerFallbackModels` | Ordered fallback array for observer, tried after `observerModel`. |
| `reflectorFallbackModels` | Ordered fallback array for reflector, tried after `reflectorModel`. |
| `dropperFallbackModels` | Ordered fallback array for dropper, tried after `dropperModel`. |

### `OmModelConfig` schema

Each model config supports the following fields:

| Field | Type | Description |
|-------|------|-------------|
| `provider` | string | Provider name (required with `id`; omit both for a thinking-only modifier). |
| `id` | string | Model ID (required with `provider`; omit both for a thinking-only modifier). |
| `thinking` | enum | Thinking level: `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`. Defaults to `"low"` when unset. May be set alone, without `provider`/`id`, as a pure thinking-level modifier for the session-fallback model. |
| `cooldownHours` | number | Cooldown duration in hours after a rate-limit/quota/billing, configuration/auth, or unclassified error. Defaults to `1` when omitted. Set to `0` to disable every persisted cooldown. When a stage falls back to the session model, its setting also controls that model's cooldown, including on thinking-only entries. |
| `cooldownMinutesTransient` | number | Cooldown duration in minutes after a transient network/overload/5xx failure (WebSocket, `ECONNRESET`, timeout, `overloaded_error`, 502/503/504, and similar) on a configured candidate model. Defaults to `5` when omitted. Set to `0` to keep transient failures in-cycle only. Ignored when `cooldownHours` is `0`, and not applied to the session fallback. |
| `contextWindow` | number | Override for the model's context window. Inherits from Pi's model registry when unset. Requires `provider`+`id`; inert on thinking-only modifiers. |

A thinking-only entry (`{ "thinking": "low" }`, no `provider`/`id`) is never tried as a model candidate — it supplies the stage thinking level and any `cooldownHours` setting while the worker tracks the session model via `sessionFallback` (default `false`). `cooldownMinutesTransient` applies only to entries with `provider`+`id`; a transient failure on the session fallback stays in-cycle and writes no cooldown. With `sessionFallback: true` the session model is the last candidate. Thinking-only entries in `*FallbackModels` arrays are likewise skipped as candidates. An entry with exactly one of `provider`/`id` is rejected entirely (so a forgotten `id` cannot silently become a modifier).

**Example:**

```jsonc
{
  "observerModel": {
    "provider": "anthropic",
    "id": "claude-sonnet-4-20250514",
    "thinking": "low",
    "cooldownHours": 2,
    "cooldownMinutesTransient": 5,
    "contextWindow": 200000
  },
  "observerFallbackModels": [
    { "provider": "openai", "id": "gpt-4o", "thinking": "minimal" }
  ]
}
```

**Thinking-only (track the session model, e.g. single-model llama.cpp setups):**

```jsonc
{
  "observerModel": { "thinking": "low" },
  "reflectorModel": { "thinking": "medium" },
  "dropperModel": { "thinking": "off" }
}
```

## UI Section

### `statusBar`

Show the footer status bar: three token gauges — O (transcript since last observer run), P (observation pool fill), X (context since last compaction) — plus worker spinners and `✓ +N` completion events. O and P render only while [`memory`](#memory) is `true`: with observational memory disabled the pipeline hard-returns before any observer runs, so a filling gauge would imply a note-taking pass that is never due. The gauges return on the next render after `/blackhole om-on` re-enables memory. If the host theme cannot be read or throws while formatting, the footer falls back to plain text for that render and colors resume on the next render that succeeds; Blackhole does not initialize or replace the host theme.

| Type | Default |
|------|---------|
| boolean | `true` |

### `showWorkerNotifications`

Routine observer, reflector, and dropper progress toasts — `observer running on ~N-token chunk`, `N observations recorded`, `reflector running`, `dropper running`, and the info-level `no observations` notice. Set to `false` for quiet sessions.

Warnings and errors are unaffected: model fallback/unavailability, context-window skips, no-output warnings, worker failures, compaction notifications, and explicit `/blackhole*` command output all stay visible.

| Type | Default |
|------|---------|
| boolean | `true` |

## Debug Section

### `debug` / `debugLog`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `debug` | boolean | false | Writes detailed debug snapshots to `/tmp/pi-blackhole-debug.json` |
| `debugLog` | boolean | false | Writes structured JSONL debug logs to the agent directory |

With `debugLog` enabled, each worker stage also traces `model.resolved` (`stage`, exact `<provider>/<id>`, resolution source, thinking level), `observer.start` / `reflector.start` / `dropper.start` (including model and thinking), `worker.usage` (aggregate calls, failed calls, duration, input/output/cache tokens and models tried for the stage cycle, emitted even when the run writes no ledger entry), and `observer.records` / `reflector.records` / `dropper.records` (entry diagnostics). The always-on durable record is the optional `model`/`thinking`/`usage` metadata on the memory entries themselves; the debug log is the opt-in operational detail.

## Deprecated Keys

These keys are still accepted for backward compatibility but are silently migrated to the new surface on load. They are removed from the in-memory config object and not written back by the overlay.

| Key | Replacement |
|-----|-------------|
| `overrideDefaultCompaction` | `compactionEngine` + `tailBehavior` |
| `noAutoCompact` | `compaction: "manual"` |
| `passive` | `compaction: "off"` + `memory: false` |

## Environment Variable Overrides

Environment variables override config file values **at load time** and apply to both the runtime and the modal. Invalid values fall back to the configured (or default) value.

Boolean parsing accepts `1`, `true`, `yes`, `on` (and `0`, `false`, `no`, `off`).

### Compaction mode

| Variable | Overrides | Example |
|----------|-----------|---------|
| `PI_BLACKHOLE_COMPACTION` | `compaction` (`auto` \| `manual` \| `off`) | `PI_BLACKHOLE_COMPACTION=manual` |
| `PI_BLACKHOLE_COMPACTION_ENGINE` | `compactionEngine` (`blackhole` \| `pi-default`) | `PI_BLACKHOLE_COMPACTION_ENGINE=pi-default` |
| `PI_BLACKHOLE_MID_RUN_COMPACTION` | `midRunCompaction` (`resume` \| `pause` \| `off`) | `PI_BLACKHOLE_MID_RUN_COMPACTION=resume` |
| `PI_BLACKHOLE_IDLE_COMPACTION` | `idleCompaction` (`true` \| `false`) | `PI_BLACKHOLE_IDLE_COMPACTION=true` |
| `PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION` | `idleCompactionMinFraction` (`0`–`1`] | `PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION=0.9` |
| `PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS` | `idleCompactionAfterMs` (ms) | `PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS=600000` |
| `PI_BLACKHOLE_CHECKPOINT_FRACTIONS` | `checkpointFractions` (comma-separated fractions) | `PI_BLACKHOLE_CHECKPOINT_FRACTIONS=0.35,0.6` |
| `PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS` | `observerGraceTimeoutMs` (ms) | `PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS=15000` |
| `PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS` | `observerToolResultMaxChars` (chars) | `PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS=10000` |
| `PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS` | `checkpointSummaryMaxTokens` (tokens) | `PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS=8000` |
| `PI_BLACKHOLE_SHOW_PRE_COMPACTION_MESSAGE` | `showPreCompactionMessage` (`true` \| `false`) | `PI_BLACKHOLE_SHOW_PRE_COMPACTION_MESSAGE=off` |
| `PI_BLACKHOLE_COMPACTION_SUMMARY_MODE` | `compactionSummaryMode` (`default` \| `append`) | `PI_BLACKHOLE_COMPACTION_SUMMARY_MODE=append` |

### Passive mode (legacy)

Sets `compaction: "off"` + `memory: false` when truthy. All three names remain supported:

| Variable | Notes |
|----------|-------|
| `PI_BLACKHOLE_PASSIVE` | Current name |
| `PI_VCC_OM_PASSIVE` | Legacy pi-vcc name |
| `PI_OBSERVATIONAL_MEMORY_PASSIVE` | Legacy pi-observational-memory name |

### Declarative field overrides

Boolean fields:

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_MEMORY` | `memory` |
| `PI_BLACKHOLE_DEBUG` | `debug` (debug snapshots) |
| `PI_BLACKHOLE_DEBUG_LOG` | `debugLog` (JSONL logging) |
| `PI_BLACKHOLE_SESSION_FALLBACK` | `sessionFallback` |
| `PI_BLACKHOLE_REFLECTION_TIMESTAMPS` | `reflectionTimestamps` |
| `PI_BLACKHOLE_REFLECTION_SUPERSEDES` | `reflectionSupersedes` |
| `PI_BLACKHOLE_OBSERVE_ON_SHUTDOWN` | `observeOnShutdown` |
| `PI_BLACKHOLE_FULL_FOLD_ALWAYS` | `fullFoldAlways` |
| `PI_BLACKHOLE_STATUSBAR` | `statusBar` |
| `PI_BLACKHOLE_SHOW_WORKER_NOTIFICATIONS` | `showWorkerNotifications` |
| `PI_BLACKHOLE_IDLE_COMPACTION` | `idleCompaction` |

Enum fields (case-insensitive; invalid values fall back):

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_SUBAGENT_MEMORY` | `subagentMemory` (`off` \| `inherit`) |

Subagent detection helper:

| Variable | Effect |
|----------|--------|
| `PI_BLACKHOLE_SUBAGENT_MARKERS` | Comma-separated extra env var names; a truthy value marks the session as a subagent |

Integer fields (invalid values fall back; `reflectionsPoolMaxTokens` also accepts `0` to disable its cap):

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_COMPACT_AFTER_TOKENS` | `compactAfterTokens` |
| `PI_BLACKHOLE_COMPACT_RESERVE_TOKENS` | `compactReserveTokens` |
| `PI_BLACKHOLE_RETAINED_TOOL_OUTPUT_MAX_TOKENS` | `retainedToolOutputMaxTokens` |
| `PI_BLACKHOLE_RECALL_RESPONSE_MAX_CHARS` | `recallResponseMaxChars` |
| `PI_BLACKHOLE_OBSERVE_AFTER_TOKENS` | `observeAfterTokens` |
| `PI_BLACKHOLE_REFLECT_AFTER_TOKENS` | `reflectAfterTokens` |
| `PI_BLACKHOLE_OBSERVATIONS_POOL_MAX_TOKENS` | `observationsPoolMaxTokens` |
| `PI_BLACKHOLE_OBSERVATIONS_POOL_TARGET_TOKENS` | `observationsPoolTargetTokens` |
| `PI_BLACKHOLE_REFLECTIONS_POOL_MAX_TOKENS` | `reflectionsPoolMaxTokens` |
| `PI_BLACKHOLE_REFLECTOR_INPUT_MAX_TOKENS` | `reflectorInputMaxTokens` |
| `PI_BLACKHOLE_DROPPER_INPUT_MAX_TOKENS` | `dropperInputMaxTokens` |
| `PI_BLACKHOLE_OBSERVER_CHUNK_MAX_TOKENS` | `observerChunkMaxTokens` |
| `PI_BLACKHOLE_OBSERVER_PREAMBLE_MAX_TOKENS` | `observerPreambleMaxTokens` |
| `PI_BLACKHOLE_AGENT_MAX_TURNS` | `agentMaxTurns` |
| `PI_BLACKHOLE_PROVIDER_IDLE_TIMEOUT_MS` | `providerIdleTimeoutMs` |
| `PI_BLACKHOLE_WORKER_ATTEMPT_TIMEOUT_MS` | `workerAttemptTimeoutMs` |
| `PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS` | `idleCompactionAfterMs` |
| `PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS` | `observerGraceTimeoutMs` |
| `PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS` | `observerToolResultMaxChars` |
| `PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS` | `checkpointSummaryMaxTokens` |

Float fields (must be in `(0, 1]`):

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_COMPACT_AFTER_RATIO` | `compactAfterRatio` |
| `PI_BLACKHOLE_DROPPER_PRESSURE_THRESHOLD` | `dropperPressureThreshold` |
| `PI_BLACKHOLE_DROPPER_POOL_FULLNESS_THRESHOLD` | `dropperPoolFullnessThreshold` |
| `PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION` | `idleCompactionMinFraction` |

Preset-name field (non-empty string):

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_COMPACT_AFTER_PRESET` | `compactAfterPreset` |

Enum fields (invalid values keep the file value; matching is case-insensitive):

| Variable | Overrides |
|----------|-----------|
| `PI_BLACKHOLE_CACHE_RETENTION` | `cacheRetention` (`none` \| `short` \| `long`) |

### Paths and internals

| Variable | Purpose |
|----------|---------|
| `PI_CODING_AGENT_DIR` | Overrides the pi agent data directory (config lives at `<dir>/pi-blackhole/pi-blackhole-config.json`) |
| `PI_VCC_COMPACT_INSTRUCTION` | Internal sentinel for the pi-default compaction engine — not a user override |

## Complete Examples

### Minimal auto-compact (new config, all defaults)

```json
{
  "compaction": "auto",
  "compactionEngine": "blackhole",
  "tailBehavior": "minimal",
  "memory": true
}
```

### Manual compaction, no OM, aggressive tail

```json
{
  "compaction": "manual",
  "compactionEngine": "blackhole",
  "tailBehavior": "minimal",
  "memory": false
}
```

### Pi's engine, no blackhole involvement

```json
{
  "compaction": "auto",
  "compactionEngine": "pi-default"
}
```

### Fully disabled

```json
{
  "compaction": "off",
  "memory": false
}
```

### Custom OM models with fallbacks

```jsonc
{
  "memory": true,
  "observerModel": {
    "provider": "anthropic",
    "id": "claude-sonnet-4-20250514",
    "thinking": "low"
  },
  "observerFallbackModels": [
    { "provider": "openai", "id": "gpt-4o", "thinking": "minimal" }
  ],
  "reflectorModel": {
    "provider": "google",
    "id": "gemini-2.5-pro",
    "contextWindow": 1000000
  },
  "dropperModel": {
    "provider": "anthropic",
    "id": "claude-haiku-4-20250514",
    "cooldownHours": 0
  }
}
```

## Viewing & Editing

- **Config file**: `~/.pi/agent/pi-blackhole/pi-blackhole-config.json`
- **TUI overlay**: `/blackhole settings` (alias: `/blackhole configure`) — opens an interactive overlay with ↑↓ navigation, Enter to toggle, Ctrl+S to save
- **CLI subcommands**: `/blackhole om-off` / `/blackhole om-on` — toggle memory without editing the file

### `compactionSummaryMode`

Controls how auto-compaction summaries are stored and presented to the model. Only applies when `compaction: "auto"` and `compactionEngine: "blackhole"`. Explicit `/blackhole` triggers independent of this mode and always folds the chain into a clean segment.

| Value | Behavior |
|-------|----------|
| `"default"` | Each auto-compaction replaces the previous summary with a fresh one (rewrite). |
| `"append"` | Each auto-compaction appends one immutable provider-visible segment (`S1 \| S2 \| …`). The model sees all prior compaction segments alongside the current conversation. Every stored summary remains a complete fallback. Default. |

**In `append` mode:**
- Auto-compactions append a new segment to the chain; earlier segments stay visible to the model.
- Explicit `/blackhole` rebases the active chain into one clean segment and starts a new chain.
- Legacy v1 summaries (from before this feature) enter through one marked rebase.
- At an existing compaction, ordinary rebase requires pressure **and** useful saving. Pressure means rendered append chain (including incoming segment and host wrappers) exceeds `floor(W / 8)`, or estimated full context exceeds `floor(W / 2)`. Saving must reach `max(1, min(24000, floor(24000 * W / 272000)))`. At a 272k window: 34k chain pressure, 136k context pressure, 24k minimum saving.
- Both candidates contain the same current memory and kept tail. Full totals use a compatible trusted usage baseline minus reconstructed visible baseline plus reconstructed candidate content. Missing or inconsistent evidence leaves totals **unknown**, with chain-only policy still available. Without a supplied finite positive window, use 34k/24k chain policy and no invented capacity threshold.
- Explicit `/blackhole` forces rebase after normal guards. `/compact` does not. Overflow recovery, or known append total above `W - reserveTokens`, chooses the smaller candidate without a 24k minimum. Estimates do not prove overflow recovery; Pi retains retry/error control.
- This governor never requests compaction. Upstream threshold presets and explicit user cadence (including 168,000) are unchanged. No extra model call, price model, or timer.
- A new `context` hook projects segments before each model call and **fails closed to the fallback** on any malformed state.
- Falls back to rewrite surgery once per session when append mode encounters unsupported state.

**Example:**

```jsonc
// Rewrite: each compaction replaces the summary
{ "compactionSummaryMode": "default" }

// Default: freeze auto-compaction segments for the model
{ "compactionSummaryMode": "append" }
```

See [`docs/APPEND_COMPACTION.md`](docs/APPEND_COMPACTION.md) for the fallback, branch, observational-memory, and cache-measurement rules.

### Unobserved raw tail (opt-in)

`tailBehavior: "unobserved"` retains original messages after trustworthy completed OM observation coverage, backing up to a complete user turn to avoid splitting tool interactions. Missing, invalid or disconnected coverage retains extra original history. Compaction and VCC never advance OM coverage. Pending observer input remains the original branch, including across restart and repeated compactions; no blocking observer flush is added.

The default remains `"minimal"`; `"pi-default"` is unchanged. This mode does not truncate retained tool outputs. If the raw tail plus summary cannot fit the model context minus Pi's `reserveTokens`, capacity is unknown, or no useful summary exists, Blackhole defers compaction rather than dropping the tail or invoking native summarization. Overflow recovery is the exception: after its tool-safe intra-turn cut, an empty unobserved selection retries in-house with the minimal tail cut (Pi's split-turn boundary, or compact-all when Pi offers none), and only if that cannot progress yields to Pi's native summarizer so the same oversized request is not retried unchanged. Token estimates are not a provider acceptance guarantee.
### Reusable VCC pressure fallback (opt-in)

`contextPressureFallback: "vcc"` enables a pressure fallback independently of `tailBehavior`; the default is `"off"`, so existing modes retain their behavior. A preferred context that fits is left alone. Otherwise VCC bridges older retained messages and keeps a recent raw suffix bounded by Pi's `keepRecentTokens`, using the model window minus `reserveTokens` and the current system prompt. Whole user-turn boundaries conservatively keep tool interactions together. If the newest turn cannot fit, capacity is unknown, or no useful summary is available, compaction explicitly defers. No native fallback silently drops the protected backlog.

Compaction records `om.preserveSourceHistory` as continuity intent, not observed coverage. The observer still reads original branch source entries, not VCC summaries, across compactions and restart. Pending work remains eligible even after the opt-in is disabled. No blocking observer flush is added. Estimates do not prove provider acceptance; tool schemas and provider-specific overhead can still cause an overflow.
