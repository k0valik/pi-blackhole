#!/usr/bin/env node
/**
 * Extract observational-memory / checkpoint custom entries from a Pi session
 * JSONL into inspectable Markdown + JSON.
 *
 * Covers new checkpoint entries (`om.checkpoint.recorded`) and legacy OM
 * entries (`om.observations.*`, `om.reflections.*`, `om.folded`).
 *
 * Usage:
 *   node scripts/extract-om-entries.mjs <session.jsonl> [outDir] [--type <customType>]
 *
 * Outputs in outDir:
 *   - om-entries.md   human-readable summary and per-entry details
 *   - om-entries.json raw extracted entries with source line numbers
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
let onlyType;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--type") {
    onlyType = args[++i];
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(
      "usage: node scripts/extract-om-entries.mjs <session.jsonl> [outDir] [--type <customType>]",
    );
    process.exit(0);
  } else {
    positional.push(args[i]);
  }
}
const file = positional[0];
const outDir = resolve(positional[1] ?? "om-entries");
if (!file) {
  console.error(
    "usage: node scripts/extract-om-entries.mjs <session.jsonl> [outDir] [--type <customType>]",
  );
  process.exit(1);
}

const OM_TYPES = new Set([
  "om.checkpoint.recorded",
  "om.observations.recorded",
  "om.observations.coverage",
  "om.observations.unanchored",
  "om.reflections.recorded",
  "om.observations.dropped",
  "om.folded",
]);

const rawLines = readFileSync(file, "utf8").split("\n");
const extracted = [];
for (let i = 0; i < rawLines.length; i++) {
  const line = rawLines[i].trim();
  if (!line) continue;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  const isCandidate =
    entry?.type === "custom" &&
    typeof entry.customType === "string" &&
    (OM_TYPES.has(entry.customType) || entry.customType.startsWith("om."));
  if (!isCandidate) continue;
  if (onlyType && entry.customType !== onlyType) continue;
  extracted.push({ line: i + 1, entry });
}

mkdirSync(outDir, { recursive: true });
const jsonPath = join(outDir, "om-entries.json");
const mdPath = join(outDir, "om-entries.md");
writeFileSync(jsonPath, `${JSON.stringify(extracted, null, 2)}\n`);

const counts = new Map();
for (const { entry } of extracted) {
  counts.set(entry.customType, (counts.get(entry.customType) ?? 0) + 1);
}

function stateSection(state) {
  if (!state || typeof state !== "object") return [];
  const lines = [];
  for (const key of [
    "objective",
    "currentState",
    "nextActions",
    "blocked",
    "constraints",
    "inProgress",
    "completed",
  ]) {
    const value = state[key];
    if (value === undefined || value === null) continue;
    const label = key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      lines.push(`- **${label}:**`);
      for (const item of value) lines.push(`  - ${String(item)}`);
    } else if (String(value).trim()) {
      lines.push(`- **${label}:** ${String(value)}`);
    }
  }
  return lines;
}

function deltaSection(delta) {
  if (!delta || typeof delta !== "object") return [];
  const lines = [];
  for (const key of [
    "decisions",
    "rejectedApproaches",
    "importantEvents",
    "filesChanged",
    "openQuestions",
  ]) {
    const value = delta[key];
    if (!Array.isArray(value) || value.length === 0) continue;
    const label = key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());
    lines.push(`- **${label}:**`);
    for (const item of value) lines.push(`  - ${String(item)}`);
  }
  if (delta.verification && typeof delta.verification === "object") {
    const v = delta.verification;
    for (const key of ["testsPassed", "testsFailed", "testsNotRun"]) {
      const value = v[key];
      if (Array.isArray(value) && value.length > 0) lines.push(`- **${key}:** ${value.join("; ")}`);
    }
  }
  return lines;
}

const md = [
  `# OM / checkpoint entries — ${basename(file)}`,
  "",
  `- Session: ${basename(file)}`,
  `- Extracted entries: ${extracted.length}`,
  `- Counts: ${
    counts.size === 0
      ? "(none)"
      : [...counts.entries()].map(([type, count]) => `${type}: ${count}`).join(", ")
  }`,
  "",
];

for (let i = 0; i < extracted.length; i++) {
  const { line, entry } = extracted[i];
  const data = entry.data ?? {};
  md.push(`## ${i + 1}. ${entry.customType} — entry ${entry.id ?? "unknown"}`);
  md.push("");
  md.push(`- Line: ${line}`);
  md.push(`- Entry ID: ${entry.id ?? "unknown"}`);
  md.push(`- Parent ID: ${entry.parentId ?? "(none)"}`);
  md.push(`- Timestamp: ${entry.timestamp ?? "unknown"}`);
  if (data.id !== undefined) md.push(`- Record ID: ${data.id}`);
  if (data.sequence !== undefined) md.push(`- Sequence: ${data.sequence}`);
  if (data.source !== undefined) md.push(`- Source: ${data.source}`);
  if (data.cycle !== undefined) md.push(`- Compaction cycle: ${data.cycle}`);
  if (data.coversFromId !== undefined) md.push(`- Covers from: ${data.coversFromId}`);
  if (data.coversUpToId !== undefined) md.push(`- Covers up to: ${data.coversUpToId}`);
  if (Array.isArray(data.sourceEntryIds)) {
    md.push(
      `- Source entry IDs (${data.sourceEntryIds.length}): ${data.sourceEntryIds.join(", ")}`,
    );
  }
  if (data.model !== undefined) md.push(`- Model: ${data.model}`);
  if (data.thinking !== undefined) md.push(`- Thinking: ${data.thinking}`);
  if (data.narrative && typeof data.narrative === "string") {
    md.push("", "### Narrative", "", data.narrative);
  }
  const stateLines = stateSection(data.state);
  if (stateLines.length > 0) md.push("", "### State", "", ...stateLines);
  const deltaLines = deltaSection(data.delta);
  if (deltaLines.length > 0) md.push("", "### Delta", "", ...deltaLines);

  const hasStructuredView = stateLines.length > 0 || deltaLines.length > 0 || data.narrative;
  if (!hasStructuredView && data && Object.keys(data).length > 0) {
    md.push("", "### Data", "", "```json", JSON.stringify(data, null, 2), "```");
  }
  md.push("");
}

writeFileSync(mdPath, `${md.join("\n")}\n`);
console.log(
  `Extracted ${extracted.length} OM/checkpoint entr${extracted.length === 1 ? "y" : "ies"}:`,
);
for (const [type, count] of counts.entries()) console.log(` - ${type}: ${count}`);
console.log(` - Markdown: ${mdPath}`);
console.log(` - JSON: ${jsonPath}`);
