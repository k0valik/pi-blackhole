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
