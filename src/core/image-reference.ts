/**
 * Compact, bytes-free image references for worker/observer serialization.
 *
 * Images keep their source path and MIME type when known, but base64 data is
 * never replayed into worker prompts or recall memory output. The main-agent
 * conversation projection is untouched; these helpers only format text
 * projections of images.
 */
import { extractPath } from "./tool-args.js";

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** A path may be an explicit field or a URI, never a data: payload. */
const usablePath = (value: unknown): string | undefined => {
  const path = nonEmptyString(value);
  if (!path || /^data:/i.test(path)) return undefined;
  return path;
};

/** Explicit path metadata carried on an image block, if any. */
export function imageBlockPath(block: unknown): string | undefined {
  const record = recordOf(block);
  if (!record) return undefined;
  for (const key of ["path", "file_path", "filePath", "filename", "uri"] as const) {
    const value = usablePath(record[key]);
    if (value) return value;
  }
  return undefined;
}

/** Path-like argument of a tool call, used to attribute image tool results. */
export function pathFromToolCallArguments(args: unknown): string | undefined {
  const record = recordOf(args);
  if (!record) return undefined;
  return usablePath(extractPath(record));
}

/** Read-tool name matching, case-insensitive across Pi and custom tool names. */
export function isReadToolName(name: unknown): name is string {
  return typeof name === "string" && name.trim().toLowerCase() === "read";
}

/**
 * Render one image block without its data bytes:
 * `[image: /path (image/png)]`, `[image: /path]`, `[image: image/png]`, or `[image]`.
 */
export function formatImageReference(block: unknown, fallbackPath?: string): string {
  const record = recordOf(block);
  const path = imageBlockPath(block) ?? usablePath(fallbackPath);
  const mimeType = nonEmptyString(record?.mimeType);
  if (path && mimeType) return `[image: ${path} (${mimeType})]`;
  if (path) return `[image: ${path}]`;
  if (mimeType) return `[image: ${mimeType}]`;
  return "[image]";
}

/**
 * Text projection of user/tool-result content: text blocks stay verbatim and
 * image blocks become compact path/mime references. Non-text blocks are
 * ignored (the caller handles other block kinds where relevant).
 */
export function contentTextWithImages(content: unknown, fallbackPath?: string): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const value of content) {
    const block = recordOf(value);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(formatImageReference(block, fallbackPath));
    }
  }
  return parts.join("\n");
}
