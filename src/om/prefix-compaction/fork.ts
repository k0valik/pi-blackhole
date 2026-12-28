/**
 * Provider-payload fork builders for prefix-cache compaction replay.
 *
 * The fork is the exact last captured request with one summary instruction
 * appended. Nothing before the appended instruction may change, or the
 * provider prefix cache misses.
 */

type Payload = Record<string, unknown>;

function isPayload(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const FORKABLE_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
]);

function forkAnthropic(payload: Payload, ask: string): Payload | undefined {
  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const askBlock = { type: "text", text: ask };
  const last = messages[messages.length - 1] as { role?: string; content?: unknown };
  if (last?.role !== "user") {
    return { ...payload, messages: [...messages, { role: "user", content: [askBlock] }] };
  }
  // Consecutive user turns are merged by the API anyway; joining the last one
  // keeps its cache marker on the block it was written on, ahead of the ask.
  const content = Array.isArray(last.content)
    ? [...last.content, askBlock]
    : [{ type: "text", text: String(last.content ?? "") }, askBlock];
  return {
    ...payload,
    messages: [...messages.slice(0, -1), { ...last, content }],
  };
}

function forkChat(payload: Payload, ask: string): Payload | undefined {
  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  return { ...payload, messages: [...messages, { role: "user", content: ask }] };
}

function forkResponses(payload: Payload, ask: string): Payload | undefined {
  const input = payload.input;
  if (!Array.isArray(input) || input.length === 0) return undefined;
  return {
    ...payload,
    input: [...input, { role: "user", content: [{ type: "input_text", text: ask }] }],
  };
}

/** Build the fork payload for a supported wire API, or undefined when unsupported. */
export function buildForkPayload(api: string, payload: unknown, ask: string): Payload | undefined {
  if (!isPayload(payload)) return undefined;
  switch (api) {
    case "anthropic-messages":
      return forkAnthropic(payload, ask);
    case "openai-completions":
      return forkChat(payload, ask);
    case "openai-responses":
      return forkResponses(payload, ask);
    default:
      return undefined;
  }
}

/**
 * Verify that a built fork payload is identical to the captured payload except
 * for the appended ask (messages/input gaining exactly one trailing entry or
 * Anthropic's last-user content gaining one text block). Fails closed on any
 * unexpected mutation before the ask.
 */
export function assertPrefixPreserved(api: string, original: Payload, fork: Payload): boolean {
  if (original === fork) return false;
  const originalKeys = Object.keys(original).sort();
  const forkKeys = Object.keys(fork).sort();
  if (originalKeys.join("\0") !== forkKeys.join("\0")) return false;
  for (const key of originalKeys) {
    if (key === "messages" || key === "input") continue;
    if (original[key] !== fork[key]) return false;
  }
  if (api === "openai-completions" || api === "openai-responses") {
    const field = api === "openai-completions" ? "messages" : "input";
    const a = original[field];
    const b = fork[field];
    if (!Array.isArray(a) || !Array.isArray(b) || b.length !== a.length + 1) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  if (api === "anthropic-messages") {
    const a = original.messages;
    const b = fork.messages;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (b.length === a.length + 1) {
      return a.every((item, index) => item === b[index]);
    }
    if (b.length !== a.length) return false;
    if (!a.every((item, index) => index === a.length - 1 || item === b[index])) return false;
    const lastA = a[a.length - 1] as { content?: unknown };
    const lastB = b[b.length - 1] as { content?: unknown };
    const contentA = Array.isArray(lastA?.content)
      ? lastA.content
      : [{ type: "text", text: String(lastA?.content ?? "") }];
    const contentB = lastB?.content;
    if (!Array.isArray(contentB) || contentB.length !== contentA.length + 1) return false;
    return contentA.every((block, index) => block === contentB[index]);
  }
  return false;
}

const CAP_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
const CAP_FLOOR = 4096;

/** Lower only the output-cap field (not part of the cached prefix) by `by`. */
export function lowerOutputCap(payload: Payload, by: number): Payload | undefined {
  for (const field of CAP_FIELDS) {
    const cap = payload[field];
    if (typeof cap !== "number") continue;
    if (cap <= CAP_FLOOR) return undefined;
    return { ...payload, [field]: Math.max(CAP_FLOOR, cap - by) };
  }
  return undefined;
}
