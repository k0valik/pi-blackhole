import { describe, expect, it, vi } from "vitest";

const observerPass = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("../src/om/checkpoint/observer.js", async (original) => ({
  ...(await original<typeof import("../src/om/checkpoint/observer.js")>()),
  runCheckpointObserverPass: observerPass,
}));

import { registerPiVccCommand } from "../src/commands/pi-vcc.js";
import { observerSpacingForTrigger } from "../src/om/checkpoint/trigger.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  emptyCheckpointDelta,
  emptyCheckpointState,
  OM_CHECKPOINT_RECORDED,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, chars: number): Entry {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

function setup(entries: Entry[]) {
  let handler: ((args: unknown, ctx: unknown) => Promise<void>) | undefined;
  const pi: any = {
    registerCommand: vi.fn((_name: string, def: any) => {
      handler = def.handler;
    }),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
  const runtime: any = {
    ensureConfig: vi.fn(),
    config: {
      compaction: "manual",
      compactionEngine: "blackhole",
      compactionSummaryMode: "append",
      memory: true,
      debug: false,
      debugLog: false,
      skipForProviders: [],
      compactAfterTokens: 1000,
      compactAfterPreset: "default",
      observerModel: { provider: "test", id: "obs" },
      observerFallbackModels: [],
      observerGraceTimeoutMs: 30_000,
    },
    compactionStats: null,
    activeCheckpointObserver: undefined as any,
    waitForActiveCheckpointObserver: vi.fn(async () => "completed" as const),
    resolveModel: vi.fn(),
  };
  registerPiVccCommand(pi, runtime);
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: true,
    model: { provider: "test", id: "session", contextWindow: 100_000 },
    ui: { notify: vi.fn() },
    compact: vi.fn(),
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => entries,
    },
  };
  return { pi, runtime, ctx, handler: handler! };
}

function entriesWithCheckpoint(): Entry[] {
  const small = messageEntry("small", 10);
  const checkpoint = makeObserverCheckpoint({
    entries: [small],
    coverage: { coversFromId: "small", coversUpToId: "small", sourceEntryIds: ["small"] },
    state: emptyCheckpointState(),
    delta: emptyCheckpointDelta(),
  });
  return [
    small,
    { type: "custom", id: "cp-1", customType: OM_CHECKPOINT_RECORDED, data: checkpoint } as Entry,
  ];
}

describe("/blackhole manual compaction steering", () => {
  it("compacts immediately with available checkpoints and steers continuation only after completion", async () => {
    observerPass.mockClear();
    const { pi, ctx, handler } = setup(entriesWithCheckpoint());
    await handler("", ctx);
    expect(observerPass).not.toHaveBeenCalled();
    expect(ctx.compact).toHaveBeenCalledOnce();
    expect(pi.sendMessage).not.toHaveBeenCalled();

    ctx.compact.mock.calls[0]![0].onComplete();
    expect(pi.sendMessage).toHaveBeenCalledOnce();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "blackhole-compaction-continue",
        content: expect.stringContaining("Compaction is complete"),
        display: false,
      }),
      expect.objectContaining({ triggerTurn: true, deliverAs: "steer" }),
    );
  });

  it("runs the due observer first, compacts, then steers continuation after completion", async () => {
    observerPass.mockClear();
    const { ctx, handler, pi } = setup([messageEntry("large", 4000)]);
    await handler("", ctx);
    expect(observerPass).toHaveBeenCalledOnce();
    expect(ctx.compact).toHaveBeenCalledOnce();
    expect(pi.sendMessage).not.toHaveBeenCalled();

    ctx.compact.mock.calls[0]![0].onComplete();
    expect(pi.sendMessage).toHaveBeenCalledOnce();
  });

  it("uses the configured observer window when no cached observer budget exists", async () => {
    observerPass.mockClear();
    const entries = entriesWithCheckpoint();
    const { runtime, ctx, handler } = setup(entries);
    runtime.config.compactAfterTokens = 1_000_000;
    runtime.config.observerModel = { provider: "test", id: "obs", contextWindow: 20_000 };
    const spacing = observerSpacingForTrigger(runtime, entries, ctx.model);
    expect(typeof spacing).toBe("number");
    expect(spacing!).toBeGreaterThan(0);
    entries.push(messageEntry("configured-window-spaced", (spacing! + 10) * 4));
    await handler("", ctx);
    expect(observerPass).toHaveBeenCalledOnce();
  });

  it("runs a due observer via spacing even below the threshold fractions", async () => {
    observerPass.mockClear();
    const { runtime, ctx, handler } = setup([
      ...entriesWithCheckpoint(),
      messageEntry("spaced", 4000),
    ]);
    runtime.config.compactAfterTokens = 1_000_000;
    runtime.lastObserverBudget = {
      window: 20_000,
      inputBudget: 15_000,
      outputAllowance: 3_000,
      usableChunkTokens: 100,
    };
    await handler("", ctx);
    expect(observerPass).toHaveBeenCalledOnce();
  });

  it("sends the follow-up prompt after completion instead of a generic continuation steer", async () => {
    observerPass.mockClear();
    const { ctx, handler, pi } = setup(entriesWithCheckpoint());
    await handler("fix the auth bug", ctx);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    ctx.compact.mock.calls[0]![0].onComplete();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).toHaveBeenCalledWith("fix the auth bug");
  });

  it("waits for an already-started observer before compacting", async () => {
    observerPass.mockClear();
    const { runtime, ctx, handler } = setup(entriesWithCheckpoint());
    const order: string[] = [];
    runtime.activeCheckpointObserver = { sessionId: "session-1" };
    runtime.waitForActiveCheckpointObserver = vi.fn(async () => {
      order.push("observer-waited");
      runtime.activeCheckpointObserver = undefined;
      return "completed" as const;
    });
    ctx.compact.mockImplementation(() => order.push("compact"));
    await handler("", ctx);
    expect(runtime.waitForActiveCheckpointObserver).toHaveBeenCalledWith("session-1", 30_000);
    expect(order).toEqual(["observer-waited", "compact"]);
  });
});
