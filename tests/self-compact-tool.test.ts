import { describe, expect, it, vi } from "vitest";
import { Compile } from "typebox/compile";
import {
  hasSiblingToolCalls,
  registerSelfCompactTool,
  SelfCompactSchema,
  type SelfCompactParams,
} from "../src/om/checkpoint/self-compact.js";
import { makeObserverCheckpoint } from "../src/om/checkpoint/store.js";
import {
  emptyCheckpointDelta,
  emptyCheckpointState,
  OM_CHECKPOINT_RECORDED,
} from "../src/om/checkpoint/types.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, chars = 10): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "x".repeat(chars) }] },
  };
}

interface MockEnv {
  runtime: any;
  ctx: any;
  tool: any;
}

function setup(entries: Entry[], configOverrides: Record<string, unknown> = {}): MockEnv {
  const runtime: any = {
    config: {
      compactionEngine: "blackhole",
      compaction: "auto",
      skipForProviders: [],
      compactAfterTokens: 1000,
      compactAfterPreset: "default",
      debugLog: false,
      ...configOverrides,
    },
    ensureConfig: vi.fn(),
    pendingSelfCompact: undefined,
  };
  let tool: any;
  const pi: any = {
    registerTool: vi.fn((definition: any) => {
      tool = definition;
    }),
  };
  registerSelfCompactTool(pi, runtime);
  const ctx: any = {
    cwd: "/tmp/project",
    model: { provider: "test", id: "model", contextWindow: 100_000 },
    ui: { notify: vi.fn() },
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => entries,
    },
  };
  return { runtime, ctx, tool };
}

function call(tool: any, params: SelfCompactParams, ctx: any) {
  return tool.execute("call-1", params, undefined, undefined, ctx);
}

describe("self_compact tool", () => {
  it("registers an always-available tool with a summary parameter", () => {
    const { tool } = setup([messageEntry("a")]);
    expect(tool.name).toBe("self_compact");
    expect(tool.parameters).toBe(SelfCompactSchema);
    expect(tool.description).toContain("harness validates eligibility");
  });

  it("keeps promptGuidelines to one concise self_compact-named rule", () => {
    const { tool } = setup([messageEntry("a")]);
    expect(tool.promptGuidelines).toHaveLength(1);
    const guideline = tool.promptGuidelines[0];
    expect(guideline).toMatch(/^Use self_compact\b/);
    expect(guideline.length).toBeLessThan(220);
  });

  it("scopes the prompt guidance to a real preparation notice and continuation", () => {
    const { tool } = setup([messageEntry("a")]);
    const guideline = tool.promptGuidelines[0];
    expect(guideline).toContain("compaction preparation notice");
    expect(guideline).toContain("alone");
    expect(guideline).toContain("continue the task");
    expect(guideline).not.toContain("STOP new work");
  });

  it("keeps the description concise and focused on the tool handoff contract", () => {
    const { tool } = setup([messageEntry("a")]);
    expect(tool.description).toContain("forward-looking handoff");
    expect(tool.description.toLowerCase()).toContain("not part of normal task work");
    expect(tool.description).toContain("harness validates eligibility");
    expect(tool.description).toContain("last checkpoint");
    expect(tool.description.length).toBeLessThan(360);
    expect(tool.promptSnippet).toContain("compact");
  });

  it("does not ask the model to guess threshold timing", () => {
    const { tool } = setup([messageEntry("a")]);
    expect(tool.promptGuidelines.join(" ").toLowerCase()).not.toContain("halfway");
    expect(tool.description.toLowerCase()).not.toContain("halfway");
  });

  it("keeps field-specific handoff rules in schema descriptions instead of global guidelines", () => {
    const { tool } = setup([messageEntry("a")]);
    const schema = tool.parameters;
    expect(schema.properties.summary.description).toContain("Do not recap");
    expect(schema.properties.state.properties.completed.description.toLowerCase()).toContain(
      "reading/search progress",
    );
    expect(schema.properties.state.properties.constraints.description).toContain(
      "exact existing wording",
    );
    expect(schema.properties.delta.properties.failuresAndFixes.description).toContain(
      "non-obvious",
    );
    expect(schema.properties.delta.properties.openQuestions.description).toContain(
      "blocked or nextActions",
    );
    expect(tool.promptGuidelines.join(" ")).not.toContain("state.supersededConstraints");
  });

  it("accepts misplaced delta fields under state and preserves them", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(
      tool,
      {
        summary: "handoff",
        state: {
          decisions: ["misplaced decision"],
          rejectedApproaches: ["misplaced rejection"],
          importantEvents: ["misplaced event"],
          openQuestions: ["misplaced question"],
        },
      } as SelfCompactParams,
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact.delta).toMatchObject({
      decisions: ["misplaced decision"],
      rejectedApproaches: ["misplaced rejection"],
      importantEvents: ["misplaced event"],
      openQuestions: ["misplaced question"],
    });
  });

  it("accepts state fields misplaced under delta and preserves them", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(
      tool,
      {
        summary: "handoff",
        delta: {
          objective: "misplaced objective",
          nextActions: ["misplaced action"],
        },
      } as SelfCompactParams,
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact.state).toMatchObject({
      objective: "misplaced objective",
      nextActions: ["misplaced action"],
    });
  });

  it("accepts a missing summary by deriving it from structured state", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(
      tool,
      {
        state: {
          objective: "fallback objective",
          currentState: "derived handoff state",
          nextActions: ["continue"],
        },
      } as SelfCompactParams,
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact.summary).toBe("derived handoff state");
  });

  it("accepts the combined missing-summary and misplaced-delta shape", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(
      tool,
      {
        reason: "context near threshold",
        state: {
          objective: "combined fallback objective",
          decisions: ["combined misplaced decision"],
        },
      } as SelfCompactParams,
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact.summary).toBe("combined fallback objective");
    expect(runtime.pendingSelfCompact.delta.decisions).toEqual(["combined misplaced decision"]);
  });

  it("accepts an empty summary by deriving it from state", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(
      tool,
      {
        summary: "   ",
        state: { objective: "fallback objective" },
      },
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact.summary).toBe("fallback objective");
  });

  it("accepts delta fields in the declared delta object via schema validation", () => {
    const { tool } = setup([messageEntry("a")]);
    const validate = Compile(tool.parameters);
    const parsed = validate.Parse({
      summary: "handoff",
      delta: { decisions: ["right bucket"] },
    });
    expect(parsed.delta.decisions).toEqual(["right bucket"]);
  });

  it("keeps schema lenient for missing summary and misplaced fields", () => {
    const { tool } = setup([messageEntry("a")]);
    const validate = Compile(tool.parameters);
    expect(
      validate.Check({
        state: { decisions: ["misplaced"] },
      }),
    ).toBe(true);
  });

  it("rejects below the 50% eligibility gate without changing pending state", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("small", 10)]);
    const result = await call(tool, { summary: "done" }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "threshold_not_reached" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("accepts at/above 50% and stores an idempotent pending intent", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const first = await call(tool, { summary: "finished parser fix", reason: "context" }, ctx);
    expect(first.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact).toMatchObject({
      sessionId: "session-1",
      summary: "finished parser fix",
      reason: "context",
      branchEntryIds: ["big"],
    });
    const pendingId = runtime.pendingSelfCompact.id;
    const second = await call(tool, { summary: "different summary" }, ctx);
    expect(second.details).toMatchObject({ accepted: true, idempotent: true, id: pendingId });
    expect(runtime.pendingSelfCompact.summary).toBe("finished parser fix");
  });

  it("normalizes structured state and delta patches", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    await call(
      tool,
      {
        summary: "progress",
        state: {
          objective: "  goal distance  ",
          completed: ["a", " a ", ""],
        },
        delta: {
          decisions: ["d1", "d1"],
          verification: { testsPassed: ["passed"], testsNotRun: ["lint"] },
        },
      },
      ctx,
    );
    expect(runtime.pendingSelfCompact.state.objective).toBe("goal distance");
    expect(runtime.pendingSelfCompact.state.completed).toEqual(["a"]);
    expect(runtime.pendingSelfCompact.delta.decisions).toEqual(["d1"]);
    expect(runtime.pendingSelfCompact.delta.verification).toEqual({
      testsPassed: ["passed"],
      testsNotRun: ["lint"],
    });
  });

  it("rejects below threshold even when compaction mode is manual", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("small", 10)], {
      compaction: "manual",
    });
    const result = await call(tool, { summary: "manual summary" }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "threshold_not_reached" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects in pi-default engine mode", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)], {
      compactionEngine: "pi-default",
    });
    const result = await call(tool, { summary: "x" }, ctx);
    expect(result.details).toMatchObject({
      accepted: false,
      reason: "compactionEngine_pi_default",
    });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects an empty summary", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await call(tool, { summary: "   " }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "empty_summary" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects when observational memory is disabled for the session", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    runtime.isMemoryEnabled = () => false;
    const result = await call(tool, { summary: "handoff" }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "memory_disabled" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects when blackhole auto-compaction is off or manual", async () => {
    for (const compaction of ["off", "manual"]) {
      const { tool, ctx, runtime } = setup([messageEntry("big", 4000)], { compaction });
      const result = await call(tool, { summary: "handoff" }, ctx);
      expect(result.details).toMatchObject({ accepted: false, reason: "compaction_mode" });
      expect(runtime.pendingSelfCompact).toBeUndefined();
    }
  });
  it("rejects calls made while the active run is being aborted", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    const result = await tool.execute(
      "call-1",
      { summary: "handoff" },
      { aborted: true },
      undefined,
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: false, reason: "run_aborted" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects sibling tool calls in the same assistant batch", async () => {
    const assistantWithTwoCalls: Entry = {
      type: "message",
      id: "assistant",
      timestamp: "2026-12-19T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc1", name: "self_compact", arguments: {} },
          { type: "toolCall", id: "tc2", name: "read", arguments: {} },
        ],
      },
    };
    const { tool, ctx, runtime } = setup([assistantWithTwoCalls]);
    expect(hasSiblingToolCalls([assistantWithTwoCalls])).toBe(true);
    const result = await call(tool, { summary: "handoff" }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "pending_tool_calls" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("rejects when inline compaction is unavailable on the host", async () => {
    const { tool, ctx, runtime } = setup([messageEntry("big", 4000)]);
    runtime.inlineCompactionAdapterStatus = { supported: false, reason: "host too old" };
    const result = await call(tool, { summary: "handoff" }, ctx);
    expect(result.details).toMatchObject({
      accepted: false,
      reason: "inline_compaction_unavailable",
    });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });

  it("accepts a handoff when a background observer already covered the latest source", async () => {
    const a = messageEntry("a", 4000);
    const record = makeObserverCheckpoint({
      entries: [a],
      coverage: { coversFromId: "a", coversUpToId: "a", sourceEntryIds: ["a"] },
      state: emptyCheckpointState(),
      delta: emptyCheckpointDelta(),
    });
    const entries: Entry[] = [
      a,
      { type: "custom", id: "cp-1", customType: OM_CHECKPOINT_RECORDED, data: record },
    ];
    const { tool, ctx, runtime } = setup(entries);
    const result = await call(
      tool,
      { summary: "final handoff", state: { nextActions: ["ship it"] } },
      ctx,
    );
    expect(result.details).toMatchObject({ accepted: true });
    expect(runtime.pendingSelfCompact).toMatchObject({
      summary: "final handoff",
      state: { nextActions: ["ship it"] },
      branchEntryIds: ["a", "cp-1"],
    });
    const duplicate = await call(tool, { summary: "other" }, ctx);
    expect(duplicate.details).toMatchObject({
      accepted: true,
      idempotent: true,
      id: runtime.pendingSelfCompact.id,
    });
  });

  it("still rejects no-new-content work when no checkpoint exists yet", async () => {
    const entries: Entry[] = [
      {
        type: "compaction",
        id: "comp-1",
        timestamp: "2026-12-19T10:00:00.000Z",
        summary: "already compacted",
        firstKeptEntryId: "a",
      },
    ];
    const { tool, ctx, runtime } = setup(entries);
    const result = await call(tool, { summary: "handoff" }, ctx);
    expect(result.details).toMatchObject({ accepted: false, reason: "no_new_content" });
    expect(runtime.pendingSelfCompact).toBeUndefined();
  });
});
