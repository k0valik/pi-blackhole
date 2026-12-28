import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeTestAgentDir } from "./agent-dir-guard.js";
import { diagLog, DIAG_LOG_MAX_BYTES, DIAG_LOG_RELATIVE_PATH } from "../src/pi-base/diag-log.js";
import { resetPiAgentDirCache } from "../src/pi-base/paths.js";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalVitest = process.env.VITEST;
let agentDir: string;
let logPath: string;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-blackhole-diag-test-"));
  assertSafeTestAgentDir(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.VITEST;
  resetPiAgentDirCache();
  logPath = join(agentDir, DIAG_LOG_RELATIVE_PATH);
});

afterEach(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalVitest === undefined) delete process.env.VITEST;
  else process.env.VITEST = originalVitest;
  resetPiAgentDirCache();
  rmSync(agentDir, { recursive: true, force: true });
});

describe("diagLog", () => {
  it("appends timestamped JSONL without writing to the console", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      diagLog('blackhole: invalid "value"\nnext line');
      diagLog("second message");

      const lines = readFileSync(logPath, "utf-8").trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0])).toEqual({
        ts: expect.any(String),
        msg: 'blackhole: invalid "value"\nnext line',
      });
      expect(Number.isNaN(Date.parse(JSON.parse(lines[0]).ts))).toBe(false);
      expect(JSON.parse(lines[1]).msg).toBe("second message");
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("is a no-op under vitest", () => {
    process.env.VITEST = "true";

    diagLog("must not reach disk or stdout");

    expect(existsSync(logPath)).toBe(false);
  });

  it("rotates at the size limit and appends to the fresh log", () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "x".repeat(DIAG_LOG_MAX_BYTES));

    diagLog("after rotation");

    expect(statSync(logPath).size).toBeLessThan(DIAG_LOG_MAX_BYTES);
    expect(readFileSync(`${logPath}.1`, "utf-8")).toBe("x".repeat(DIAG_LOG_MAX_BYTES));
  });

  it("replaces an existing rotated log", () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "x".repeat(DIAG_LOG_MAX_BYTES));
    writeFileSync(`${logPath}.1`, "previous backup");

    diagLog("current entry");

    expect(readFileSync(`${logPath}.1`, "utf-8")).toBe("x".repeat(DIAG_LOG_MAX_BYTES));
    expect(JSON.parse(readFileSync(logPath, "utf-8")).msg).toBe("current entry");
  });

  it("drops the diagnostic instead of throwing when the log path is unwritable", () => {
    mkdirSync(logPath, { recursive: true });

    expect(() => diagLog("cannot append to a directory")).not.toThrow();
    expect(statSync(logPath).isDirectory()).toBe(true);
  });

  it("keeps logging when rotation fails", () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "x".repeat(DIAG_LOG_MAX_BYTES));
    mkdirSync(`${logPath}.1`);

    expect(() => diagLog("after failed rotation")).not.toThrow();
    expect(JSON.parse(readFileSync(logPath, "utf-8").slice(DIAG_LOG_MAX_BYTES)).msg).toBe(
      "after failed rotation",
    );
  });
});
