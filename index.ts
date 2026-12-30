/**
 * Unified entry point. Registers all pi-vcc + observational-memory
 * commands, hooks, and tools.
 *
 * Upstream: https://github.com/elpapi42/pi-observational-memory (src/index.ts)
 *           https://github.com/sting8k/pi-vcc (index.ts)
 * Merged and extended by pi-vcc-om.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scaffoldSettings } from "./src/core/settings";
import { registerBeforeCompactHook } from "./src/hooks/before-compact";
import { registerCompactFailedHook } from "./src/hooks/compact-failed.js";
import { registerCompactionContextHook } from "./src/hooks/compaction-context.js";
import { registerPreCompactionOutput } from "./src/hooks/cosmetic-output.js";
import { registerPiVccCommand } from "./src/commands/pi-vcc";
import { registerMemoryCommand } from "./src/commands/memory";
import { registerVccRecallCommand } from "./src/commands/vcc-recall";
import {
  registerBlackholeExportCommand,
  registerBlackholeExportFlag,
} from "./src/commands/blackhole-export";
import { registerCheckpointTrigger } from "./src/om/checkpoint/trigger.js";
import { registerIdleCompactionTrigger } from "./src/om/checkpoint/idle.js";
import { registerPrefixCapture } from "./src/om/prefix-compaction/index.js";
import { registerSelfCompactTool } from "./src/om/checkpoint/self-compact.js";
import { registerCompactionTrigger } from "./src/om/compaction-trigger.js";
import { registerStatusBar } from "./src/om/status-bar.js";
import { Runtime } from "./src/om/runtime.js";
import { captureRegisteredProviderStreams } from "./src/om/provider-stream.js";
import { installHostInlineCompactionAdapter } from "./src/om/inline-compaction.js";

export default async (pi: ExtensionAPI) => {
  // Resolve the host's AgentSession identity before this factory returns. Local
  // package development can otherwise patch a duplicate devDependency module.
  // The adapter is reload-idempotent and fails closed on unknown Pi internals.
  const inlineCompactionAdapterStatus = await installHostInlineCompactionAdapter();
  // ── Bridge: capture custom provider stream functions for jiti-loaded agents ──
  // pi-blackhole's consolidation agents are loaded via jiti with moduleCache: false,
  // which creates a separate pi-ai instance whose apiProviderRegistry lacks custom
  // providers (e.g., claude-bridge registered by other extensions). This bridge stores
  // streamSimple functions in a Symbol.for() global so agents can access them without
  // going through pi-ai's registry.
  //
  // Capture custom provider streams from Pi's model registry before each run.
  // This works regardless of extension load order and includes providers added
  // after startup.
  const PROVIDER_STREAMS_KEY = Symbol.for("pi-blackhole:provider-streams");
  const providerStreams: Map<string, Function> = ((globalThis as any)[PROVIDER_STREAMS_KEY] ??=
    new Map());
  const omRuntime = new Runtime();
  // Carry the startup probe result into the runtime so triggers can explain an
  // unsupported host instead of silently falling back every run.
  omRuntime.inlineCompactionAdapterStatus = inlineCompactionAdapterStatus;

  pi.on("agent_start", (_event: unknown, ctx: any) => {
    captureRegisteredProviderStreams(ctx.modelRegistry, providerStreams);
    // Reset the per-run notice collection before the run's first consolidation
    // launch. This handler is registered before both triggers below, so the
    // reset cannot clear notices a launch just emitted — a reset placed in a
    // later agent_start handler would depend on registration order.
    omRuntime.resetNoticeGate();
  });

  // 0.5.2 migration notice: nudge pinned-threshold users toward the
  // context-window preset curve (see src/changelog/migration-notice.ts).
  // TODO(0.5.3): remove together with the module + tests.
  //
  // The dynamic import defers this work to a later tick, by which time the
  // session may already be gone (quit, /reload, /new right after startup).
  // Pi's ctx accessors throw on a stale ctx, so the `.then()` body must be
  // both guarded and catch-terminated — otherwise the throw escapes as an
  // *unhandled rejection* and terminates the pi process.
  pi.on("session_start", (_event: unknown, ctx: any) => {
    void import("./src/changelog/migration-notice.js")
      .then(({ maybeNotifyThresholdMigration }) => {
        omRuntime.ensureConfig(ctx.cwd, (msg: string) => ctx.ui?.notify?.(msg, "warning"));
        maybeNotifyThresholdMigration(ctx, omRuntime.config);
      })
      .catch(() => {
        // Session replaced/disposed while the notice module was loading, or the
        // config read failed. A migration nudge is best-effort — never fatal.
      });
  });

  scaffoldSettings();

  // Checkpointed observational memory: background checkpoint observer + self-compact tool
  registerCheckpointTrigger(pi, omRuntime); // agent_start + turn_end → checkpoint observer/notices
  registerCompactionTrigger(pi, omRuntime); // turn_end + agent_end → auto-compaction + self_compact execution
  registerIdleCompactionTrigger(pi, omRuntime); // agent_settled timer → opt-in after-expiry idle compaction
  registerPrefixCapture(pi, omRuntime); // before_provider_request capture for prefix-cache compaction replay
  registerStatusBar(pi, omRuntime); // footer gauges (O/P/X) + worker events (config.statusBar)

  // Pi-vcc: compaction + om injection
  registerBeforeCompactHook(pi, omRuntime); // session_before_compact → pi-vcc + om content
  registerCompactFailedHook(pi, omRuntime); // session_compact_failed → failure visibility + compactInFlight guard (pi >= 0.84.3)
  registerCompactionContextHook(pi, omRuntime); // context → immutable append segment projection
  registerPreCompactionOutput(pi, omRuntime); // session_compact → display-only copy of dropped output

  // Commands
  registerPiVccCommand(pi, omRuntime); // /pi-vcc (needs runtime for noAutoCompact flush)
  registerMemoryCommand(pi, omRuntime); // /blackhole-memory [status|view|full]
  registerVccRecallCommand(pi, omRuntime); // /blackhole-recall <refs/query>
  registerBlackholeExportCommand(pi); // /blackhole-export [out:<path>]
  registerBlackholeExportFlag(pi); // --blackhole-export "<args>" headless export for cron/sync jobs

  // Tools
  // The recall tool is intentionally not registered: session history is
  // browsed through the bundled session-recall skill/script instead of paying
  // prompt-guideline + tool-schema cost in every session.
  registerSelfCompactTool(pi, omRuntime); // agent-requested compaction handoff
};
