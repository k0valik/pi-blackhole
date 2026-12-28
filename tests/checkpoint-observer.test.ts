import { describe, expect, it } from "vitest";
import {
  runCheckpointObserverAgent,
  type CheckpointObserverAgentArgs,
} from "../src/om/checkpoint/observer.js";
import { RecordCheckpointSchema } from "../src/om/checkpoint/prompt.js";

function fakeAgentLoop(
  handler: (prompts: any[], context: any, config: any) => Promise<void> | void,
): any {
  return ((prompts: any[], context: any, config: any) => ({
    async *[Symbol.asyncIterator]() {},
    result: async () => {
      await handler(prompts, context, config);
      return {};
    },
  })) as any;
}

function fullCheckpoint(overrides: Record<string, unknown> = {}) {
  return {
    state: {
      objective: "rework compaction",
      currentState: "groundwork implemented",
      completed: ["added checkpoint store"],
      inProgress: ["hooking trigger"],
      blocked: [],
      nextActions: ["run tests"],
      constraints: ["preserve recall parsing"],
    },
    delta: {
      decisions: ["rolling canonical state"],
      rejectedApproaches: ["llm summarizer"],
      importantEvents: ["observer contract written"],
      filesChanged: ["src/om/checkpoint/store.ts"],
      verification: { testsPassed: [], testsFailed: [], testsNotRun: ["pnpm test"] },
      openQuestions: [],
    },
    sourceEntryIds: ["entry-a"],
    complete: true,
    ...overrides,
  };
}

const baseArgs: CheckpointObserverAgentArgs = {
  model: {} as any,
  apiKey: "test",
  priorStateText: "",
  chunk: "[Source entry id: entry-a]\nUser: rework compaction",
  allowedSourceEntryIds: ["entry-a"],
};

describe("runCheckpointObserverAgent", () => {
  it("captures and normalizes a structured checkpoint tool call", async () => {
    const loop = fakeAgentLoop(async (_prompts, context) => {
      await context.tools[0].execute("tool-1", fullCheckpoint());
    });
    const result = await runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop });
    expect(result.state.objective).toBe("rework compaction");
    expect(result.state.constraints).toEqual(["preserve recall parsing"]);
    expect(result.delta.decisions).toEqual(["rolling canonical state"]);
    expect(result.delta.verification.testsNotRun).toEqual(["pnpm test"]);
    expect(result.sourceEntryIds).toEqual(["entry-a"]);
    expect(result.complete).toBe(true);
  });

  it("filters unknown source ids and rejects a batch with none valid", async () => {
    let invalidAck = "";
    let validAck = "";
    const loop = fakeAgentLoop(async (_prompts, context) => {
      const invalid = await context.tools[0].execute(
        "tool-invalid",
        fullCheckpoint({ sourceEntryIds: ["hallucinated"] }),
      );
      invalidAck = String(invalid.content?.[0]?.text ?? "");
      const valid = await context.tools[0].execute(
        "tool-valid",
        fullCheckpoint({ sourceEntryIds: ["hallucinated", "entry-a", "entry-a"] }),
      );
      validAck = String(valid.content?.[0]?.text ?? "");
    });
    const result = await runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop });
    expect(result.sourceEntryIds).toEqual(["entry-a"]);
    expect(invalidAck).toContain("Rejected");
    expect(validAck).toContain("Checkpoint recorded");
  });

  it("throws when the model ends without calling the tool", async () => {
    const loop = fakeAgentLoop(() => {});
    await expect(runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop })).rejects.toThrow(
      /record_checkpoint was not called/,
    );
  });

  it("rejects a record_checkpoint call that omits explicit complete", async () => {
    expect((RecordCheckpointSchema as any).required).toContain("complete");
    let ack = "";
    const loop = fakeAgentLoop(async (_prompts, context) => {
      const result = await context.tools[0].execute("tool-missing", {
        ...fullCheckpoint(),
        complete: undefined,
      });
      ack = String(result.content?.[0]?.text ?? "");
    });
    await expect(runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop })).rejects.toThrow(
      /record_checkpoint was not called/,
    );
    expect(ack).toContain("complete");
  });

  it("preserves complete=false for partial coverage", async () => {
    const loop = fakeAgentLoop(async (_prompts, context) => {
      await context.tools[0].execute("tool-partial", fullCheckpoint({ complete: false }));
    });
    const result = await runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop });
    expect(result.complete).toBe(false);
  });

  it("rejects a call whose sourceEntryIds are all unknown", async () => {
    const loop = fakeAgentLoop(async (_prompts, context) => {
      await context.tools[0].execute("tool-1", fullCheckpoint({ sourceEntryIds: ["nope"] }));
    });
    await expect(runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop })).rejects.toThrow(
      /record_checkpoint was not called/,
    );
  });

  it("frames prior checkpoints as background-only and new chunk as the only slice to process", async () => {
    let userText = "";
    let systemPrompt = "";
    const loop = fakeAgentLoop(async (prompts, context) => {
      userText = prompts[0]?.content?.[0]?.text ?? "";
      const systemEntry = context.messages.find((message: any) => message.role === "system");
      systemPrompt = systemEntry
        ? String(systemEntry.content?.[0]?.text ?? systemEntry.content ?? "")
        : String(context.systemPrompt ?? "");
      await context.tools[0].execute("tool-1", fullCheckpoint());
    });
    await runCheckpointObserverAgent({
      ...baseArgs,
      priorStateText:
        "[Previous Checkpoints — Background Only]\n[Previous Canonical State — Authoritative Baseline]\nPAST_FACT",
      hasPriorCheckpoints: true,
      agentLoop: loop,
    });
    expect(userText).toContain("PREVIOUS CHECKPOINTS — BACKGROUND ONLY");
    expect(userText).toContain("do not copy, repeat, or re-summarize");
    expect(userText).toContain("NEW CONVERSATION CHUNK:");
    expect(userText).toContain("PROCESS ONLY THIS SLICE");
    expect(systemPrompt).toContain("background reference only");
    expect(systemPrompt).toContain("do not copy, restate, or re-summarize");
    expect(systemPrompt).toContain("single snapshot");
    expect(systemPrompt).toContain("Process only this new slice");
  });

  it("discourages process-log completed entries, constraint paraphrases, and dropped open questions", async () => {
    let systemPrompt = "";
    const loop = fakeAgentLoop(async (_prompts, context) => {
      const systemEntry = context.messages.find((message: any) => message.role === "system");
      systemPrompt = systemEntry
        ? String(systemEntry.content?.[0]?.text ?? systemEntry.content ?? "")
        : String(context.systemPrompt ?? "");
      await context.tools[0].execute("tool-1", fullCheckpoint());
    });
    await runCheckpointObserverAgent({ ...baseArgs, agentLoop: loop });
    expect(systemPrompt.toLowerCase()).toContain("tool/reading/search progress");
    expect(systemPrompt.toLowerCase()).toContain("paraphrase");
    expect(systemPrompt.toLowerCase()).toContain("unresolved question");
  });

  it("forwards cacheKey and prompt content to the loop", async () => {
    let userText = "";
    let systemPrompt = "";
    let sessionId: unknown = "unset";
    const loop = fakeAgentLoop(async (prompts, context, config) => {
      userText = prompts[0]?.content?.[0]?.text ?? "";
      const systemEntry = context.messages.find((message: any) => message.role === "system");
      systemPrompt = systemEntry
        ? String(systemEntry.content?.[0]?.text ?? systemEntry.content ?? "")
        : String(context.systemPrompt ?? "");
      sessionId = config.sessionId;
      await context.tools[0].execute("tool-1", fullCheckpoint());
    });
    await runCheckpointObserverAgent({
      ...baseArgs,
      agentLoop: loop,
      cacheKey: "om:observer:sess",
    });
    expect(userText).toContain("NEW CONVERSATION CHUNK:");
    expect(userText).toContain("PROCESS ONLY THIS SLICE");
    expect(userText).toContain("forward-looking handoff");
    expect(userText).toContain("first checkpoint");
    expect(userText).not.toContain("PREVIOUS CHECKPOINTS");
    expect(userText).not.toContain("No previous checkpoint state exists.");
    expect(systemPrompt).toContain("Preserve facts accurately");
    expect(systemPrompt).toContain("single snapshot");
    expect(systemPrompt).toContain("first checkpoint");
    expect(systemPrompt).toContain("forward-looking handoff");
    expect(systemPrompt).toContain("not a changelog");
    expect(sessionId).toBe("om:observer:sess");
  });
});
