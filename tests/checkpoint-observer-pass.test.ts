import { describe, expect, it, vi } from "vitest";
import { runCheckpointObserverPass } from "../src/om/checkpoint/observer.js";
import { OM_CHECKPOINT_RECORDED } from "../src/om/checkpoint/types.js";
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

  it("appends a validated observer checkpoint and a boundary note", async () => {
    const entries = [messageEntry("a"), messageEntry("b")];
    const { pi, runtime, ctx, appended, messages } = makeEnv(entries);
    const runAgent = vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: [args.allowedSourceEntryIds[0]],
      complete: true,
    }));
    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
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
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message.customType).toBe("blackhole-checkpoint");
    expect(messages[0]!.message.content).toContain("self_compact");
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

  it("does not append a checkpoint or boundary note when every attempt fails", async () => {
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
