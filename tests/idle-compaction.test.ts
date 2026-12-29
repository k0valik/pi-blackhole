import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __setTestConfigDir, loadUnifiedConfig } from "../src/core/unified-config.js";
import { Runtime } from "../src/om/runtime.js";
import {
  DEFAULT_IDLE_COMPACTION_MIN_FRACTION,
  evaluateIdleCompaction,
  findLastCacheUse,
  registerIdleCompactionTrigger,
  resolveIdleCompactionDelayMs,
  resolveSessionCacheTtlMs,
} from "../src/om/checkpoint/idle.js";
import type { Entry } from "../src/om/ledger/types.js";

function messageEntry(id: string, text: string): Entry {
  return {
    type: "message",
    id,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function assistantEntry(
  id: string,
  text: string,
  at: number = Date.now(),
  provider = "test",
  model = "model",
): Entry {
  return {
    type: "message",
    id,
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      provider,
      model,
      stopReason: "stop",
      timestamp: at,
      content: [{ type: "text", text }],
    },
  } as Entry;
}

const baseConfig = {
  idleCompaction: true,
  idleCompactionMinFraction: DEFAULT_IDLE_COMPACTION_MIN_FRACTION,
};

describe("idle compaction configuration", () => {
  const dir = join(tmpdir(), `pi-blackhole-idle-config-${process.pid}`);
  const write = (data: unknown) => {
    mkdirSync(join(dir, "pi-blackhole"), { recursive: true });
    writeFileSync(
      join(dir, "pi-blackhole", "pi-blackhole-config.json"),
      JSON.stringify(data, null, 2),
    );
  };
  beforeEach(() => {
    __setTestConfigDir(dir);
    mkdirSync(dir, { recursive: true });
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_CACHE_TTL_MS;
    delete process.env.PI_BLACKHOLE_CHECKPOINT_FRACTIONS;
    delete process.env.PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS;
    delete process.env.PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS;
    delete process.env.PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS;
  });
  afterEach(() => {
    __setTestConfigDir(undefined);
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS;
    delete process.env.PI_BLACKHOLE_IDLE_COMPACTION_CACHE_TTL_MS;
    delete process.env.PI_BLACKHOLE_CHECKPOINT_FRACTIONS;
    delete process.env.PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS;
    delete process.env.PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS;
    delete process.env.PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS;
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults off with an 0.85 minimum fraction and no explicit delay", () => {
    const config = loadUnifiedConfig(dir);
    expect(config.idleCompaction).toBe(false);
    expect(config.idleCompactionMinFraction).toBe(0.85);
    expect(config.idleCompactionAfterMs).toBeUndefined();
  });

  it("parses file values, invalid values, and env overrides", () => {
    write({ idleCompaction: true, idleCompactionMinFraction: 0.9, idleCompactionAfterMs: 60000 });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      idleCompaction: true,
      idleCompactionMinFraction: 0.9,
      idleCompactionAfterMs: 60000,
    });
    write({ idleCompactionMinFraction: 1.5, idleCompactionAfterMs: -1 });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      idleCompaction: false,
      idleCompactionMinFraction: 0.85,
      idleCompactionAfterMs: undefined,
    });
    process.env.PI_BLACKHOLE_IDLE_COMPACTION = "true";
    process.env.PI_BLACKHOLE_IDLE_COMPACTION_MIN_FRACTION = "0.75";
    process.env.PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS = "120000";
    expect(loadUnifiedConfig(dir)).toMatchObject({
      idleCompaction: true,
      idleCompactionMinFraction: 0.75,
      idleCompactionAfterMs: 120000,
    });
  });

  it("rejects idle delays above Node's maximum timer delay", () => {
    write({ idleCompaction: true, idleCompactionAfterMs: 2_147_483_648 });
    expect(loadUnifiedConfig(dir).idleCompactionAfterMs).toBeUndefined();
    write({ idleCompaction: true, idleCompactionAfterMs: 2_147_483_647 });
    expect(loadUnifiedConfig(dir).idleCompactionAfterMs).toBe(2_147_483_647);
    process.env.PI_BLACKHOLE_IDLE_COMPACTION_AFTER_MS = "2147483648";
    write({});
    expect(loadUnifiedConfig(dir).idleCompactionAfterMs).toBeUndefined();
  });

  it("parses and validates checkpoint fractions, observer grace, digest cap, and summary cap", () => {
    write({
      checkpointFractions: [0.7, 0.4, 0.4, 0],
      observerGraceTimeoutMs: 12_000,
      observerToolResultMaxChars: 2_000,
      checkpointSummaryMaxTokens: 9_000,
    });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointFractions: [0.4, 0.7],
      observerGraceTimeoutMs: 12_000,
      observerToolResultMaxChars: 2_000,
      checkpointSummaryMaxTokens: 9_000,
    });
    write({ checkpointFractions: [2], observerGraceTimeoutMs: 2_147_483_648 });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointFractions: [0.35, 0.55],
      observerGraceTimeoutMs: 30_000,
      observerToolResultMaxChars: 10_000,
      checkpointSummaryMaxTokens: 0,
    });
    process.env.PI_BLACKHOLE_CHECKPOINT_FRACTIONS = "0.6,0.35";
    process.env.PI_BLACKHOLE_OBSERVER_GRACE_TIMEOUT_MS = "1500";
    process.env.PI_BLACKHOLE_OBSERVER_TOOL_RESULT_MAX_CHARS = "1200";
    process.env.PI_BLACKHOLE_CHECKPOINT_SUMMARY_MAX_TOKENS = "5000";
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointFractions: [0.35, 0.6],
      observerGraceTimeoutMs: 1500,
      observerToolResultMaxChars: 1200,
      checkpointSummaryMaxTokens: 5000,
    });
  });

  it("parses prefix compaction config and idle cache TTL heuristic", () => {
    write({
      prefixCompaction: true,
      prefixCompactionModel: { provider: "stepfun", id: "step-5", thinking: "medium" },
      idleCompaction: true,
      idleCompactionCacheTtlMs: 1_800_000,
    });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      prefixCompaction: true,
      prefixCompactionModel: { provider: "stepfun", id: "step-5", thinking: "medium" },
      idleCompaction: true,
      idleCompactionCacheTtlMs: 1_800_000,
    });
    write({ idleCompactionCacheTtlMs: 2_147_483_648, prefixCompaction: "yes" });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      idleCompactionCacheTtlMs: undefined,
      prefixCompaction: false,
    });
    process.env.PI_BLACKHOLE_PREFIX_COMPACTION = "true";
    process.env.PI_BLACKHOLE_IDLE_COMPACTION_CACHE_TTL_MS = "900000";
    expect(loadUnifiedConfig(dir)).toMatchObject({
      prefixCompaction: true,
      idleCompactionCacheTtlMs: 900_000,
    });
  });
});

describe("idle compaction policy", () => {
  it("resolves cache TTLs by retention tier and disables on none/unknown", () => {
    const model = { promptCache: { short: 300, long: 3600 } };
    expect(resolveSessionCacheTtlMs(model, {})).toBe(300_000);
    expect(resolveSessionCacheTtlMs(model, { PI_CACHE_RETENTION: "long" })).toBe(3_600_000);
    expect(resolveSessionCacheTtlMs(model, { PI_CACHE_RETENTION: "none" })).toBeUndefined();
    expect(resolveSessionCacheTtlMs({}, {})).toBeUndefined();
    expect(resolveSessionCacheTtlMs({ promptCache: { short: 0 } }, {})).toBeUndefined();
  });

  it("prefers declared model cache TTL and falls back to configured assumed TTL", () => {
    expect(
      resolveIdleCompactionDelayMs(
        { idleCompactionCacheTtlMs: 5000 },
        { promptCache: { short: 10 } },
        {},
      ),
    ).toEqual({ requiredIdleMs: 10_000, source: "cache-ttl", cacheTtlMs: 10_000 });
    expect(resolveIdleCompactionDelayMs({ idleCompactionCacheTtlMs: 5000 }, {}, {})).toEqual({
      requiredIdleMs: 5000,
      source: "configured",
    });
    expect(resolveIdleCompactionDelayMs({ idleCompactionAfterMs: 5000 }, {}, {})).toEqual({
      requiredIdleMs: 5000,
      source: "configured",
    });
    expect(resolveIdleCompactionDelayMs({}, { promptCache: { short: 10 } }, {})).toEqual({
      requiredIdleMs: 10_000,
      source: "cache-ttl",
      cacheTtlMs: 10_000,
    });
    expect(resolveIdleCompactionDelayMs({}, {}, {})).toEqual({ reason: "unknown_cache_ttl" });
    expect(
      resolveIdleCompactionDelayMs({ idleCompactionCacheTtlMs: 5000 }, {}, {}, "none"),
    ).toEqual({ reason: "cache_disabled" });
    expect(
      resolveIdleCompactionDelayMs(
        { idleCompactionCacheTtlMs: 5000 },
        { promptCache: { short: 10 } },
        { PI_CACHE_RETENTION: "none" },
      ),
    ).toEqual({ reason: "cache_disabled" });
    expect(
      resolveIdleCompactionDelayMs({ idleCompactionAfterMs: 9_999_999_999 }, {}, {})!
        .requiredIdleMs,
    ).toBe(2_147_483_647);
  });

  it("evaluates disabled, below-fraction, unknown-ttl, and idle-gap branches", () => {
    const measurement = { tokens: 900, threshold: 1000 };
    expect(
      evaluateIdleCompaction({
        config: { ...baseConfig, idleCompaction: false },
        measurement,
        model: { promptCache: { short: 10 } },
        lastActivityAt: 0,
        now: 999_999,
      }),
    ).toMatchObject({ eligible: false, reason: "disabled" });

    expect(
      evaluateIdleCompaction({
        config: baseConfig,
        measurement: { tokens: 500, threshold: 1000 },
        model: { promptCache: { short: 10 } },
        lastActivityAt: 0,
        now: 999_999,
      }),
    ).toMatchObject({ eligible: false, reason: "below_fraction" });

    expect(
      evaluateIdleCompaction({
        config: baseConfig,
        measurement,
        model: {},
        lastActivityAt: 0,
        now: 999_999,
      }),
    ).toMatchObject({ eligible: false, reason: "unknown_cache_ttl" });

    const tooEarly = evaluateIdleCompaction({
      config: baseConfig,
      measurement,
      model: { promptCache: { short: 10 } },
      lastActivityAt: 1000,
      now: 10_999,
    });
    expect(tooEarly).toMatchObject({
      eligible: false,
      reason: "not_idle_long_enough",
      requiredIdleMs: 10_000,
      idleMs: 9_999,
    });

    const ready = evaluateIdleCompaction({
      config: baseConfig,
      measurement,
      model: { promptCache: { short: 10 } },
      lastActivityAt: 1000,
      now: 11_000,
    });
    expect(ready).toMatchObject({
      eligible: true,
      requiredIdleMs: 10_000,
      idleMs: 10_000,
      source: "cache-ttl",
      cacheTtlMs: 10_000,
    });
  });
});

function setupTrigger(
  configOverrides: Record<string, unknown> = {},
  entries: Entry[] = [messageEntry("big", "x".repeat(5000)), assistantEntry("assistant-1", "done")],
) {
  const handlers = new Map<string, any>();
  const pi: any = {
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => {};
    },
  };
  const runtime = new Runtime();
  runtime.configLoaded = true;
  runtime.config.compaction = "auto";
  runtime.config.compactionEngine = "blackhole";
  runtime.config.compactAfterTokens = 1000;
  runtime.config.compactAfterPreset = "default";
  runtime.config.memory = true;
  runtime.config.idleCompaction = true;
  runtime.config.idleCompactionMinFraction = DEFAULT_IDLE_COMPACTION_MIN_FRACTION;
  runtime.config.idleCompactionAfterMs = undefined;
  runtime.config.idleCompactionCacheTtlMs = undefined;
  runtime.config.cacheRetention = undefined;
  runtime.config.skipForProviders = [];
  runtime.config.debugLog = false;
  Object.assign(runtime.config, configOverrides);
  registerIdleCompactionTrigger(pi, runtime);
  let currentEntries = entries;
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: false,
    ui: { notify: vi.fn() },
    model: { provider: "test", id: "model", contextWindow: 100_000, promptCache: { short: 10 } },
    isIdle: () => true,
    compact: vi.fn((options?: any) => options?.onComplete?.()),
    sessionManager: {
      getBranch: () => currentEntries,
      getSessionId: () => "session-1",
      isPersisted: () => true,
    },
  };
  return {
    handlers,
    runtime,
    ctx,
    setEntries: (next: Entry[]) => {
      currentEntries = next;
    },
  };
}

describe("idle compaction trigger", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("arms on agent_settled and compacts only after the cache TTL elapses", () => {
    const { handlers, runtime, ctx } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    expect(ctx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(9_999);
    expect(ctx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ctx.compact).toHaveBeenCalledOnce();
    expect(runtime.compactInFlight).toBe(false);
  });

  it("uses an explicit idle delay even without model cache metadata", () => {
    const { handlers, ctx } = setupTrigger({ idleCompactionCacheTtlMs: 5000 });
    ctx.model.promptCache = undefined;
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(4_999);
    expect(ctx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ctx.compact).toHaveBeenCalledOnce();
  });

  it("does not arm when disabled, below fraction, unknown TTL, or aborted", () => {
    const disabled = setupTrigger({ idleCompaction: false });
    disabled.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, disabled.ctx);
    vi.advanceTimersByTime(60_000);
    expect(disabled.ctx.compact).not.toHaveBeenCalled();

    const below = setupTrigger();
    below.setEntries([messageEntry("small", "x"), assistantEntry("assistant-2", "ok")]);
    below.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, below.ctx);
    vi.advanceTimersByTime(60_000);
    expect(below.ctx.compact).not.toHaveBeenCalled();

    const unknown = setupTrigger();
    unknown.ctx.model.promptCache = undefined;
    unknown.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, unknown.ctx);
    vi.advanceTimersByTime(60_000);
    expect(unknown.ctx.compact).not.toHaveBeenCalled();

    const aborted = setupTrigger();
    aborted.handlers.get("agent_settled")({ type: "agent_settled", aborted: true }, aborted.ctx);
    vi.advanceTimersByTime(60_000);
    expect(aborted.ctx.compact).not.toHaveBeenCalled();
  });

  it("cancels the idle timer on agent_start before it fires", () => {
    const { handlers, ctx } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(5_000);
    handlers.get("agent_start")({ type: "agent_start" }, ctx);
    vi.advanceTimersByTime(20_000);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("re-evaluates context on fire and skips if pressure dropped", () => {
    const { handlers, ctx, setEntries } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    setEntries([messageEntry("small", "x")]);
    vi.advanceTimersByTime(10_000);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("skips non-persisted sessions and pending self_compact intents", () => {
    const nonPersisted = setupTrigger();
    nonPersisted.ctx.sessionManager.isPersisted = () => false;
    nonPersisted.handlers.get("agent_settled")(
      { type: "agent_settled", aborted: false },
      nonPersisted.ctx,
    );
    vi.advanceTimersByTime(20_000);
    expect(nonPersisted.ctx.compact).not.toHaveBeenCalled();

    const pending = setupTrigger();
    pending.runtime.pendingSelfCompact = {
      id: "sc-1",
      sessionId: "session-1",
      createdAt: Date.now(),
      summary: "handoff",
    };
    pending.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, pending.ctx);
    vi.advanceTimersByTime(20_000);
    expect(pending.ctx.compact).not.toHaveBeenCalled();
  });

  it("skips detected subagents when Blackhole compaction is disabled for them", () => {
    const { handlers, runtime, ctx } = setupTrigger();
    runtime.isCompactionEnabled = () => false;
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(20_000);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("respects compaction mode and skipped-provider guards", () => {
    const manual = setupTrigger({ compaction: "manual" });
    manual.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, manual.ctx);
    vi.advanceTimersByTime(20_000);
    expect(manual.ctx.compact).not.toHaveBeenCalled();

    const skipped = setupTrigger({ skipForProviders: ["test"] });
    skipped.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, skipped.ctx);
    vi.advanceTimersByTime(20_000);
    expect(skipped.ctx.compact).not.toHaveBeenCalled();
  });

  it("finds the last cache use after compaction, filtering model and error entries", () => {
    const now = Date.now();
    const entries: Entry[] = [
      messageEntry("u1", "hi"),
      assistantEntry("a1", "ok", now - 50_000),
      {
        type: "compaction",
        id: "c1",
        summary: "s",
        firstKeptEntryId: "u1",
        timestamp: new Date(now - 40_000).toISOString(),
      } as any,
      assistantEntry("a2", "after", now - 30_000),
      assistantEntry("a3", "other", now - 10_000, "other", "model"),
      assistantEntry("a4", "failed", now - 5_000),
    ];
    (entries[5] as any).message.stopReason = "error";
    entries.push({
      type: "usage",
      id: "warm",
      kind: "cache_warm",
      provider: "test",
      model: "model",
      timestamp: new Date(now - 20_000).toISOString(),
    } as any);
    const baseline = findLastCacheUse(entries, { provider: "test", id: "model" });
    expect(baseline).toEqual({ lastUseAt: now - 20_000, source: "cache_warm" });
  });

  it("does not arm without post-compaction cache use", () => {
    const { handlers, ctx } = setupTrigger();
    ctx.sessionManager.getBranch = () => [
      {
        type: "compaction",
        id: "c1",
        summary: "s",
        firstKeptEntryId: "u1",
        timestamp: new Date().toISOString(),
      },
      messageEntry("u1", "x".repeat(5000)),
    ];
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(60_000);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("re-arms when a cache_warm entry moves the deadline", () => {
    const { handlers, ctx, setEntries } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(5_000);
    setEntries([
      messageEntry("big", "x".repeat(5000)),
      assistantEntry("assistant-1", "done", Date.now() - 5_000),
      {
        type: "usage",
        id: "warm",
        kind: "cache_warm",
        provider: "test",
        model: "model",
        timestamp: new Date(Date.now()).toISOString(),
      } as any,
    ]);
    vi.advanceTimersByTime(5_000);
    expect(ctx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4_999);
    expect(ctx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ctx.compact).toHaveBeenCalledOnce();
  });

  it("cancels the idle timer on same-session tree navigation", () => {
    const { handlers, ctx } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(5_000);
    handlers.get("session_tree")({}, ctx);
    vi.advanceTimersByTime(60_000);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("suppresses post-compaction cache warming until the next real turn", () => {
    const { handlers, runtime, ctx } = setupTrigger();
    handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
    vi.advanceTimersByTime(10_000);
    expect(ctx.compact).toHaveBeenCalledOnce();
    expect(handlers.get("cache_warming_decision")({}, ctx)).toEqual({ action: "stop" });
    handlers.get("agent_start")({ type: "agent_start" }, ctx);
    expect(handlers.get("cache_warming_decision")({}, ctx)).toBeUndefined();
    expect(runtime.idleCompactionActive).toBe(false);
  });
});
