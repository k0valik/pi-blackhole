#!/usr/bin/env node
/**
 * Extract compaction summaries from a pi session JSONL into markdown files.
 *
 * Useful for comparing what earlier compaction cycles preserved against what
 * the current context still knows: each compaction entry gets a numbered
 * markdown file (`compaction-1.md`, `compaction-2.md`, ...) with metadata and
 * its full summary text.
 *
 * Usage:
 *   node scripts/extract-compactions.mjs <session.jsonl> [outDir] [--id <compactionId>]
 *
 * Examples:
 *   node scripts/extract-compactions.mjs ~/.pi/agent/sessions/project/session.jsonl /tmp/compactions
 *   node scripts/extract-compactions.mjs session.jsonl /tmp/compactions --id 9b8ee3b0
 *
 * No deps, stdlib only. Reads the session file; writes only into outDir.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
let onlyId;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--id") {
    onlyId = args[++i];
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(
      "usage: node scripts/extract-compactions.mjs <session.jsonl> [outDir] [--id <compactionId>]",
    );
    process.exit(0);
  } else {
    positional.push(args[i]);
  }
}
const file = positional[0];
const outDir = resolve(positional[1] ?? "compaction-summaries");
if (!file) {
  console.error(
    "usage: node scripts/extract-compactions.mjs <session.jsonl> [outDir] [--id <compactionId>]",
  );
  process.exit(1);
}

const rawLines = readFileSync(file, "utf8").split("\n");
const entries = [];
for (let i = 0; i < rawLines.length; i++) {
  const line = rawLines[i].trim();
  if (!line) continue;
  try {
    entries.push({ line: i + 1, entry: JSON.parse(line) });
  } catch {
    // Corrupt/partial line — skip; session files can end mid-write.
  }
}

const compactions = entries.filter(({ entry }) => entry?.type === "compaction");
if (compactions.length === 0) {
  console.log("No compaction entries found in", file);
  process.exit(0);
}
if (onlyId && !compactions.some(({ entry }) => entry.id === onlyId)) {
  console.error("compaction id not found:", onlyId);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const written = [];
for (let i = 0; i < compactions.length; i++) {
  const { entry } = compactions[i];
  if (onlyId && entry.id !== onlyId) continue;
  const number = i + 1;
  const summary = typeof entry.summary === "string" ? entry.summary : "";
  const md = [
    `# Compaction ${number} — ${entry.id ?? "unknown"}`,
    "",
    `- Session: ${basename(file)}`,
    `- Compaction ID: ${entry.id ?? "unknown"}`,
    `- Timestamp: ${entry.timestamp ?? "unknown"}`,
    `- Line: ${compactions[i].line}`,
    `- Compaction number in session: ${number} of ${compactions.length} (at extraction time)`,
    `- firstKeptEntryId: ${entry.firstKeptEntryId ?? "(none)"}`,
    `- Summary length: ${summary.length} chars`,
    "",
    "---",
    "",
    summary,
    "",
  ].join("\n");
  const outPath = join(outDir, `compaction-${number}.md`);
  writeFileSync(outPath, md, "utf8");
  written.push(outPath);
}
console.log(`Extracted ${written.length} compaction(s) to ${outDir}:`);
for (const path of written) console.log(" -", path);
