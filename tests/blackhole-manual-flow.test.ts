import { describe, expect, it, vi } from "vitest";

const observerPass = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock("../src/om/checkpoint/observer.js", async (original) => ({
  ...(await original<typeof import("../src/om/checkpoint/observer.js")>()),
  runCheckpointObserverPass: observerPass,
}));

import { registerPiVccCommand } from "../src/commands/pi-vcc.js";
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
    },
    compactionStats: null,
    manualCompactionRequest: undefined,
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

describe("/blackhole manual prefix-compaction flow", () => {
  it("emits a steering message and waits for self_compact when no checkpoint is due", async () => {
    const { pi, runtime, ctx, handler } = setup([messageEntry("small", 10)]);
    await handler("", ctx);
    expect(observerPass).not.toHaveBeenCalled();
    expect(ctx.compact).not.toHaveBeenCalled();
    expect(runtime.manualCompactionRequest).toMatchObject({
      sessionId: "session-1",
      requestedAt: expect.any(Number),
    });
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "blackhole-prefix-compaction",
        content: expect.stringContaining("forward-looking handoff"),
      }),
      expect.objectContaining({ triggerTurn: true, deliverAs: "steer" }),
    );
  });

  it("runs the observer first and compacts when a checkpoint is due", async () => {
    observerPass.mockClear();
    const { runtime, ctx, handler, pi } = setup([messageEntry("large", 4000)]);
    await handler("", ctx);
    expect(observerPass).toHaveBeenCalledOnce();
    expect(runtime.manualCompactionRequest).toBeUndefined();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(ctx.compact).toHaveBeenCalledOnce();
  });
});
