import { describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/om/ledger/types.js";

const observerPass = vi.hoisted(() => vi.fn());
vi.mock("../src/om/checkpoint/observer.js", async (original) => ({
  ...(await original<typeof import("../src/om/checkpoint/observer.js")>()),
  runCheckpointObserverPass: observerPass,
}));

import { Runtime } from "../src/om/runtime.js";
import { registerCheckpointTrigger } from "../src/om/checkpoint/trigger.js";

function messageEntry(id: string, chars: number): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

function assistantWithUsage(id: string, totalTokens: number): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: {
      role: "assistant",
      content: [],
      provider: "test",
      model: "session",
      stopReason: "stop",
      usage: { totalTokens },
      timestamp: 1,
    },
  } as unknown as Entry;
}

function makeEnv(entries: Entry[], configOverrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, any[]>();
  const pi: any = {
    on: (event: string, handler: any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config = {
    ...runtime.config,
    memory: true,
    compaction: "auto",
    compactionEngine: "blackhole",
    skipForProviders: [],
    compactAfterTokens: 1000,
    compactAfterPreset: "default",
    observerModel: { provider: "test", id: "obs" },
    observerFallbackModels: [],
    debugLog: false,
    ...configOverrides,
  };
  registerCheckpointTrigger(pi, runtime);
  const fire = async (event: string, payload: any, ctx: any) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: true,
    ui: { notify: vi.fn() },
    model: { provider: "test", id: "session", contextWindow: 100_000 },
    modelRegistry: {},
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => "session-1",
      isPersisted: () => true,
    },
    isIdle: () => true,
    compact: vi.fn(),
  };
  return { pi, runtime, handlers, ctx, fire };
}

describe("registerCheckpointTrigger", () => {
  it("launches a background observer checkpoint when a checkpoint fraction is due", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    const big = [messageEntry("a", 2000)];
    const { pi, runtime, ctx, fire } = makeEnv(big);
    await fire("turn_end", {}, ctx);
    await runtime.consolidationPromise;
    expect(observerPass).toHaveBeenCalledOnce();
    expect(observerPass).toHaveBeenCalledWith(pi, runtime, ctx, expect.anything());
    expect(runtime.consolidationInFlight).toBe(false);
  });

  it("sends the preparation notice near the threshold", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    const big = [messageEntry("a", 4000)];
    const { pi, runtime, ctx, fire } = makeEnv(big);
    await fire("turn_end", {}, ctx);
    await runtime.consolidationPromise;
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "blackhole-compaction-notice",
        content: expect.stringContaining("COMPACTION PREPARATION NOTICE"),
      }),
      expect.objectContaining({ deliverAs: "steer" }),
    );
    const notice = pi.sendMessage.mock.calls[0]?.[0]?.content ?? "";
    expect(notice).toContain("self_compact");
    expect(notice).toContain("forward-looking handoff");
    expect(notice).toContain("required `summary` field");
    expect(notice).toContain("optional `state`/`delta` patches");
    expect(notice).toContain("`delta.decisions`");
    expect(notice.toLowerCase()).toContain("next action");
    expect(notice).toContain("not a request to end the user's task");
    expect(notice).not.toContain("STOP EXPANDING THE TASK");
    expect(observerPass).not.toHaveBeenCalled();
  });

  it("sends the preparation notice at 82% of the effective threshold, not below", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    const below = makeEnv([assistantWithUsage("below", 819)]);
    await below.fire("turn_end", {}, below.ctx);
    await below.runtime.consolidationPromise;
    expect(below.pi.sendMessage).not.toHaveBeenCalled();

    observerPass.mockReset().mockResolvedValue({ ok: true });
    const at = makeEnv([assistantWithUsage("at", 820)]);
    await at.fire("turn_end", {}, at.ctx);
    await at.runtime.consolidationPromise;
    expect(at.pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "blackhole-compaction-notice" }),
      expect.objectContaining({ deliverAs: "steer" }),
    );
  });

  it("does not auto-run the observer in manual or pi-default compaction modes", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    for (const overrides of [
      { compaction: "manual" },
      { compaction: "off" },
      { compactionEngine: "pi-default" },
    ]) {
      const { runtime, ctx, fire } = makeEnv([messageEntry("a", 2000)], overrides);
      await fire("turn_end", {}, ctx);
      expect(observerPass).not.toHaveBeenCalled();
      runtime.dispose();
    }
  });

  it("does nothing below the first checkpoint fraction", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    const { ctx, fire, pi } = makeEnv([messageEntry("a", 10)]);
    await fire("turn_end", {}, ctx);
    expect(observerPass).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("registers session lifecycle start/shutdown handlers", async () => {
    const { ctx, fire } = makeEnv([]);
    await fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });
});
