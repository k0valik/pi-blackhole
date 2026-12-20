import { describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/om/ledger/types.js";
import { Runtime } from "../src/om/runtime.js";
import { registerCompactionTrigger } from "../src/om/compaction-trigger.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  emptyCheckpointDelta,
  emptyCheckpointState,
  OM_CHECKPOINT_RECORDED,
  type CheckpointRecord,
} from "../src/om/checkpoint/types.js";
import { runCheckpointObserverPass } from "../src/om/checkpoint/observer.js";

function messageEntry(id: string, chars = 4000): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

function turnEndEvent(): any {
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

function pending(summary = "handoff"): NonNullable<Runtime["pendingSelfCompact"]> {
  return {
    id: "sc-1",
    sessionId: "session-1",
    createdAt: Date.now(),
    summary,
  };
}

function captureTrigger(entries: Entry[], inlineCompact = vi.fn(async () => {})) {
  const handlers = new Map<string, any>();
  const appended: Array<{ type: string; data: any }> = [];
  const pi: any = {
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => {};
    },
    appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
    sendMessage: vi.fn(),
  };
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config.memory = true;
  runtime.config.compaction = "auto";
  runtime.config.compactionEngine = "blackhole";
  runtime.config.compactAfterTokens = 1000;
  runtime.config.compactAfterPreset = "default";
  runtime.config.midRunCompaction = "off";
  runtime.config.debugLog = false;
  runtime.config.skipForProviders = [];
  runtime.config.observerGraceTimeoutMs = 500;
  registerCompactionTrigger(pi, runtime, inlineCompact as any);
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: false,
    ui: { notify: vi.fn() },
    model: { provider: "test", id: "session", contextWindow: 100_000 },
    signal: { aborted: false },
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => entries,
      isPersisted: () => true,
      buildSessionContext: () => ({ messages: [] }),
    },
  };
  return { handlers, appended, pi, runtime, ctx, inlineCompact };
}

function observerRecord(a: Entry, b?: Entry): CheckpointRecord {
  return makeObserverCheckpoint({
    entries: b ? [a, b] : [a],
    coverage: {
      coversFromId: a.id!,
      coversUpToId: (b ?? a).id!,
      sourceEntryIds: [a.id!, ...(b ? [b.id!] : [])],
    },
    state: emptyCheckpointState(),
    delta: emptyCheckpointDelta(),
  });
}

describe("checkpoint writer serialization", () => {
  it("waits for an already-started observer checkpoint before the agent compaction writer", async () => {
    const a = messageEntry("a", 20);
    const b = messageEntry("b", 4000);
    const entries: Entry[] = [a, b];
    const { handlers, appended, runtime, ctx, inlineCompact } = captureTrigger(entries);
    const run = runtime.beginCheckpointObserver("session-1")!;
    const record = observerRecord(a, b);
    // The observer only covers `a`; leave `b` for the agent checkpoint so both
    // writes should be serialized in observer -> agent order.
    const first = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: emptyCheckpointState(),
      delta: emptyCheckpointDelta(),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observerDone = (async () => {
      await gate;
      entries.push({
        type: "custom",
        id: "observer-cp",
        customType: OM_CHECKPOINT_RECORDED,
        data: first,
      });
      appended.push({ type: OM_CHECKPOINT_RECORDED, data: first });
      runtime.endCheckpointObserver(run);
    })();
    runtime.pendingSelfCompact = pending();
    const turn = handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(inlineCompact).not.toHaveBeenCalled();
    release();
    await observerDone;
    await turn;
    expect(inlineCompact).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(2);
    expect(appended[0]!.data.source).toBe("observer");
    expect(appended[0]!.data.sequence).toBe(1);
    expect(appended[1]!.data.source).toBe("agent");
    expect(appended[1]!.data.sequence).toBe(2);
    expect(appended[1]!.data.coversFromId).toBe("b");
    expect(record.id).toBeDefined();
  });

  it("still preserves the agent handoff when the grace observer covers everything first", async () => {
    const a = messageEntry("a", 4000);
    const entries: Entry[] = [a];
    const { handlers, appended, runtime, ctx, inlineCompact } = captureTrigger(entries);
    const run = runtime.beginCheckpointObserver("session-1")!;
    const first = observerRecord(a);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observerDone = (async () => {
      await gate;
      entries.push({
        type: "custom",
        id: "observer-cp",
        customType: OM_CHECKPOINT_RECORDED,
        data: first,
      });
      appended.push({ type: OM_CHECKPOINT_RECORDED, data: first });
      runtime.endCheckpointObserver(run);
    })();
    runtime.pendingSelfCompact = {
      ...pending("final handoff"),
      state: { nextActions: ["ship it"] },
    };
    const turn = handlers.get("turn_end")(turnEndEvent(), ctx);
    release();
    await observerDone;
    await turn;
    expect(inlineCompact).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(2);
    expect(appended[1]!.data).toMatchObject({
      source: "agent",
      sequence: 2,
      coversFromId: "a",
      coversUpToId: "a",
      narrative: "final handoff",
    });
    expect(appended[1]!.data.state.nextActions).toEqual(["ship it"]);
  });

  it("cancels an observer after the grace timeout and still compacts", async () => {
    const entries = [messageEntry("a", 4000), messageEntry("b", 4000)];
    const { handlers, appended, runtime, ctx, inlineCompact } = captureTrigger(entries);
    runtime.config.observerGraceTimeoutMs = 0;
    const run = runtime.beginCheckpointObserver("session-1")!;
    runtime.pendingSelfCompact = pending();
    await handlers.get("turn_end")(turnEndEvent(), ctx);
    expect(run.controller.signal.aborted).toBe(true);
    expect(inlineCompact).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.data.source).toBe("agent");
    expect(appended[0]!.data.sequence).toBe(1);
    runtime.endCheckpointObserver(run);
  });

  it("aborts a timed-out observer and suppresses its late checkpoint append", async () => {
    const entries = [messageEntry("a")];
    const appended: Array<{ type: string; data: any }> = [];
    const pi: any = {
      appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
      sendMessage: vi.fn(),
    };
    const runtime = new Runtime();
    runtime.configLoaded = true;
    runtime.config.memory = true;
    runtime.config.debugLog = false;
    runtime.config.observerModel = { provider: "test", id: "obs", thinking: "low" };
    runtime.config.observerFallbackModels = [];
    runtime.config.observerToolResultMaxChars = 4000;
    runtime.config.checkpointSummaryMaxTokens = 0;
    (runtime as any).resolveModel = vi.fn(async () => ({
      ok: true,
      source: "candidate",
      candidateConfig: { provider: "test", id: "obs" },
      model: { provider: "test", id: "obs", contextWindow: 200_000 },
      apiKey: "key",
    }));
    const ctx: any = {
      cwd: "/tmp/project",
      hasUI: false,
      ui: { notify: vi.fn() },
      model: { provider: "test", id: "session", contextWindow: 200_000 },
      modelRegistry: {},
      sessionManager: {
        getBranch: () => entries,
        getSessionId: () => "session-1",
        isPersisted: () => true,
      },
    };
    let release!: (value: any) => void;
    const gate = new Promise<any>((resolve) => {
      release = resolve;
    });
    let seenSignal: AbortSignal | undefined;
    const runAgent = vi.fn((args: any) => {
      seenSignal = args.signal;
      return gate;
    });
    const pass = runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());
    const outcome = await runtime.waitForActiveCheckpointObserver("session-1", 0);
    expect(outcome).toBe("timed_out");
    expect(seenSignal?.aborted).toBe(true);
    release({
      state: emptyCheckpointState(),
      delta: emptyCheckpointDelta(),
      sourceEntryIds: ["a"],
      complete: true,
    });
    const result = await pass;
    expect(result).toMatchObject({ ok: false, skipped: true, reason: "observer_cancelled" });
    expect(appended).toHaveLength(0);
    expect(runtime.activeCheckpointObserver).toBeUndefined();
  });

  it("discards an observer result when a competing checkpoint/rebase appended while it ran", async () => {
    const a = messageEntry("a");
    const b = messageEntry("b");
    const entries: Entry[] = [a, b];
    const appended: Array<{ type: string; data: any }> = [];
    const pi: any = {
      appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
      sendMessage: vi.fn(),
    };
    const runtime: any = {
      config: {
        debugLog: false,
        observerModel: { provider: "test", id: "obs", thinking: "low" },
        observerFallbackModels: [],
        cacheRetention: undefined,
        workerAttemptTimeoutMs: undefined,
        providerIdleTimeoutMs: undefined,
        agentMaxTurns: 4,
        observerToolResultMaxChars: 4000,
        checkpointSummaryMaxTokens: 0,
      },
      ensureConfig: vi.fn(),
      captureGeneration: () => ({
        generation: 0,
        sessionIdentity: "session-1",
        signal: new AbortController().signal,
      }),
      isGenerationActive: () => true,
      resolveModel: vi.fn(async () => ({
        ok: true,
        source: "candidate",
        candidateConfig: { provider: "test", id: "obs" },
        model: { provider: "test", id: "obs", contextWindow: 200_000 },
        apiKey: "key",
      })),
      recordRetryableError: vi.fn(),
      recordDeterministicError: vi.fn(),
      markConsolidationError: vi.fn(),
      activeCheckpointObserver: undefined as any,
      beginCheckpointObserver(sessionId: string) {
        if (this.activeCheckpointObserver) return undefined;
        const controller = new AbortController();
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const run = { sessionId, controller, startedAt: Date.now(), done, resolveDone };
        this.activeCheckpointObserver = run;
        return run;
      },
      isCheckpointObserverRunActive(run: any) {
        return this.activeCheckpointObserver === run && !run.controller.signal.aborted;
      },
      endCheckpointObserver(run: any) {
        if (this.activeCheckpointObserver === run) this.activeCheckpointObserver = undefined;
        run.resolveDone();
      },
    };
    const ctx: any = {
      cwd: "/tmp/project",
      hasUI: false,
      ui: { notify: vi.fn() },
      model: { provider: "test", id: "session", contextWindow: 200_000 },
      modelRegistry: {},
      sessionManager: {
        getBranch: () => entries,
        getSessionId: () => "session-1",
        isPersisted: () => true,
      },
    };
    let release!: (value: any) => void;
    const gate = new Promise<any>((resolve) => {
      release = resolve;
    });
    const runAgent = vi.fn(() => gate);
    const pass = runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());
    // Competing writer appends a checkpoint while the observer awaits the model.
    entries.push({
      type: "custom",
      id: "competing",
      customType: OM_CHECKPOINT_RECORDED,
      data: observerRecord(a, b),
    } as Entry);
    release({
      state: emptyCheckpointState(),
      delta: emptyCheckpointDelta(),
      sourceEntryIds: ["a", "b"],
      complete: true,
    });
    const result = await pass;
    expect(result).toMatchObject({ ok: false, skipped: true, reason: "branch_changed" });
    expect(appended).toHaveLength(0);
    expect(runtime.activeCheckpointObserver).toBeUndefined();
  });
});
