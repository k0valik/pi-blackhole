import { describe, expect, it, vi } from "vitest";
import type {
  TurnEndEvent,
  ExtensionHandler,
  TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { Runtime } from "../src/om/runtime.js";
import { registerCompactionTrigger } from "../src/om/compaction-trigger.js";
import { OM_CHECKPOINT_RECORDED } from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: `work ${id}` }] },
  };
}

function turnEndEvent(): TurnEndEvent {
  return {
    type: "turn_end",
    turnIndex: 0,
    messageEntryId: "entry-0",
    toolResultEntryIds: [],
    entries: [],
    continue: false,
    outcome: "completed",
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
    message: { role: "user", content: "trigger", timestamp: Date.now() },
    toolResults: [],
  };
}

describe("compaction trigger — self_compact execution", () => {
  it("appends the agent checkpoint, runs inline compaction, and clears the pending intent", async () => {
    const handlers: ExtensionHandler<TurnEndEvent, TurnEndEventResult>[] = [];
    const appended: Array<{ type: string; data: any }> = [];
    const pi: any = {
      on: (event: string, handler: any) => {
        if (event === "turn_end") handlers.push(handler);
        return () => {};
      },
      appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
    };
    const inlineCompact = vi.fn(async () => {});
    const runtime = new Runtime();
    runtime.configLoaded = true;
    runtime.config.memory = true;
    runtime.config.midRunCompaction = "off";
    runtime.pendingSelfCompact = {
      id: "sc-1",
      sessionId: "session-1",
      createdAt: Date.now(),
      summary: "finished parser work",
    };
    registerCompactionTrigger(pi, runtime, inlineCompact as any);
    const entries: Entry[] = [messageEntry("a"), messageEntry("b")];
    const ctx: any = {
      cwd: "/tmp/project",
      hasUI: false,
      ui: { notify: vi.fn() },
      model: { provider: "test", id: "model", contextWindow: 128_000 },
      sessionManager: {
        getSessionId: () => "session-1",
        getBranch: () => entries,
        isPersisted: () => true,
      },
      signal: { aborted: false },
    };
    await handlers[0]!(turnEndEvent() as any, ctx);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.type).toBe(OM_CHECKPOINT_RECORDED);
    expect(appended[0]!.data).toMatchObject({
      source: "agent",
      coversFromId: "a",
      coversUpToId: "b",
      narrative: "finished parser work",
    });
    expect(inlineCompact).toHaveBeenCalledOnce();
    expect(inlineCompact).toHaveBeenCalledWith(ctx.sessionManager);
    expect(runtime.pendingSelfCompact).toBeUndefined();
    expect(runtime.selfCompactContinuationSessionId).toBe("session-1");
    expect(runtime.compactInFlight).toBe(false);
  });

  it("leaves an unrelated session's pending intent alone", async () => {
    const handlers: ExtensionHandler<TurnEndEvent, TurnEndEventResult>[] = [];
    const inlineCompact = vi.fn(async () => {});
    const pi: any = {
      on: (event: string, handler: any) => {
        if (event === "turn_end") handlers.push(handler);
        return () => {};
      },
      appendEntry: vi.fn(),
    };
    const runtime = new Runtime();
    runtime.configLoaded = true;
    runtime.config.memory = true;
    runtime.config.midRunCompaction = "off";
    runtime.pendingSelfCompact = {
      id: "sc-other",
      sessionId: "other-session",
      createdAt: Date.now(),
      summary: "other",
    };
    registerCompactionTrigger(pi, runtime, inlineCompact as any);
    const ctx: any = {
      cwd: "/tmp/project",
      hasUI: false,
      ui: { notify: vi.fn() },
      model: { provider: "test", id: "model", contextWindow: 128_000 },
      sessionManager: {
        getSessionId: () => "session-1",
        getBranch: () => [messageEntry("a")],
        isPersisted: () => true,
      },
      signal: { aborted: false },
    };
    await handlers[0]!(turnEndEvent() as any, ctx);
    expect(inlineCompact).not.toHaveBeenCalled();
    expect(runtime.pendingSelfCompact?.id).toBe("sc-other");
  });
});

function captureTrigger(entries: Entry[], inlineCompact: ReturnType<typeof vi.fn>) {
  const handlers = new Map<string, any>();
  const appended: Array<{ type: string; data: any }> = [];
  const sent: Array<{ message: any; options: any }> = [];
  const pi: any = {
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => {};
    },
    appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    sendUserMessage: vi.fn(),
  };
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config.memory = true;
  runtime.config.compaction = "auto";
  runtime.config.compactionEngine = "blackhole";
  runtime.config.compactAfterTokens = 1000;
  runtime.config.compactAfterPreset = "default";
  runtime.config.debugLog = false;
  registerCompactionTrigger(pi, runtime, inlineCompact as any);
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: false,
    ui: { notify: vi.fn() },
    model: { provider: "test", id: "model", contextWindow: 100_000 },
    signal: { aborted: false },
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => entries,
      isPersisted: () => true,
      buildSessionContext: () => ({ messages: [] }),
    },
  };
  return { handlers, appended, sent, runtime, ctx };
}

function pending(summary = "handoff"): NonNullable<Runtime["pendingSelfCompact"]> {
  return {
    id: "sc-1",
    sessionId: "session-1",
    createdAt: Date.now(),
    summary,
  };
}

describe("compaction trigger — self_compact lifecycle hardening", () => {
  it("cancels a queued self_compact when compaction mode is non-auto or memory is disabled", async () => {
    for (const configure of [
      (runtime: Runtime) => {
        runtime.config.compaction = "manual";
      },
      (runtime: Runtime) => {
        runtime.isMemoryEnabled = () => false;
      },
    ]) {
      const entries = [messageEntry("a"), messageEntry("b")];
      const inlineCompact = vi.fn(async () => {});
      const { handlers, appended, runtime, ctx } = captureTrigger(entries, inlineCompact);
      runtime.pendingSelfCompact = pending();
      configure(runtime);
      await handlers.get("turn_end")(turnEndEvent(), ctx);
      expect(runtime.pendingSelfCompact).toBeUndefined();
      expect(appended).toHaveLength(0);
      expect(inlineCompact).not.toHaveBeenCalled();
    }
  });

  it("keeps pending intent and appends the checkpoint once across a transient retry", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const inlineCompact = vi.fn(async () => {
      throw new Error("temporary host failure");
    });
    const { handlers, appended, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(appended).toHaveLength(1);
    expect(runtime.pendingSelfCompact).toBeDefined();
    expect(inlineCompact).toHaveBeenCalledTimes(1);

    // Immediate retry is gated by backoff and does not duplicate the checkpoint.
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(inlineCompact).toHaveBeenCalledTimes(1);
    expect(appended).toHaveLength(1);

    runtime.midRunCompactionRetry.retryAfter = 0;
    inlineCompact.mockResolvedValue(undefined);
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(inlineCompact).toHaveBeenCalledTimes(2);
    expect(appended).toHaveLength(1);
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("skips a boundary with an unpaired tool call and keeps pending for the next boundary", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, appended, runtime, ctx } = captureTrigger(entries, inlineCompact);
    ctx.sessionManager.buildSessionContext = () => ({
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: "t1" }] }],
    });
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(inlineCompact).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
    expect(runtime.pendingSelfCompact).toBeDefined();

    ctx.sessionManager.buildSessionContext = () => ({ messages: [] });
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(inlineCompact).toHaveBeenCalledOnce();
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("clears pending intent on cancellation without retrying", async () => {
    const entries = [messageEntry("a")];
    const inlineCompact = vi.fn(async () => {
      throw new Error("Compaction cancelled");
    });
    const { handlers, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.pendingSelfCompact).toBeUndefined();
    expect(runtime.selfCompactContinuationSessionId).toBeUndefined();
  });

  it("clears the one-shot continuation marker when the original run keeps going", async () => {
    const entries = [messageEntry("a")];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, sent, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.selfCompactContinuationSessionId).toBe("session-1");

    // Next turn_end proves the run continued; agent_end must not inject a restart.
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.selfCompactContinuationSessionId).toBeUndefined();
    handlers.get("agent_end")({ type: "agent_end", messages: [] }, ctx);
    expect(sent.some((item) => item.message.customType === "blackhole-compaction-continue")).toBe(
      false,
    );
  });

  it("injects one synthetic continuation when the run settles right after self_compact", async () => {
    const entries = [messageEntry("a")];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, sent, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    handlers.get("agent_end")({ type: "agent_end", messages: [] }, ctx);
    const continuation = sent.find(
      (item) => item.message.customType === "blackhole-compaction-continue",
    );
    expect(continuation?.options).toMatchObject({ triggerTurn: true, deliverAs: "followUp" });
    expect(runtime.selfCompactContinuationSessionId).toBeUndefined();
  });

  it("hard-threshold backstop compacts under midRunCompaction off without self_compact", async () => {
    const entries = [messageEntry("large")];
    // 8000 chars ~= 2000 tokens, over the 1000-token cap in captureTrigger.
    (entries[0]!.message as any).content = [{ type: "text", text: "x".repeat(8000) }];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.config.midRunCompaction = "off";
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.pendingSelfCompact).toBeUndefined();
    expect(inlineCompact).toHaveBeenCalledOnce();
  });

  it("drops a pending self_compact when the same-session branch changed", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, appended, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = {
      ...pending(),
      branchEntryIds: ["a", "b"],
    };
    entries.splice(0, entries.length, messageEntry("other-a"), messageEntry("other-b"));
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.pendingSelfCompact).toBeUndefined();
    expect(appended).toHaveLength(0);
    expect(inlineCompact).not.toHaveBeenCalled();
  });

  it("keeps a pending self_compact when the same branch only appended entries", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const inlineCompact = vi.fn(async () => {});
    const { handlers, appended, runtime, ctx } = captureTrigger(entries, inlineCompact);
    runtime.pendingSelfCompact = {
      ...pending(),
      branchEntryIds: ["a", "b"],
    };
    entries.push(messageEntry("c"));
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(runtime.pendingSelfCompact).toBeUndefined();
    expect(appended).toHaveLength(1);
    expect(inlineCompact).toHaveBeenCalledOnce();
  });
});
