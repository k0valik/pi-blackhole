/**
 * Tests for the checkpoint-aware footer status bar (src/om/status-bar.ts).
 *
 * Covers gauge rendering (O observer backlog, S self-compact readiness, X
 * context threshold), the memory gate on O, worker lifecycle derived from
 * runtime checkpoint-observer state, the session_compact event note, the
 * statusBar config gate, theme failure fallbacks, timers, and shutdown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/om/debug-log.js", () => ({
  debugLog: vi.fn(),
}));

import { debugLog } from "../src/om/debug-log.js";
import { registerStatusBar } from "../src/om/status-bar.js";
import {
  OM_CHECKPOINT_RECORDED,
  emptyCheckpointDelta,
  emptyCheckpointState,
} from "../src/om/checkpoint/types.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import type { Entry } from "../src/om/ledger/types.js";

function sourceEntry(id: string, tokens: number): Entry {
  // Branch summaries count as observer source entries and estimate at ~chars/4.
  return { type: "branch_summary", id, summary: "x".repeat(tokens * 4) };
}

function checkpointEntry(id: string, source: Entry = sourceEntry("s0", 1)): Entry {
  const record = makeObserverCheckpoint({
    entries: [source],
    coverage: {
      coversFromId: source.id,
      coversUpToId: source.id,
      sourceEntryIds: [source.id],
    },
    state: { ...emptyCheckpointState(), objective: "goal" },
    delta: emptyCheckpointDelta(),
  });
  return {
    type: "custom",
    id,
    customType: OM_CHECKPOINT_RECORDED,
    data: record,
  };
}

interface Harness {
  fire: (event: string, ...args: unknown[]) => Promise<void>;
  runtime: {
    config: Record<string, unknown>;
    consolidationInFlight: boolean;
    consolidationPhase: string | undefined;
  };
  setStatus: ReturnType<typeof vi.fn>;
  ctx: Record<string, unknown>;
  entries: () => Entry[];
  setEntries: (entries: Entry[]) => void;
  lastStatus: () => string | undefined;
  plain: () => string | undefined;
}

function setup(configOverrides: Record<string, unknown> = {}): Harness {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  const pi = {
    on: vi.fn((name: string, cb: (...args: unknown[]) => unknown) => {
      handlers[name] = cb;
    }),
  };
  const runtime = {
    config: {
      statusBar: true,
      memory: true,
      compactAfterTokens: 100_000,
      compactAfterRatio: 0.9,
      compactReserveTokens: 1,
      checkpointFractions: [0.35, 0.55],
      ...configOverrides,
    },
    isMemoryEnabled: () => runtime.config.memory !== false,
    consolidationInFlight: false,
    consolidationPhase: undefined,
    lastObserverBudget: undefined as unknown,
  };
  registerStatusBar(pi as never, runtime as never);

  const setStatus = vi.fn();
  const theme = { fg: (style: string, text: string) => `${style}:${text}` };
  let branch: Entry[] = [];
  const ctx = {
    ui: { setStatus, theme },
    sessionManager: { getBranch: () => branch },
    model: { contextWindow: 200_000 },
  };
  const start = handlers["session_start"];
  if (!start) throw new Error("session_start handler was not registered");
  start({}, ctx);

  const lastStatus = () => {
    const calls = setStatus.mock.calls;
    const last = calls[calls.length - 1] as [string, string | undefined] | undefined;
    return last?.[1];
  };
  return {
    fire: async (event: string, ...args: unknown[]) => {
      const handler = handlers[event];
      if (!handler) throw new Error(`no handler registered for ${event}`);
      await handler(...args);
    },
    runtime,
    setStatus,
    ctx,
    entries: () => branch,
    setEntries: (entries: Entry[]) => {
      branch = entries;
    },
    lastStatus,
    plain: () => lastStatus()?.replace(/(muted|dim|warning|success|accent|error):/g, ""),
  };
}

describe("status bar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("theme failure handling", () => {
    function unavailableTheme() {
      return new Proxy(
        { fg: (_style: string, text: string) => text },
        {
          get() {
            throw new Error("Theme not initialized. Call initTheme() first.");
          },
        },
      );
    }

    it("renders plain status when a UI bridge exposes an uninitialized theme", async () => {
      const h = setup();
      const ui = { setStatus: h.setStatus, theme: unavailableTheme() };
      await h.fire("session_start", {}, { ...h.ctx, hasUI: true, ui });
      expect(h.lastStatus()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("does not throw from the idle timer when the theme becomes unavailable", async () => {
      const h = setup();
      const ui = {
        setStatus: h.setStatus,
        theme: { fg: (_style: string, text: string) => text },
      };
      const ctx = { ...h.ctx, hasUI: true, ui };
      await h.fire("session_start", {}, ctx);
      ui.theme = unavailableTheme();
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    });

    it("renders plain status when the theme getter throws", async () => {
      const h = setup();
      const ui = {
        setStatus: h.setStatus,
        get theme() {
          throw new Error("Theme not initialized. Call initTheme() first.");
        },
      };
      await h.fire("session_start", {}, { ...h.ctx, hasUI: true, ui });
      expect(h.lastStatus()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("renders plain status when no theme is provided", async () => {
      const h = setup();
      await h.fire("session_start", {}, { ...h.ctx, ui: { setStatus: h.setStatus } });
      expect(h.lastStatus()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("preserves the theme method receiver", async () => {
      const h = setup();
      const theme = {
        prefix: "themed",
        fg(style: string, text: string) {
          return `${this.prefix}:${style}:${text}`;
        },
      };
      await h.fire("session_start", {}, { ...h.ctx, ui: { setStatus: h.setStatus, theme } });
      expect(h.lastStatus()).toContain("themed:success:bh");
    });

    it("binds fg to the proxy receiver", async () => {
      const theme: { fg: (style: string, text: string) => string } = new Proxy(
        {
          fg(style: string, text: string) {
            return `${this === theme ? "proxy-receiver" : "wrong-receiver"}:${style}:${text}`;
          },
        },
        { get: (target, prop, receiver) => Reflect.get(target, prop, receiver) },
      );
      const h = setup();
      await h.fire(
        "session_start",
        {},
        { ...h.ctx, hasUI: true, ui: { setStatus: h.setStatus, theme } },
      );
      expect(h.lastStatus()).toContain("proxy-receiver:success:bh");
    });

    it("renders plain status when the theme object has no fg yet", async () => {
      const h = setup();
      await h.fire(
        "session_start",
        {},
        { ...h.ctx, hasUI: true, ui: { setStatus: h.setStatus, theme: {} } },
      );
      expect(h.lastStatus()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("falls back to plain status and logs when a theme fg throws at call time", async () => {
      const h = setup();
      const theme = {
        fg(style: string, text: string) {
          if (style === "dim") throw new Error("unknown theme color dim");
          return `${style}:${text}`;
        },
      };
      await h.fire(
        "session_start",
        {},
        { ...h.ctx, hasUI: true, ui: { setStatus: h.setStatus, theme } },
      );
      expect(h.lastStatus()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
      expect(debugLog).toHaveBeenCalledWith(
        "statusBar.themeRenderFailed",
        { error: expect.stringContaining("unknown theme color dim") },
        false,
      );
    });

    it("restores colors after a call-time theme failure on an earlier render", async () => {
      const h = setup();
      let broken = true;
      const ui = {
        setStatus: h.setStatus,
        theme: {
          fg(style: string, text: string) {
            if (broken && style === "dim") throw new Error("broken");
            return `${style}:${text}`;
          },
        },
      };
      const ctx = { ...h.ctx, hasUI: true, ui };
      await h.fire("session_start", {}, ctx);
      expect(h.lastStatus()).not.toContain("dim:");
      broken = false;
      ui.theme = { fg: (style: string, text: string) => `${style}:${text}` };
      vi.advanceTimersByTime(1_000);
      expect(h.lastStatus()).toContain("dim:▕");
    });

    it("keeps the settle timer safe without a theme", async () => {
      const h = setup();
      const ui = { setStatus: h.setStatus };
      await h.fire("session_start", {}, { ...h.ctx, hasUI: true, ui });
      await h.fire("session_compact", { reason: "manual" }, { ...h.ctx, hasUI: true, ui });
      expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
    });
  });

  describe("gauges", () => {
    it("renders O, S, and X gauges on session_start", () => {
      const h = setup();
      expect(h.plain()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("colors gauges by fill tier and marks >=100% error", async () => {
      const h = setup();
      // 40k tokens: O target 35k -> error, S target 50k -> warning, X target 100k -> dim.
      h.setEntries([sourceEntry("a", 40_000)]);
      await h.fire("agent_start", {}, h.ctx);
      const status = h.lastStatus()!;
      expect(status).toContain("error:▕");
      expect(status).toContain("warning:▕");
      expect(status).toContain("dim:▕");
    });

    it("hides the O gauge while memory is off and restores it when on", async () => {
      const h = setup({ memory: false });
      expect(h.lastStatus()).not.toContain("muted:O");
      expect(h.lastStatus()).toContain("muted:S");
      expect(h.lastStatus()).toContain("muted:X");
      h.runtime.config.memory = true;
      vi.advanceTimersByTime(1_000);
      expect(h.lastStatus()).toContain("muted:O");
    });

    it("re-measures gauges on the idle poll when memory flips alone", async () => {
      const h = setup({ memory: false });
      h.setEntries([sourceEntry("a", 40_000)]);
      await h.fire("agent_start", {}, h.ctx);
      expect(h.lastStatus()).not.toContain("muted:O");
      h.runtime.config.memory = true;
      vi.advanceTimersByTime(1_000);
      // O is 40k/35k -> error-colored after re-measuring.
      expect(h.lastStatus()).toContain("muted:O");
      expect(h.lastStatus()).toContain("error:▕");
    });

    it("advances O only for uncovered source tokens", async () => {
      const h = setup();
      const source = sourceEntry("a", 10_000);
      const cp = checkpointEntry("cp-1", source);
      h.setEntries([source, cp]);
      await h.fire("agent_start", {}, h.ctx);
      const plain = h.plain()!;
      // 10k tokens is fully covered: O stays empty, S/X still measure context.
      expect(plain).toContain("O▕░░░░░░░░▏");
      expect(plain).not.toContain("O▕█");
    });
  });

  describe("config gate", () => {
    it("writes nothing while statusBar is false", async () => {
      const h = setup({ statusBar: false });
      await h.fire("agent_start", {}, h.ctx);
      expect(h.setStatus).not.toHaveBeenCalled();
      expect(h.lastStatus()).toBeUndefined();
    });

    it("writes nothing while statusBar is false even with memory false", async () => {
      const h = setup({ statusBar: false, memory: false });
      expect(h.lastStatus()).toBeUndefined();
      expect(h.setStatus).not.toHaveBeenCalled();
    });

    it("renders again when statusBar is re-enabled with an unchanged string", async () => {
      const h = setup({ statusBar: true });
      h.runtime.config.statusBar = false;
      await h.fire("agent_start", {}, h.ctx);
      expect(h.lastStatus()).toBeUndefined();
      h.runtime.config.statusBar = true;
      await h.fire("agent_start", {}, h.ctx);
      expect(h.plain()).toBe("bh O▕░░░░░░░░▏  S▕░░░░░░░░▏  X▕░░░░░░░░▏");
    });

    it("clears the footer when statusBar is turned off mid-session", async () => {
      const h = setup();
      expect(h.lastStatus()).toBeDefined();
      h.runtime.config.statusBar = false;
      vi.advanceTimersByTime(1_000);
      expect(h.lastStatus()).toBeUndefined();
    });

    it("clears status and timers on shutdown", async () => {
      const h = setup();
      await h.fire("session_compact", { reason: "manual" }, h.ctx);
      await h.fire("session_shutdown", {}, h.ctx);
      expect(h.lastStatus()).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("worker lifecycle", () => {
    it("shows a spinner when the checkpoint observer is in flight", async () => {
      const h = setup();
      h.runtime.consolidationInFlight = true;
      h.runtime.consolidationPhase = "observer";
      await h.fire("agent_start", {}, h.ctx);
      expect(h.lastStatus()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
      expect(h.lastStatus()).toContain("[observer]");
    });

    it("shows ✓ +N when the observer appends a checkpoint", async () => {
      const h = setup();
      h.setEntries([sourceEntry("a", 10)]);
      h.runtime.consolidationInFlight = true;
      h.runtime.consolidationPhase = "observer";
      await h.fire("turn_end", {}, h.ctx);

      h.setEntries([...h.entries(), checkpointEntry("cp-1")]);
      h.runtime.consolidationInFlight = false;
      await h.fire("agent_end", {}, h.ctx);

      expect(h.lastStatus()).toContain("success:✓");
      expect(h.lastStatus()).toContain("muted:[observer]");
      expect(h.lastStatus()).toContain("success:+1");
    });

    it("silently clears a skipped observer with no new checkpoint", async () => {
      const h = setup();
      h.runtime.consolidationInFlight = true;
      h.runtime.consolidationPhase = "observer";
      await h.fire("turn_end", {}, h.ctx);
      h.runtime.consolidationInFlight = false;
      await h.fire("agent_end", {}, h.ctx);
      expect(h.lastStatus()).not.toContain("success:✓");
      expect(h.lastStatus()).not.toContain("[observer]");
    });

    it("clears a settled observer after 5 seconds", async () => {
      const h = setup();
      h.runtime.consolidationInFlight = true;
      h.runtime.consolidationPhase = "observer";
      await h.fire("turn_end", {}, h.ctx);
      h.setEntries([checkpointEntry("cp-1")]);
      h.runtime.consolidationInFlight = false;
      h.runtime.consolidationPhase = undefined;
      await h.fire("agent_end", {}, h.ctx);
      expect(h.lastStatus()).toContain("success:✓");
      vi.advanceTimersByTime(5_000);
      expect(h.lastStatus()).not.toContain("success:✓");
    });

    it("catches an observer launch during an idle poll without an event", async () => {
      const h = setup();
      h.runtime.consolidationInFlight = true;
      h.runtime.consolidationPhase = "observer";
      vi.advanceTimersByTime(1_000);
      expect(h.lastStatus()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
      expect(h.lastStatus()).toContain("[observer]");
      expect(h.lastStatus()).not.toContain("success:✓");
    });

    it("shows a compact worker note after session_compact", async () => {
      const h = setup();
      await h.fire("session_compact", { reason: "threshold" }, h.ctx);
      expect(h.lastStatus()).toContain("muted:[compact]");
      expect(h.lastStatus()).toContain("threshold");
    });
  });
});
