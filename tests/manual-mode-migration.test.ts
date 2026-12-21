/**
 * Manual mode migration — verifies the noAutoCompact → compaction:"manual" parity fix.
 *
 * Tests cover:
 *   - isManualMode() helper correctness (new exported function)
 *   - Config migration preserves manual mode behavior after noAutoCompact is removed
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { __setTestConfigDir } from "../src/core/unified-config.js";

// ── isManualMode tests ───────────────────────────────────────────────────────

describe("isManualMode", () => {
  it("returns true for compaction:'manual'", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ compaction: "manual" })).toBe(true);
  });

  it("returns true for legacy noAutoCompact:true", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ noAutoCompact: true })).toBe(true);
  });

  it("returns true when both keys are set", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ compaction: "manual", noAutoCompact: true })).toBe(true);
  });

  it("returns false for compaction:'auto'", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ compaction: "auto" })).toBe(false);
  });

  it("returns false for compaction:'off'", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ compaction: "off" })).toBe(false);
  });

  it("returns false for empty config", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({})).toBe(false);
  });

  it("returns false for noAutoCompact:false", async () => {
    const { isManualMode } = await import("../src/core/unified-config.js");
    expect(isManualMode({ noAutoCompact: false })).toBe(false);
  });
});

// ── Config migration + isManualMode parity ───────────────────────────────────

describe("Config migration — manual mode parity", () => {
  const testDir = join(tmpdir(), `pi-blackhole-manual-parity-${randomUUID().slice(0, 8)}`);

  beforeEach(() => {
    __setTestConfigDir(testDir);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    __setTestConfigDir(undefined);
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  it("migrated config (noAutoCompact removed, compaction:'manual') passes isManualMode", async () => {
    const { loadUnifiedConfig, isManualMode } = await import("../src/core/unified-config.js");

    const configPath = join(testDir, "pi-blackhole", "pi-blackhole-config.json");
    mkdirSync(dirname(configPath), { recursive: true });
    // Simulate post-migration config (old key removed, new key present)
    writeFileSync(configPath, JSON.stringify({ compaction: "manual" }));

    const config = loadUnifiedConfig(testDir);
    expect(config.compaction).toBe("manual");
    expect(config.noAutoCompact).toBeUndefined();
    expect(isManualMode(config)).toBe(true);
  });

  it("auto mode config has noAutoCompact undefined and isManualMode false", async () => {
    const { loadUnifiedConfig, isManualMode } = await import("../src/core/unified-config.js");

    const configPath = join(testDir, "pi-blackhole", "pi-blackhole-config.json");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ compaction: "auto" }));

    const config = loadUnifiedConfig(testDir);
    expect(config.compaction).toBe("auto");
    expect(config.noAutoCompact).toBeUndefined();
    expect(isManualMode(config)).toBe(false);
  });

  it("legacy config (noAutoCompact:true, no new keys) passes isManualMode before migration", async () => {
    const { loadUnifiedConfig, isManualMode } = await import("../src/core/unified-config.js");

    const configPath = join(testDir, "pi-blackhole", "pi-blackhole-config.json");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ noAutoCompact: true }));

    const config = loadUnifiedConfig(testDir);
    // After load, migration runs: noAutoCompact removed, compaction set to "manual"
    expect(config.compaction).toBe("manual");
    expect(config.noAutoCompact).toBeUndefined();
    expect(isManualMode(config)).toBe(true);
  });
});
