/**
 * Tests for the /blackhole-memory command (status, view, full).
 */
import { describe, it, expect, vi } from "vitest";

// Never touch the real system clipboard in tests — the real
// copyTextToClipboard spawns wl-copy/xclip/xsel and would overwrite
// the user's actual clipboard with test fixture data.
vi.mock("../src/om/clipboard.js", () => ({
  copyTextToClipboard: vi.fn(async () => true),
}));

import { registerMemoryCommand } from "../src/commands/memory.js";
import { copyTextToClipboard } from "../src/om/clipboard.js";
import {
  OM_CHECKPOINT_RECORDED,
  emptyCheckpointDelta,
  emptyCheckpointState,
} from "../src/om/checkpoint/types.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  compactionEntry,
  memoryDetails,
  observation,
  observationsRecordedEntry,
  reflection,
  reflectionsRecordedEntry,
  observationsDroppedEntry,
  textCustomMessage,
  type TestEntry,
} from "./fixtures/session.js";

/** Build a minimal mock pi + runtime for testing commands */
function createMockEnvironment() {
  const notifyCalls: Array<{ msg: string; level: string }> = [];
  const handlerMap = new Map<string, (event: unknown, ctx: unknown) => unknown>();

  const pi = {
    registerCommand: vi.fn(
      (name: string, def: { handler: (args: unknown, ctx: unknown) => Promise<void> }) => {
        handlerMap.set(name, def.handler as any);
      },
    ),
  };

  const runtime = {
    ensureConfig: vi.fn(),
    resetInfoGate: vi.fn(),
    resetNoticeGate: vi.fn(),
    flushNoticeSummary: vi.fn(),
    tryEmitInfo: vi.fn((hasUI: boolean, ui: any, msg: string) => {
      if (!hasUI || !ui) return;
      try {
        ui.notify(msg, "info");
      } catch {
        /* stale ctx */
      }
    }),
    config: {
      observeAfterTokens: 15_000,
      reflectAfterTokens: 25_000,
      compactAfterTokens: 81_000,
      observationsPoolMaxTokens: 20_000,
      dropperPoolFullnessThreshold: 0.1,
      dropperPressureThreshold: 0.7,
      observerChunkMaxTokens: 40_000,
      observerPreambleMaxTokens: 0,
      compactAfterRatio: 0.9,
      compactReserveTokens: 1,
      checkpointFractions: [0.35, 0.55],
      passive: false,
      noAutoCompact: false,
    },
    consolidationInFlight: false,
    compactInFlight: false,
    compactHookInFlight: false,
    pendingSelfCompact: undefined,
    lastObserverError: undefined,
    staleCtxSkippedCompactions: 0,
    staleCtxWarnedSessions: new Set<string>(),
  };

  const ui = {
    notify: vi.fn((msg: string, level: string) => {
      notifyCalls.push({ msg, level });
    }),
  };

  /** Helper: build a basic branch with some observations and reflections */
  function buildBranch(
    overrides: Partial<{
      observations: number;
      reflections: number;
      drops: number;
      checkpoint?: boolean;
    }> = {},
  ) {
    const { observations = 2, reflections = 1, drops = 0, checkpoint = false } = overrides;
    const entries: TestEntry[] = [textCustomMessage("raw-1", "aaaa")];
    if (observations > 0) {
      const obsList = Array.from({ length: observations }, (_, i) =>
        observation(`${"a".repeat(12 - String(i).length)}${i}`, {
          relevance: "medium",
          tokenCount: 10,
        }),
      );
      entries.push(
        observationsRecordedEntry("om-obs", {
          observations: obsList,
          coversUpToId: "raw-1",
        }),
      );
    }
    if (reflections > 0) {
      const refList = Array.from({ length: reflections }, (_, i) =>
        reflection(`${"e".repeat(12 - String(i).length)}${i}`, ["aaaaaaaaaaaa"]),
      );
      entries.push(
        reflectionsRecordedEntry("om-ref", {
          reflections: refList,
          coversUpToId: "raw-1",
        }),
      );
    }
    if (drops > 0) {
      entries.push(
        observationsDroppedEntry("om-drop", {
          observationIds: ["aaaaaaaaaaaa"],
          coversUpToId: "om-obs",
        }),
      );
    }
    if (checkpoint) {
      const record = makeObserverCheckpoint({
        entries: entries as any,
        coverage: { coversFromId: "raw-1", coversUpToId: "raw-1", sourceEntryIds: ["raw-1"] },
        state: {
          ...emptyCheckpointState(),
          objective: "finish checkpoint cleanup",
          currentState: "legacy runtime removed",
          nextActions: ["run tests", "update docs"],
          constraints: ["preserve recall"],
          completed: ["removed old pipeline"],
        },
        delta: emptyCheckpointDelta(),
      });
      entries.push({
        type: "custom",
        id: "cp-1",
        customType: OM_CHECKPOINT_RECORDED,
        data: record,
      } as TestEntry);
    }
    return entries;
  }

  return {
    pi,
    runtime,
    ui,
    notifyCalls,
    handlerMap,
    buildBranch,
  };
}

describe("/blackhole-memory command", () => {
  it("status omits the stale-ctx skip line when the counter is zero", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => buildBranch()),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).not.toContain("Skipped compactions");
  });

  it("status shows the stale-ctx skip counter only when nonzero (issue #92)", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);
    runtime.staleCtxSkippedCompactions = 3;

    const ui = { notify: vi.fn() };
    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => buildBranch()),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Skipped compactions (disposed ctx): 3");
  });

  it("registers the command on pi", () => {
    const { pi, runtime } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);
    expect(pi.registerCommand).toHaveBeenCalledWith(
      "blackhole-memory",
      expect.objectContaining({
        description: expect.stringContaining("memory"),
      }),
    );
  });

  it("shows checkpoint and context status for default config", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = buildBranch({ observations: 3, reflections: 2, checkpoint: true });

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    expect(ui.notify).toHaveBeenCalledTimes(1);
    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("── Checkpoints ──");
    expect(msg).toContain("Recorded: 1 (latest #1, observer");
    expect(msg).toContain("Covered: all source entries");
    expect(msg).toContain("Objective: finish checkpoint cleanup");
    expect(msg).toContain("Current state: legacy runtime removed");
    expect(msg).toContain("2 next actions · 1 constraint · 1 completed");
    expect(msg).toContain("── Context ──");
    expect(msg).toContain("Compaction:");
    expect(msg).toContain("Next checkpoint: 55% of threshold");
    expect(msg).toContain("Preparation notice: 68% of threshold");
    expect(msg).toContain("── Legacy ledger (historical compatibility) ──");
    expect(msg).toContain("Observations: 3 recorded");
    expect(msg).toContain("Reflections:  2 recorded");
  });

  it("reports uncovered source entries when no checkpoint covers them", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => [
          {
            type: "message",
            id: "raw-1",
            message: { role: "user", content: [{ type: "text", text: "x".repeat(400) }] },
          },
        ]),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Recorded: 0 (no checkpoint yet)");
    expect(msg).toContain("1 source entry uncovered");
  });

  it("status legacy ledger uses live active fold rather than the compaction snapshot", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = [
      textCustomMessage("raw-1", "aaaa"),
      observationsRecordedEntry("om-obs-1", {
        observations: [
          observation("aaaaaaaaaaaa", { relevance: "medium", tokenCount: 10 }),
          observation("aaaaaaaaaaab", { relevance: "medium", tokenCount: 20 }),
        ],
        coversUpToId: "raw-1",
      }),
      compactionEntry("c1", {
        details: memoryDetails({
          observations: [observation("aaaaaaaaaaaa", { relevance: "medium", tokenCount: 10 })],
        }),
      }),
      observationsRecordedEntry("om-obs-2", {
        observations: [observation("aaaaaaaaaaac", { relevance: "medium", tokenCount: 30 })],
        coversUpToId: "raw-1",
      }),
    ];

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    // The live fold sees 3 active observations; the old compaction snapshot only 1.
    expect(msg).toContain("Observations: 3 recorded");
    expect(msg).toContain("+2");
  });

  it("shows passive mode indicator when config.passive is true", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    runtime.config.passive = true;
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => []),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Passive:");
    expect(msg).toContain("automatic memory workers and auto-compaction disabled");
  });

  it("shows in-flight indicators when consolidation is running", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    runtime.consolidationInFlight = true;
    runtime.compactInFlight = true;
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => []),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("In flight");
    expect(msg).toContain("Checkpoint observer: running");
    expect(msg).toContain("Auto-compaction: running");
  });

  it("shows last errors when present", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    runtime.lastObserverError = "Model unavailable";
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => []),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Last error");
    expect(msg).toContain("Observer: Model unavailable");
  });

  it("view mode renders visible observations and reflections", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = buildBranch({ observations: 2, reflections: 1 });

    await handlerMap.get("blackhole-memory")!(["view"], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    expect(ui.notify).toHaveBeenCalledTimes(1);
    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Reflections");
    expect(msg).toContain("Observations");
    expect(msg).toContain("Copied to clipboard.");
    // The clipboard helper must be the mock — the real one spawns
    // wl-copy/xclip/xsel and would overwrite the user's clipboard.
    expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
  });

  it("full mode renders all recorded observations and reflections", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = buildBranch({ observations: 2, reflections: 1 });

    await handlerMap.get("blackhole-memory")!(["full"], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    expect(ui.notify).toHaveBeenCalledTimes(1);
    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Reflections");
    expect(msg).toContain("Observations");
  });

  it("shows usage message for invalid mode", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };

    await handlerMap.get("blackhole-memory")!(["invalid-mode"], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => []),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("Usage:");
  });

  it("manual mode shows manual marker and preamble cap info", async () => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    runtime.config.compaction = "manual";
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => []),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("[manual]");
    // Pending section and Preamble cap only show when pending data exists on disk
  });

  it("status shows the context-window-derived threshold with its basis (issue #60)", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    runtime.config.compactAfterTokens = undefined; // derived mode
    runtime.config.compactAfterRatio = 0.65;
    runtime.config.compactReserveTokens = undefined;
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = buildBranch({ observations: 1, reflections: 1 });

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
      model: { provider: "test", id: "test", contextWindow: 200_000 },
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("triggers at 130,000");
    expect(msg).toContain("65% of 200,000-token window");
  });

  it("status shows the preset-curve threshold with its basis (window curve)", async () => {
    const { pi, runtime, handlerMap, buildBranch } = createMockEnvironment();
    // No numeric knob: the built-in default preset curve governs out of the box.
    runtime.config.compactAfterTokens = undefined;
    runtime.config.compactAfterRatio = undefined;
    runtime.config.compactReserveTokens = undefined;
    registerMemoryCommand(pi as any, runtime as any);

    const ui = { notify: vi.fn() };
    const entries = buildBranch({ observations: 1, reflections: 1 });

    await handlerMap.get("blackhole-memory")!([], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: vi.fn(() => entries),
        getSessionId: vi.fn(() => "test-session"),
      },
      ui,
      // 200,000 sits between the 131,072 (0.8) and 262,144 (0.7) anchors:
      // ratio ≈ 0.747 → fires at 149,482, displayed as 75%.
      model: { provider: "test", id: "test", contextWindow: 200_000 },
    });

    const msg = (ui.notify as any).mock.calls[0][0] as string;
    expect(msg).toContain("triggers at 149,482");
    expect(msg).toContain("75% of 200,000-token window (preset: default)");
  });
});

describe("memory reflection display toggles", () => {
  it.each([true, false])("full view timestamps=%s", async (enabled) => {
    const { pi, runtime, handlerMap } = createMockEnvironment();
    registerMemoryCommand(pi as any, runtime as any);
    runtime.config.reflectionTimestamps = enabled;
    runtime.config.reflectionSupersedes = enabled;
    const ui = { notify: vi.fn() };
    await handlerMap.get("blackhole-memory")!(["full"], {
      cwd: "/tmp/test",
      sessionManager: {
        getBranch: () => [
          textCustomMessage("source", "evidence"),
          reflectionsRecordedEntry("ref", {
            reflections: [
              reflection("aaaaaaaaaaaa", ["cccccccccccc"], {
                content: "C",
                timestamp: "2026-10-03 14:05",
                supersedes: ["bbbbbbbbbbbb"],
              }),
            ],
            coversUpToId: "source",
          }),
        ],
        getSessionId: () => "reflection-display-test",
      },
      ui,
    });
    expect((ui.notify as any).mock.calls[0]?.[0]).toContain(
      enabled
        ? "[aaaaaaaaaaaa] 2026-10-03 14:05 C (supersedes bbbbbbbbbbbb)"
        : "[aaaaaaaaaaaa] C\n",
    );
  });
});
