/**
 * Diagnostics log — TUI-safe file sink for background diagnostics.
 *
 * Routes in-process diagnostics that would otherwise corrupt the terminal UI
 * to <agentDir>/pi-blackhole/diag.log as JSONL lines, rotated at 256 KB.
 * User-facing CLI output still belongs on stdout/stderr.
 *
 * Never throws: a failed diag write is dropped silently — logging must not
 * take down the host process. Synchronous append is intentional: writes are
 * tiny and rare (config validation, I/O failures).
 *
 * No-op under vitest (VITEST=true) so test runs never touch an agent directory.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPiAgentDir } from "./paths.js";

export const DIAG_LOG_MAX_BYTES = 256 * 1024;
export const DIAG_LOG_RELATIVE_PATH = join("pi-blackhole", "diag.log");

/** Append one diagnostic line. Never throws; never prints. */
export function diagLog(message: string): void {
  if (process.env.VITEST === "true") return;
  try {
    const path = join(getPiAgentDir(), DIAG_LOG_RELATIVE_PATH);
    mkdirSync(dirname(path), { recursive: true });
    rotateIfNeeded(path);
    const line = JSON.stringify({ ts: new Date().toISOString(), msg: message }) + "\n";
    appendFileSync(path, line, "utf-8");
  } catch {
    // Diagnostics must never break the host process — drop the entry.
  }
}

function rotateIfNeeded(path: string): void {
  try {
    if (!existsSync(path) || statSync(path).size < DIAG_LOG_MAX_BYTES) return;
    const backupPath = `${path}.1`;
    if (existsSync(backupPath)) unlinkSync(backupPath);
    renameSync(path, backupPath);
  } catch {
    // Rotation failure is non-fatal: the next append may grow the file further.
  }
}
