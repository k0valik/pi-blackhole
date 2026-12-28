import { describe, expect, it } from "vitest";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { normalize } from "../src/core/normalize.js";
import { estimateStringTokens } from "../src/om/tokens.js";
import {
  collectToolCallPaths,
  renderRecallSourceEntries,
  renderRecallSourceEntry,
  serializeBranchEntries,
  serializeConversation,
  serializeSourceAddressedBranchEntries,
} from "../src/om/serialize.js";

const SECRET_IMAGE_BYTES = "BASE64_IMAGE_SECRET_BYTES_SHOULD_NOT_LEAK";

type PathImageContent = ImageContent & {
  path?: string;
  file_path?: string;
  filename?: string;
  uri?: string;
};

type MessageImageContent = TextContent | PathImageContent;

function image(
  data: string,
  mimeType: string,
  extras: { path?: string; file_path?: string; filename?: string; uri?: string } = {},
): PathImageContent {
  return { type: "image", data, mimeType, ...extras };
}

function userMessage(content: string | MessageImageContent[], timestamp = 1): UserMessage {
  return { role: "user", content, timestamp };
}

function assistantMessage(content: AssistantMessage["content"], timestamp = 2): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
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
    timestamp,
  };
}

function toolResultMessage(
  toolName: string,
  toolCallId: string,
  content: MessageImageContent[],
  timestamp = 3,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolName,
    toolCallId,
    content,
    isError: false,
    timestamp,
  };
}

function readCall(id: string, path: string): ToolCall {
  return { type: "toolCall", id, name: "read", arguments: { path } };
}

function messageEntry(id: string, message: Message) {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message,
  };
}

describe("image references in worker serialization", () => {
  it("replaces user image bytes with an explicit path and mime type", () => {
    const text = serializeConversation([
      userMessage([
        { type: "text", text: "inspect this" },
        image(SECRET_IMAGE_BYTES, "image/png", { path: "assets/shot.png" }),
      ]),
    ]);

    expect(text).toContain("inspect this");
    expect(text).toContain("[image: assets/shot.png (image/png)]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("falls back to the mime type when an image has no path", () => {
    const text = serializeConversation([userMessage([image(SECRET_IMAGE_BYTES, "image/png")])]);

    expect(text).toContain("[image: image/png]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("falls back to a bare marker when path and mime type are absent", () => {
    const text = serializeConversation([userMessage([image(SECRET_IMAGE_BYTES, "")])]);

    expect(text).toContain("[image]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("keeps a path without a mime type", () => {
    const text = serializeConversation([
      userMessage([image(SECRET_IMAGE_BYTES, "", { path: "assets/no-mime" })]),
    ]);

    expect(text).toContain("[image: assets/no-mime]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("uses an explicit image URI but ignores data URIs", () => {
    const text = serializeConversation([
      userMessage([
        image(SECRET_IMAGE_BYTES, "image/png", { uri: "file:///tmp/chart.png" }),
        image(SECRET_IMAGE_BYTES, "image/jpeg", {
          uri: `data:image/jpeg;base64,${SECRET_IMAGE_BYTES}`,
        }),
      ]),
    ]);

    expect(text).toContain("[image: file:///tmp/chart.png (image/png)]");
    expect(text).toContain("[image: image/jpeg]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("preserves explicit path metadata with file_path and filename keys", () => {
    const withFilePath = serializeConversation([
      userMessage([image(SECRET_IMAGE_BYTES, "image/jpeg", { file_path: "a.jpg" })]),
    ]);
    const withFilename = serializeConversation([
      userMessage([image(SECRET_IMAGE_BYTES, "image/gif", { filename: "b.gif" })]),
    ]);

    expect(withFilePath).toContain("[image: a.jpg (image/jpeg)]");
    expect(withFilename).toContain("[image: b.gif (image/gif)]");
    expect(withFilePath).not.toContain(SECRET_IMAGE_BYTES);
    expect(withFilename).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("associates read tool-result images with the preceding read call path", () => {
    const text = serializeConversation([
      assistantMessage([readCall("call-read-1", "assets/diagram.png")]),
      toolResultMessage("read", "call-read-1", [
        { type: "text", text: "Read image file [image/png]" },
        image(SECRET_IMAGE_BYTES, "image/png"),
      ]),
    ]);

    expect(text).toContain("Read image file [image/png]");
    expect(text).toContain("[image: assets/diagram.png (image/png)]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("resolves read tool-result paths supplied from an earlier chunk", () => {
    const readEntry = messageEntry(
      "a1",
      assistantMessage([readCall("call-read-2", "docs/walkthrough.gif")]),
    );
    const resultEntry = messageEntry(
      "t1",
      toolResultMessage("read", "call-read-2", [
        { type: "text", text: "Read image file [image/gif]" },
        image(SECRET_IMAGE_BYTES, "image/gif"),
      ]),
    );
    const paths = collectToolCallPaths([readEntry, resultEntry]);

    expect(paths.get("call-read-2")).toBe("docs/walkthrough.gif");
    const serialized = serializeSourceAddressedBranchEntries([resultEntry], {
      toolCallPaths: paths,
    });
    expect(serialized.text).toContain("[image: docs/walkthrough.gif (image/gif)]");
    expect(serialized.text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("collects read paths from file_path tool arguments", () => {
    const readEntry = messageEntry(
      "a1",
      assistantMessage([
        {
          type: "toolCall",
          id: "call-read-3",
          name: "read",
          arguments: { file_path: "/abs/chart.webp" },
        },
      ]),
    );
    const resultEntry = messageEntry(
      "t1",
      toolResultMessage("read", "call-read-3", [image(SECRET_IMAGE_BYTES, "image/webp")]),
    );

    const paths = collectToolCallPaths([readEntry, resultEntry]);
    expect(paths.get("call-read-3")).toBe("/abs/chart.webp");
    const serialized = serializeSourceAddressedBranchEntries([resultEntry], {
      toolCallPaths: paths,
    });
    expect(serialized.text).toContain("[image: /abs/chart.webp (image/webp)]");
    expect(serialized.text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("does not inherit a tool-call path for non-read image results", () => {
    const entries = [
      messageEntry(
        "a1",
        assistantMessage([
          {
            type: "toolCall",
            id: "call-generate-1",
            name: "generate_image",
            arguments: { path: "src/input.ts" },
          },
        ]),
      ),
      messageEntry(
        "t1",
        toolResultMessage("generate_image", "call-generate-1", [
          image(SECRET_IMAGE_BYTES, "image/png"),
          image(SECRET_IMAGE_BYTES, "image/jpeg", { path: "assets/generated.jpg" }),
        ]),
      ),
    ];

    const text = serializeSourceAddressedBranchEntries(entries).text;
    const resultBlock = text
      .split("\n\n")
      .find((block) => block.includes("[Tool result for generate_image"));
    expect(resultBlock).toContain("[image: image/png]");
    expect(resultBlock).toContain("[image: assets/generated.jpg (image/jpeg)]");
    expect(resultBlock).not.toContain("src/input.ts");
    expect(resultBlock).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("prefers an explicit image path over the read call fallback", () => {
    const text = serializeConversation([
      assistantMessage([readCall("call-read-4", "assets/fallback.png")]),
      toolResultMessage("read", "call-read-4", [
        image(SECRET_IMAGE_BYTES, "image/png", { path: "assets/explicit.png" }),
      ]),
    ]);

    const resultBlock = text.split("\n\n").find((block) => block.includes("[Tool result for read"));
    expect(resultBlock).toContain("[image: assets/explicit.png (image/png)]");
    expect(resultBlock).not.toContain("assets/fallback.png");
    expect(resultBlock).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("keeps branch serialization compact and path-aware without mutating the image", () => {
    const original = image(SECRET_IMAGE_BYTES, "image/png", { path: "shots/final.png" });
    const entry = messageEntry("u1", userMessage([{ type: "text", text: "caption" }, original]));

    const text = serializeBranchEntries([entry]);
    expect(text).toContain("[image: shots/final.png (image/png)]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
    expect(original.data).toBe(SECRET_IMAGE_BYTES);
    expect(original).not.toHaveProperty("pathHint");
  });

  it("keeps image bytes out of token estimates regardless of payload size", () => {
    const small = serializeConversation([
      userMessage([image("AAAA", "image/png", { path: "shots/large.png" })]),
    ]);
    const large = serializeConversation([
      userMessage([image("A".repeat(100_000), "image/png", { path: "shots/large.png" })]),
    ]);

    expect(large).toBe(small);
    expect(estimateStringTokens(large)).toBeLessThan(100);
    expect(large).not.toContain("A".repeat(1_000));
  });

  it("renders images path-aware in recall source rendering and across entries", () => {
    const entries = [
      messageEntry("a1", assistantMessage([readCall("call-recall-1", "docs/recall.png")])),
      messageEntry(
        "t1",
        toolResultMessage("read", "call-recall-1", [image(SECRET_IMAGE_BYTES, "image/png")]),
      ),
      {
        id: "u1",
        type: "message",
        timestamp: "2026-12-19T10:00:00.000Z",
        message: userMessage([
          { type: "text", text: "look" },
          image(SECRET_IMAGE_BYTES, "image/jpeg", { path: "shots/user.jpg" }),
        ]),
      },
    ];

    const recallText = renderRecallSourceEntries(entries);
    expect(recallText).toContain("[image: docs/recall.png (image/png)]");
    expect(recallText).toContain("[image: shots/user.jpg (image/jpeg)]");
    expect(recallText).not.toContain(SECRET_IMAGE_BYTES);

    const singleResultText = renderRecallSourceEntry(entries[1]);
    expect(singleResultText).toContain("[image: image/png]");
    expect(singleResultText).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("resolves read tool-result paths when the call is outside the recall source entries", () => {
    const allEntries = [
      messageEntry("a1", assistantMessage([readCall("call-recall-2", "docs/outside.png")])),
      messageEntry(
        "t1",
        toolResultMessage("read", "call-recall-2", [image(SECRET_IMAGE_BYTES, "image/png")]),
      ),
    ];

    const recallText = renderRecallSourceEntries([allEntries[1]], {
      toolCallPaths: collectToolCallPaths(allEntries),
    });
    expect(recallText).toContain("[image: docs/outside.png (image/png)]");
    expect(recallText).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("renders custom-message images with compact references", () => {
    const text = renderRecallSourceEntry({
      type: "custom_message",
      customType: "memory",
      timestamp: "2026-12-19T10:00:00.000Z",
      content: [
        { type: "text", text: "remember this" },
        image(SECRET_IMAGE_BYTES, "image/png", { path: "assets/memory.png" }),
      ],
    });

    expect(text).toContain("remember this");
    expect(text).toContain("[image: assets/memory.png (image/png)]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });
});

describe("image references in normalize", () => {
  it("keeps normalized user image placeholders path-aware without bytes", () => {
    const blocks = normalize([
      userMessage([
        { type: "text", text: "img" },
        image(SECRET_IMAGE_BYTES, "image/png", { path: "assets/shot.png" }),
      ]),
    ]);

    expect(blocks.map((block) => block.text)).toContain("[image: assets/shot.png (image/png)]");
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("associates normalized read tool-result images with the read call path", () => {
    const blocks = normalize([
      assistantMessage([readCall("call-norm-1", "assets/normalize.png")]),
      toolResultMessage("read", "call-norm-1", [
        { type: "text", text: "Read image file [image/png]" },
        image(SECRET_IMAGE_BYTES, "image/png"),
      ]),
    ]);

    const result = blocks.find((block) => block.kind === "tool_result");
    expect(result).toBeDefined();
    expect(result?.text).toContain("Read image file [image/png]");
    expect(result?.text).toContain("[image: assets/normalize.png (image/png)]");
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("falls back to the image mime type for normalized unmatched tool results", () => {
    const blocks = normalize([
      toolResultMessage("read", "missing-call", [image(SECRET_IMAGE_BYTES, "image/gif")]),
    ]);

    const result = blocks.find((block) => block.kind === "tool_result");
    expect(result?.text).toBe("[image: image/gif]");
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("does not attribute a read path to a non-read tool result", () => {
    const blocks = normalize([
      assistantMessage([readCall("call-shared", "assets/read-only.png")]),
      toolResultMessage("generate_image", "call-shared", [image(SECRET_IMAGE_BYTES, "image/png")]),
    ]);

    const result = blocks.find((block) => block.kind === "tool_result");
    expect(result?.text).toBe("[image: image/png]");
    expect(result?.text).not.toContain("assets/read-only.png");
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("preserves text and image references in mixed user content", () => {
    const blocks = normalize([
      userMessage([
        { type: "text", text: "first" },
        image(SECRET_IMAGE_BYTES, "image/webp"),
        { type: "text", text: "second" },
      ]),
    ]);

    expect(blocks.map((block) => block.text)).toEqual(["first\nsecond", "[image: image/webp]"]);
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });
});
