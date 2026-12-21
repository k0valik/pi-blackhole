/**
 * Worker usage diagnostics (#200): provider usage is captured from assistant
 * messages in worker streams and aggregated per run. The tracker feeds
 * entry-level metadata only; it must never enter a worker prompt.
 */
import { describe, expect, it } from "vitest";

import {
  assistantMessageUsage,
  captureStreamEventUsage,
  WorkerUsageTracker,
  type UsageCaptureState,
  type WorkerCallUsage,
} from "../src/om/worker-usage.js";

interface FakeAssistantMessage {
  role: "assistant";
  stopReason: string;
  usage: Record<string, number>;
  durationMs: number;
}

function assistantMessage(overrides: Partial<FakeAssistantMessage> = {}): FakeAssistantMessage {
  return {
    role: "assistant",
    stopReason: "stop",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      totalTokens: 20,
    },
    durationMs: 123,
    ...overrides,
  };
}

describe("WorkerUsageTracker", () => {
  it("aggregates calls, failures, token fields, duration and deduped models", () => {
    const tracker = new WorkerUsageTracker();
    tracker.recordModel({ provider: "openai", id: "gpt-5" });
    tracker.recordModel({ provider: "openai", id: "gpt-5" });
    tracker.recordModel({ provider: "anthropic", id: "claude" });
    tracker.recordCall({
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      durationMs: 100,
      failed: false,
    });
    tracker.recordCall({
      input: 20,
      output: 7,
      cacheRead: 1,
      cacheWrite: 0,
      durationMs: 50,
      failed: true,
    });

    expect(tracker.snapshot()).toEqual({
      calls: 2,
      failedCalls: 1,
      durationMs: 150,
      input: 30,
      output: 12,
      cacheRead: 4,
      cacheWrite: 2,
      modelsTried: ["openai/gpt-5", "anthropic/claude"],
    });
  });

  it("reports a zeroed snapshot before any call", () => {
    expect(new WorkerUsageTracker().snapshot()).toEqual({
      calls: 0,
      failedCalls: 0,
      durationMs: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      modelsTried: [],
    });
  });
});

describe("assistantMessageUsage", () => {
  it("extracts usage and duration from an assistant message", () => {
    expect(assistantMessageUsage(assistantMessage())).toEqual({
      input: 10,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      durationMs: 123,
      failed: false,
    });
  });

  it("marks an error stop reason as a failed call", () => {
    expect(assistantMessageUsage(assistantMessage({ stopReason: "error" }))).toMatchObject({
      failed: true,
    });
  });

  it("ignores non-assistant messages", () => {
    expect(assistantMessageUsage({ role: "user", usage: { input: 1 } })).toBeUndefined();
  });

  it("ignores assistant messages without usage", () => {
    expect(assistantMessageUsage({ role: "assistant", stopReason: "stop" })).toBeUndefined();
  });

  it("coerces malformed numeric fields to zero", () => {
    expect(
      assistantMessageUsage(
        assistantMessage({ usage: { input: -1, output: Number.NaN, cacheRead: "3" as never } }),
      ),
    ).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      durationMs: 123,
      failed: false,
    });
  });
});

describe("captureStreamEventUsage", () => {
  it("captures turn_end usage and suppresses the agent_end fallback", () => {
    const state: UsageCaptureState = { sawTurnEndUsage: false };
    const seen: WorkerCallUsage[] = [];
    const message = assistantMessage();

    captureStreamEventUsage({ type: "turn_end", message }, state, (usage) => seen.push(usage));
    captureStreamEventUsage({ type: "agent_end", messages: [message] }, state, (usage) =>
      seen.push(usage),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ input: 10, output: 5, failed: false });
  });

  it("falls back to agent_end messages when no turn_end usage was seen", () => {
    const state: UsageCaptureState = { sawTurnEndUsage: false };
    const seen: WorkerCallUsage[] = [];

    captureStreamEventUsage({ type: "agent_end", messages: [assistantMessage()] }, state, (usage) =>
      seen.push(usage),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ input: 10, output: 5, failed: false });
  });

  it("ignores events when no callback is supplied", () => {
    const state: UsageCaptureState = { sawTurnEndUsage: false };
    captureStreamEventUsage({ type: "turn_end", message: assistantMessage() }, state, undefined);
    expect(state.sawTurnEndUsage).toBe(false);
  });
});
