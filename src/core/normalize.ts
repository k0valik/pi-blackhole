/**
 * Message normalization — converts raw messages to NormalizedBlock array.
 *
 * Upstream: https://github.com/sting8k/pi-vcc (src/core/normalize.ts)
 * Unmodified.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { NormalizedBlock } from "../types";
import { textOf } from "./content";
import {
  contentTextWithImages,
  formatImageReference,
  isReadToolName,
  pathFromToolCallArguments,
} from "./image-reference.js";
import { sanitize } from "./sanitize";
import { ASK_TOOL_NAMES } from "../extract/user-decisions.js";

// Mirrors @earendil-works/pi-coding-agent's BashExecutionMessage (not re-exported from index)
interface LocalBashMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
}

function collectReadToolPaths(messages: Message[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type !== "toolCall" || !isReadToolName(part.name)) continue;
      if (!part.id || paths.has(part.id)) continue;
      const path = pathFromToolCallArguments(part.arguments);
      if (path) paths.set(part.id, path);
    }
  }
  return paths;
}

const normalizeOne = (
  msg: Message,
  msgIndex: number | undefined,
  readToolPaths: ReadonlyMap<string, string>,
): NormalizedBlock[] => {
  if (msg.role === "user") {
    const blocks: NormalizedBlock[] = [];
    const text = sanitize(textOf(msg.content));
    if (text) blocks.push({ kind: "user", text, sourceIndex: msgIndex });
    if (msg.content && typeof msg.content !== "string") {
      for (const part of msg.content) {
        if (part.type === "image") {
          blocks.push({
            kind: "user",
            text: formatImageReference(part),
            sourceIndex: msgIndex,
          });
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ kind: "user", text: "", sourceIndex: msgIndex }];
  }

  if ((msg as any).role === "bashExecution") {
    const bashMsg = msg as unknown as LocalBashMessage;
    return [
      {
        kind: "bash",
        command: bashMsg.command ?? "",
        output: bashMsg.output ?? "",
        exitCode: bashMsg.exitCode,
        sourceIndex: msgIndex,
      },
    ];
  }

  if (msg.role === "toolResult") {
    const details = (msg as Message & { details?: unknown }).details;
    const imagePathHint =
      isReadToolName(msg.toolName) && typeof msg.toolCallId === "string"
        ? readToolPaths.get(msg.toolCallId)
        : undefined;
    return [
      {
        kind: "tool_result",
        name: msg.toolName,
        text: sanitize(contentTextWithImages(msg.content, imagePathHint)),
        isError: msg.isError,
        ...(ASK_TOOL_NAMES.has(msg.toolName) && details !== undefined ? { details } : {}),
        sourceIndex: msgIndex,
      },
    ];
  }

  if (msg.role === "assistant") {
    if (!msg.content) return [];
    if (typeof msg.content === "string") {
      return [
        {
          kind: "assistant",
          text: sanitize(msg.content),
          sourceIndex: msgIndex,
        },
      ];
    }

    const blocks: NormalizedBlock[] = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        blocks.push({
          kind: "assistant",
          text: sanitize(part.text),
          sourceIndex: msgIndex,
        });
      } else if (part.type === "thinking") {
        blocks.push({
          kind: "thinking",
          text: sanitize(part.thinking),
          redacted: part.redacted ?? false,
          sourceIndex: msgIndex,
        });
      } else if (part.type === "toolCall") {
        blocks.push({
          kind: "tool_call",
          name: part.name,
          args: part.arguments,
          sourceIndex: msgIndex,
        });
      }
    }
    return blocks;
  }

  return [];
};

/**
 * Normalize messages to blocks. `sourceIndices`, when provided, supplies the
 * session-global `#N` index per input position (see src/core/global-indices.ts).
 * A missing entry yields `sourceIndex: undefined`, which downstream renderers
 * display as no ref — never a window-relative number. Omitted entirely, the
 * legacy positional behavior is preserved.
 */
export const normalize = (
  messages: Message[],
  sourceIndices?: Array<number | undefined>,
): NormalizedBlock[] => {
  const readToolPaths = collectReadToolPaths(messages);
  return messages.flatMap((msg, i) =>
    normalizeOne(msg, sourceIndices ? sourceIndices[i] : i, readToolPaths),
  );
};
