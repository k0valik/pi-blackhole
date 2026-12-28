import { describe, expect, it, vi } from "vitest";
import { runCheckpointObserverPass } from "../src/om/checkpoint/observer.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import { OM_CHECKPOINT_RECORDED, emptyCheckpointDelta } from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, chars = 40): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

function makeEnv(entries: Entry[], resolveModels?: any[]) {
  const appended: Array<{ type: string; data: any }> = [];
  const messages: Array<{ message: any; options: any }> = [];
  const pi: any = {
    appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
    sendMessage: (message: any, options: any) => messages.push({ message, options }),
  };
  const generation = {
    generation: 0,
    sessionIdentity: "session-1",
    signal: new AbortController().signal,
  };
  const queue = resolveModels ? [...resolveModels] : undefined;
  const runtime: any = {
    config: {
      debugLog: false,
      observerModel: { provider: "test", id: "obs", thinking: "low" },
      observerFallbackModels: [],
      model: undefined,
      cacheRetention: undefined,
      workerAttemptTimeoutMs: undefined,
      providerIdleTimeoutMs: undefined,
    },
    ensureConfig: vi.fn(),
    captureGeneration: () => generation,
    isGenerationActive: () => true,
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
    resolveModel: vi.fn(async () => {
      if (queue) return queue.shift() ?? { ok: false, reason: "none" };
      return {
        ok: true,
        source: "candidate",
        candidateConfig: { provider: "test", id: "obs" },
        model: { provider: "test", id: "obs", contextWindow: 200_000 },
        apiKey: "key",
      };
    }),
    recordRetryableError: vi.fn(),
    recordDeterministicError: vi.fn(),
    markConsolidationError: vi.fn(),
  };
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: false,
    ui: { notify: vi.fn() },
    model: { provider: "test", id: "session", contextWindow: 200_000 },
    modelRegistry: {},
    isIdle: () => false,
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => "session-1",
      isPersisted: () => true,
    },
  };
  return { pi, runtime, ctx, appended, messages, generation };
}

const state = {
  objective: "goal",
  currentState: "state",
  completed: ["done"],
  inProgress: [],
  blocked: [],
  nextActions: ["next"],
  constraints: ["constraint"],
};
const delta = {
  decisions: ["decision"],
  rejectedApproaches: [],
  failuresAndFixes: [],
  importantEvents: [],
  filesChanged: ["file.ts"],
  verification: { testsPassed: [], testsFailed: [], testsNotRun: [] },
  openQuestions: [],
};

describe("runCheckpointObserverPass", () => {
  it("skips when there are no uncovered source entries", async () => {
    const { pi, runtime, ctx } = makeEnv([]);
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, {
      runAgent: vi.fn(),
    });
    expect(result).toMatchObject({ ok: false, skipped: true, reason: "no_new_content" });
  });

  it("appends a validated observer checkpoint without injecting passive context by default", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, appended, messages } = makeEnv(entries);
    let seenPriorText: unknown = "unset";
    let seenPriorFlag: unknown = "unset";
    const runAgent = vi.fn(async (args: any) => {
      seenPriorText = args.priorStateText;
      seenPriorFlag = args.hasPriorCheckpoints;
      return {
        state,
        delta,
        sourceEntryIds: [args.allowedSourceEntryIds[0]],
        complete: true,
      };
    });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(seenPriorText).toBe("");
    expect(seenPriorFlag).toBe(false);
    expect(result.ok).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.type).toBe(OM_CHECKPOINT_RECORDED);
    expect(appended[0]!.data).toMatchObject({
      source: "observer",
      coversFromId: "a",
      coversUpToId: "b",
      sourceEntryIds: ["a", "b"],
      state,
      delta,
    });
    expect(messages).toHaveLength(0);
  });

  it("injects the passive environment context only when explicitly opted in", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, messages } = makeEnv(entries);
    runtime.config.checkpointPassiveContext = true;
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message.customType).toBe("blackhole-checkpoint");
    expect(messages[0]!.message.display).toBe(true);
    expect(messages[0]!.message.content).toContain("harness/environment context");
    expect(messages[0]!.message.content).toContain("no action needed");
    expect(messages[0]!.message.content).toContain("self_compact");
    expect(messages[0]!.message.content).not.toContain("STOP");
    expect(messages[0]!.options).toEqual({ triggerTurn: false });
  });

  it("does not deliver environment context after the agent has settled", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, appended, messages } = makeEnv(entries);
    runtime.config.checkpointPassiveContext = true;
    ctx.isIdle = vi.fn(() => true);
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(appended).toHaveLength(1);
    expect(messages).toHaveLength(0);
  });

  it("does not deliver environment context when run activity cannot be confirmed", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, appended, messages } = makeEnv(entries);
    runtime.config.checkpointPassiveContext = true;
    ctx.isIdle = undefined;
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(appended).toHaveLength(1);
    expect(messages).toHaveLength(0);
  });

  it("fails closed when an incomplete chunk has no cited head prefix", async () => {
    const entries = [messageEntry("a"), messageEntry("b"), messageEntry("c")];
    const { pi, runtime, ctx, appended } = makeEnv(entries);
    const runAgent = vi.fn(async () => ({
      state,
      delta,
      sourceEntryIds: ["b"],
      complete: false,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("observer_failed");
    expect(appended).toHaveLength(0);
  });

  it("rejects an oversized single source entry instead of sending it over budget", async () => {
    const entries = [messageEntry("a", 40_000)];
    const model = {
      ok: true as const,
      source: "candidate" as const,
      candidateConfig: { provider: "test", id: "small" },
      model: { provider: "test", id: "small", contextWindow: 12_000 },
      apiKey: "key",
    };
    const { pi, runtime, ctx, appended } = makeEnv(entries, [model]);
    const runAgent = vi.fn();
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result).toMatchObject({ ok: false, reason: "oversized_source_entry" });
    expect(result.error).toContain("oversized");
    expect(runAgent).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
  });

  it("honors agentMaxTurns for the observer loop", async () => {
    const entries = [messageEntry("a")];
    const { pi, runtime, ctx, appended } = makeEnv(entries);
    runtime.config.agentMaxTurns = 7;
    let seenMaxTurns: unknown;
    const runAgent = vi.fn(async (args: any) => {
      seenMaxTurns = args.maxTurns;
      return { state, delta, sourceEntryIds: ["a"], complete: true };
    });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(seenMaxTurns).toBe(7);
    expect(appended).toHaveLength(1);
  });

  it("passes all previous checkpoint deltas as background context and flags prior checkpoints", async () => {
    const branch: Entry[] = [];
    for (let i = 1; i <= 4; i++) {
      const m = messageEntry(`m${i}`, 30);
      branch.push(m);
      const prior = makeObserverCheckpoint({
        entries: [...branch],
        coverage: { coversFromId: m.id!, coversUpToId: m.id!, sourceEntryIds: [m.id!] },
        state: { ...state, objective: `objective ${i}` },
        delta: { ...delta, decisions: [`BACKGROUND_DECISION_${i}`] },
      });
      branch.push({
        type: "custom",
        id: `cp-${i}`,
        customType: OM_CHECKPOINT_RECORDED,
        data: prior,
      });
    }
    const uncovered = messageEntry("m5", 30);
    branch.push(uncovered);
    const { pi, runtime, ctx, appended } = makeEnv(branch);
    let seenPreamble = "";
    let priorFlag: unknown;
    const runAgent = vi.fn(async (args: any) => {
      seenPreamble = args.priorStateText;
      priorFlag = args.hasPriorCheckpoints;
      return { state, delta, sourceEntryIds: [uncovered.id!], complete: true };
    });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(appended).toHaveLength(1);
    expect(priorFlag).toBe(true);
    expect(seenPreamble).toContain("[Previous Checkpoints — Background Only]");
    for (let i = 1; i <= 4; i++) {
      expect(seenPreamble).toContain(`BACKGROUND_DECISION_${i}`);
    }
  });

  it("bounds an oversized prior checkpoint so a smaller observer window still processes source", async () => {
    const a = messageEntry("a", 40);
    const b = messageEntry("b", 40);
    const prior = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: {
        objective: "O".repeat(80_000),
        currentState: "S".repeat(80_000),
        completed: ["C".repeat(80_000)],
        inProgress: [],
        blocked: [],
        nextActions: ["N".repeat(80_000)],
        constraints: ["K".repeat(80_000)],
      },
      delta: { ...emptyCheckpointDelta(), decisions: ["D".repeat(80_000)] },
    });
    // Simulate a legacy persisted oversized record that predates creation caps.
    prior.state.objective = "O".repeat(80_000);
    prior.state.currentState = "S".repeat(80_000);
    const entries: Entry[] = [
      a,
      { type: "custom", id: "cp-big", customType: OM_CHECKPOINT_RECORDED, data: prior },
      b,
    ];
    const small = {
      ok: true as const,
      source: "candidate" as const,
      candidateConfig: { provider: "test", id: "small" },
      model: { provider: "test", id: "small", contextWindow: 12_000 },
      apiKey: "key",
    };
    const { pi, runtime, ctx, appended } = makeEnv(entries, [small]);
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(runAgent).toHaveBeenCalledOnce();
    expect(appended).toHaveLength(1);
  });

  it("commits only the cited head prefix when the agent marks the chunk incomplete", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, appended } = makeEnv(entries);
    const runAgent = vi.fn(async () => ({
      state,
      delta,
      sourceEntryIds: ["a"],
      complete: false,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(appended[0]!.data).toMatchObject({
      coversFromId: "a",
      coversUpToId: "a",
      sourceEntryIds: ["a"],
    });
  });

  it("falls back to the next candidate model after an observer failure", async () => {
    const entries = [messageEntry("a")];
    const { pi, runtime, ctx, appended } = makeEnv(entries, [
      {
        ok: true,
        source: "candidate",
        candidateConfig: { provider: "test", id: "first" },
        model: { provider: "test", id: "first", contextWindow: 200_000 },
        apiKey: "key",
      },
      {
        ok: true,
        source: "candidate",
        candidateConfig: { provider: "test", id: "second" },
        model: { provider: "test", id: "second", contextWindow: 200_000 },
        apiKey: "key",
      },
    ]);
    const runAgent = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 500 overloaded"))
      .mockResolvedValueOnce({ state, delta, sourceEntryIds: ["a"], complete: true });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(runtime.recordRetryableError).toHaveBeenCalledWith(
      { provider: "test", id: "first" },
      expect.any(Error),
      "observer",
    );
    expect(appended).toHaveLength(1);
  });

  it("delivers only a head prefix that fits the observer input budget", async () => {
    const entries = Array.from({ length: 10 }, (_, i) => messageEntry(`m${i}`, 2000));
    const model = {
      ok: true as const,
      source: "candidate" as const,
      candidateConfig: { provider: "test", id: "small" },
      model: { provider: "test", id: "small", contextWindow: 12_000 },
      apiKey: "key",
    };
    const { pi, runtime, ctx, appended } = makeEnv(entries, [model]);
    let deliveredIds: string[] = [];
    const runAgent = vi.fn(async (args: any) => {
      deliveredIds = args.allowedSourceEntryIds;
      return { state, delta, sourceEntryIds: [args.allowedSourceEntryIds.at(-1)!], complete: true };
    });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(deliveredIds.length).toBeGreaterThan(0);
    expect(deliveredIds.length).toBeLessThan(entries.length);
    expect(appended[0]!.data).toMatchObject({
      coversFromId: deliveredIds[0],
      coversUpToId: deliveredIds[deliveredIds.length - 1],
    });
  });

  it("carries forward prior constraints and completed milestones the observer omitted", async () => {
    const a = messageEntry("a");
    const prior = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: {
        objective: "goal",
        currentState: "state",
        completed: ["earlier milestone"],
        inProgress: [],
        blocked: [],
        nextActions: ["next"],
        constraints: ["preserve recall parsing"],
      },
      delta: emptyCheckpointDelta(),
    });
    const b = messageEntry("b");
    const entries: Entry[] = [
      a,
      { type: "custom", id: "cp-prior", customType: OM_CHECKPOINT_RECORDED, data: prior },
      b,
    ];
    const { pi, runtime, ctx, appended } = makeEnv(entries);
    const runAgent = vi.fn(async () => ({
      state: { ...state, completed: ["new milestone"], constraints: ["new constraint"] },
      delta,
      sourceEntryIds: ["b"],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(true);
    expect(appended[0]!.data.state.completed).toEqual(["earlier milestone", "new milestone"]);
    expect(appended[0]!.data.state.constraints).toEqual([
      "preserve recall parsing",
      "new constraint",
    ]);
  });

  it("returns observer_input_budget_exhausted when a tiny model window cannot hold static overhead", async () => {
    const entries = [messageEntry("a")];
    const model = {
      ok: true as const,
      source: "candidate" as const,
      candidateConfig: { provider: "test", id: "tiny" },
      model: { provider: "test", id: "tiny", contextWindow: 1000 },
      apiKey: "key",
    };
    const { pi, runtime, ctx, appended } = makeEnv(entries, [model]);
    const runAgent = vi.fn();
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result).toMatchObject({ ok: false, reason: "observer_input_budget_exhausted" });
    expect(runAgent).not.toHaveBeenCalled();
    expect(appended).toHaveLength(0);
  });

  it("does not deliver environment context unless the checkpoint append succeeds", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, messages } = makeEnv(entries);
    runtime.config.checkpointPassiveContext = true;
    pi.appendEntry = vi.fn(() => {
      throw new Error("append failed");
    });
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(false);
    expect(messages).toHaveLength(0);
  });

  it("does not append a checkpoint or inject a message when every attempt fails", async () => {
    const entries = [messageEntry("a")];
    const sameModel = {
      ok: true,
      source: "candidate" as const,
      candidateConfig: { provider: "test", id: "only" },
      model: { provider: "test", id: "only", contextWindow: 200_000 },
      apiKey: "key",
    };
    const { pi, runtime, ctx, appended, messages } = makeEnv(
      entries,
      Array.from({ length: 5 }, () => sameModel),
    );
    const runAgent = vi.fn(async () => {
      throw new Error("boom");
    });
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    expect(result.ok).toBe(false);
    expect(appended).toHaveLength(0);
    expect(messages).toHaveLength(0);
    expect(runtime.markConsolidationError).toHaveBeenCalled();
  });
});
