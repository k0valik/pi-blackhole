# Architecture

pi-blackhole merges deterministic algorithmic compaction with session-surviving observational memory into one Pi extension. VCC handles compaction; OM handles the memory layer.

The entry point is `index.ts` (default export factory registered via `pi.extensions`).

## Startup loading

Startup registers commands, tools and lifecycle hooks, scaffolds configuration,
and installs the host inline-compaction adapter before Pi binds the session.
The adapter must remain eager so it can capture the correct host session identity.

Optional implementations load on first use: each memory worker is imported only
after its stage is due and a usable model passes the context-budget check;
settings, changelog and cleanup modules load when their subcommands run. Export
modules load after output-path validation, and the formatter is not loaded for an
empty corpus. Normal module caching reuses these imports on later calls.

No new setting is needed. Worker thresholds, fallback behavior, configuration
precedence, command discovery and compaction semantics are unchanged. First use
pays the deferred module-loading cost; this does not defer the host adapter or
all shared runtime modules.

## Design philosophy

The core insight: Pi's native LLM compaction erodes detail after repeated cycles. pi-blackhole replaces it with deterministic extraction plus a surviving memory layer.

Five architectural pillars define the extension:

1. **Deterministic compaction** — The [[vcc-compaction#compile pipeline]] extracts structured sections (goals, files, commits, preferences, brief transcript) using regex heuristics. No LLM, no hallucination, no API cost. Trigger paths (settled + mid-run) and their history: [[mid-run-compaction]].
2. **Observational memory** — Three [[observational-memory#The three workers|background workers]] (Observer, Reflector, Dropper) capture timestamped observations and durable reflections in a session ledger that persists across compactions. Detected subagent sessions run no OM by default: [[subagent-detection]].
3. **Unified configuration** — One JSON file (`~/.pi/agent/pi-blackhole/pi-blackhole-config.json`) replaces two upstream configs. See [[config#Unified configuration]].
4. **Per-worker model fallback** — Each OM worker has a primary model and ordered fallback list with persisted cooldowns. See [[observational-memory#Model resolution]].
5. **Graceful degradation** — Failed stages skip silently; the pipeline retries on the next trigger. A 30-second retry gate prevents hammering failing APIs.

## Module map

The codebase is organized into VCC core pipeline (`src/core/`, `src/extract/`), observational memory (`src/om/`), commands (`src/commands/`), tools (`src/tools/`), and hooks (`src/hooks/`).

```
index.ts                      # Entry point — registers hooks/commands/tools, provider stream bridge
src/
  types.ts                    # NormalizedBlock, FileOps shared types
  details.ts                  # PiVccCompactionDetails type
  sections.ts                 # SectionData interface
  core/                       # VCC compaction pipeline
    load-messages.ts          # JSONL session loading with LRU cache
    normalize.ts              # Raw messages → NormalizedBlock[]
    filter-noise.ts           # Remove thinking blocks, noise tools, XML wrappers
    build-sections.ts         # Orchestrate section extraction
    summarize.ts              # compile() entry point — pipeline orchestrator
    format.ts                 # Format SectionData → readable summary
    format-recall.ts          # Recall output formatting
    source-anchors.ts         # Exact lineage-visible #N source anchors
    recall-refs.ts            # Leading-ref grammar + command modifiers
    context-window.ts         # Compaction-aware live-context detection for recall guard
    recall-service.ts         # Shared recall resolver/search/pagination/budget
    brief.ts                  # Compressed transcript builder with token counting
    content.ts                # Text utilities (clip, snippet, path detection)
    drill-down.ts             # #N:path file content extraction
    search-entries.ts         # BM25 + regex search
    render-entries.ts         # Message → RenderedEntry
    sanitize.ts               # ANSI/control char stripping
    lineage.ts                # Active lineage entry ID extraction
    skill-collapse.ts         # <skill> tag → [skill: X]
    tool-args.ts              # Tool argument extraction
    unified-config.ts         # Unified config loading/merging/migration
    settings.ts               # Config scaffolding wrapper
  extract/                    # Section extraction modules
    goals.ts                  # Extract task goals/scope changes
    files.ts                  # Track file activity (read/modified/created)
    preferences.ts            # Extract user preferences
    commits.ts                # Extract git commits
  hooks/
    before-compact.ts         # session_before_compact hook — VCC + OM injection
  om/                         # Observational memory system
    runtime.ts                # Central runtime, model resolution, cooldown
    consolidation.ts          # Observer → Reflector → Dropper pipeline
    compaction-trigger.ts     # agent_end → auto-compaction
    config.ts                 # OM config re-exports
    pending.ts                # Per-session pending state (manual mode)
    model-budget.ts           # Token budget / context window estimation
    cooldown.ts               # Model cooldown persistence
    provider-stream.ts        # Provider stream bridge for jiti agents
    retryable-error.ts        # Retryable error detection
    worker-usage.ts           # Provider usage capture + entry diagnostics (#200)
    worker-cache-key.ts       # Stage-scoped prompt-cache key for worker streams
    reverse-recall.ts         # OM id → session entry reverse lookup
    serialize.ts              # Branch entry serialization
    tokens.ts                 # Token counting
    ids.ts                    # ID generation
    clipboard.ts              # Clipboard helpers
    key-matcher.ts            # visibleWidth + key matching helpers
    debug-log.ts              # JSONL debug logging
    agents/
      observer/               # Observer agent (agent.ts, prompts.ts)
      reflector/              # Reflector agent (agent.ts, prompts.ts)
      dropper/                # Dropper agent (agent.ts, coverage.ts, prompts.ts)
    ledger/
      types.ts                # Entry, Observation, Reflection types + validators
      fold.ts                 # Ledger folding (dedup + tombstones)
      projection.ts           # Projection slicing (visible/full/compaction)
      render-summary.ts       # Format observations/reflections for output
      aliases.ts              # Sticky mN aliases derived from om.folded
      recall.ts               # Ledger recall/search
      progress.ts             # Token counting / coverage tracking
  commands/
    pi-vcc.ts                 # /blackhole command
    memory.ts                 # /blackhole-memory command
    vcc-recall.ts             # /blackhole-recall command (shared recall service)
  tools/
    recall.ts                 # Thin recall tool wrapper over recall-service
```

## Data flow

The extension intercepts two lifecycle events and provides three user-facing commands plus one agent-facing tool.

```
[Pi session messages]
      │
      ├──> OM Workers (background, agent_start + turn_end)
      │    Observer → extracts timestamped observations
      │    Reflector → synthesizes durable reflections
      │    Dropper → prunes low-value observations with bounded, batch-scoped reflection evidence
      │         │
      │         v
      │    [Session Ledger] (observations + reflections)
      │
      ├──> Auto-compaction trigger (agent_end)
      │    tokens >= effective threshold (compactAfterTokens, or window-derived ratio/reserve) → ctx.compact()
      │
      └──> session_before_compact hook
           VCC compile() → structured summary
           + OM injection (reflections + observations from ledger)
           → Replacement block sent to agent
```

### Lifecycle hooks

The extension registers five lifecycle hooks via `pi.on()`:

- **`agent_start`** — Triggers [[observational-memory#Consolidation pipeline|consolidation]] check (are any workers due?) and aborts pending auto-compaction from the previous turn.
- **`turn_end`** — Same consolidation check as `agent_start`.
- **`agent_end`** — Evaluates [[observational-memory#Compaction trigger|auto-compaction threshold]]. If tokens exceed the effective threshold — `compactAfterTokens`, or a context-window-derived `compactAfterRatio` / `compactReserveTokens` value — schedules `ctx.compact()` after the agent becomes idle.
- **`session_before_compact`** — The central hook. Runs VCC `compile()` and appends OM content. See [[vcc-compaction#before-compact hook]].
- **`session_compact_failed`** — Failure visibility for aborted/failed compactions: structured trace, `compactInFlight` reset, overflow-retry notification, and attribution fix. Available from pi 0.84.3. See [[observational-memory#Compaction trigger#Compact-failure handling]].

## Key types

Core data structures shared across the VCC pipeline and OM system.

### NormalizedBlock

Discriminated union representing one part of a parsed session message. Defined in [[src/types.ts]].

```typescript
type NormalizedBlock =
  | { kind: "user"; text: string; sourceIndex?: number }
  | { kind: "assistant"; text: string; sourceIndex?: number }
  | { kind: "tool_call"; name: string; args: Record<string, unknown>; sourceIndex?: number }
  | { kind: "tool_result"; name: string; text: string; isError: boolean; sourceIndex?: number }
  | { kind: "bash"; command: string; output: string; exitCode: number | undefined; sourceIndex?: number }
  | { kind: "thinking"; text: string; redacted: boolean; sourceIndex?: number };
```

### SectionData

Structured summary data produced by `buildSections()`. Defined in [[src/sections.ts]].

```typescript
interface SectionData {
  sessionGoal: string[];
  outstandingContext: string[];
  filesAndChanges: string[];
  commits: string[];
  userPreferences: string[];
  userDecisions: string[];
  briefTranscript: string;
}
```

### Observation

Timestamped fact extracted by the Observer worker. Defined in [[src/om/ledger/types.ts]].

```typescript
interface Observation {
  id: string;           // 12-char hex
  content: string;
  timestamp: string;    // ISO date
  relevance: "low" | "medium" | "high" | "critical";
  sourceEntryIds: string[];
  tokenCount: number;
}
```

### Reflection

Durable insight synthesized by the Reflector from observations. Defined in [[src/om/ledger/types.ts]].

```typescript
interface Reflection {
  id: string;                      // 12-char hex
  content: string;                 // single line, no newlines
  supportingObservationIds: string[];
  tokenCount: number;
}
```

### Runtime

Central OM runtime managing model resolution, consolidation lifecycle, cooldown integration, and error tracking. Defined in [[src/om/runtime.ts]]. Holds in-memory state: config, cursors, error timestamps, in-flight flags, compaction stats.

## Provider stream bridge

The extension's consolidation agents are loaded via `jiti` with `moduleCache: false`, creating a separate `pi-ai` instance whose `apiProviderRegistry` lacks custom providers registered by other extensions (e.g., `claude-bridge`).

On every `agent_start`, [[index.ts]] calls `captureRegisteredProviderStreams()` to copy custom stream handlers from Pi's model registry into a shared map at `Symbol.for("pi-blackhole:provider-streams")`. Each handler is bound to its provider configuration. Registering a replacement for the same provider and API updates that entry on the next run.

The observer, reflector and dropper use `createBridgeStreamFn()` in [[src/om/provider-stream.ts]] to choose a stream for each request. Two providers can serve the same model ID over the same API, so the model ID alone cannot identify the right handler.

1. If the host exposes `modelRegistry.streamSimple`, let it route the request.
2. Otherwise, look for a registered handler matching both `model.provider` and `model.api`. An alias can use an API-only match if exactly one handler serves that API.
3. If the match is missing or ambiguous, check the shared map for the exact provider and API pair.
4. If that pair is missing too, use the default `pi-ai/compat` stream.

If a custom handler is skipped, check the selected model's provider and API against the registration and confirm that it supplies `streamSimple`. Run `pnpm test tests/observer-provider-stream.test.ts` to exercise these routing decisions with simulated streams, without credentials or network access.

## Upstream lineage

pi-blackhole carries DNA from both upstreams but has diverged significantly. A lockstep audit system (`.pi/skills/lockstep/`) classifies each upstream commit for porting decisions.

- **From pi-vcc**: The `compile()` pipeline, section extraction, recall core — `src/core/` and `src/extract/` modules are largely unmodified from upstream.
- **From pi-observational-memory**: Session-ledger-based observation/reflection capture, memory agents, ledger folding — `src/om/ledger/` is unmodified, `src/om/runtime.ts` and `src/om/consolidation.ts` are modified for fallback chains.
- **pi-blackhole additions**: Unified config, per-worker model fallback with cooldowns, manual flush mode, memory toggle, per-session pending state, provider stream bridge, retryable error detection, improved prompts, OM-recall coupling, thinking level support.

### Shutdown lifecycle

`session_shutdown` normally disposes the OM runtime immediately. With `observeOnShutdown` enabled (default `false`), `shutdown-observe.ts` first waits for in-flight consolidation and runs at most one observer attempt on an eligible persisted session tail. One shared 20-second deadline bounds both operations; the minimum tail is 200 raw tokens, with `maxTurns: 1` and no drain or request retry. The observer stage remains the owner of branch/pending persistence, and cursors are saved synchronously. A `finally` block disposes the runtime even after error or timeout. Reload is excluded; direct SDK disposal without shutdown events is not covered.
