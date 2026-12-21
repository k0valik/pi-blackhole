#!/usr/bin/env node
/**
 * Generate a long append-compaction fixture using the actual runtime modules.
 *
 * The generated branch contains observer checkpoint entries and compaction
 * entries produced by the real `session_before_compact` hook, append renderer,
 * chain builder, and context projection. It is intentionally long enough to
 * exercise repeated delta segments, deterministic collapse, uncovered fallback
 * output, and a manual `/blackhole` rebase — without calling any provider.
 *
 * Usage:
 *   node scripts/generate-append-chain-fixture.mjs
 *   node scripts/generate-append-chain-fixture.mjs --out-dir /tmp/append-chain
 *   node scripts/generate-append-chain-fixture.mjs --compactions 8 --rebase-at 4
 *   node scripts/generate-append-chain-fixture.mjs --compactions 8 --rebase-at ""
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        for (const suffix of [".ts", "/index.ts"]) {
          const candidate = specifier.endsWith(".js")
            ? `${specifier.slice(0, -3)}${suffix}`
            : `${specifier}${suffix}`;
          try {
            return nextResolve(candidate, context);
          } catch {
            // Try the next TypeScript suffix.
          }
        }
      }
      throw error;
    }
  },
});

function parseArgs(argv) {
  const options = {
    outDir: "tests/fixtures/append-long-chain",
    compactions: 8,
    rebaseAt: "4",
    modelWindow: 512_000,
    summaryBudget: 0,
    keepOutputs: true,
    seedSessions: [],
    useDefaultSeeds: true,
    withUncoveredFallback: false,
    stressLarge: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/generate-append-chain-fixture.mjs [options]",
          "  --out-dir <dir>        output directory (default tests/fixtures/append-long-chain)",
          "  --compactions <n>      number of compaction cycles (default 8)",
          "  --rebase-at <list>     comma-separated 1-based compaction numbers to manual-rebase (default 4; empty disables)",
          "  --model-window <n>     model context window (default 512000)",
          "  --summary-budget <n>   checkpointSummaryMaxTokens override (default 0 auto)",
          "  --seed-session <file>  add a real session JSONL to seed prose/message excerpts (repeatable)",
          "  --no-seed              use synthetic fixture prose instead of committed live-review seeds",
          "  --with-uncovered-fallback  add an uncovered tail message to exercise [Fallback Summary]",
          "  --stress-large         expand cycle 6 checkpoint 2 to near delta caps",
          "  --no-outputs           skip per-compaction markdown output files",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--out-dir") options.outDir = next();
    else if (arg === "--compactions") options.compactions = Number(next());
    else if (arg === "--rebase-at") options.rebaseAt = next() ?? "";
    else if (arg === "--model-window") options.modelWindow = Number(next());
    else if (arg === "--summary-budget") options.summaryBudget = Number(next());
    else if (arg === "--seed-session") options.seedSessions.push(next() ?? "");
    else if (arg === "--no-seed") options.useDefaultSeeds = false;
    else if (arg === "--with-uncovered-fallback") options.withUncoveredFallback = true;
    else if (arg === "--stress-large") options.stressLarge = true;
    else if (arg === "--no-outputs") options.keepOutputs = false;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.compactions) || options.compactions < 1) {
    throw new Error("--compactions must be a positive integer");
  }
  if (!Number.isFinite(options.modelWindow) || options.modelWindow <= 0) {
    throw new Error("--model-window must be a positive number");
  }
  options.rebaseAt = new Set(
    String(options.rebaseAt)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => Number(value)),
  );
  return options;
}

const options = parseArgs(process.argv.slice(2));
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outDir = resolve(repoRoot, options.outDir);
const workspace = "/tmp/pi-blackhole-append-fixture-workspace";
const sessionId = "append-long-chain-fixture";

const { DEFAULTS } = await import("../src/core/unified-config.ts");
const { collectActiveSegments, planAppendSegmentProjection, projectAppendOnlyContext } =
  await import("../src/core/compaction-chain.ts");
const { isPiVccAppendDetails } = await import("../src/details.ts");
const { PI_VCC_COMPACT_INSTRUCTION, registerBeforeCompactHook } =
  await import("../src/hooks/before-compact.ts");
const { checkpointSummaryBudgetTokens } = await import("../src/om/checkpoint/budget.ts");
const { renderObserverPreamble } = await import("../src/om/checkpoint/render.ts");
const { buildAgentCheckpoint, collectCheckpoints, makeObserverCheckpoint } =
  await import("../src/om/checkpoint/store.ts");
const { normalizeCheckpointDelta, OM_CHECKPOINT_RECORDED } =
  await import("../src/om/checkpoint/types.ts");
const { estimateStringTokens } = await import("../src/om/tokens.ts");
const { buildSessionContext, convertToLlm, estimateTokens } =
  await import("@earendil-works/pi-coding-agent");

const config = {
  ...DEFAULTS,
  compaction: "auto",
  compactionEngine: "blackhole",
  compactionSummaryMode: "append",
  memory: true,
  debug: false,
  debugLog: false,
  tailBehavior: "minimal",
  compactAfterTokens: 472_000,
  compactAfterRatio: 0.9,
  compactReserveTokens: 0,
  checkpointSummaryMaxTokens: options.summaryBudget,
  observationsPoolMaxTokens: 20_000,
  reflectionsPoolMaxTokens: 8_000,
  fullFoldAlways: true,
  reflectionTimestamps: true,
  reflectionSupersedes: false,
  retainedToolOutputMaxTokens: 20_000,
  observerToolResultMaxChars: 10_000,
};

const baseTimestampMs = Date.parse("2026-12-21T00:00:00.000Z");
let timestampCounter = 0;
const nextTimestamp = () => new Date(baseTimestampMs + timestampCounter++ * 1000).toISOString();

let beforeCompactHandler;
const runtime = {
  config,
  ensureConfig() {},
  compactWasPiVcc: false,
  compactionStats: null,
  appendFallbackNotified: false,
  isMemoryEnabled: () => true,
  noteSubagentMemorySkip() {},
};
const pi = {
  on(event, callback) {
    if (event === "session_before_compact") beforeCompactHandler = callback;
  },
};
registerBeforeCompactHook(pi, runtime);

function lcg(seed) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    return value / 0x1_0000_0000;
  };
}
const random = lcg(0x5eed1234);
const pick = (items) => items[Math.floor(random() * items.length) % items.length];
const repeat = (seed, n) => {
  const parts = [];
  let i = 0;
  while (parts.join(" ").length < n) {
    parts.push(
      `${seed} segment ${i + 1}: preserve exact recall anchors, rationale, and next-step ordering.`,
    );
    i++;
  }
  return parts.join(" ");
};

function loadSeedData(extraPaths = []) {
  const filePaths = [
    ...(options.useDefaultSeeds
      ? [
          join(repoRoot, "tests/fixtures/live-review-checkpointed-compaction/session.jsonl"),
          join(
            repoRoot,
            "tests/fixtures/live-review-checkpointed-compaction-empty-to-512k/session.jsonl",
          ),
        ]
      : []),
    ...extraPaths.filter(Boolean).map((filePath) => resolve(repoRoot, filePath)),
  ];
  const checkpoints = [];
  const userTexts = [];
  const assistantTexts = [];
  const toolPairs = [];
  const toolCalls = new Map();
  const messageText = (message) => {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  };
  for (const filePath of filePaths) {
    if (!existsSync(filePath)) continue;
    const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "custom" && entry.customType === "om.checkpoint.recorded") {
        if (entry.data?.state && entry.data?.delta) checkpoints.push(entry.data);
        continue;
      }
      if (entry?.type !== "message" || !entry.message) continue;
      const message = entry.message;
      if (message.role === "user") {
        const text = messageText(message).trim();
        if (text.length > 200) userTexts.push(text);
      } else if (message.role === "assistant") {
        const text = messageText(message).trim();
        if (text) assistantTexts.push(text);
        if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block?.type === "toolCall" && block.name !== "self_compact") {
              toolCalls.set(block.id, {
                name: block.name,
                args: block.arguments,
                assistantText: text,
              });
            }
          }
        }
      } else if (message.role === "toolResult") {
        const call = toolCalls.get(message.toolCallId);
        const text = messageText(message).trim();
        if (call && text) {
          toolPairs.push({
            name: call.name,
            args: call.args,
            assistantText: call.assistantText,
            resultText: text,
          });
        }
      }
    }
  }
  return { checkpoints, userTexts, assistantTexts, toolPairs };
}

const seed = loadSeedData(options.seedSessions);
const seedCheckpoints = seed.checkpoints;
const seedStates = seedCheckpoints.map((record) => record.state);
const seedDeltas = seedCheckpoints.map((record) => record.delta);
const seedNarratives = seedCheckpoints
  .map((record) => record.narrative)
  .filter((value) => typeof value === "string" && value.trim().length > 0);
const seedPaths = [];
for (const pair of seed.toolPairs) {
  const filePath = pair.args?.path ?? pair.args?.file_path ?? pair.args?.filePath;
  if (typeof filePath === "string" && filePath.trim()) seedPaths.push(filePath.trim());
}
const touchedFiles = [
  ...new Set([
    ...seedPaths,
    "src/core/compaction-chain.ts",
    "src/details.ts",
    "src/hooks/before-compact.ts",
    "src/hooks/compaction-context.ts",
    "src/om/checkpoint/render.ts",
    "src/om/checkpoint/store.ts",
    "src/om/checkpoint/observer.ts",
    "src/om/checkpoint/types.ts",
    "tests/append-delta-semantics.test.ts",
    "tests/compaction-chain.test.ts",
    "tests/compaction-context-hook.test.ts",
    "tests/checkpoint-before-compact.test.ts",
    "docs/APPEND_COMPACTION.md",
    "docs/observational-memory.md",
    "docs/architecture.md",
    "scripts/generate-append-chain-fixture.mjs",
    "src/core/context-window.ts",
    "src/om/runtime.ts",
    "src/om/checkpoint/trigger.ts",
  ]),
];
const trimSeedText = (value, maxChars) => {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n… [seed fixture excerpt truncated: ${value.length - maxChars} chars omitted]`;
};
const constraints = [
  "Never lose the newest user message or newest assistant output from the retained raw tail.",
  "Keep historical recall compatibility for old compaction summaries and sticky aliases.",
  "Do not truncate persisted checkpoint source-of-truth data; bound only rendered projections.",
  "Use stepfun/step-5 only for future live validation; never use opencode-go.",
  "Preparation notices must use deliverAs steer and remain visible when routine notifications are off.",
  "Append segments must be immutable once written; only the bottom overlay and trailing suffix may change.",
  "Deterministic collapse must use provenance/recall stubs and never an LLM re-summary.",
  "File rankings are rendered once in the bottom overlay, never frozen into every segment.",
];
const decisions = [
  "Keep append segments delta-only because cumulative copies duplicated state and file lists across cycles.",
  "Put the canonical state and deterministic appendix in one mutable bottom overlay for cache-prefix stability.",
  "Collapse old segments in fixed batches with coverage ranges and checkpoint record ids for recall.",
  "Use explicit checkpointThroughSequence horizons so a new segment covers only unseen checkpoint deltas.",
  "Treat malformed append details fail-closed and fall back to the complete replacement summary.",
  "Retain uncovered-tail fallback text in the delta segment so the overlay stays canonical state only.",
];
const rejectedApproaches = [
  "LLM re-summarizing old summaries was rejected because it repeats drift and spends another model call.",
  "Skipping canonical state entirely was rejected because the resuming assistant loses current next actions.",
  "Rendering the file index in every segment was rejected because paths accumulate monotonically.",
  "Freezing markdown file tags in immutable segments was rejected because file ownership belongs in the appendix.",
  "Keeping every historical delta full was rejected because 8–10 compactions dominate small windows.",
];
const nextActions = [
  "Verify the append projection contains one bottom overlay and one trailing suffix after every compaction.",
  "Inspect collapse stubs for coverage ranges and checkpoint record ids before continuing the chain.",
  "Exercise manual /blackhole rebase and confirm earlier segments leave the provider projection.",
  "Keep dirty worktree files pinned in the deterministic file index when they are mentioned in state.",
  "Re-run the long-chain fixture generator after changing append rendering or chain limits.",
  "Run pnpm check and the full vitest suite before committing the append rework.",
];

function stateFor(cycle, checkpointInCycle, checkpointOrdinal, heavy = false) {
  const tag = `C${cycle}-CP${checkpointInCycle}`;
  const seedState = seedStates.length
    ? structuredClone(seedStates[(checkpointOrdinal - 1) % seedStates.length])
    : null;
  if (seedState) {
    const baseObjective =
      seedStates.find((state) => state.objective?.trim())?.objective?.trim() ??
      "Continue the repository review from checkpointed state.";
    const sourceConstraints =
      seedState.constraints.length > 0 ? seedState.constraints : constraints;
    const sourceNextActions =
      seedState.nextActions.length > 0 ? seedState.nextActions : nextActions;
    const completed = [
      ...seedState.completed,
      `Fixture ${tag}: ${trimSeedText(seedState.currentState || baseObjective, 180)}`,
    ];
    if (heavy) {
      for (let index = 0; completed.length < 20; index++) {
        completed.push(
          `${sourceNextActions[index % sourceNextActions.length]} [heavy ${tag} ${index + 1}]`,
        );
      }
    }
    const activeConstraints = [
      ...seedState.constraints,
      `Fixture invariant ${tag}: preserve exact recall anchors and ${pick(touchedFiles)}`,
    ];
    if (heavy) {
      for (let index = 0; activeConstraints.length < 24; index++) {
        activeConstraints.push(
          `${sourceConstraints[index % sourceConstraints.length]} [heavy ${tag} ${index + 1}]`,
        );
      }
    }
    return {
      objective: baseObjective,
      currentState: `${seedState.currentState || "Reviewing the current checkpoint slice."} [fixture ${tag}]`,
      completed,
      inProgress:
        seedState.inProgress.length > 0
          ? seedState.inProgress
          : [`Inspecting append chain segment ${checkpointOrdinal}`],
      blocked: seedState.blocked,
      nextActions: [
        ...seedState.nextActions,
        `Fixture ${tag}: inspect ${pick(touchedFiles)} and verify recall pointers`,
      ],
      constraints: activeConstraints,
    };
  }
  const completed = Array.from(
    { length: 12 + (checkpointOrdinal % 7) },
    (_, index) =>
      `C${(index % cycle) + 1} milestone ${index + 1}: ${pick(decisions)} [${tag}-${index}]`,
  );
  const activeConstraints = [
    ...constraints,
    ...Array.from(
      { length: 5 + (checkpointInCycle % 3) },
      (_, index) =>
        `C${cycle} constraint ${index + 1}: ${repeat(`${tag}-constraint-${index + 1}`, 75)}`,
    ),
  ];
  return {
    objective:
      "Ship the append-compaction semantic rework and keep long session handoffs reliable.",
    currentState: `Cycle ${cycle}, checkpoint ${checkpointInCycle} (global #${checkpointOrdinal}). ${repeat(`${tag}-state`, 260)}`,
    completed,
    inProgress: [
      `Inspecting append chain segment ${checkpointOrdinal} against overlay accounting`,
      `Checking collapse batch boundaries after cycle ${cycle}`,
      `Reviewing uncovered fallback placement in the delta segment`,
    ],
    blocked:
      cycle % 3 === 0
        ? [`Waiting for a deterministic fixture rerun after the recovery fallback in C${cycle}`]
        : [],
    nextActions: [
      ...nextActions.slice(0, 4),
      `Cycle ${cycle} checkpoint ${checkpointInCycle}: inspect ${pick(touchedFiles)} and record the exact rationale`,
      `Re-run the fixture generator with --compactions ${options.compactions} and compare analysis.json`,
    ],
    constraints: activeConstraints,
  };
}

function deltaFor(cycle, checkpointInCycle, checkpointOrdinal, heavy) {
  const tag = `C${cycle}-CP${checkpointInCycle}`;
  if (seedDeltas.length > 0) {
    const primaryIndex = (checkpointOrdinal - 1) % seedDeltas.length;
    const secondaryIndex = (checkpointOrdinal * 3) % seedDeltas.length;
    const primary = structuredClone(seedDeltas[primaryIndex]);
    const secondary = structuredClone(seedDeltas[secondaryIndex]);
    const primaryState = seedStates[primaryIndex];
    const secondaryState = seedStates[secondaryIndex];
    const rawDecisions = [...primary.decisions, ...secondary.decisions];
    const rawRejected = [...primary.rejectedApproaches, ...secondary.rejectedApproaches];
    const rawEvents = [...primary.importantEvents, ...secondary.importantEvents];
    const rawQuestions = [...primary.openQuestions, ...secondary.openQuestions];
    const decisionFallback = [
      ...(primaryState?.nextActions ?? []),
      ...(secondaryState?.nextActions ?? []),
      ...decisions,
    ];
    const rejectedFallback = [
      ...(primaryState?.constraints ?? []),
      ...(secondaryState?.constraints ?? []),
      ...rejectedApproaches,
    ];
    const eventFallback = [
      ...(primaryState?.completed ?? []),
      ...(secondaryState?.completed ?? []),
      `Checkpoint ${checkpointOrdinal} preserved exact source anchors for ${tag}`,
    ];
    const questionFallback = [
      ...(primaryState?.blocked ?? []),
      ...(secondaryState?.blocked ?? []),
      "Which collapse batch boundary needs a recall pointer next?",
    ];
    const expand = (items, count, label) =>
      Array.from({ length: count }, (_, index) => {
        const base = items[index % items.length] ?? items[0] ?? label;
        return `${base} [fixture ${tag} ${label} ${index + 1}]`;
      });
    const decisionsCount = heavy ? 12 : Math.max(3, Math.min(6, rawDecisions.length || 3));
    const rejectedCount = heavy ? 8 : Math.max(2, Math.min(4, rawRejected.length || 2));
    const eventsCount = heavy ? 12 : Math.max(2, Math.min(5, rawEvents.length || 2));
    const questionsCount = heavy ? 6 : Math.max(0, Math.min(3, rawQuestions.length || 1));
    const narrative =
      seedNarratives.length > 0 && (heavy || checkpointInCycle === 1)
        ? `${seedNarratives[(checkpointOrdinal - 1) % seedNarratives.length]} [fixture ${tag}]`
        : undefined;
    const filesChanged = [
      ...new Set([
        ...Array.from({ length: 4 }, () => pick(touchedFiles)),
        ...(seedPaths.length > 0 ? [pick(seedPaths), pick(seedPaths)] : []),
      ]),
    ].slice(0, 6);
    const verification = {
      testsPassed: [...(primary.verification?.testsPassed ?? []), `seed-fixture ${tag}`],
      testsFailed: [...(primary.verification?.testsFailed ?? [])],
      testsNotRun: [
        ...(primary.verification?.testsNotRun ?? []),
        ...(cycle % 2 === 0 ? [`live-provider-validation ${tag}`] : []),
      ],
    };
    return {
      narrative,
      delta: normalizeCheckpointDelta({
        decisions: expand(
          rawDecisions.length > 0 ? rawDecisions : decisionFallback,
          decisionsCount,
          "decision",
        ),
        rejectedApproaches: expand(
          rawRejected.length > 0 ? rawRejected : rejectedFallback,
          rejectedCount,
          "rejected",
        ),
        importantEvents: expand(
          rawEvents.length > 0 ? rawEvents : eventFallback,
          eventsCount,
          "event",
        ),
        filesChanged,
        verification,
        openQuestions:
          questionsCount > 0
            ? expand(
                rawQuestions.length > 0 ? rawQuestions : questionFallback,
                questionsCount,
                "question",
              )
            : [],
      }),
    };
  }
  const decisionCount = heavy ? 8 : 4;
  const carriedConstraint = `CARRY_CONSTRAINT_CYCLE_${cycle}_CP_${checkpointInCycle}`;
  return {
    narrative: undefined,
    delta: normalizeCheckpointDelta({
      decisions: Array.from(
        { length: decisionCount },
        (_, index) =>
          `${pick(decisions)} [${tag}-decision-${index + 1}] ${repeat(`${tag}-decision-${index + 1}`, heavy ? 230 : 120)}`,
      ),
      rejectedApproaches: Array.from(
        { length: 3 },
        (_, index) =>
          `${pick(rejectedApproaches)} [${tag}-rejected-${index + 1}] ${repeat(`${tag}-rejected-${index + 1}`, 100)}`,
      ),
      importantEvents: [
        `Checkpoint ${checkpointOrdinal} covered source entries for ${tag} with exact recall anchors`,
        `${carriedConstraint} survived carry-forward validation`,
        `Append segment horizon advanced through checkpoint ${checkpointOrdinal}`,
      ],
      filesChanged: Array.from({ length: 4 }, () => pick(touchedFiles)),
      verification: {
        testsPassed: [`append-delta-semantics ${tag}`, `compaction-chain ${tag}`],
        testsFailed: [],
        testsNotRun: cycle % 2 === 0 ? [`live-provider-validation ${tag}`] : [],
      },
      openQuestions:
        cycle >= options.compactions
          ? [`Should cycle ${cycle} delta collapse to a stub after another compaction?`]
          : [],
    }),
  };
}

let entryCounter = 0;
let callCounter = 0;
const makeId = (prefix) => `${prefix}-${String(++entryCounter).padStart(4, "0")}`;
let parentId = null;
const entries = [];
function pushEntry(entry) {
  const full = { id: makeId(entry.idPrefix ?? entry.type), parentId, ...entry.entry };
  delete full.idPrefix;
  entries.push(full);
  parentId = full.id;
  return full;
}

function generateSlice(cycle, checkpointInCycle, checkpointOrdinal, tagOverride) {
  const timestamp = nextTimestamp();
  const tag = tagOverride ?? `C${cycle}-CP${checkpointInCycle}`;
  const sourceEntries = [];
  const seedUser =
    seed.userTexts.length > 0
      ? trimSeedText(seed.userTexts[(checkpointOrdinal - 1) % seed.userTexts.length], 3_400)
      : `[${tag}] Continue the append-compaction rework. ${repeat(`${tag}-user-request`, 340)} Include exact checkpoint anchors and keep ${pick(touchedFiles)} in mind.`;
  const user = pushEntry({
    entry: {
      id: `u-${tag}`,
      type: "message",
      timestamp,
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: `${seedUser}\n\n[Fixture checkpoint slice ${tag}]`,
          },
        ],
        timestamp: baseTimestampMs,
      },
    },
  });
  sourceEntries.push(user);

  const callId = `call-${++callCounter}`;
  const seedPair =
    seed.toolPairs.length > 0
      ? seed.toolPairs[(checkpointOrdinal * 5 + cycle) % seed.toolPairs.length]
      : null;
  const toolName =
    seedPair?.name ?? (callCounter % 4 === 0 ? "bash" : callCounter % 4 === 1 ? "read" : "edit");
  const file = touchedFiles[callCounter % touchedFiles.length];
  const toolArgs =
    seedPair?.args !== undefined
      ? structuredClone(seedPair.args)
      : toolName === "bash"
        ? {
            command: `git status --short && git log -n 3 --oneline && printf '${tag}-command-ok\\n'`,
          }
        : toolName === "read"
          ? { path: file, offset: 1, limit: 120 }
          : {
              path: file,
              edits: [
                {
                  oldText: `old-${tag}-${callCounter}`,
                  newText: `new-${tag}-${callCounter} ${repeat(`${tag}-edit`, 60)}`,
                },
              ],
            };
  const assistantTool = pushEntry({
    entry: {
      id: `a-tool-${tag}`,
      type: "message",
      timestamp: nextTimestamp(),
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text:
              seedPair?.assistantText && seedPair.assistantText.length <= 300
                ? `${seedPair.assistantText} [fixture ${tag}]`
                : `[fixture ${tag}] Inspecting ${file} with ${toolName}.`,
          },
          {
            type: "toolCall",
            id: callId,
            name: toolName,
            arguments: toolArgs,
          },
        ],
        api: "openai-completions",
        provider: "stepfun",
        model: "step-5",
        stopReason: "toolUse",
        timestamp: baseTimestampMs,
      },
    },
  });
  sourceEntries.push(assistantTool);

  const toolText = seedPair
    ? `${trimSeedText(seedPair.resultText, checkpointOrdinal % 5 === 0 ? 9_000 : 5_000)}\n\n[fixture ${tag} tool result]`
    : toolName === "read"
      ? `# ${file}\n${Array.from(
          { length: 18 },
          (_, index) => `line ${index + 1}: ${repeat(`${tag}-source-line-${index + 1}`, 55)}`,
        ).join("\n")}`
      : toolName === "bash"
        ? `On branch feat/checkpointed-compaction\n ${tag} clean-ish working tree\ncommit ${(callCounter * 7919).toString(16).padStart(7, "a")} feat: ${tag} checkpoint progress\ncheckpoint record anchors preserved`
        : `Updated ${file} for ${tag}: replaced 1 block, preserved annotations.`;
  const toolResult = pushEntry({
    entry: {
      id: `t-res-${tag}`,
      type: "message",
      timestamp: nextTimestamp(),
      message: {
        role: "toolResult",
        toolCallId: callId,
        toolName,
        content: [{ type: "text", text: toolText }],
        isError: false,
        timestamp: baseTimestampMs,
      },
    },
  });
  sourceEntries.push(toolResult);

  const seedFinal =
    seed.assistantTexts.length > 0
      ? seed.assistantTexts[(checkpointOrdinal - 1) % seed.assistantTexts.length]
      : `${tag} completed. ${repeat(`${tag}-final-summary`, 280)}`;
  const stateHint =
    seedStates.length > 0
      ? trimSeedText(
          seedStates[(checkpointOrdinal - 1) % seedStates.length].currentState ?? "",
          260,
        )
      : "";
  const assistantFinal = pushEntry({
    entry: {
      id: `a-final-${tag}`,
      type: "message",
      timestamp: nextTimestamp(),
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `[fixture ${tag}] ${seedFinal}${stateHint ? ` ${stateHint}` : ""}`,
          },
        ],
        api: "openai-completions",
        provider: "stepfun",
        model: "step-5",
        stopReason: "stop",
        timestamp: baseTimestampMs,
      },
    },
  });
  sourceEntries.push(assistantFinal);
  return sourceEntries;
}

function checkpointCountForCycle(cycle) {
  return cycle % 2 === 1 ? 3 : 2;
}

const compactionMetrics = [];
const perCompactionOutputs = [];
let globalCheckpoint = 0;

for (let cycle = 1; cycle <= options.compactions; cycle++) {
  const checkpointCount = checkpointCountForCycle(cycle);
  const cycleCheckpointIds = [];
  for (let checkpointInCycle = 1; checkpointInCycle <= checkpointCount; checkpointInCycle++) {
    globalCheckpoint++;
    const heavy = options.stressLarge && cycle === 6 && checkpointInCycle === 2;
    const sourceEntries = generateSlice(cycle, checkpointInCycle, globalCheckpoint);
    const sourceIds = sourceEntries.map((entry) => entry.id);
    const state = stateFor(cycle, checkpointInCycle, globalCheckpoint, heavy);
    const { delta, narrative } = deltaFor(cycle, checkpointInCycle, globalCheckpoint, heavy);
    const record = makeObserverCheckpoint({
      entries,
      coverage: {
        coversFromId: sourceIds[0],
        coversUpToId: sourceIds[sourceIds.length - 1],
        sourceEntryIds: sourceIds,
      },
      state,
      delta,
      model: "stepfun/step-5",
      thinking: "low",
      usage: {
        calls: 1,
        failedCalls: 0,
        input: 4_000 + globalCheckpoint * 37,
        output: 1_200 + globalCheckpoint * 11,
        cacheRead: 0,
        cacheWrite: 0,
        durationMs: 6_000 + (globalCheckpoint % 5) * 400,
      },
    });
    if (narrative) record.narrative = narrative;
    pushEntry({
      entry: {
        id: `cp-${cycle}-${checkpointInCycle}`,
        type: "custom",
        customType: OM_CHECKPOINT_RECORDED,
        timestamp: nextTimestamp(),
        data: record,
      },
    });
    cycleCheckpointIds.push(record.id);
  }

  // The main session agent calls self_compact after the observer checkpoints,
  // covering any final messages since the last observer checkpoint. This
  // exercises the normal cooperative path without needing an uncovered-tail
  // fallback summary.
  const agentTag = `C${cycle}-AGENT`;
  const agentSliceOrdinal = globalCheckpoint + 1;
  const agentSourceEntries = generateSlice(cycle, checkpointCount + 1, agentSliceOrdinal, agentTag);
  const agentSourceIds = agentSourceEntries.map((entry) => entry.id);
  const beforeAgent = collectCheckpoints(entries);
  const latestObserverRecord = beforeAgent.at(-1).record;
  const agentNarrativeBase =
    seedNarratives.length > 0
      ? seedNarratives[(cycle - 1) % seedNarratives.length]
      : (latestObserverRecord.narrative ?? latestObserverRecord.state.currentState);
  const agentDecisions =
    latestObserverRecord.delta.decisions.length > 0
      ? latestObserverRecord.delta.decisions
      : latestObserverRecord.state.nextActions;
  const agentRejected =
    latestObserverRecord.delta.rejectedApproaches.length > 0
      ? latestObserverRecord.delta.rejectedApproaches
      : latestObserverRecord.state.constraints;
  const agentEvents =
    latestObserverRecord.delta.importantEvents.length > 0
      ? latestObserverRecord.delta.importantEvents
      : latestObserverRecord.state.completed;
  const agentPending = {
    id: `self-compact-fixture-${cycle}`,
    sessionId,
    createdAt: baseTimestampMs + timestampCounter * 1000,
    summary: `[agent self_compact ${agentTag}] ${trimSeedText(agentNarrativeBase, 1_200)}`,
    state: {
      objective: latestObserverRecord.state.objective,
      currentState: `${latestObserverRecord.state.currentState} [agent ${agentTag}]`,
      completed: [
        ...latestObserverRecord.state.completed.slice(-2),
        `Agent self_compact handoff for ${agentTag} covering ${agentSourceIds.length} new source messages`,
      ],
      inProgress: latestObserverRecord.state.inProgress,
      blocked: latestObserverRecord.state.blocked,
      nextActions: [
        ...latestObserverRecord.state.nextActions.slice(0, 5),
        `Continue from agent handoff ${agentTag} and verify ${pick(touchedFiles)}`,
      ],
      constraints: latestObserverRecord.state.constraints.slice(-4),
    },
    delta: {
      decisions: agentDecisions.slice(0, 3).map((text) => `${text} [agent ${agentTag}]`),
      rejectedApproaches: agentRejected.slice(0, 2).map((text) => `${text} [agent ${agentTag}]`),
      importantEvents: agentEvents.slice(-2).map((text) => `${text} [agent ${agentTag}]`),
      filesChanged: agentSourceIds.length > 0 ? [pick(touchedFiles), pick(touchedFiles)] : [],
      verification: {
        testsPassed: [`agent-handoff ${agentTag}`],
        testsFailed: [],
        testsNotRun: [`live-provider-validation ${agentTag}`],
      },
      openQuestions: [`What should follow the agent handoff ${agentTag}?`],
    },
  };
  const agentCheckpoint = buildAgentCheckpoint(entries, agentPending);
  if (!agentCheckpoint) throw new Error(`agent checkpoint build failed at cycle ${cycle}`);
  pushEntry({
    entry: {
      id: `agent-cp-${cycle}`,
      type: "custom",
      customType: OM_CHECKPOINT_RECORDED,
      timestamp: nextTimestamp(),
      data: agentCheckpoint,
    },
  });
  if (options.withUncoveredFallback && cycle === 5) {
    pushEntry({
      entry: {
        id: `uncovered-${cycle}`,
        type: "message",
        timestamp: nextTimestamp(),
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `UNCOVERED_TAIL_${cycle}: raw tail message after the final checkpoint, compacting via fallback.`,
            },
          ],
          timestamp: baseTimestampMs,
        },
      },
    });
  }

  const isManualRebase = options.rebaseAt.has(cycle);
  const previousCompaction = entries.filter((entry) => entry.type === "compaction").at(-1);
  const branchSnapshot = structuredClone(entries);
  const preCompactionCheckpoints = collectCheckpoints(branchSnapshot);
  const preamble = renderObserverPreamble(branchSnapshot);
  const event = {
    type: "session_before_compact",
    reason: "threshold",
    customInstructions: isManualRebase ? PI_VCC_COMPACT_INSTRUCTION : undefined,
    branchEntries: branchSnapshot,
    preparation: {
      previousSummary: previousCompaction?.summary,
      fileOps: { read: [], written: [], edited: [] },
      tokensBefore: 80_000 + cycle * 42_000,
      settings: { reserveTokens: 2_000 },
    },
    signal: new AbortController().signal,
  };
  const result = beforeCompactHandler(event, {
    cwd: workspace,
    model: {
      provider: "stepfun",
      id: "step-5",
      contextWindow: options.modelWindow,
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => branchSnapshot,
      getBranch: () => branchSnapshot,
    },
    ui: { notify() {} },
    getSystemPrompt: () => "You are a coding assistant working on pi-blackhole.",
  });
  if (!result?.compaction)
    throw new Error(`before-compact returned no compaction at cycle ${cycle}`);

  const compaction = result.compaction;
  if (!isPiVccAppendDetails(compaction.details)) {
    throw new Error(`expected append details at cycle ${cycle}; got rewrite fallback`);
  }
  const compactionEntry = pushEntry({
    entry: {
      id: `compaction-${cycle}`,
      type: "compaction",
      timestamp: nextTimestamp(),
      summary: compaction.summary,
      details: compaction.details,
      tokensBefore: compaction.tokensBefore,
      firstKeptEntryId: compaction.firstKeptEntryId,
    },
  });

  const fallbackMessage = {
    role: "compactionSummary",
    summary: compaction.summary,
    tokensBefore: compaction.tokensBefore,
    timestamp: Date.parse(compactionEntry.timestamp),
  };
  const projectedCompactionMessages = projectAppendOnlyContext([fallbackMessage], entries);
  let fullProviderMessages;
  try {
    const built = buildSessionContext(entries);
    const projectedFull = projectAppendOnlyContext(built.messages, entries);
    fullProviderMessages = convertToLlm(projectedFull);
  } catch {
    fullProviderMessages = convertToLlm(projectedCompactionMessages);
  }
  const projectedCompactionLlm = convertToLlm(projectedCompactionMessages);
  const activeChain = collectActiveSegments(entries);
  if (!activeChain.ok)
    throw new Error(`active chain invalid at cycle ${cycle}: ${activeChain.reason}`);
  const plan = planAppendSegmentProjection(activeChain.segments);
  const latestRecord = preCompactionCheckpoints.at(-1)?.record;
  const details = compaction.details;
  const chainTokens = projectedCompactionLlm.reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );
  const fullContextTokens = fullProviderMessages.reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );
  const summaryBudget = checkpointSummaryBudgetTokens({
    threshold: 472_000,
    configured: options.summaryBudget,
  });
  const metric = {
    compaction: cycle,
    observerCheckpointsInCycle: checkpointCount,
    agentCheckpointsInCycle: 1,
    checkpointsInCycle: checkpointCount + 1,
    totalCheckpoints: preCompactionCheckpoints.length,
    observerCheckpointRecordIds: cycleCheckpointIds,
    agentCheckpointRecordId: agentCheckpoint.id,
    checkpointRecordIds: [...cycleCheckpointIds, agentCheckpoint.id],
    manualRebase: isManualRebase,
    chainStart: details.chainStart,
    segmentSequence: details.segment.sequence,
    segmentFiles: details.segment.coverage,
    checkpointThroughSequence: details.segment.checkpointThroughSequence,
    checkpointRecordCount: details.segment.checkpointRecordIds.length,
    fallbackSummaryChars: compaction.summary.length,
    fallbackSummaryTokens: estimateStringTokens(compaction.summary),
    segmentChars: details.segment.summary.length,
    segmentTokens: estimateStringTokens(details.segment.summary),
    overlayChars: details.overlaySummary.length,
    overlayTokens: estimateStringTokens(details.overlaySummary),
    trailingChars: details.trailingSummary.length,
    trailingTokens: estimateStringTokens(details.trailingSummary),
    projectedMessages: projectedCompactionMessages.map((message) => ({
      role: message.role,
      customType: message.customType ?? null,
      chars:
        message.role === "compactionSummary"
          ? message.summary.length
          : message.role === "custom"
            ? message.content.length
            : 0,
    })),
    projectedCompactionSummaries: projectedCompactionMessages.filter(
      (message) => message.role === "compactionSummary",
    ).length,
    overlayMessageCount: projectedCompactionMessages.filter(
      (message) => message.customType === "blackhole-compaction-overlay",
    ).length,
    trailingMessageCount: projectedCompactionMessages.filter(
      (message) => message.customType === "blackhole-compaction-tail",
    ).length,
    collapsedStubPresent: projectedCompactionMessages.some(
      (message) =>
        message.role === "compactionSummary" &&
        typeof message.summary === "string" &&
        message.summary.startsWith("[Earlier Compactions — Collapsed]"),
    ),
    activeChainSegments: activeChain.segments.length,
    plannedFullSegments: plan.full.length,
    plannedCollapsedSegments: plan.collapsed.length,
    latestCheckpointRecord: latestRecord?.id,
    summaryBudgetTokens: summaryBudget,
    observerPreambleTokens: estimateStringTokens(preamble),
    projectedCompactionTokens: chainTokens,
    projectedFullContextTokens: fullContextTokens,
    overlayObjectiveOccurrences: latestRecord?.state.objective?.trim()
      ? projectedCompactionMessages
          .filter((message) => message.customType === "blackhole-compaction-overlay")
          .map((message) => message.content)
          .join("\n")
          .split(latestRecord.state.objective.trim()).length - 1
      : 0,
    projectionHasSessionState: projectedCompactionMessages.some(
      (message) =>
        message.customType === "blackhole-compaction-overlay" &&
        String(message.content).includes("[Session State]"),
    ),
    projectionHasDeterministicState: projectedCompactionMessages.some(
      (message) =>
        message.customType === "blackhole-compaction-overlay" &&
        String(message.content).includes("[Deterministic State]"),
    ),
    segmentHasSessionState: projectedCompactionMessages.some(
      (message) =>
        message.role === "compactionSummary" &&
        typeof message.summary === "string" &&
        message.summary.includes("[Session State]"),
    ),
    segmentHasDeterministicState: projectedCompactionMessages.some(
      (message) =>
        message.role === "compactionSummary" &&
        typeof message.summary === "string" &&
        message.summary.includes("[Deterministic State]"),
    ),
    segmentHasFallbackSummary: /(?:^|\n)\[Fallback Summary\]\n/.test(details.segment.summary),
    projectionHasFallbackSummary: projectedCompactionMessages.some(
      (message) =>
        message.role === "compactionSummary" &&
        typeof message.summary === "string" &&
        /(?:^|\n)\[Fallback Summary\]\n/.test(message.summary),
    ),
    projectionHasCollapsedStub: projectedCompactionMessages.some(
      (message) =>
        message.role === "compactionSummary" &&
        typeof message.summary === "string" &&
        message.summary.startsWith("[Earlier Compactions — Collapsed]"),
    ),
  };
  compactionMetrics.push(metric);

  const formatProjection = (messages) =>
    messages
      .map((message, index) => {
        if (message.role === "compactionSummary") {
          return `### Message ${index + 1}: compactionSummary\n\n\`\`\`\n${message.summary}\n\`\`\``;
        }
        if (message.role === "custom") {
          return `### Message ${index + 1}: custom (${message.customType})\n\n\`\`\`\n${message.content}\n\`\`\``;
        }
        return `### Message ${index + 1}: ${message.role}\n\n\`\`\`json\n${JSON.stringify(message, null, 2)}\n\`\`\``;
      })
      .join("\n\n");
  const outputLines = [
    `# Append fixture — compaction ${cycle}`,
    "",
    `- Observer checkpoints in cycle: ${checkpointCount}`,
    `- Total checkpoints in branch: ${preCompactionCheckpoints.length}`,
    `- Manual rebase: ${isManualRebase}`,
    `- Chain start: ${details.chainStart}`,
    `- Segment sequence: ${details.segment.sequence}`,
    `- Segment coverage: ${details.segment.coverage.firstCoveredEntryId}..${details.segment.coverage.lastCoveredEntryId} (${details.segment.coverage.sourceMessageCount} messages)`,
    `- Checkpoint horizon: #${details.segment.checkpointThroughSequence}`,
    `- Collapsed stub present: ${metric.collapsedStubPresent}`,
    `- Projected compaction tokens: ${metric.projectedCompactionTokens}`,
    `- Projected full context tokens: ${metric.projectedFullContextTokens}`,
    "",
    "## Fallback replacement summary (complete rewrite fallback stored on compaction entry)",
    "",
    "```",
    compaction.summary,
    "```",
    "",
    "## Provider projection after context hook (compaction stack)",
    "",
    formatProjection(projectedCompactionMessages),
    "",
  ];
  perCompactionOutputs.push({
    fileName: `compaction-${String(cycle).padStart(2, "0")}.md`,
    content: outputLines.join("\n"),
  });
}

const finalProjection = (() => {
  const lastCompaction = entries.filter((entry) => entry.type === "compaction").at(-1);
  const message = {
    role: "compactionSummary",
    summary: lastCompaction.summary,
    tokensBefore: lastCompaction.tokensBefore,
    timestamp: Date.parse(lastCompaction.timestamp),
  };
  return projectAppendOnlyContext([message], entries);
})();

const analysis = {
  generator: "scripts/generate-append-chain-fixture.mjs",
  generatedAt: new Date().toISOString(),
  options: {
    compactions: options.compactions,
    rebaseAt: [...options.rebaseAt].sort((a, b) => a - b),
    modelWindow: options.modelWindow,
    summaryBudget: options.summaryBudget,
    workspace,
  },
  totals: {
    entries: entries.length,
    messages: entries.filter((entry) => entry.type === "message").length,
    checkpoints: entries.filter(
      (entry) => entry.type === "custom" && entry.customType === OM_CHECKPOINT_RECORDED,
    ).length,
    observerCheckpoints: entries.filter(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === OM_CHECKPOINT_RECORDED &&
        entry.data?.source === "observer",
    ).length,
    agentCheckpoints: entries.filter(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === OM_CHECKPOINT_RECORDED &&
        entry.data?.source === "agent",
    ).length,
    compactions: entries.filter((entry) => entry.type === "compaction").length,
    collapseEvents: compactionMetrics.filter((metric) => metric.collapsedStubPresent).length,
    manualRebaseEvents: compactionMetrics.filter((metric) => metric.manualRebase).length,
    finalProjectedCompactionSummaries: finalProjection.filter(
      (message) => message.role === "compactionSummary",
    ).length,
    finalProjectedMessages: finalProjection.length,
  },
  compactions: compactionMetrics,
};

mkdirSync(join(outDir, "outputs"), { recursive: true });
writeFileSync(
  join(outDir, "session.jsonl"),
  entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  "utf8",
);
writeFileSync(join(outDir, "analysis.json"), JSON.stringify(analysis, null, 2) + "\n", "utf8");
if (options.keepOutputs) {
  for (const output of perCompactionOutputs) {
    writeFileSync(join(outDir, "outputs", output.fileName), output.content, "utf8");
  }
}
const table = compactionMetrics
  .map(
    (metric) =>
      `| ${metric.compaction} | ${metric.checkpointsInCycle} | ${metric.chainStart ? "yes" : "no"} | ${metric.segmentSequence} | ${metric.collapsedStubPresent ? "yes" : "no"} | ${metric.segmentTokens} | ${metric.overlayTokens} | ${metric.projectedCompactionTokens} | ${metric.projectedFullContextTokens} |`,
  )
  .join("\n");
const readme = `# Long append-compaction fixture\n\nGenerated by \`node scripts/generate-append-chain-fixture.mjs\` using the actual\nruntime modules (\`session_before_compact\`, \`renderAppendCompactionParts\`,\n\`buildAppendOnlyDetails\`, and \`projectAppendOnlyContext\`). No provider calls are\nmade.\n\n- Compactions: ${options.compactions}\n- Observer checkpoints per cycle: alternating 3, 2, 3, 2, … (${analysis.totals.observerCheckpoints} total)\n- Agent self_compact checkpoints: one per compaction cycle (${analysis.totals.agentCheckpoints} total)\n- Manual \`/blackhole\` rebase cycles: ${[...options.rebaseAt].sort((a, b) => a - b).join(", ") || "none"}\n- Seed prose/messages: ${options.useDefaultSeeds || options.seedSessions.length > 0 ? [options.useDefaultSeeds ? "committed live-review fixtures" : null, ...options.seedSessions].filter(Boolean).join(", ") : "synthetic fallback"}\n- Deterministic appendix cwd: \`${workspace}\` (not a git repo; file index comes from branch tool calls)\n- Uncovered-tail fallback exercise: ${options.withUncoveredFallback ? "enabled at cycle 5" : "disabled by default (pass --with-uncovered-fallback)"}\n- Large stress checkpoint: ${options.stressLarge ? "enabled at cycle 6 checkpoint 2" : "disabled by default (pass --stress-large)"}\n- Collapse events observed: ${analysis.totals.collapseEvents}\n\n## Files\n\n- \`session.jsonl\` — generated Pi session entries: source messages/tool calls, observer checkpoints, and compaction entries with real append details and complete fallback summaries.\n- \`analysis.json\` — per-compaction chain/projection metrics, collapse/rebase flags, token sizes, and checkpoint horizons.\n- \`outputs/compaction-XX.md\` — complete stored fallback summary and actual provider projection after each compaction (delta segments/stubs, bottom overlay, trailing suffix).\n\n## Compaction metrics\n\n| # | checkpoints | rebase | segment seq | collapsed | segment tok | overlay tok | compaction tok | full ctx tok |\n| - | --- | --- | --- | --- | --- | --- | --- | --- |\n${table}\n`;
writeFileSync(join(outDir, "README.md"), readme, "utf8");

console.log(
  `Generated ${entries.length} entries, ${analysis.totals.checkpoints} checkpoints, ${options.compactions} compactions -> ${outDir}`,
);
console.log(
  `Collapse events: ${analysis.totals.collapseEvents}; rebase cycles: ${[...options.rebaseAt].sort((a, b) => a - b).join(", ") || "none"}`,
);
