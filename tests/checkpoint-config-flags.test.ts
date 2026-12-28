import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __setTestConfigDir, loadUnifiedConfig } from "../src/core/unified-config.js";

describe("checkpoint experience config flags", () => {
  const dir = join(tmpdir(), `pi-blackhole-checkpoint-flags-${process.pid}`);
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
    delete process.env.PI_BLACKHOLE_CHECKPOINT_PASSIVE_CONTEXT;
    delete process.env.PI_BLACKHOLE_RESTORE_RECENT_FILES;
  });
  afterEach(() => {
    __setTestConfigDir(undefined);
    delete process.env.PI_BLACKHOLE_CHECKPOINT_PASSIVE_CONTEXT;
    delete process.env.PI_BLACKHOLE_RESTORE_RECENT_FILES;
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults both opt-in flags off", () => {
    const config = loadUnifiedConfig(dir);
    expect(config.checkpointPassiveContext).toBe(false);
    expect(config.restoreRecentFiles).toBe(false);
  });

  it("parses file and env opt-in flags", () => {
    write({ checkpointPassiveContext: true, restoreRecentFiles: true });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointPassiveContext: true,
      restoreRecentFiles: true,
    });
    write({ checkpointPassiveContext: "yes", restoreRecentFiles: false });
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointPassiveContext: false,
      restoreRecentFiles: false,
    });
    process.env.PI_BLACKHOLE_CHECKPOINT_PASSIVE_CONTEXT = "true";
    process.env.PI_BLACKHOLE_RESTORE_RECENT_FILES = "true";
    expect(loadUnifiedConfig(dir)).toMatchObject({
      checkpointPassiveContext: true,
      restoreRecentFiles: true,
    });
  });
});
