/** Local execution failures stay in-cycle and never write persistent cooldowns. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/om/runtime.js";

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
  return runtime;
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

describe("local failure cooldown isolation", () => {
  test.each([
    new Error(
      "Checkpoint observer: Cannot find module '/fake/pi-ai/dist/api/openai-completions.js' imported from /fake/pi-ai/dist/api/openai-completions.lazy.js",
    ),
    Object.assign(new Error("Missing dependency"), { code: "ERR_MODULE_NOT_FOUND" }),
    new TypeError("Cannot read properties of undefined (reading 'status')"),
    new ReferenceError("timeout is not defined"),
    new SyntaxError("Unexpected token in local parser"),
  ])("runtime excludes local errors: %s", (error) => {
    const runtime = makeRuntime();
    runtime.recordRetryableError(identity, error, "observer");
    expect(cooldowns()).toEqual({});
    expect(runtime.failedInCycle.has(key)).toBe(true);
  });

  test.each([
    [new Error("HTTP 401 Unauthorized"), "2026-10-16T01:00:00.000Z"],
    [new Error("HTTP 404 model not found"), "2026-10-16T01:00:00.000Z"],
    [new Error("HTTP 503 Service Unavailable"), "2026-10-16T00:05:00.000Z"],
    [new Error("ECONNRESET"), "2026-10-16T00:05:00.000Z"],
    [new TypeError("fetch failed"), "2026-10-16T00:05:00.000Z"],
    [new Error("request timeout"), "2026-10-16T00:05:00.000Z"],
    [
      new Error("Checkpoint observer: Cannot read properties of undefined (reading 'status')"),
      "2026-10-16T01:00:00.000Z",
    ],
    [new TypeError("terminated"), "2026-10-16T00:05:00.000Z"],
    [
      Object.assign(new TypeError("body read failed"), { cause: { code: "UND_ERR_BODY_TIMEOUT" } }),
      "2026-10-16T00:05:00.000Z",
    ],
  ])("provider failures still cool with the cause-specific duration: %s", (error, until) => {
    const runtime = makeRuntime();
    runtime.recordRetryableError(identity, error, "observer");
    expect(cooldowns()[key]?.until).toBe(until);
  });

  test("local error mentioning HTTP 401 does not cool the session model", () => {
    const runtime = makeRuntime();
    runtime.recordDeterministicError(
      identity,
      new TypeError("Cannot read properties of undefined: HTTP 401"),
      "observer",
    );
    expect(cooldowns()).toEqual({});
    expect(runtime.failedInCycle.has(key)).toBe(true);
  });
});
