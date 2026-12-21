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
const observerRunIds = vi.hoisted(() => [] as Array<string | undefined>);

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

vi.mock("../src/om/checkpoint/observer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/om/checkpoint/observer.js")>();
  const debug = await import("../src/om/debug-log.js");
  return {
    ...actual,
    runCheckpointObserverPass: vi.fn(async () => {
      const getRunId = (debug as { currentDebugLogRunId?: () => string | undefined })
        .currentDebugLogRunId;
      observerRunIds.push(getRunId?.());
      return { ok: true };
    }),
  };
});

import { Runtime } from "../src/om/runtime.js";
import { registerCheckpointTrigger } from "../src/om/checkpoint/trigger.js";

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("expected object");
  return value as Record<string, unknown>;
}

function messageEntry(id: string, chars: number): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

beforeEach(() => {
  debugEvents.length = 0;
  observerRunIds.length = 0;
});

describe("checkpoint trigger telemetry", () => {
  it("logs launch context, trigger origin, and shares the run id with the observer pass", async () => {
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
      debugLog: true,
    };
    registerCheckpointTrigger(pi, runtime);
    const ctx: any = {
      cwd: "/tmp/project",
      hasUI: true,
      ui: { notify: vi.fn() },
      model: { provider: "test", id: "session", contextWindow: 100_000 },
      modelRegistry: {},
      sessionManager: {
        getBranch: () => [messageEntry("a", 2000)],
        getSessionId: () => "session-1",
        isPersisted: () => true,
      },
      isIdle: () => true,
      compact: vi.fn(),
    };

    for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
    await runtime.consolidationPromise;

    const launch = debugEvents.find((entry) => entry.event === "checkpoint.launch");
    expect(launch?.data).toMatchObject({
      trigger: "turn_end",
      sessionId: "session-1",
      cycle: 0,
      inCycleCheckpoints: 0,
      fraction: 0.35,
      reason: "fraction",
      uncoveredEntries: 1,
      sessionModel: "test/session",
      hasUI: true,
    });
    expect(launch?.data.mainContext).toMatchObject({
      window: 100_000,
      entries: 1,
      checkpoints: 0,
      source: "estimator",
    });
    const mainContext = requireRecord(launch?.data.mainContext);
    expect(mainContext.tokens).toBeGreaterThanOrEqual(350);
    expect(mainContext.fractionOfThreshold).toBeGreaterThanOrEqual(0.35);
    expect(typeof launch?.runId).toBe("string");
    expect(observerRunIds).toEqual([launch?.runId]);
  });
});
