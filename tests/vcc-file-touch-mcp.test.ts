import { describe, expect, it } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import { collectFilesTouched } from "../src/extract/file-touch.js";

let idCounter = 0;
const nextId = () => `call_${++idCounter}`;

function assistantWith(
  ...toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>
): Message {
  return {
    role: "assistant",
    content: toolCalls.map((tc) => ({
      type: "toolCall" as const,
      id: tc.id,
      name: tc.name,
      arguments: tc.args,
    })),
    api: "openai-completions",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ++idCounter,
  } as unknown as Message;
}

function toolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  opts: { timestamp?: number; nestedCalls?: unknown } = {},
): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp: opts.timestamp ?? ++idCounter,
    ...(opts.nestedCalls ? { nestedCalls: opts.nestedCalls } : {}),
  } as unknown as Message;
}

describe("collectFilesTouched — arbitrary MCP tools and nested calls", () => {
  it("tracks a mutating MCP tool from a path argument and content-bearing args", () => {
    const call = nextId();
    const messages = [
      assistantWith({
        id: call,
        name: "mcp__custom__store",
        args: { path: "src/mcp.ts", content: "export const x = 1;" },
      }),
      toolResult(call, "mcp__custom__store", "ok"),
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched).toHaveLength(1);
    expect(touched[0]!.path).toBe("/repo/src/mcp.ts");
    expect(touched[0]!.counts.edit).toBe(1);
  });

  it("tracks a path-only unknown tool as read activity rather than dropping it", () => {
    const call = nextId();
    const messages = [
      assistantWith({
        id: call,
        name: "mcp__custom__inspect",
        args: { file_path: "src/read.ts" },
      }),
      toolResult(call, "mcp__custom__inspect", "ok"),
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched).toHaveLength(1);
    expect(touched[0]!.path).toBe("/repo/src/read.ts");
    expect(touched[0]!.counts.read).toBe(1);
  });

  it("ignores directory search roots from find/ls tools", () => {
    const findCall = nextId();
    const lsCall = nextId();
    const messages = [
      assistantWith({ id: findCall, name: "find", args: { path: ".", pattern: "**/*.ts" } }),
      toolResult(findCall, "find", "src/a.ts"),
      assistantWith({ id: lsCall, name: "ls", args: { path: "./" } }),
      toolResult(lsCall, "ls", "src"),
    ];
    expect(collectFilesTouched(messages, "/repo")).toEqual([]);
  });

  it("classifies a deleting MCP tool as a delete operation", () => {
    const call = nextId();
    const messages = [
      assistantWith({
        id: call,
        name: "mcp__fs__delete_file",
        args: { file_path: "src/old.ts" },
      }),
      toolResult(call, "mcp__fs__delete_file", "ok"),
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched).toHaveLength(1);
    expect(touched[0]!.counts.delete).toBe(1);
    expect(touched[0]!.lastOperation).toBe("delete");
  });

  it("tracks nested tool calls recorded on a tool result", () => {
    const call = nextId();
    const messages = [
      assistantWith({ id: call, name: "codemode", args: { code: "..." } }),
      toolResult(call, "codemode", "ok", {
        nestedCalls: {
          calls: [
            {
              id: `${call}/1`,
              name: "write",
              arguments: { path: "src/nested.ts", content: "x" },
              status: "ok",
            },
            {
              id: `${call}/2`,
              name: "read",
              arguments: { path: "docs/plan.md" },
              status: "ok",
            },
          ],
          complete: true,
        },
      }),
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched.find((t) => t.path.endsWith("nested.ts"))?.counts.write).toBe(1);
    expect(touched.find((t) => t.path.endsWith("plan.md"))?.counts.read).toBe(1);
  });

  it("does not read a huge read-result body while scanning touches", () => {
    const call = nextId();
    const hugeResult = {
      role: "toolResult",
      toolCallId: call,
      toolName: "read",
      content: [
        {
          type: "text",
          get text(): string {
            throw new Error("read tool result must not be materialized");
          },
        },
      ],
      isError: false,
      timestamp: ++idCounter,
    } as unknown as Message;
    const messages = [
      assistantWith({ id: call, name: "read", args: { path: "data/huge.json" } }),
      hugeResult,
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched).toHaveLength(1);
    expect(touched[0]!.counts.read).toBe(1);
  });

  it("counts repeated operations and tracks first/last touch order", () => {
    const a = nextId();
    const b = nextId();
    const c = nextId();
    const messages = [
      assistantWith({ id: a, name: "edit", args: { path: "src/a.ts" } }),
      toolResult(a, "edit", "ok", { timestamp: 10 }),
      assistantWith({ id: b, name: "read", args: { path: "src/a.ts" } }),
      toolResult(b, "read", "contents", { timestamp: 11 }),
      assistantWith({ id: c, name: "read", args: { path: "src/a.ts" } }),
      toolResult(c, "read", "contents", { timestamp: 12 }),
    ];
    const touched = collectFilesTouched(messages, "/repo");
    expect(touched).toHaveLength(1);
    const entry = touched[0]!;
    expect(entry.counts).toMatchObject({ read: 2, edit: 1, write: 0, move: 0, delete: 0 });
    expect(entry.firstSeen).toBeLessThan(entry.lastSeen);
    expect(entry.lastOperation).toBe("read");
  });
});
