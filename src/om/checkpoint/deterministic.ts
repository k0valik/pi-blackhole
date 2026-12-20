/**
 * Deterministic runtime appendix for checkpointed compaction output:
 * actual git state, working directory, timestamp, plus deterministic
 * files/commits sections extracted from the VCC compile fallback.
 */
import { execFileSync } from "node:child_process";
import { extractSection } from "../../core/summarize.js";
import { gitEnv, loadGitFileTags } from "../../extract/git-status.js";
import type { Entry } from "../ledger/types.js";
import { nowTimestamp } from "../serialize.js";
import { renderDeterministicFiles, type DeterministicFileIndex } from "./files.js";

const MAX_GIT_SNAPSHOT_CHARS = 4_000;
const MAX_DETERMINISTIC_SECTION_CHARS = 4_000;
const MAX_STATUS_LINES = 60;
const MAX_COMMIT_LINES = 8;

function capSection(text: string, label: string): string {
  return text.length > MAX_DETERMINISTIC_SECTION_CHARS
    ? `${text.slice(0, MAX_DETERMINISTIC_SECTION_CHARS)} … [${label} truncated]`
    : text;
}

function git(args: string[], cwd: string): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: gitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2500,
      maxBuffer: 1024 * 1024,
    }).trim();
  } catch {
    return undefined;
  }
}

export function loadGitSnapshot(cwd: string): string | undefined {
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  if (!root) return undefined;
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], root) ?? "(detached)";
  const head = git(["rev-parse", "--short", "HEAD"], root) ?? "(unborn)";
  const statusRaw = git(["status", "--porcelain=v1"], root) ?? "";
  const statusLines = statusRaw ? statusRaw.split("\n").filter(Boolean) : [];
  const statusShown = statusLines.slice(0, MAX_STATUS_LINES);
  const untracked = statusShown.filter((line) => line.startsWith("?? "));
  const staged = statusShown.filter((line) => /^[MADRC]/.test(line));
  const modified = statusShown.filter((line) => !line.startsWith("?? ") && !/^[MADRC]/.test(line));
  const log = git(["log", "-n", String(MAX_COMMIT_LINES), "--oneline"], root) ?? "";
  const parts = [
    `Branch: ${branch}`,
    `HEAD: ${head}`,
    `Working tree: ${statusLines.length === 0 ? "clean" : "dirty"}`,
  ];
  if (staged.length > 0) parts.push(`Staged:\n${staged.join("\n")}`);
  if (modified.length > 0) parts.push(`Modified:\n${modified.join("\n")}`);
  if (untracked.length > 0) parts.push(`Untracked:\n${untracked.join("\n")}`);
  if (statusLines.length > statusShown.length) {
    parts.push(`(+${statusLines.length - statusShown.length} more status entries)`);
  }
  if (log) parts.push(`Recent commits:\n${log}`);
  const text = parts.join("\n");
  return text.length > MAX_GIT_SNAPSHOT_CHARS
    ? `${text.slice(0, MAX_GIT_SNAPSHOT_CHARS)} … [git state truncated]`
    : text;
}

function sectionFromVcc(summary: string, header: string): string {
  const content = extractSection(summary, header);
  return content ? `[${header}]\n${capSection(content, header)}` : "";
}

/**
 * Deterministic sections that stay valuable outside the VCC fallback:
 * touched files, commits, git state, timestamp, cwd. Everything here is
 * derived from session entries/tools or git, never from an LLM.
 */
export interface DeterministicAppendixOptions {
  cwd?: string;
  vccSummary?: string;
  gitSnapshot?: string;
  gitTags?: ReadonlyMap<string, string>;
  entries?: Entry[];
  fileIndex?: DeterministicFileIndex;
  fileMode?: "replace" | "append";
  previousFilePaths?: readonly string[];
  pinnedText?: string;
  fileMax?: number;
  fileMaxPinned?: number;
  fileMaxAnchors?: number;
}

export function buildDeterministicAppendix(input: DeterministicAppendixOptions): string {
  const parts: string[] = [];
  parts.push(`Timestamp: ${nowTimestamp()}`);
  if (input.cwd) parts.push(`Working directory: ${capSection(input.cwd, "Working directory")}`);
  const gitState = input.gitSnapshot ?? (input.cwd ? loadGitSnapshot(input.cwd) : undefined);
  if (gitState) parts.push(`Git:\n${capSection(gitState, "Git")}`);

  const hasFileInput = input.fileIndex !== undefined || (input.entries?.length ?? 0) > 0;
  const renderedFiles = hasFileInput
    ? renderDeterministicFiles({
        entries: input.entries ?? [],
        index: input.fileIndex,
        cwd: input.cwd,
        gitTags: input.gitTags ?? (input.cwd ? loadGitFileTags(input.cwd) : undefined),
        maxFiles: input.fileMax,
        maxPinned: input.fileMaxPinned,
        maxAnchors: input.fileMaxAnchors,
        mode: input.fileMode,
        pinnedText: input.pinnedText,
        previousVisiblePaths: input.previousFilePaths,
      })
    : undefined;
  if (renderedFiles?.section) {
    parts.push(renderedFiles.section);
  } else if (input.vccSummary) {
    // Fallback when no branch messages/tool calls are available: retain the
    // compiled VCC file section rather than dropping file context entirely.
    const files = sectionFromVcc(input.vccSummary, "Files And Changes");
    if (files) parts.push(files);
  }
  if (input.vccSummary) {
    const commits = sectionFromVcc(input.vccSummary, "Commits");
    if (commits) parts.push(commits);
  }
  return parts.length > 0 ? `[Deterministic State]\n${parts.join("\n\n")}` : "";
}
