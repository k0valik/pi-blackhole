/**
 * Compact, bytes-free image references for worker/observer serialization.
 *
 * Images keep their source path and MIME type when known, but base64 data is
 * never replayed into worker prompts or recall memory output. The main-agent
 * conversation projection is untouched; this helper only formats text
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

/** Explicit path metadata carried on an image block, if any. */
export function imageBlockPath(block: unknown): string | undefined {
  const record = recordOf(block);
  if (!record) return undefined;
  for (const key of ["path", "file_path", "filePath", "filename"] as const) {
    const value = nonEmptyString(record[key]);
    if (value) return value;
  }
  return undefined;
}

/** Path-like argument of a tool call, used to attribute image tool results. */
export function pathFromToolCallArguments(args: unknown): string | undefined {
  const record = recordOf(args);
  if (!record) return undefined;
  return nonEmptyString(extractPath(record));
}

/**
 * Render one image block without its data bytes:
 * `[image: /path (image/png)]`, `[image: /path]`, `[image: image/png]`, or `[image]`.
 */
export function formatImageReference(block: unknown): string {
  const record = recordOf(block);
  const path = imageBlockPath(block);
  const mimeType = nonEmptyString(record?.mimeType);
  if (path && mimeType) return `[image: ${path} (${mimeType})]`;
  if (path) return `[image: ${path}]`;
  if (mimeType) return `[image: ${mimeType}]`;
  return "[image]";
}
