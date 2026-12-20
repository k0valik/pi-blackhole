import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../src/core/unified-config.js";
import { config } from "../src/pi-base/blackhole-settings.js";

describe("settings modal compactAfterTokens bound", () => {
  it("allows configurable compaction thresholds above 500k tokens", () => {
    const fields = config.opts.fields({ ...DEFAULTS } as never);
    const threshold = fields.find((field: { key: string }) => field.key === "compactAfterTokens");
    expect(threshold).toBeDefined();
    expect((threshold as { max?: number }).max).toBeGreaterThanOrEqual(582_000);
  });

  it("keeps a 582k threshold through modal validation", () => {
    const validate = config.opts.validate as (
      raw: Record<string, unknown>,
    ) => Record<string, unknown>;
    expect(validate({ compactAfterTokens: 582_000 }).compactAfterTokens).toBe(582_000);
  });
});
