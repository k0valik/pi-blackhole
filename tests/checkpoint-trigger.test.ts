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
        content: expect.stringContaining("STOP"),
      }),
      expect.objectContaining({ deliverAs: "steer" }),
    );
    const notice = pi.sendMessage.mock.calls[0]?.[0]?.content ?? "";
    expect(notice).toContain("self_compact");
    expect(notice).toContain("forward-looking handoff");
    expect(notice.toLowerCase()).toContain("next action");
  });

  it("sends the preparation notice when a tool result crosses the notice fraction", async () => {
    observerPass.mockReset().mockResolvedValue({ ok: true });
    const entries = [messageEntry("a", 4000)];
    const { pi, runtime, ctx, fire } = makeEnv(entries);
    await fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "read",
        result: { content: [{ type: "text", text: "done" }], details: {} },
        isError: false,
      },
      ctx,
    );
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "blackhole-compaction-notice" }),
      { deliverAs: "steer" },
    );
    expect(observerPass).not.toHaveBeenCalled();
    expect(runtime.consolidationInFlight).toBe(false);
  });

  it("counts the finalized tool result even though it is not persisted yet", async () => {
    const entries = [messageEntry("a", 2700)];
    const { pi, ctx, fire } = makeEnv(entries);
    await fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "x".repeat(1400) }], details: {} },
        isError: false,
      },
      ctx,
    );
    expect(pi.sendMessage).toHaveBeenCalledOnce();
    // The synthetic result is only for measurement, never added to source history.
    expect(entries).toHaveLength(1);
  });

  it("deduplicates post-tool notices across the batch and turn_end", async () => {
    const { pi, ctx, fire } = makeEnv([messageEntry("a", 4000)]);
    const event = {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "done" }], details: {} },
      isError: false,
    };
    await fire("tool_execution_end", event, ctx);
    expect(pi.sendMessage).toHaveBeenCalledOnce();
    await fire("tool_execution_end", { ...event, toolCallId: "call-2" }, ctx);
    await fire("turn_end", {}, ctx);
    expect(pi.sendMessage).toHaveBeenCalledOnce();
  });

  it("does not send a post-tool notice below the notice fraction", async () => {
    const { pi, ctx, fire } = makeEnv([messageEntry("a", 10)]);
    await fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "x".repeat(1400) }], details: {} },
        isError: false,
      },
      ctx,
    );
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("skips nested tool calls because they never enter the transcript", async () => {
    const { pi, ctx, fire } = makeEnv([messageEntry("a", 4000)]);
    await fire(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolCallId: "parent/0",
        parentToolCallId: "parent",
        toolName: "read",
        result: { content: [{ type: "text", text: "done" }], details: {} },
        isError: false,
      },
      ctx,
    );
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["aborted", "compacting", "pending-self-compact", "shutdown"] as const)(
    "skips post-tool notices while %s",
    async (state) => {
      const { pi, runtime, ctx, fire } = makeEnv([messageEntry("a", 4000)]);
      if (state === "aborted") ctx.signal = AbortSignal.abort();
      if (state === "compacting") runtime.compactInFlight = true;
      if (state === "pending-self-compact") {
        runtime.pendingSelfCompact = {
          id: "pending-1",
          sessionId: "session-1",
          createdAt: Date.now(),
          summary: "handoff",
        };
      }
      if (state === "shutdown") runtime.dispose();
      await fire(
        "tool_execution_end",
        {
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "done" }], details: {} },
          isError: false,
        },
        ctx,
      );
      expect(pi.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("sends only one notice per compaction cycle", async () => {
    const entries: Entry[] = [messageEntry("a", 4000)];
    const { pi, ctx, fire } = makeEnv(entries);
    const event = {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "done" }], details: {} },
      isError: false,
    };
    await fire("tool_execution_end", event, ctx);
    entries.push({ type: "compaction", id: "compaction-1", summary: "", firstKeptEntryId: "a" });
    entries.push(messageEntry("b", 4000));
    await fire("tool_execution_end", { ...event, toolCallId: "call-2" }, ctx);
    expect(pi.sendMessage).toHaveBeenCalledTimes(2);
  });

  it.each([{ compaction: "manual" }, { compaction: "off" }, { compactionEngine: "pi-default" }])(
    "does not send post-tool notices with %o",
    async (overrides) => {
      const { pi, ctx, fire } = makeEnv([messageEntry("a", 4000)], overrides);
      await fire(
        "tool_execution_end",
        {
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "done" }], details: {} },
          isError: false,
        },
        ctx,
      );
      expect(pi.sendMessage).not.toHaveBeenCalled();
    },
  );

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
    const { runtime, ctx, fire } = makeEnv([]);
    await fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(runtime.cursorsLoadedSessionId).toBeUndefined();
    await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  });
});
