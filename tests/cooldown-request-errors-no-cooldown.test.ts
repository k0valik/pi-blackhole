/** Request-local incompatibilities and refusals do not cool models down. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/om/runtime.js";
import { recordCooldown } from "../src/om/cooldown.js";

const host = vi.hoisted(() => ({ dir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
  getAgentDir: () => {
    if (!host.dir) throw new Error("probe agent dir not initialized");
    return host.dir;
  },
}));

type Entry = { until: string; reason: string; stage: "observer" };
const identity = { provider: "probe", id: "compactor" };
const key = "probe/compactor";
const now = new Date("2026-10-16T00:00:00.000Z");

function cooldowns(): Record<string, Entry> {
  const file = join(host.dir, "pi-blackhole/pi-blackhole-cooldown.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

function makeRuntime(): Runtime {
  const runtime = new Runtime(host.dir);
  runtime.configLoaded = true;
  runtime.config.debugLog = false;
  runtime.config.model = undefined;
  runtime.config.observerFallbackModels = [];
  runtime.config.sessionFallback = true;
  return runtime;
}

function sessionModel() {
  return { ...identity, contextWindow: 1_000_000, maxTokens: 16_384 };
}

function sessionRegistry(model: ReturnType<typeof sessionModel>) {
  return {
    find: (provider: string, id: string) =>
      provider === model.provider && id === model.id ? model : undefined,
    hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "fake-probe-key" }),
  };
}

beforeEach(() => {
  host.dir = mkdtempSync(join(tmpdir(), "blackhole-cooldown-probe-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(host.dir, { recursive: true, force: true });
  host.dir = "";
});

describe("request-local cooldown isolation", () => {
  const requestErrors = [
    new Error(
      'Checkpoint observer: {"error":{"code":400,"message":"The input token count (265330) exceeds the maximum number of tokens allowed (262144)","status":"INVALID_ARGUMENT"}}',
    ),
    new Error(
      'Checkpoint observer: got status: INVALID_ARGUMENT. {"error":{"code":400,"message":"invalid thinking level","status":"INVALID_ARGUMENT"}}',
    ),
    new Error(
      'Checkpoint observer: 400: {"message":"Unsupported value: \'reasoning_effort\' does not support \'xhigh\' with this model.","type":"invalid_request_error","param":null,"code":"unsupported_value"}',
    ),
    new Error(
      "Checkpoint observer: 400 Unsupported value: 'reasoning_effort' does not support 'xhigh' with this model.",
    ),
    new Error("Checkpoint observer: 400: Your input exceeds the context window of this model"),
    new Error("400 Input length (265330) exceeds model's maximum context length (262144)."),
    new Error("HTTP 400 Bad Request: payload too large"),
    new Error("HTTP 400 Bad Request: invalid thinking level"),
    new Error("HTTP 400 Bad Request: maximum context length is 8192 tokens"),
    new Error('400 {"error":{"code":"context_length_exceeded","message":"too long"}}'),
    Object.assign(new Error("Unsupported value"), {
      status: 400,
      error: { param: "reasoning_effort", code: "unsupported_value" },
    }),
    Object.assign(new Error("Request rejected"), { status: 413 }),
  ];

  test.each(requestErrors)("candidate request incompatibility stays in-cycle: %s", (error) => {
    const runtime = makeRuntime();
    runtime.recordRetryableError(identity, error, "observer");
    expect(cooldowns()).toEqual({});
    expect(runtime.failedInCycle.has(key)).toBe(true);
  });

  test.each(requestErrors)("session request incompatibility skips in-cycle too: %s", (error) => {
    const runtime = makeRuntime();
    runtime.recordDeterministicError(identity, error, "observer");
    expect(cooldowns()).toEqual({});
    expect(runtime.failedInCycle.has(key)).toBe(true);
  });

  test("thinking-only stage cooldownHours: 0 ignores an existing session-model cooldown", async () => {
    const runtime = makeRuntime();
    const model = sessionModel();
    runtime.config.observerModel = { thinking: "low", cooldownHours: 0 };
    recordCooldown(identity, "HTTP 401 Unauthorized", "observer", "provider_configuration");

    const resolved = await runtime.resolveModel({
      model,
      modelRegistry: sessionRegistry(model),
      hasUI: false,
      stageModel: runtime.config.observerModel,
      stageFallbacks: [],
    });
    expect(resolved).toMatchObject({ ok: true, source: "session" });
  });

  test("a nonzero thinking-only cooldown controls session-model duration", async () => {
    const runtime = makeRuntime();
    const model = sessionModel();
    runtime.config.observerModel = { thinking: "low", cooldownHours: 4 };
    recordCooldown(identity, "HTTP 401 Unauthorized", "observer", "provider_configuration");

    const resolved = await runtime.resolveModel({
      model,
      modelRegistry: sessionRegistry(model),
      hasUI: false,
      stageModel: runtime.config.observerModel,
      stageFallbacks: [],
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toContain("cooldown");
  });

  test.each([
    ["HTTP 401 Unauthorized", "2026-10-16T01:00:00.000Z"],
    ["HTTP 404 model not found", "2026-10-16T01:00:00.000Z"],
    ["HTTP 503 Service Unavailable", "2026-10-16T00:05:00.000Z"],
    ["ECONNRESET", "2026-10-16T00:05:00.000Z"],
    [
      '400: {"type":"MissingSessionID","message":"Request is missing x-opencode-session"}',
      "2026-10-16T01:00:00.000Z",
    ],
    ["HTTP 400 Bad Request", "2026-10-16T01:00:00.000Z"],
    ["400 status code (no body)", "2026-10-16T01:00:00.000Z"],
    [
      "503 Service Unavailable: upstream status 400: prompt is too long",
      "2026-10-16T01:00:00.000Z",
    ],
    ["HTTP 401 Unauthorized: payload too large", "2026-10-16T01:00:00.000Z"],
    ["HTTP 503 invalid thinking level", "2026-10-16T00:05:00.000Z"],
    ["HTTP 400 Bad Request: context service unavailable", "2026-10-16T01:00:00.000Z"],
  ])("does not blindly suppress status codes or keywords: %s", (message, until) => {
    const runtime = makeRuntime();
    runtime.recordRetryableError(identity, new Error(message), "observer");
    expect(cooldowns()[key]?.until).toBe(until);
  });
});
