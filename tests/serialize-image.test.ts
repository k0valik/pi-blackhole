import { describe, expect, it } from "vitest";
import { normalize } from "../src/core/normalize.js";
import {
  collectToolCallPaths,
  renderRecallSourceEntries,
  renderRecallSourceEntry,
  serializeBranchEntries,
  serializeConversation,
  serializeSourceAddressedBranchEntries,
} from "../src/om/serialize.js";

const SECRET_IMAGE_BYTES = "BASE64_IMAGE_SECRET_BYTES_SHOULD_NOT_LEAK";

function messageEntry(id: string, message: Record<string, unknown>) {
  return {
    id,
    type: "message",
    timestamp: "2026-12-19T10:00:00.000Z",
    message,
  };
}

describe("worker serialization image references", () => {
  it("replaces user image bytes with a mime placeholder", () => {
    const text = serializeConversation([
      {
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "look at this" },
          { type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/png" },
        ],
      } as any,
    ]);
    expect(text).toContain("look at this");
    expect(text).toContain("[image: image/png]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("prefers an explicit image path with mime type", () => {
    const text = serializeConversation([
      {
        role: "assistant",
        timestamp: 1,
        content: [
          {
            type: "image",
            data: SECRET_IMAGE_BYTES,
            mimeType: "image/jpeg",
            path: "/tmp/screens/example.jpg",
          },
        ],
      } as any,
    ]);
    expect(text).toContain("[image: /tmp/screens/example.jpg (image/jpeg)]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("falls back to [image] when neither path nor mime type exists", () => {
    const text = serializeConversation([
      {
        role: "user",
        timestamp: 1,
        content: [{ type: "image", data: SECRET_IMAGE_BYTES }],
      } as any,
    ]);
    expect(text).toContain("[image]");
    expect(text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("associates a read tool-result image with the preceding read call path", () => {
    const entries = [
      messageEntry("a1", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-read-1",
            name: "read",
            arguments: { path: "assets/diagram.png" },
          },
        ],
      }),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-read-1",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/png" },
        ],
        isError: false,
      }),
    ];
    const serialized = serializeSourceAddressedBranchEntries(entries as any);
    expect(serialized.text).toContain("[Tool result for read");
    expect(serialized.text).toContain("Read image file [image/png]");
    expect(serialized.text).toContain("[image: assets/diagram.png (image/png)]");
    expect(serialized.text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("resolves tool-call image paths supplied outside the current chunk", () => {
    const entries = [
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-read-2",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/gif]" },
          { type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/gif" },
        ],
        isError: false,
      }),
    ];
    const serialized = serializeSourceAddressedBranchEntries(entries as any, {
      toolCallPaths: new Map([["call-read-2", "docs/walkthrough.gif"]]),
    });
    expect(serialized.text).toContain("[image: docs/walkthrough.gif (image/gif)]");
    expect(serialized.text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("collects read paths across branch entries for cross-chunk observer serialization", () => {
    const entries = [
      messageEntry("a1", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-read-3",
            name: "read",
            arguments: { file_path: "/abs/chart.webp" },
          },
        ],
      }),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-read-3",
        toolName: "read",
        content: [{ type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/webp" }],
        isError: false,
      }),
    ];
    const paths = collectToolCallPaths(entries as any);
    expect(paths.get("call-read-3")).toBe("/abs/chart.webp");
    const serialized = serializeSourceAddressedBranchEntries([entries[1]] as any, {
      toolCallPaths: paths,
    });
    expect(serialized.text).toContain("[image: /abs/chart.webp (image/webp)]");
    expect(serialized.text).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("keeps image representation compact in branch and recall rendering", () => {
    const entry = messageEntry("u1", {
      role: "user",
      content: [
        { type: "text", text: "caption" },
        {
          type: "image",
          data: SECRET_IMAGE_BYTES,
          mimeType: "image/png",
          path: "shots/final.png",
        },
      ],
    });
    const branchText = serializeBranchEntries([entry] as any);
    const recallText = renderRecallSourceEntry(entry as any)!;
    expect(branchText).toContain("[image: shots/final.png (image/png)]");
    expect(recallText).toContain("[image: shots/final.png (image/png)]");
    expect(branchText).not.toContain(SECRET_IMAGE_BYTES);
    expect(recallText).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("does not inherit a tool-call path for non-read image results", () => {
    const entries = [
      messageEntry("a1", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-generate-1",
            name: "generate_image",
            arguments: { path: "src/input.ts" },
          },
        ],
      }),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-generate-1",
        toolName: "generate_image",
        content: [
          { type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/png" },
          {
            type: "image",
            data: SECRET_IMAGE_BYTES,
            mimeType: "image/jpeg",
            path: "assets/generated.jpg",
          },
        ],
        isError: false,
      }),
    ];
    const serialized = serializeSourceAddressedBranchEntries(entries as any);
    const resultBlock = serialized.text
      .split("\n\n")
      .find((block) => block.includes("[Tool result for generate_image"));
    expect(resultBlock).toContain("[image: image/png]");
    expect(resultBlock).toContain("[image: assets/generated.jpg (image/jpeg)]");
    expect(resultBlock).not.toContain("src/input.ts");
    expect(resultBlock).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("resolves read image paths across recall source entries", () => {
    const entries = [
      messageEntry("a1", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-recall-image",
            name: "read",
            arguments: { path: "docs/recall.png" },
          },
        ],
      }),
      messageEntry("t1", {
        role: "toolResult",
        toolCallId: "call-recall-image",
        toolName: "read",
        content: [{ type: "image", data: SECRET_IMAGE_BYTES, mimeType: "image/png" }],
        isError: false,
      }),
    ];
    const recallText = renderRecallSourceEntries(entries as any);
    expect(recallText).toContain("[image: docs/recall.png (image/png)]");
    expect(recallText).not.toContain(SECRET_IMAGE_BYTES);
  });

  it("keeps normalized user image placeholders path-aware without bytes", () => {
    const blocks = normalize([
      {
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "img" },
          {
            type: "image",
            data: SECRET_IMAGE_BYTES,
            mimeType: "image/png",
            path: "assets/shot.png",
          },
        ],
      } as any,
    ]);
    expect(blocks.map((block) => block.text)).toContain("[image: assets/shot.png (image/png)]");
    expect(JSON.stringify(blocks)).not.toContain(SECRET_IMAGE_BYTES);
  });
});
