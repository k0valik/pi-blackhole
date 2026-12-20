#!/usr/bin/env node
/**
 * Build a synthetic Pi v3 session JSONL for a large-context review fixture.
 *
 * It embeds real workspace files into alternating user/assistant message pairs
 * so the session reaches a target estimated token count without making API
 * calls. A final real prompt can then be driven by scripts/review-driver.mjs.
 *
 * Usage:
 *   node scripts/seed-review-session.mjs \
 *     --workspace /tmp/pi-blackhole-review/workspace \
 *     --output /tmp/pi-blackhole-review/seed/session.jsonl \
 *     --cwd /tmp/pi-blackhole-review/workspace \
 *     --target-tokens 220000 \
 *     --batch-tokens 14000
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === "help") {
      args.help = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for --${key}`);
    args[key] = value;
  }
  return args;
}

function usage() {
  return `Usage: node scripts/seed-review-session.mjs --workspace <dir> --output <file> [options]

Options:
  --cwd <dir>             Session header cwd (default: --workspace)
  --target-tokens <n>     Approximate token budget for embedded file content (default: 220000)
  --batch-tokens <n>      Approximate tokens per user preload message (default: 14000)
  --session-id <id>       Session UUID/id (default: generated)
  --timestamp <iso>       Session start timestamp (default: now)
  --help                  Show this help

Token estimates use ceil(chars / 4); batch headers/acks add a small overhead.
`;
}

function walkFiles(root, relDir, out) {
  let entries;
  try {
    entries = statSync(join(root, relDir)).isDirectory() ? null : [join(root, relDir)];
  } catch {
    return;
  }
  if (entries) {
    out.push(entries[0]);
    return;
  }
  const dir = join(root, relDir);
  for (const name of readFileSyncDir(dir)) {
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (name === ".git" || name === "node_modules" || name === "dist" || name === ".pi") continue;
      walkFiles(root, relative(root, full), out);
    } else if (stat.isFile()) {
      out.push(full);
    }
  }
}

function readFileSyncDir(dir) {
  // Node built-in readdirSync via dynamic import avoided at top-level for clarity.
  return readdirSync(dir).sort();
}

import { readdirSync } from "node:fs";

const EXTENSIONS = new Set([".ts", ".mjs", ".js", ".json", ".md", ".txt"]);
const EXCLUDED_BASENAMES = new Set(["pnpm-lock.yaml", "package-lock.json", "REVIEW_DIFF.patch"]);

function collectFiles(workspace) {
  const files = [];
  for (const dir of ["src", "tests", "docs", "work_docs", ".pi"]) {
    walkFiles(workspace, dir, files);
  }
  for (const name of [
    "index.ts",
    "README.md",
    "CHANGELOG.md",
    "llms.txt",
    "example-config.json",
    "package.json",
    "AGENTS.md",
  ]) {
    const full = join(workspace, name);
    try {
      if (statSync(full).isFile()) files.push(full);
    } catch {
      // optional
    }
  }
  const priority = (file) => {
    const rel = relative(workspace, file).replaceAll(sep, "/");
    if (rel.startsWith("src/om/checkpoint/")) return 0;
    if (rel.startsWith("src/om/")) return 1;
    if (rel.startsWith("src/hooks/") || rel.startsWith("src/core/")) return 2;
    if (rel.startsWith("src/")) return 3;
    if (
      rel.startsWith("tests/checkpoint") ||
      rel.startsWith("tests/self-compact") ||
      rel.startsWith("tests/idle")
    )
      return 4;
    if (rel.startsWith("tests/")) return 5;
    if (rel.startsWith("docs/") || rel.startsWith("work_docs/")) return 6;
    if (rel.startsWith(".pi/")) return 7;
    return 8;
  };
  return [...new Set(files)]
    .filter((file) => EXTENSIONS.has(file.slice(file.lastIndexOf("."))))
    .filter((file) => !EXCLUDED_BASENAMES.has(file.slice(file.lastIndexOf("/") + 1)))
    .filter((file) => {
      const rel = relative(workspace, file);
      return !rel.includes(`${sep}node_modules${sep}`) && !rel.includes(`${sep}.git${sep}`);
    })
    .sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
}

function buildBatches(workspace, targetTokens, batchTokens) {
  const maxChars = Math.max(1000, Math.floor(targetTokens * 4));
  const batchChars = Math.max(1000, Math.floor(batchTokens * 4));
  const chunks = [];
  let totalChars = 0;
  for (const file of collectFiles(workspace)) {
    if (totalChars >= maxChars) break;
    const rel = relative(workspace, file).replaceAll(sep, "/");
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!text.trim()) continue;
    const remaining = maxChars - totalChars;
    const clipped = text.length > remaining ? text.slice(0, remaining) : text;
    const lines = clipped.split("\n");
    let current = [];
    let currentChars = 0;
    let part = 1;
    const flush = () => {
      if (current.length === 0) return;
      const body = current.join("\n");
      const header = `## File: ${rel}${text.length > clipped.length || part > 1 ? ` (part ${part})` : ""}\n\n\`\`\`\n`;
      const chunk = `${header}${body}\n\`\`\`\n`;
      chunks.push({ rel, text: chunk });
      current = [];
      currentChars = 0;
      part++;
    };
    for (const line of lines) {
      if (currentChars + line.length + 1 > batchChars && current.length > 0) {
        flush();
      }
      current.push(line);
      currentChars += line.length + 1;
    }
    flush();
    totalChars += clipped.length;
  }

  const batches = [];
  let batch = [];
  let batchCharCount = 0;
  for (const chunk of chunks) {
    if (batchCharCount + chunk.text.length > batchChars && batch.length > 0) {
      batches.push(batch.join("\n"));
      batch = [];
      batchCharCount = 0;
    }
    batch.push(chunk.text);
    batchCharCount += chunk.text.length;
  }
  if (batch.length > 0) batches.push(batch.join("\n"));
  return batches;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  const workspace = resolve(args.workspace ?? process.cwd());
  if (!args.output) throw new Error("--output is required");
  const output = resolve(args.output);
  const cwd = resolve(args.cwd ?? workspace);
  const targetTokens = Number(args["target-tokens"] ?? 220_000);
  const batchTokens = Number(args["batch-tokens"] ?? 14_000);
  if (!Number.isFinite(targetTokens) || targetTokens <= 0)
    throw new Error("Invalid --target-tokens");
  if (!Number.isFinite(batchTokens) || batchTokens <= 0) throw new Error("Invalid --batch-tokens");

  const startMs = args.timestamp ? Date.parse(args.timestamp) : Date.now();
  const startIso = new Date(startMs).toISOString();
  const sessionId = args["session-id"] ?? crypto.randomUUID();
  const batches = buildBatches(workspace, targetTokens, batchTokens);
  if (batches.length === 0) throw new Error(`No files found under ${workspace}`);

  const lines = [];
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: startIso,
      cwd,
    }),
  );
  let parentId = null;
  let counter = 0;
  let timestampMs = startMs;
  const nextId = () => (++counter).toString(16).padStart(8, "0");
  const nextTimestamp = () => {
    timestampMs += 1000;
    return new Date(timestampMs).toISOString();
  };
  const appendMessage = (message) => {
    const id = nextId();
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: nextTimestamp(),
        message,
      }),
    );
    parentId = id;
  };

  const totalChars = batches.reduce((sum, text) => sum + text.length, 0);
  batches.forEach((body, index) => {
    const n = index + 1;
    const total = batches.length;
    const userText = `# Harness review preload — batch ${n}/${total}\n\nThese are repository excerpts preloaded for the upcoming review task. Treat them as reference documents only and do not take action on them yet; a final review instruction follows after the last batch.\n\n${body}`;
    appendMessage({ role: "user", content: userText, timestamp: timestampMs });
    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: `Preload batch ${n}/${total} received.` }],
      api: "openai-completions",
      provider: "stepfun",
      model: "step-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: timestampMs,
    });
  });

  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${lines.join("\n")}\n`);
  process.stdout.write(
    `${JSON.stringify(
      {
        output,
        cwd,
        sessionId,
        batchCount: batches.length,
        contentChars: totalChars,
        estimatedContentTokens: Math.ceil(totalChars / 4),
        entries: lines.length - 1,
      },
      null,
      2,
    )}\n`,
  );
}

main();
