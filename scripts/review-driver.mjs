#!/usr/bin/env node
/**
 * Drive a read-only Pi RPC review session inside a temp workspace and save
 * inspectable logs. Pi resolves auth and stores the session normally; this
 * script only sets the working directory, model/thinking, read-only tool
 * allowlist, and prompt.
 *
 * Usage:
 *   node scripts/review-driver.mjs \
 *     --workspace /tmp/pi-blackhole-review/workspace \
 *     --out-dir /tmp/pi-blackhole-review/runs/001 \
 *     --prompt-file /tmp/pi-blackhole-review/prompts/001.md \
 *     [--session <path>] [--model stepfun/step-5] [--thinking xhigh] \
 *     [--extension /path/to/dist/index.js]
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXTENSION = resolve(SCRIPT_DIR, "../dist/index.js");
const SAFE_TOOLS = "read,grep,find,ls,self_compact,recall";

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
  return `Usage: node scripts/review-driver.mjs --workspace <dir> --out-dir <dir> (--prompt <text> | --prompt-file <path>) [options]

Options:
  --session <path>      Resume an existing session JSONL file (passed to pi --session)
  --model <pattern>     Model pattern (default: stepfun/step-5)
  --thinking <level>    Thinking level (default: xhigh)
  --extension <path>    pi-blackhole extension build (default: ../dist/index.js)
  --idle-timeout-ms <n> Abort if no stdout record arrives for n ms (default: 300000)
  --max-runtime-ms <n>  Hard runtime cap (default: 1800000)
  --help                Show this help
`;
}

function preview(value, max = 220) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return "";
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…[${compact.length} chars]` : compact;
}

function messageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function messageToolCalls(message) {
  if (!message || !Array.isArray(message.content)) return [];
  return message.content.filter((block) => block && block.type === "toolCall");
}

function summarizeCompactionResult(result) {
  if (!result || typeof result !== "object") return {};
  return {
    summaryLength: typeof result.summary === "string" ? result.summary.length : undefined,
    firstKeptEntryId: result.firstKeptEntryId,
    tokensBefore: result.tokensBefore,
    estimatedTokensAfter: result.estimatedTokensAfter,
    usage: result.usage,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  const workspace = resolve(args.workspace ?? process.cwd());
  const outDir = resolve(
    args["out-dir"] ??
      join(workspace, ".review-runs", new Date().toISOString().replace(/[:.]/g, "-")),
  );
  const prompt = args["prompt-file"]
    ? readFileSync(resolve(args["prompt-file"]), "utf8")
    : args.prompt;
  if (!prompt || !prompt.trim()) throw new Error("Provide --prompt or --prompt-file");
  const model = args.model ?? "stepfun/step-5";
  const thinking = args.thinking ?? "xhigh";
  const extension = resolve(args.extension ?? DEFAULT_EXTENSION);
  const idleTimeoutMs = Number(args["idle-timeout-ms"] ?? 300_000);
  const maxRuntimeMs = Number(args["max-runtime-ms"] ?? 1_800_000);

  mkdirSync(outDir, { recursive: true });
  const eventsPath = join(outDir, "events.jsonl");
  const timelinePath = join(outDir, "timeline.log");
  const transcriptPath = join(outDir, "transcript.md");
  const compactionDir = join(outDir, "compactions");
  const promptPath = join(outDir, "prompt.md");
  const stderrPath = join(outDir, "pi.stderr.log");
  const summaryPath = join(outDir, "summary.json");
  writeFileSync(eventsPath, "");
  writeFileSync(timelinePath, "");
  writeFileSync(transcriptPath, "");
  writeFileSync(stderrPath, "");
  writeFileSync(promptPath, prompt);
  mkdirSync(compactionDir, { recursive: true });

  const startedAt = Date.now();
  const logTimeline = (text) => {
    const line = `[+${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${text}\n`;
    appendFileSync(timelinePath, line);
  };
  const logTranscript = (text) => appendFileSync(transcriptPath, `${text}\n`);

  const piArgs = [
    "--mode",
    "rpc",
    "--no-extensions",
    "-e",
    extension,
    "--model",
    model,
    "--thinking",
    thinking,
    "--tools",
    SAFE_TOOLS,
  ];
  if (args.session) piArgs.push("--session", resolve(args.session));

  logTimeline(`workspace=${workspace}`);
  logTimeline(`model=${model} thinking=${thinking} extension=${extension}`);
  logTimeline(`tools=${SAFE_TOOLS}`);

  // A driver launched from inside another Pi session inherits that parent's
  // PI_BLACKHOLE_ROOT_SESSIONS marker. This review session is an independent
  // main session, so drop the inherited ancestry marker before spawning Pi.
  const childEnv = { ...process.env };
  delete childEnv.PI_BLACKHOLE_ROOT_SESSIONS;

  const child = spawn("pi", piArgs, {
    cwd: workspace,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    workspace,
    requestedSession: args.session ? resolve(args.session) : undefined,
    model,
    thinking,
    extension,
    tools: SAFE_TOOLS,
    eventsPath,
    timelinePath,
    transcriptPath,
    compactions: [],
    checkpoints: [],
    toolCalls: [],
    assistantTexts: [],
    errors: [],
    responses: {},
    stateBefore: undefined,
    stateAfter: undefined,
  };

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    appendFileSync(stderrPath, text);
    const trimmed = text.trim();
    if (trimmed) logTimeline(`stderr: ${preview(trimmed, 500)}`);
  });

  const pendingResponses = new Map();
  const send = (record, timeoutMs = 120_000) => {
    const id = record.id ?? `req-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const payload = { ...record, id };
    const promise = new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pendingResponses.delete(id);
        rejectPromise(new Error(`Timed out waiting for response ${id}`));
      }, timeoutMs);
      pendingResponses.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
    });
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return { id, promise };
  };

  let promptAccepted = false;
  let promptHandled = false;
  let settled = false;
  let fatalError;
  let resolveSettled;
  const settledPromise = new Promise((resolvePromise) => {
    resolveSettled = resolvePromise;
  });

  const handleEvent = (record) => {
    switch (record.type) {
      case "response": {
        summary.responses[record.command] = record;
        logTimeline(
          `response command=${record.command} success=${record.success}${record.error ? ` error=${preview(record.error)}` : ""}`,
        );
        const entry = pendingResponses.get(record.id);
        if (entry) {
          pendingResponses.delete(record.id);
          entry.resolve(record);
        }
        if (record.command === "prompt") {
          if (!record.success) {
            fatalError = new Error(`Prompt failed: ${record.error ?? "unknown error"}`);
            resolveSettled?.();
          } else {
            promptAccepted = true;
            const disposition = record.data?.disposition;
            if (disposition === "handled") {
              promptHandled = true;
              resolveSettled?.();
            }
          }
        }
        break;
      }
      case "message_end": {
        const message = record.message;
        if (!message) break;
        if (message.role === "user") {
          const text = messageText(message);
          logTimeline(`user message chars=${text.length} preview=${preview(text, 240)}`);
        } else if (message.role === "assistant") {
          const text = messageText(message);
          const toolCalls = messageToolCalls(message);
          const calls = toolCalls
            .map((call) => `${call.name}(${preview(call.arguments, 160)})`)
            .join(", ");
          logTimeline(
            `assistant stopReason=${message.stopReason ?? "?"} textChars=${text.length} tools=[${calls}] model=${message.provider ?? "?"}/${message.model ?? "?"}`,
          );
          if (text.trim()) summary.assistantTexts.push(text);
          logTranscript(
            `\n---\n## Assistant (${new Date().toISOString()}) stop=${message.stopReason ?? "?"} ${message.provider ?? ""}/${message.model ?? ""}\n\n${text || "(no text)"}\n${
              calls ? `\nTool calls: ${calls}\n` : ""
            }`,
          );
        } else if (message.role === "custom") {
          const text = messageText(message);
          logTimeline(
            `custom message type=${message.customType ?? "?"} chars=${text.length} preview=${preview(text, 240)}`,
          );
        }
        break;
      }
      case "tool_execution_start": {
        logTimeline(`tool start ${record.toolName} ${preview(record.args, 300)}`);
        break;
      }
      case "tool_execution_end": {
        const resultText = preview(record.result?.content ?? record.result, 180);
        logTimeline(
          `tool end ${record.toolName} isError=${record.isError === true} durationMs=${record.durationMs ?? "?"} preview=${resultText}`,
        );
        summary.toolCalls.push({
          toolName: record.toolName,
          isError: record.isError === true,
          durationMs: record.durationMs,
          args: record.args,
        });
        break;
      }
      case "entry_appended": {
        const entry = record.entry ?? {};
        if (entry.type === "custom" && entry.customType === "om.checkpoint.recorded") {
          const data = entry.data ?? {};
          summary.checkpoints.push({
            id: data.id,
            sequence: data.sequence,
            source: data.source,
            cycle: data.cycle,
            coversFromId: data.coversFromId,
            coversUpToId: data.coversUpToId,
            sourceEntryCount: Array.isArray(data.sourceEntryIds)
              ? data.sourceEntryIds.length
              : undefined,
            nextActions: data.state?.nextActions,
            constraints: data.state?.constraints,
          });
          logTimeline(
            `checkpoint appended id=${data.id} seq=${data.sequence} source=${data.source} cycle=${data.cycle} covers=${data.coversFromId}..${data.coversUpToId} sources=${data.sourceEntryIds?.length ?? 0}`,
          );
        } else {
          logTimeline(
            `entry appended type=${entry.type ?? "?"} customType=${entry.customType ?? "-"}`,
          );
        }
        break;
      }
      case "compaction_start": {
        logTimeline(`compaction start reason=${record.reason}`);
        break;
      }
      case "compaction_end": {
        const result = record.result;
        const info = summarizeCompactionResult(result);
        summary.compactions.push({
          reason: record.reason,
          aborted: record.aborted,
          errorMessage: record.errorMessage,
          willRetry: record.willRetry,
          ...info,
        });
        logTimeline(
          `compaction end reason=${record.reason} aborted=${record.aborted === true} error=${record.errorMessage ?? "-"} tokensBefore=${info.tokensBefore ?? "?"} after=${info.estimatedTokensAfter ?? "?"} summaryChars=${info.summaryLength ?? 0} firstKept=${info.firstKeptEntryId ?? "?"}`,
        );
        if (typeof result?.summary === "string" && result.summary.length > 0) {
          const index = summary.compactions.length;
          const path = join(compactionDir, `compaction-${index}.md`);
          writeFileSync(path, result.summary);
          summary.compactions[index - 1].summaryPath = path;
        }
        break;
      }
      case "agent_end": {
        logTimeline(
          `agent_end messages=${Array.isArray(record.messages) ? record.messages.length : "?"} willRetry=${record.willRetry === true}`,
        );
        break;
      }
      case "agent_settled": {
        logTimeline(`agent_settled aborted=${record.aborted === true}`);
        settled = true;
        if (promptAccepted && !promptHandled) resolveSettled?.();
        break;
      }
      case "auto_retry_start":
      case "auto_retry_end":
      case "summarization_retry_scheduled":
      case "summarization_retry_finished":
      case "extension_error":
      case "extension_ui_request": {
        logTimeline(`${record.type} ${preview(record, 500)}`);
        if (record.type === "extension_error") summary.errors.push(record);
        break;
      }
      default: {
        if (
          record.type !== "message_start" &&
          record.type !== "message_update" &&
          record.type !== "turn_start"
        ) {
          logTimeline(`event ${record.type}`);
        }
        break;
      }
    }
  };

  let stdoutBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    for (;;) {
      const index = stdoutBuffer.indexOf("\n");
      if (index === -1) break;
      let line = stdoutBuffer.slice(0, index);
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      appendFileSync(eventsPath, `${line}\n`);
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        logTimeline(`non-json stdout: ${preview(line, 300)}`);
        summary.errors.push({
          type: "stdout_parse",
          line: line.slice(0, 1000),
          error: String(error),
        });
        continue;
      }
      handleEvent(record);
    }
  });

  let idleTimer;
  let maxTimer;
  let timedOut = false;
  let shuttingDown = false;
  const resetIdleTimer = () => {
    if (shuttingDown) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      const error = new Error(`Idle timeout after ${idleTimeoutMs}ms with no stdout record`);
      summary.errors.push({ type: "idle_timeout", message: error.message });
      logTimeline(error.message);
      try {
        child.stdin.write(`${JSON.stringify({ id: "abort-timeout", type: "abort" })}\n`);
      } catch {
        // ignore
      }
      setTimeout(() => child.kill("SIGTERM"), 1000).unref();
      fatalError ??= error;
      resolveSettled?.();
    }, idleTimeoutMs);
  };
  child.stdout.on("data", resetIdleTimer);
  resetIdleTimer();
  maxTimer = setTimeout(() => {
    timedOut = true;
    const error = new Error(`Max runtime exceeded (${maxRuntimeMs}ms)`);
    summary.errors.push({ type: "max_runtime", message: error.message });
    logTimeline(error.message);
    fatalError ??= error;
    resolveSettled?.();
    child.kill("SIGTERM");
  }, maxRuntimeMs);

  const cleanup = async () => {
    shuttingDown = true;
    child.stdout.removeListener("data", resetIdleTimer);
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        resolveExit();
      }, 8000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  };

  try {
    const stateBeforeReq = send({ type: "get_state" });
    const stateBeforeResp = await stateBeforeReq.promise;
    if (stateBeforeResp.success) {
      summary.stateBefore = stateBeforeResp.data;
      logTimeline(
        `state before sessionId=${stateBeforeResp.data?.sessionId} file=${stateBeforeResp.data?.sessionFile}`,
      );
    }

    const promptReq = send({ type: "prompt", message: prompt }, maxRuntimeMs);
    await promptReq.promise;
    if (!fatalError) {
      await settledPromise;
      if (!timedOut && promptAccepted && !promptHandled) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    if (!timedOut) {
      const stateAfterReq = send({ type: "get_state" }, 30_000);
      const stateAfterResp = await stateAfterReq.promise.catch((error) => {
        summary.errors.push({ type: "state_after", message: String(error) });
        return undefined;
      });
      if (stateAfterResp?.success) {
        summary.stateAfter = stateAfterResp.data;
        logTimeline(
          `state after sessionId=${stateAfterResp.data?.sessionId} file=${stateAfterResp.data?.sessionFile} messages=${stateAfterResp.data?.messageCount} streaming=${stateAfterResp.data?.isStreaming} compacting=${stateAfterResp.data?.isCompacting}`,
        );
      }
    }
    if (fatalError) {
      summary.errors.push({ type: "fatal", message: fatalError.message });
    }
  } catch (error) {
    summary.errors.push({
      type: "driver",
      message: error instanceof Error ? error.message : String(error),
    });
    logTimeline(
      `driver error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  } finally {
    await cleanup();
    summary.durationMs = Date.now() - startedAt;
    summary.settled = settled;
    summary.timedOut = timedOut;
    summary.childExitCode = child.exitCode;
    summary.sessionFile = summary.stateAfter?.sessionFile ?? summary.stateBefore?.sessionFile;
    summary.sessionId = summary.stateAfter?.sessionId ?? summary.stateBefore?.sessionId;
    summary.finalAssistantText = summary.assistantTexts.at(-1);
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
    logTimeline(`summary written: ${summaryPath}`);
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: !fatalError && !timedOut && summary.errors.length === 0,
        workspace,
        sessionId: summary.sessionId,
        sessionFile: summary.sessionFile,
        outDir,
        durationMs: summary.durationMs,
        compactions: summary.compactions.length,
        checkpoints: summary.checkpoints.length,
        toolCalls: summary.toolCalls.length,
        assistantMessages: summary.assistantTexts.length,
        errors: summary.errors,
        timelinePath,
        transcriptPath,
        summaryPath,
      },
      null,
      2,
    )}\n`,
  );
  if (fatalError || timedOut || summary.errors.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
