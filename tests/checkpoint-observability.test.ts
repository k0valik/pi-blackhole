import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/om/ledger/types.js";

const debugEvents = vi.hoisted(
  () =>
    [] as Array<{
      event: string;
      data: Record<string, unknown>;
      runId: string | undefined;
      force: boolean | undefined;
    }>,
);

vi.mock("../src/om/debug-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/om/debug-log.js")>();
  return {
    ...actual,
    debugLog: (event: string, data: Record<string, unknown> = {}, force?: boolean) => {
      const getRunId = (actual as { currentDebugLogRunId?: () => string | undefined })
        .currentDebugLogRunId;
      debugEvents.push({
        event,
        data,
        runId: getRunId?.(),
        force,
      });
    },
  };
});

import { Runtime } from "../src/om/runtime.js";
import { runCheckpointObserverPass } from "../src/om/checkpoint/observer.js";

function messageEntry(id: string, text = "source text"): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function candidateModel(id: string, contextWindow = 200_000) {
  return {
    ok: true as const,
    source: "candidate" as const,
    candidateConfig: { provider: "test", id, cooldownHours: 0 },
    model: { provider: "test", id, contextWindow },
    apiKey: "key",
  };
}

const state = {
  objective: "goal",
  currentState: "state",
  completed: ["done"],
  inProgress: [],
  blocked: [],
  nextActions: ["next"],
  constraints: ["keep this constraint"],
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

function setupObserverAttempt(
  options: {
    entries?: Entry[];
    hasUI?: boolean;
    showWorkerNotifications?: boolean;
    resolveModels?: any[];
    resolveModel?: () => Promise<any>;
    runAgent?: (args: any) => Promise<any>;
    config?: Record<string, unknown>;
  } = {},
) {
  const entries = options.entries ?? [messageEntry("a"), messageEntry("b")];
  const appended: Array<{ type: string; data: any }> = [];
  const pi: any = {
    appendEntry: vi.fn((type: string, data: unknown) => {
      appended.push({ type, data });
      entries.push({
        type: "custom",
        id: `cp-${appended.length}`,
        customType: type,
        data,
      } as Entry);
    }),
    sendMessage: vi.fn(),
  };
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config = {
    ...runtime.config,
    memory: true,
    compaction: "auto",
    compactionEngine: "blackhole",
    compactAfterTokens: 1000,
    compactAfterPreset: "default",
    observerModel: { provider: "test", id: "obs", thinking: "low" },
    observerFallbackModels: [],
    debugLog: true,
    showWorkerNotifications: options.showWorkerNotifications ?? true,
    skipForProviders: [],
    workerAttemptTimeoutMs: undefined,
    providerIdleTimeoutMs: undefined,
    cacheRetention: undefined,
    agentMaxTurns: 4,
    observerToolResultMaxChars: 4000,
    checkpointSummaryMaxTokens: 0,
    observerGraceTimeoutMs: 500,
    ...options.config,
  };
  const queue = options.resolveModels ? [...options.resolveModels] : undefined;
  let lastResolved: any;
  runtime.resolveModel = vi.fn(async () => {
    if (options.resolveModel) return options.resolveModel();
    if (queue) {
      lastResolved = queue.shift() ?? lastResolved;
      return lastResolved ?? { ok: false, reason: "no model" };
    }
    lastResolved = candidateModel("obs");
    return lastResolved;
  });
  const notify = vi.fn();
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: options.hasUI ?? true,
    ui: { notify },
    model: { provider: "test", id: "session", contextWindow: 100_000 },
    modelRegistry: {},
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => "session-1",
      isPersisted: () => true,
    },
  };
  const runAgent =
    options.runAgent ??
    vi.fn(async (args: any) => ({
      state,
      delta,
      sourceEntryIds: args.allowedSourceEntryIds,
      complete: true,
    }));
  return { entries, appended, pi, runtime, ctx, notify, runAgent };
}

function eventsNamed(name: string) {
  return debugEvents.filter((entry) => entry.event === name);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("expected object");
  return value as Record<string, unknown>;
}

beforeEach(() => {
  debugEvents.length = 0;
});

describe("checkpoint observer notifications and telemetry", () => {
  it("notifies routine start/saved progress and logs the full observer lifecycle", async () => {
    const secret = "UNIQUE_PROMPT_TEXT_SHOULD_NOT_APPEAR_IN_DEBUG_LOG";
    const { pi, runtime, ctx, notify, runAgent, entries } = setupObserverAttempt({
      entries: [messageEntry("a", secret), messageEntry("b", secret)],
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result.ok).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("observer running on test/obs"),
      "info",
    );
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("checkpoint #1 saved"), "info");
    const startNotice = String(notify.mock.calls[0]?.[0] ?? "");
    expect(startNotice).toContain("chunk");
    expect(startNotice).toContain("background");
    expect(startNotice).toContain("budget");
    const savedNotice = String(notify.mock.calls[1]?.[0] ?? "");
    expect(savedNotice).toContain("checkpoint #1 saved");
    expect(savedNotice).toContain("a → b");
    expect(savedNotice).toContain("test/obs");
    expect(notify.mock.calls.every((call) => call[1] === "info")).toBe(true);

    const start = eventsNamed("checkpoint.observer_start")[0];
    expect(start?.data).toMatchObject({
      attempt: 0,
      retry: false,
      model: "test/obs",
      source: "candidate",
      thinking: "low",
      window: 200_000,
    });
    expect(start?.data.mainContext).toMatchObject({
      window: 100_000,
      entries: 2,
      checkpoints: 0,
      source: "estimator",
    });
    expect(start?.data.prior).toMatchObject({
      count: 0,
      hasPriorCheckpoints: false,
      tokens: 0,
    });
    expect(start?.data.budget).toMatchObject({
      window: 200_000,
      priorStateTokens: 0,
    });
    expect(requireRecord(start?.data.budget).usableChunkTokens).toBeGreaterThan(0);
    expect(start?.data.chunk).toMatchObject({
      uncoveredEntries: 2,
      deliveredEntries: 2,
      truncated: false,
      toolResultMaxChars: 4000,
    });
    expect(requireRecord(start?.data.chunk).tokens).toBeGreaterThan(0);

    const complete = eventsNamed("checkpoint.observer_complete")[0];
    expect(complete?.data).toMatchObject({
      attempt: 0,
      model: "test/obs",
      source: "candidate",
      thinking: "low",
      complete: true,
      citedEntries: 2,
    });
    expect(typeof complete?.data.durationMs).toBe("number");

    const recorded = eventsNamed("checkpoint.recorded")[0];
    expect(recorded?.data).toMatchObject({
      source: "observer",
      sequence: 1,
      previousSequence: 0,
      cycle: 0,
      model: "test/obs",
      attempt: 0,
      coversFromId: "a",
      coversUpToId: "b",
      sourceEntryCount: 2,
      liveBranchDelta: 0,
      rebase: "none",
    });
    expect(recorded?.data.stateMerge).toMatchObject({
      constraintsBefore: 0,
      constraintsAfter: 1,
      constraintsSupersededRequested: 0,
      completedBefore: 0,
      completedAfter: 1,
    });
    expect(typeof recorded?.data.durationMs).toBe("number");
    expect(typeof recorded?.data.totalDurationMs).toBe("number");

    const finish = eventsNamed("checkpoint.finish")[0];
    expect(finish?.data).toMatchObject({
      outcome: "ok",
      attempts: 1,
      model: "test/obs",
      source: "candidate",
      sequence: 1,
    });
    expect(typeof finish?.data.durationMs).toBe("number");
    expect(finish?.data.mainContext).toMatchObject({
      window: 100_000,
      entries: entries.length,
      checkpoints: 1,
    });

    const lifecycle = debugEvents.filter((entry) =>
      [
        "checkpoint.observer_start",
        "checkpoint.observer_complete",
        "checkpoint.recorded",
        "checkpoint.finish",
      ].includes(entry.event),
    );
    expect(lifecycle.length).toBe(4);
    const runId = lifecycle[0]?.runId;
    expect(typeof runId).toBe("string");
    expect(runId!.length).toBeGreaterThan(0);
    expect(lifecycle.every((entry) => entry.runId === runId)).toBe(true);
    expect(JSON.stringify(debugEvents)).not.toContain(secret);
  });

  it("suppresses routine progress when showWorkerNotifications is false", async () => {
    const { pi, runtime, ctx, notify, runAgent } = setupObserverAttempt({
      showWorkerNotifications: false,
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result.ok).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it("never calls ui.notify in headless mode", async () => {
    const { pi, runtime, ctx, notify, runAgent } = setupObserverAttempt({ hasUI: false });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result.ok).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it("still reports observer failure warnings when showWorkerNotifications is false", async () => {
    const runAgent = vi.fn(async () => {
      throw new Error("boom");
    });
    const { pi, runtime, ctx, notify } = setupObserverAttempt({
      showWorkerNotifications: false,
      runAgent,
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result).toMatchObject({ ok: false, reason: "observer_failed", error: "boom" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("observer failed: boom"),
      "warning",
    );
    const attempts = eventsNamed("checkpoint.observer_attempt_error");
    expect(attempts).toHaveLength(5);
    expect(attempts.map((event) => event.data.attempt)).toEqual([0, 1, 2, 3, 4]);
    expect(attempts[0]?.data).toMatchObject({
      model: "test/obs",
      source: "candidate",
      message: "boom",
    });
    expect(typeof attempts[0]?.data.durationMs).toBe("number");
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "failed",
      reason: "observer_failed",
      attempts: 5,
      error: "boom",
    });
  });

  it("reports retry/fallback notifications and attempt telemetry after a failed model", async () => {
    const runAgent = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 500 overloaded"))
      .mockImplementationOnce(async (args: any) => ({
        state,
        delta,
        sourceEntryIds: args.allowedSourceEntryIds,
        complete: true,
      }));
    const { pi, runtime, ctx, notify } = setupObserverAttempt({
      resolveModels: [candidateModel("first"), candidateModel("second")],
      runAgent,
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result.ok).toBe(true);
    expect(notify.mock.calls.map((call) => call[0])).toEqual([
      expect.stringContaining("observer running on test/first"),
      expect.stringContaining("observer retrying on test/second"),
      expect.stringContaining("checkpoint #1 saved"),
    ]);
    expect(String(notify.mock.calls[1]?.[0])).toContain("attempt 2");
    const starts = eventsNamed("checkpoint.observer_start");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.data).toMatchObject({
      attempt: 0,
      retry: false,
      model: "test/first",
    });
    expect(starts[1]?.data).toMatchObject({
      attempt: 1,
      retry: true,
      previousModel: "test/first",
      model: "test/second",
    });
    expect(eventsNamed("checkpoint.observer_attempt_error")[0]?.data).toMatchObject({
      attempt: 0,
      model: "test/first",
      source: "candidate",
      message: "HTTP 500 overloaded",
    });
    expect(eventsNamed("checkpoint.recorded")[0]?.data).toMatchObject({
      model: "test/second",
      attempt: 1,
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "ok",
      attempts: 2,
      model: "test/second",
    });
  });

  it("logs chunk truncation telemetry when source entries exceed the observer window", async () => {
    const entries = Array.from({ length: 20 }, (_, index) =>
      messageEntry(`m${index}`, "x".repeat(2000)),
    );
    const { pi, runtime, ctx, runAgent } = setupObserverAttempt({
      entries,
      resolveModels: [candidateModel("small", 12_000)],
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result.ok).toBe(true);
    const chunk = requireRecord(eventsNamed("checkpoint.observer_start")[0]?.data.chunk);
    expect(chunk.truncated).toBe(true);
    expect(chunk.uncoveredEntries).toBe(20);
    expect(chunk.deliveredEntries).toBeGreaterThan(0);
    expect(chunk.deliveredEntries).toBeLessThan(20);
    expect(chunk.toolResultMaxChars).toBe(4000);
    expect(Number(chunk.tokens)).toBeGreaterThan(0);
  });

  it("logs skip telemetry and routine notice for no-new-content runs", async () => {
    const entries = [messageEntry("a")];
    const {
      pi,
      runtime,
      ctx,
      notify,
      runAgent,
      entries: live,
    } = setupObserverAttempt({
      entries,
    });
    expect((await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent })).ok).toBe(
      true,
    );
    debugEvents.length = 0;
    notify.mockClear();

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result).toMatchObject({ ok: false, skipped: true, reason: "no_new_content" });
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("observer skipped (no new content)"),
      "info",
    );
    expect(eventsNamed("checkpoint.skip")[0]?.data).toMatchObject({
      reason: "no_new_content",
      branchEntries: live.length,
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "skipped",
      reason: "no_new_content",
      attempts: 0,
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data.mainContext).toMatchObject({
      entries: live.length,
      checkpoints: 1,
    });
  });

  it("logs stale-generation skips without sending a routine notification", async () => {
    const { pi, runtime, ctx, notify, runAgent } = setupObserverAttempt();
    const aborted = new AbortController();
    aborted.abort();

    const result = await runCheckpointObserverPass(
      pi,
      runtime,
      ctx,
      { generation: 0, sessionIdentity: undefined, signal: aborted.signal },
      { runAgent },
    );

    expect(result).toMatchObject({ ok: false, skipped: true, reason: "stale_generation" });
    expect(notify).not.toHaveBeenCalled();
    expect(eventsNamed("checkpoint.skip")[0]?.data).toMatchObject({
      reason: "stale_generation",
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "skipped",
      reason: "stale_generation",
      attempts: 0,
    });
  });

  it("logs cancelled observer runs and never appends a checkpoint", async () => {
    let release!: (value: any) => void;
    const gate = new Promise<any>((resolve) => {
      release = resolve;
    });
    const runAgent = vi.fn(() => gate);
    const { pi, runtime, ctx, notify } = setupObserverAttempt({
      hasUI: false,
      runAgent,
    });

    const pass = runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());
    runtime.cancelCheckpointObserverForSession("session-1");
    release({
      state,
      delta,
      sourceEntryIds: ["a", "b"],
      complete: true,
    });
    const result = await pass;

    expect(result).toMatchObject({ ok: false, skipped: true, reason: "observer_cancelled" });
    expect(notify).not.toHaveBeenCalled();
    expect(eventsNamed("checkpoint.skip")[0]?.data).toMatchObject({
      reason: "observer_cancelled",
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "skipped",
      reason: "observer_cancelled",
      attempts: 1,
    });
  });

  it("logs and notifies budget-exhausted skips", async () => {
    const { pi, runtime, ctx, notify, runAgent } = setupObserverAttempt({
      resolveModels: [candidateModel("tiny", 1000)],
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result).toMatchObject({ ok: false, reason: "observer_input_budget_exhausted" });
    expect(runAgent).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("observer skipped (input budget exhausted"),
      "info",
    );
    expect(eventsNamed("checkpoint.skip")[0]?.data).toMatchObject({
      reason: "observer_input_budget_exhausted",
      model: "test/tiny",
      window: 1000,
    });
    expect(eventsNamed("checkpoint.skip")[0]?.data.budget).toMatchObject({
      window: 1000,
      usableChunkTokens: 0,
    });
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "failed",
      reason: "observer_input_budget_exhausted",
      model: "test/tiny",
    });
  });

  it("logs and warns on oversized source entries even when notifications are off", async () => {
    const { pi, runtime, ctx, notify, runAgent } = setupObserverAttempt({
      entries: [messageEntry("a", "x".repeat(40_000))],
      showWorkerNotifications: false,
      resolveModels: [candidateModel("small", 12_000)],
    });

    const result = await runCheckpointObserverPass(pi, runtime, ctx, undefined, { runAgent });

    expect(result).toMatchObject({ ok: false, reason: "oversized_source_entry" });
    expect(runAgent).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("oversized"), "warning");
    expect(eventsNamed("checkpoint.skip")[0]?.data).toMatchObject({
      reason: "oversized_source_entry",
      model: "test/small",
    });
    expect(requireRecord(eventsNamed("checkpoint.skip")[0]?.data.chunk).tokens).toBeGreaterThan(
      1000,
    );
    expect(eventsNamed("checkpoint.finish")[0]?.data).toMatchObject({
      outcome: "failed",
      reason: "oversized_source_entry",
      model: "test/small",
    });
  });
});

describe("Runtime.resolveModel telemetry", () => {
  function setupResolution() {
    const runtime = new Runtime();
    runtime.configLoaded = true;
    runtime.config = {
      ...runtime.config,
      observerModel: { provider: "test", id: "primary", cooldownHours: 0 },
      observerFallbackModels: [{ provider: "test", id: "fallback", cooldownHours: 0 }],
      mode: undefined,
      model: undefined,
      sessionFallback: true,
      debugLog: true,
    };
    runtime.consolidationPhase = "observer";
    const models = [
      { provider: "test", id: "primary", contextWindow: 100_000 },
      { provider: "test", id: "fallback", contextWindow: 100_000 },
      { provider: "test", id: "session", contextWindow: 100_000 },
    ];
    const registry = {
      find: vi.fn((provider: string, id: string) =>
        models.find((model) => model.provider === provider && model.id === id),
      ),
      getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "key" })),
      hasConfiguredAuth: vi.fn(() => true),
      isUsingOAuth: vi.fn(() => false),
      getProviderAuth: vi.fn(async () => undefined),
    };
    return { runtime, registry };
  }

  it("logs fallback candidate provenance when the primary model is skipped", async () => {
    const { runtime, registry } = setupResolution();
    runtime.failedInCycle.add("test/primary");

    const resolved = await runtime.resolveModel({
      model: { provider: "test", id: "session", contextWindow: 100_000 },
      modelRegistry: registry,
      hasUI: false,
      stageModel: { provider: "test", id: "primary", cooldownHours: 0 },
      stageFallbacks: [{ provider: "test", id: "fallback", cooldownHours: 0 }],
    });

    expect(resolved.ok && resolved.model.id).toBe("fallback");
    expect(eventsNamed("model.resolved")[0]?.data).toMatchObject({
      stage: "observer",
      model: "test/fallback",
      source: "candidate",
      candidateIndex: 1,
      candidateCount: 2,
      fallback: true,
    });
  });

  it("logs session-model fallback provenance", async () => {
    const { runtime, registry } = setupResolution();
    runtime.config.observerModel = undefined;
    runtime.config.observerFallbackModels = [];
    runtime.config.model = undefined;

    const resolved = await runtime.resolveModel({
      model: { provider: "test", id: "session", contextWindow: 100_000 },
      modelRegistry: registry,
      hasUI: false,
    });

    expect(resolved.ok && resolved.source).toBe("session");
    expect(eventsNamed("model.resolved")[0]?.data).toMatchObject({
      stage: "observer",
      model: "test/session",
      source: "session",
      fallback: true,
      candidateCount: 0,
    });
  });

  it("logs model unavailability when session fallback is disabled", async () => {
    const { runtime, registry } = setupResolution();
    runtime.config.sessionFallback = false;
    runtime.config.observerModel = undefined;
    runtime.config.observerFallbackModels = [];
    runtime.config.model = undefined;

    const resolved = await runtime.resolveModel({
      model: { provider: "test", id: "session", contextWindow: 100_000 },
      modelRegistry: registry,
      hasUI: false,
    });

    expect(resolved.ok).toBe(false);
    expect(eventsNamed("model.unavailable")[0]?.data).toMatchObject({
      stage: "observer",
      reason: "session_fallback_disabled",
    });
  });
});
