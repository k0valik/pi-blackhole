import { beforeEach, describe, expect, it, vi } from "vitest";
import { Runtime } from "../src/om/runtime.js";
import {
  assertPrefixPreserved,
  buildForkPayload,
  lowerOutputCap,
} from "../src/om/prefix-compaction/fork.js";
import {
  captureCoversSelectedIds,
  clearPrefixCapture,
  registerPrefixCapture,
  type CapturedRequest,
} from "../src/om/prefix-compaction/capture.js";
import { runPrefixReplay } from "../src/om/prefix-compaction/replay.js";
import {
  registerBeforeCompactHook,
  PI_VCC_COMPACT_INSTRUCTION,
} from "../src/hooks/before-compact.js";
import type { Entry } from "../src/om/ledger/types.js";

function makeCapture(payload: Record<string, unknown>, leafId: string): CapturedRequest {
  return {
    payload,
    provider: "p",
    id: "m",
    api: "openai-completions",
    sessionId: "s1",
    leafId,
    capturedAt: Date.now(),
  };
}

function makeRuntime(overrides: Record<string, unknown> = {}) {
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config.compaction = "auto";
  runtime.config.compactionEngine = "blackhole";
  runtime.config.memory = true;
  runtime.config.compactionSummaryMode = "default";
  runtime.config.tailBehavior = "minimal";
  runtime.config.prefixCompaction = true;
  runtime.config.skipForProviders = [];
  Object.assign(runtime.config, overrides);
  return runtime;
}

function msg(id: string, role: "user" | "assistant", content: string): Entry {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role, content },
  } as Entry;
}

describe("prefix fork builders", () => {
  it("appends one user instruction without mutating the openai-completions prefix", () => {
    const original = {
      model: "m",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    };
    const fork = buildForkPayload("openai-completions", original, "ASK")!;
    expect(fork.messages).toHaveLength(3);
    expect((fork.messages as any[])[2]).toEqual({ role: "user", content: "ASK" });
    expect((fork.messages as any[])[0]).toBe((original.messages as any[])[0]);
    expect(assertPrefixPreserved("openai-completions", original, fork)).toBe(true);
  });

  it("appends to openai-responses input", () => {
    const original = { input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] };
    const fork = buildForkPayload("openai-responses", original, "ASK")!;
    expect((fork.input as any[])[1]).toEqual({
      role: "user",
      content: [{ type: "input_text", text: "ASK" }],
    });
    expect(assertPrefixPreserved("openai-responses", original, fork)).toBe(true);
  });

  it("merges the ask into a trailing anthropic user turn and preserves cache markers", () => {
    const original = {
      system: "sys",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
        },
      ],
    };
    const fork = buildForkPayload("anthropic-messages", original, "ASK")!;
    const content = (fork.messages as any[])[0].content as any[];
    expect(content).toHaveLength(2);
    expect(content[0]).toBe((original.messages as any[])[0].content[0]);
    expect(content[1]).toEqual({ type: "text", text: "ASK" });
    expect(assertPrefixPreserved("anthropic-messages", original, fork)).toBe(true);
  });

  it("rejects unsupported APIs and mutated prefixes", () => {
    expect(buildForkPayload("google-generative-ai", { messages: [] }, "ASK")).toBeUndefined();
    const original = { model: "m", messages: [{ role: "user", content: "hi" }] };
    const mutated = { ...original, model: "other" };
    expect(assertPrefixPreserved("openai-completions", original, mutated)).toBe(false);
  });

  it("lowers only the output cap field", () => {
    const lowered = lowerOutputCap({ max_tokens: 9000, messages: [] }, 4000)!;
    expect(lowered.max_tokens).toBe(5000);
    expect(lowerOutputCap({ max_tokens: 4000 }, 4000)).toBeUndefined();
  });
});

describe("prefix capture lifecycle", () => {
  function setup() {
    const handlers = new Map<string, any>();
    const pi: any = {
      on: (event: string, handler: any) => {
        handlers.set(event, handler);
        return () => {};
      },
      appendEntry: vi.fn(),
    };
    const runtime = makeRuntime();
    registerPrefixCapture(pi, runtime);
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions" },
      sessionManager: { getSessionId: () => "s1", getLeafId: () => "e1" },
    };
    return { handlers, runtime, ctx };
  }

  it("commits only a successful answered assistant request", () => {
    const { handlers, runtime, ctx } = setup();
    handlers.get("before_provider_request")(
      { type: "before_provider_request", payload: { model: "m", messages: [] } },
      ctx,
    );
    expect(runtime.prefixPendingCapture).toBeDefined();
    expect(runtime.prefixCapture).toBeUndefined();
    handlers.get("message_end")(
      { message: { role: "assistant", provider: "p", model: "m", stopReason: "error" } },
      ctx,
    );
    expect(runtime.prefixPendingCapture).toBeUndefined();
    expect(runtime.prefixCapture).toBeUndefined();

    handlers.get("before_provider_request")(
      { type: "before_provider_request", payload: { model: "m", messages: [{ role: "user" }] } },
      ctx,
    );
    handlers.get("message_end")(
      { message: { role: "assistant", provider: "p", model: "m", stopReason: "stop" } },
      ctx,
    );
    expect((runtime.prefixCapture as CapturedRequest).leafId).toBe("e1");
  });

  it("clears capture on session_compact and model/session boundaries", () => {
    const { handlers, runtime, ctx } = setup();
    handlers.get("before_provider_request")(
      { type: "before_provider_request", payload: { model: "m", messages: [] } },
      ctx,
    );
    handlers.get("message_end")(
      { message: { role: "assistant", provider: "p", model: "m", stopReason: "stop" } },
      ctx,
    );
    expect(runtime.prefixCapture).toBeDefined();
    handlers.get("session_compact")({ type: "session_compact" }, ctx);
    expect(runtime.prefixCapture).toBeUndefined();
    clearPrefixCapture(runtime);
  });

  it("checks whether the capture leaf covers all selected entries", () => {
    const entries = [msg("a", "user", "1"), msg("b", "assistant", "2"), msg("c", "user", "3")];
    expect(captureCoversSelectedIds(entries, { leafId: "b" }, ["a", "b"])).toBe(true);
    expect(captureCoversSelectedIds(entries, { leafId: "b" }, ["a", "c"])).toBe(false);
    expect(captureCoversSelectedIds(entries, { leafId: "missing" }, ["a"])).toBe(false);
    expect(captureCoversSelectedIds(entries, { leafId: null }, [])).toBe(false);
  });
});

describe("prefix replay", () => {
  beforeEach(() => {
    clearPrefixCapture(new Runtime());
  });

  it("replays the exact captured payload on the active model and parses the summary", async () => {
    const runtime = makeRuntime();
    const payload = {
      model: "m",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    };
    runtime.prefixCapture = makeCapture(payload, "e1");
    let seenPayload: any;
    const complete = vi.fn(async (_model: any, _ctx: any, opts: any) => {
      seenPayload = opts.onPayload();
      return {
        role: "assistant",
        provider: "p",
        model: "m",
        stopReason: "stop",
        content: [{ type: "text", text: "[Agent Summary]\nObjective: finish" }],
        usage: { input: 10, output: 5 },
      };
    });
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { complete },
      sessionManager: { getSessionId: () => "s1" },
    };
    const result = await runPrefixReplay({
      runtime,
      ctx,
      branchEntries: [],
      tokensBefore: 100,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: true, mode: "exact", provider: "p", id: "m" });
    expect(result.text).toContain("Objective: finish");
    expect(seenPayload.messages).toHaveLength(3);
    expect(seenPayload.messages[0]).toBe(payload.messages[0]);
    expect(seenPayload.messages[2].content).toContain("[Agent Summary]");
    expect(runtime.prefixReplayInFlight).toBe(false);
  });

  it("fails closed when capture is missing, stale, or the API is unsupported", async () => {
    const runtime = makeRuntime();
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { complete: vi.fn() },
      sessionManager: { getSessionId: () => "s1" },
    };
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe("no_capture");

    runtime.prefixCapture = {
      ...makeCapture({ messages: [{ role: "user", content: "hi" }] }, "e1"),
      api: undefined,
    };
    ctx.model.api = "openai-completions";
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe("missing_api");

    runtime.prefixCapture = {
      ...makeCapture({ messages: [{ role: "user", content: "hi" }] }, "e1"),
      api: "google-generative-ai",
    };
    ctx.model.api = "google-generative-ai";
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe(
      "unsupported_api",
    );

    runtime.prefixCapture = makeCapture({ messages: [{ role: "user", content: "hi" }] }, "e1");
    runtime.prefixCapture = {
      ...(runtime.prefixCapture as CapturedRequest),
      id: "other",
    };
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe(
      "capture_model_mismatch",
    );
  });

  it("rejects tool-call and empty replay replies", async () => {
    const runtime = makeRuntime();
    runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "e1",
    );
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: {
        complete: vi.fn(async (_model: any, _ctx: any, opts: any) => {
          opts.onPayload();
          return {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "toolCall", id: "1", name: "read", arguments: {} }],
          };
        }),
      },
      sessionManager: { getSessionId: () => "s1" },
    };
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe(
      "tool_call_reply",
    );
  });

  it("uses canonical serialized replay on a configured secondary model", async () => {
    const runtime = makeRuntime({
      prefixCompactionModel: { provider: "cheap", id: "s", thinking: "low" },
    });
    const target = { provider: "cheap", id: "s", api: "openai-responses", contextWindow: 50_000 };
    let seenContext: any;
    const complete = vi.fn(async (_model: any, context: any) => {
      seenContext = context;
      return {
        role: "assistant",
        provider: "cheap",
        model: "s",
        stopReason: "stop",
        content: [{ type: "text", text: "canonical summary" }],
      };
    });
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { find: vi.fn(() => target), complete },
      sessionManager: { getSessionId: () => "s1" },
    };
    const result = await runPrefixReplay({
      runtime,
      ctx,
      branchEntries: [msg("a", "user", "hello"), msg("b", "assistant", "world")],
      previousSummary: "prior checkpoint",
    });
    expect(result).toMatchObject({ ok: true, mode: "canonical", provider: "cheap", id: "s" });
    expect(result.text).toBe("canonical summary");
    expect(seenContext.messages[0].content).toContain("prior checkpoint");
    expect(seenContext.messages[0].content).toContain("hello");
    expect(seenContext.messages[0].content).toContain("[Agent Summary]");
  });

  it("prefers the configured target contextWindow override over registry metadata", async () => {
    const runtime = makeRuntime({
      prefixCompactionModel: { provider: "cheap", id: "s", contextWindow: 50_000 },
    });
    const target = { provider: "cheap", id: "s", api: "openai-responses", contextWindow: 10 };
    const complete = vi.fn(async () => ({
      role: "assistant",
      provider: "cheap",
      model: "s",
      stopReason: "stop",
      content: [{ type: "text", text: "canonical summary" }],
    }));
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { find: vi.fn(() => target), complete },
      sessionManager: { getSessionId: () => "s1" },
    };
    const result = await runPrefixReplay({ runtime, ctx, branchEntries: [] });
    expect(result).toMatchObject({ ok: true, mode: "canonical" });
  });

  it("fails closed for missing target model or too-small target window", async () => {
    const runtime = makeRuntime({
      prefixCompactionModel: { provider: "cheap", id: "s" },
    });
    const missingCtx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { find: vi.fn(() => undefined), complete: vi.fn() },
      sessionManager: { getSessionId: () => "s1" },
    };
    expect((await runPrefixReplay({ runtime, ctx: missingCtx, branchEntries: [] })).reason).toBe(
      "target_model_not_found",
    );

    const smallCtx: any = {
      ...missingCtx,
      modelRegistry: {
        find: vi.fn(() => ({
          provider: "cheap",
          id: "s",
          api: "openai-completions",
          contextWindow: 10,
        })),
        complete: vi.fn(),
      },
    };
    expect((await runPrefixReplay({ runtime, ctx: smallCtx, branchEntries: [] })).reason).toBe(
      "target_context_window",
    );
  });
});

describe("before-compact prefix integration", () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const runtime = makeRuntime(overrides);
    const handlers = new Map<string, any>();
    const pi: any = {
      on: (event: string, handler: any) => {
        handlers.set(event, handler);
        return () => {};
      },
    };
    registerBeforeCompactHook(pi, runtime);
    const ui = { notify: vi.fn() };
    const complete = vi.fn(async (_model: any, _ctx: any, opts: any) => {
      opts.onPayload?.();
      return {
        role: "assistant",
        provider: "p",
        model: "m",
        stopReason: "stop",
        content: [{ type: "text", text: "[Agent Summary]\nAGENT_SUMMARY_TOKEN" }],
        usage: { input: 10, output: 4 },
      };
    });
    const branch = [
      msg("m1", "user", "work on parser"),
      msg("m2", "assistant", "implemented parser"),
      msg("m3", "user", "continue with tests"),
      msg("m4", "assistant", "wrote tests"),
    ];
    const ctx: any = {
      cwd: "/tmp/prefix-integration",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: { complete },
      sessionManager: { getEntries: () => branch },
      getSystemPrompt: () => "sys",
      ui,
    };
    const event = {
      type: "session_before_compact",
      reason: "threshold",
      customInstructions: PI_VCC_COMPACT_INSTRUCTION,
      branchEntries: branch,
      preparation: {
        tokensBefore: 150,
        fileOps: { read: [], written: [], edited: [] },
        settings: { reserveTokens: 2000 },
      },
      signal: new AbortController().signal,
    };
    return { runtime, handlers, ctx, event, complete };
  }

  it("merges the replay agent summary with the deterministic compaction summary", async () => {
    const h = setup({ compactionSummaryMode: "append" });
    h.runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "m3",
    );
    const result = await h.handlers.get("session_before_compact")(h.event, h.ctx);
    expect(h.complete).toHaveBeenCalledOnce();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.summary).toContain("[Agent Summary]");
    expect(result.compaction.summary).toContain("AGENT_SUMMARY_TOKEN");
    expect(result.compaction.details.prefixCompaction).toMatchObject({ mode: "exact" });
  });

  it("skips replay when self_compact already supplied the handoff", async () => {
    const h = setup({ compactionSummaryMode: "append" });
    h.runtime.agentSuppliedHandoffForNextCompact = true;
    h.runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "m3",
    );
    const result = await h.handlers.get("session_before_compact")(h.event, h.ctx);
    expect(h.complete).not.toHaveBeenCalled();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.summary).not.toContain("AGENT_SUMMARY_TOKEN");
  });

  it("discards a stale exact capture before paying for the replay call", async () => {
    const h = setup({ compactionSummaryMode: "append" });
    h.runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "m1",
    );
    const result = await h.handlers.get("session_before_compact")(h.event, h.ctx);
    expect(h.complete).not.toHaveBeenCalled();
    expect(result.compaction.summary).not.toContain("AGENT_SUMMARY_TOKEN");
    expect(result.compaction.details.prefixCompaction).toBeUndefined();
  });

  it("rejects a truncated replay reply instead of merging a partial handoff", async () => {
    const runtime = makeRuntime();
    runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "e1",
    );
    const ctx: any = {
      cwd: "/tmp/p",
      model: { provider: "p", id: "m", api: "openai-completions", contextWindow: 100_000 },
      modelRegistry: {
        complete: vi.fn(async (_model: any, _ctx: any, opts: any) => {
          opts.onPayload();
          return {
            role: "assistant",
            stopReason: "length",
            content: [{ type: "text", text: "[Agent Summary]\npartial" }],
          };
        }),
      },
      sessionManager: { getSessionId: () => "s1" },
    };
    expect((await runPrefixReplay({ runtime, ctx, branchEntries: [] })).reason).toBe(
      "truncated_reply",
    );
  });

  it("skips replay on idle oracle compaction", async () => {
    const h = setup({ compactionSummaryMode: "append" });
    h.runtime.idleCompactionActive = true;
    h.runtime.prefixCapture = makeCapture(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      "m3",
    );
    await h.handlers.get("session_before_compact")(h.event, h.ctx);
    expect(h.complete).not.toHaveBeenCalled();
  });
});
