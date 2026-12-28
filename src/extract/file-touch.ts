/**
 * File-touch attribution — which files did the agent actually mutate in this session?
 *
 * Ported from k0valik/pi-files-touched (files-touched-core.ts), adapted to
 * blackhole's pipeline:
 *  - operates on `Message[]` (pi-ai) instead of SessionEntry[], so it runs on
 *    the raw pre-conversion messages already available at compaction time;
 *  - the bash shell tokenizer/parser, rp/rp_exec parsing, no-op edit
 *    suppression, move redirects and path normalization are kept verbatim;
 *  - anchor-based edit tools (pi-hashline-edit-pro `replace`/`insert`) carry no
 *    path in their arguments — the resolved path is recovered from the tool
 *    result text ("Successfully replaced in <path>.", "Successfully wrote N
 *    bytes to <path>.");
 *  - no git-root/display machinery: callers get canonical paths and use their
 *    own display trimming (see src/extract/files.ts longestCommonDirPrefix).
 *
 * Runs only during compaction (via buildSections), never per tool call.
 */
import path from "node:path";

import type { Message } from "@earendil-works/pi-ai";

export type FileTouchOperation = "read" | "write" | "edit" | "move" | "delete";

export type FileTouchCounts = Record<FileTouchOperation, number>;

export interface FilesTouchedEntry {
  path: string;
  operations: Set<FileTouchOperation>;
  /** Number of observed touch events per operation. */
  counts: FileTouchCounts;
  /** Operation applied most recently — used to drop files deleted later in the session. */
  lastOperation: FileTouchOperation;
  firstTimestamp: number;
  lastTimestamp: number;
  /** Monotonic touch order (first/last event), independent of wall-clock timestamps. */
  firstSeen: number;
  lastSeen: number;
  /** Latest session-global entry indices that touched this file, oldest first. */
  sourceIndices: number[];
}

const MAX_SOURCE_INDICES_PER_FILE = 4;

function emptyTouchCounts(): FileTouchCounts {
  return { read: 0, write: 0, edit: 0, move: 0, delete: 0 };
}

type FileMove = {
  from: string;
  to: string;
  order: number;
};

type FileTrackingAction =
  | { kind: "touch"; path: string; operation: FileTouchOperation }
  | { kind: "move"; from: string; to: string };

type TrackedTouchRecord = {
  path: string;
  operation: FileTouchOperation;
  timestamp: number;
  order: number;
  sourceIndex?: number;
};

type ParsedRootPrefixedPath = {
  root: string;
  relativePath: string;
};

type RootInfo = {
  absolutePath: string;
  name: string;
};

function uniqStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    out.push(trimmed);
  }

  return out;
}

function normalizePathSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeSegments(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  const normalized = normalizePathSeparators(value);
  const segments: string[] = [];

  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
        continue;
      }
    }

    segments.push(segment);
  }

  return segments.join("/");
}

function normalizeRelativePath(value: string): string {
  return normalizeSegments(value.trim());
}

function normalizeAbsolutePath(value: string): string {
  const normalized = normalizePathSeparators(value.trim());
  const windowsMatch = normalized.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  if (windowsMatch) {
    const segments = normalizeSegments(windowsMatch[2] || "");
    return segments ? `${windowsMatch[1]}/${segments}` : `${windowsMatch[1]}/`;
  }

  const segments = normalizeSegments(normalized);
  return segments ? `/${segments}` : "/";
}

function isAbsolutePath(value: string): boolean {
  const normalized = normalizePathSeparators(value.trim());
  return normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
}

function stripReadSliceSuffix(value: string): string {
  return value.replace(/:(\d+)-(\d+)$/, "");
}

function firstDefinedString(...values: Array<unknown>): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }

  return null;
}

function parseRootPrefixedPath(value: string): ParsedRootPrefixedPath | null {
  const normalized = normalizePathSeparators(value.trim());
  if (!normalized || isAbsolutePath(normalized)) {
    return null;
  }

  const match = normalized.match(/^([^/:]+):(.*)$/);
  if (!match) {
    return null;
  }

  const root = match[1];
  if (/^[A-Za-z]$/.test(root)) {
    return null;
  }

  const relativePath = normalizeRelativePath(match[2]);
  if (!relativePath) {
    return null;
  }

  return {
    root,
    relativePath,
  };
}

function splitPathSegments(value: string): string[] {
  return normalizePathSeparators(value).split("/").filter(Boolean);
}

function deriveRootFromAbsoluteAndRelative(absPath: string, relativePath: string): string | null {
  const absSegments = splitPathSegments(normalizeAbsolutePath(absPath));
  const relSegments = splitPathSegments(normalizeRelativePath(relativePath));
  if (relSegments.length === 0 || absSegments.length <= relSegments.length) {
    return null;
  }

  for (let index = 1; index <= relSegments.length; index += 1) {
    if (absSegments[absSegments.length - index] !== relSegments[relSegments.length - index]) {
      return null;
    }
  }

  const derivedSegments = absSegments.slice(0, absSegments.length - relSegments.length);
  const firstSegment = derivedSegments[0] || "";
  if (/^[A-Za-z]:$/.test(firstSegment)) {
    return derivedSegments.join("/");
  }
  return `/${derivedSegments.join("/")}`;
}

function inferRootMappings(paths: string[]): Map<string, string> {
  const absolutePaths = uniqStrings(
    paths.filter((value) => isAbsolutePath(value)).map((value) => normalizeAbsolutePath(value)),
  );
  const rootRefs = paths
    .map((value) => parseRootPrefixedPath(value))
    .filter((value): value is ParsedRootPrefixedPath => Boolean(value));
  const scoresByRoot = new Map<string, Map<string, number>>();

  for (const ref of rootRefs) {
    const rootScores = scoresByRoot.get(ref.root) ?? new Map<string, number>();
    for (const absolutePath of absolutePaths) {
      const candidateRoot = deriveRootFromAbsoluteAndRelative(absolutePath, ref.relativePath);
      if (!candidateRoot) {
        continue;
      }

      const bonus = path.basename(candidateRoot) === ref.root ? 2 : 1;
      rootScores.set(candidateRoot, (rootScores.get(candidateRoot) ?? 0) + bonus);
    }

    scoresByRoot.set(ref.root, rootScores);
  }

  const out = new Map<string, string>();
  for (const [root, scores] of scoresByRoot) {
    const ranked = [...scores.entries()].sort((left, right) => right[1] - left[1]);
    if (ranked.length === 0) {
      continue;
    }

    if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
      continue;
    }

    out.set(root, ranked[0][0]);
  }

  return out;
}

function getCurrentRootInfo(cwd: string | null | undefined): RootInfo | null {
  if (!cwd || !isAbsolutePath(cwd)) {
    return null;
  }

  const absolutePath = normalizeAbsolutePath(cwd);
  return {
    absolutePath,
    name: path.basename(absolutePath),
  };
}

function buildRootMappings(paths: string[], currentRoot: RootInfo | null): Map<string, string> {
  const mappings = inferRootMappings(paths);
  if (currentRoot) {
    mappings.set(currentRoot.name, currentRoot.absolutePath);
  }
  return mappings;
}

function isWithinPath(filePath: string, rootPath: string): boolean {
  return filePath === rootPath || filePath.startsWith(`${rootPath}/`);
}

function findRootForAbsolutePath(
  absolutePath: string,
  rootMappings: Map<string, string>,
): { root: string; relativePath: string } | null {
  const normalizedAbsolutePath = normalizeAbsolutePath(absolutePath);
  let bestMatch: { root: string; relativePath: string; rootPathLength: number } | null = null;

  for (const [root, rootPath] of rootMappings) {
    if (!isWithinPath(normalizedAbsolutePath, rootPath) || normalizedAbsolutePath === rootPath) {
      continue;
    }

    const relativePath = normalizedAbsolutePath.slice(rootPath.length + 1);
    if (!relativePath) {
      continue;
    }

    if (!bestMatch || rootPath.length > bestMatch.rootPathLength) {
      bestMatch = { root, relativePath, rootPathLength: rootPath.length };
    }
  }

  return bestMatch ? { root: bestMatch.root, relativePath: bestMatch.relativePath } : null;
}

function normalizeTrackedPath(
  pathValue: string,
  rootMappings: Map<string, string>,
  currentRoot: RootInfo | null,
  sortedRootKeys?: string[],
): string {
  const strippedPath = stripReadSliceSuffix(pathValue.trim());
  if (!strippedPath) {
    return "";
  }

  const rootPrefixed = parseRootPrefixedPath(strippedPath);
  if (rootPrefixed) {
    return `${rootPrefixed.root}:${rootPrefixed.relativePath}`;
  }

  if (isAbsolutePath(strippedPath)) {
    const rooted = findRootForAbsolutePath(strippedPath, rootMappings);
    return rooted ? `${rooted.root}:${rooted.relativePath}` : normalizeAbsolutePath(strippedPath);
  }

  let relativePath = strippedPath;
  if (
    currentRoot &&
    (relativePath === currentRoot.name || relativePath.startsWith(`${currentRoot.name}/`))
  ) {
    relativePath =
      relativePath === currentRoot.name ? "" : relativePath.slice(currentRoot.name.length + 1);
  }

  const normalizedRelativePath = normalizeRelativePath(relativePath);
  if (!normalizedRelativePath) {
    return currentRoot?.absolutePath ?? "";
  }

  const keys =
    sortedRootKeys ?? [...rootMappings.keys()].sort((left, right) => right.length - left.length);
  const rootedRelative = keys.find((root) => normalizedRelativePath.startsWith(`${root}/`));
  if (rootedRelative) {
    return `${rootedRelative}:${normalizedRelativePath.slice(rootedRelative.length + 1)}`;
  }

  return currentRoot ? `${currentRoot.name}:${normalizedRelativePath}` : normalizedRelativePath;
}

function resolveCanonicalPath(
  canonicalPath: string,
  rootMappings: Map<string, string>,
  currentRoot: RootInfo | null,
): string {
  if (!canonicalPath) {
    return canonicalPath;
  }

  if (isAbsolutePath(canonicalPath)) {
    return normalizeAbsolutePath(canonicalPath);
  }

  const rootPrefixed = parseRootPrefixedPath(canonicalPath);
  if (rootPrefixed) {
    const rootPath =
      rootMappings.get(rootPrefixed.root) ??
      (currentRoot?.name === rootPrefixed.root ? currentRoot.absolutePath : null);
    if (!rootPath) {
      return canonicalPath;
    }

    return `${rootPath}/${rootPrefixed.relativePath}`;
  }

  const normalizedRelativePath = normalizeRelativePath(canonicalPath);
  if (!normalizedRelativePath) {
    return currentRoot?.absolutePath ?? canonicalPath;
  }

  return currentRoot
    ? `${currentRoot.absolutePath}/${normalizedRelativePath}`
    : normalizedRelativePath;
}

function resolveMoveRedirect(
  pathValue: string,
  moves: readonly FileMove[],
  touchOrder: number,
): string {
  let current = pathValue;
  const seen = new Set<string>([current]);
  for (const move of moves) {
    // A move redirects touches that happened before it. Touches after the
    // move refer to the current path (e.g. the old path recreated after a move).
    if (move.order <= touchOrder) continue;
    if (move.from === current && !seen.has(move.to)) {
      seen.add(move.to);
      current = move.to;
    }
  }
  return current;
}

function extractJsonObject(text: string, prefix: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) {
    return null;
  }

  const jsonText = trimmed.slice(prefix.length).trim();
  if (!jsonText.startsWith("{")) {
    return null;
  }

  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Like extractJsonObject but searches for the prefix anywhere in the text. */
function extractJsonObjectAnywhere(text: string, prefix: string): Record<string, unknown> | null {
  const idx = text.indexOf(prefix);
  if (idx === -1) return null;
  const after = text.slice(idx + prefix.length).trim();
  if (!after.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(after);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractFileActionsFromJson(args: Record<string, unknown>): FileTrackingAction | null {
  const action = typeof args.action === "string" ? args.action : "";
  const targetPath = typeof args.path === "string" ? args.path : null;
  const newPath = typeof args.new_path === "string" ? args.new_path : null;
  if (action === "create" && targetPath) {
    return { kind: "touch", path: targetPath, operation: "write" };
  }
  if (action === "delete" && targetPath) {
    return { kind: "touch", path: targetPath, operation: "delete" };
  }
  if (action === "move" && targetPath && newPath) {
    return { kind: "move", from: targetPath, to: newPath };
  }
  return null;
}

function actionAlreadyCaptured(
  existing: FileTrackingAction[],
  action: FileTrackingAction,
): boolean {
  for (const a of existing) {
    if (a.kind !== action.kind) continue;
    if (a.kind === "move" && action.kind === "move") {
      if (a.from === action.from && a.to === action.to) return true;
    } else if (a.kind === "touch" && action.kind === "touch") {
      if (a.path === action.path && a.operation === action.operation) return true;
    }
  }
  return false;
}

function extractCliNamedArg(cmd: string, key: string): string | null {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cmd.match(new RegExp(`(?:^|\\s)${escapedKey}=(?:"([^"]+)"|'([^']+)'|(\\S+))`));
  return firstDefinedString(...(match?.slice(1) ?? []));
}

function commandStartsWith(cmd: string, name: string): boolean {
  const trimmed = cmd.trim();
  return trimmed === name || trimmed.startsWith(`${name} `);
}

function extractReadPathFromCliCommand(cmd: string): string | null {
  const readFileMatch = cmd.match(/(?:^|\s)read_file\s+.*?\bpath=(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (readFileMatch) {
    return stripReadSliceSuffix(firstDefinedString(...readFileMatch.slice(1)) ?? "");
  }

  const simpleReadMatch = cmd.match(/^(?:read|cat)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (simpleReadMatch) {
    return stripReadSliceSuffix(firstDefinedString(...simpleReadMatch.slice(1)) ?? "");
  }

  return null;
}

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  const flush = () => {
    if (current) {
      tokens.push(current);
      current = "";
    }
  };

  for (let index = 0; index < cmd.length; index += 1) {
    const char = cmd[index];
    const next = cmd[index + 1] ?? "";

    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (quote) {
      if (quote === '"' && char === "\\") {
        escaped = true;
        continue;
      }

      if (char === quote) {
        quote = null;
        continue;
      }

      current += char;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (char === "\r" || char === "\n") {
      flush();
      tokens.push(";");
      if (char === "\r" && next === "\n") {
        index += 1;
      }
      continue;
    }

    if (/\s/.test(char)) {
      flush();
      continue;
    }

    if (char === ";") {
      flush();
      tokens.push(char);
      continue;
    }

    if ((char === "&" || char === "|") && next === char) {
      flush();
      tokens.push(char + next);
      index += 1;
      continue;
    }

    if (char === "&" || char === "|") {
      flush();
      tokens.push(char);
      continue;
    }

    current += char;
  }

  flush();
  return tokens;
}

function splitShellCommands(cmd: string): string[][] {
  const commands: string[][] = [];
  let current: string[] = [];

  for (const token of tokenizeShellCommand(cmd)) {
    if (token === ";" || token === "&&" || token === "||" || token === "|" || token === "&") {
      if (current.length > 0) {
        commands.push(current);
        current = [];
      }
      continue;
    }

    current.push(token);
  }

  if (current.length > 0) {
    commands.push(current);
  }

  return commands;
}

function stripShellCommandWrappers(tokens: string[]): string[] {
  let current = [...tokens];

  while (current.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(current[0])) {
    current = current.slice(1);
  }

  for (const wrapper of ["command", "env", "noglob", "sudo"]) {
    if (current[0] !== wrapper) {
      continue;
    }

    current = current.slice(1);
    while (current.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(current[0])) {
      current = current.slice(1);
    }
  }

  return current;
}

function extractShellOperands(tokens: string[]): string[] {
  const operands: string[] = [];
  let allowFlags = true;

  for (const token of tokens) {
    if (allowFlags && token === "--") {
      allowFlags = false;
      continue;
    }

    if (allowFlags && token.startsWith("-")) {
      continue;
    }

    operands.push(token);
  }

  return operands;
}

function extractHeadTailReadOperands(tokens: string[]): string[] {
  const operands: string[] = [];
  let allowFlags = true;
  let skipNextOptionValue = false;

  for (const token of tokens) {
    if (skipNextOptionValue) {
      skipNextOptionValue = false;
      continue;
    }

    if (allowFlags && token === "--") {
      allowFlags = false;
      continue;
    }

    if (
      allowFlags &&
      (token === "-n" || token === "-c" || token === "--lines" || token === "--bytes")
    ) {
      skipNextOptionValue = true;
      continue;
    }

    if (allowFlags && (token.startsWith("-") || /^[+]\d+[bcflkm]?$/.test(token))) {
      continue;
    }

    operands.push(token);
  }

  return operands;
}

function isIgnoredRedirectTarget(value: string): boolean {
  return value === "/dev/null" || value === "/dev/stderr" || value === "/dev/stdout";
}

function isLiteralShellPathOperand(value: string): boolean {
  return !/[`$]/.test(value) && !value.startsWith("<(") && !value.startsWith(">(");
}

function pushShellTouch(
  actions: FileTrackingAction[],
  pathValue: string,
  operation: FileTouchOperation,
): void {
  if (isLiteralShellPathOperand(pathValue)) {
    actions.push({ kind: "touch", path: pathValue, operation });
  }
}

function pushShellMove(actions: FileTrackingAction[], from: string, to: string): void {
  if (isLiteralShellPathOperand(from) && isLiteralShellPathOperand(to)) {
    actions.push({ kind: "move", from, to });
  }
}

function extractRedirectWriteTargets(tokens: string[], actions: FileTrackingAction[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === ">" || token === ">>" || token === "2>" || token === "2>>") {
      if (i + 1 < tokens.length && !isIgnoredRedirectTarget(tokens[i + 1])) {
        if (tokens[i + 1] === "|") {
          if (i + 2 < tokens.length && !isIgnoredRedirectTarget(tokens[i + 2])) {
            pushShellTouch(actions, tokens[i + 2], "write");
          }
          i += 2;
        } else {
          pushShellTouch(actions, tokens[i + 1], "write");
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }

    if (
      (token.startsWith(">>") || token.startsWith("2>>")) &&
      token.length > (token.startsWith("2") ? 3 : 2)
    ) {
      const target = token.slice(token.startsWith("2") ? 3 : 2);
      if (!isIgnoredRedirectTarget(target)) {
        pushShellTouch(actions, target, "write");
      }
      continue;
    }

    if (
      (token.startsWith(">") || token.startsWith("2>")) &&
      token.length > (token.startsWith("2") ? 2 : 1)
    ) {
      const target = token.slice(token.startsWith("2") ? 2 : 1);
      if (!isIgnoredRedirectTarget(target)) {
        pushShellTouch(actions, target, "write");
      }
      continue;
    }
  }
}

function looksLikeSedExpression(value: string): boolean {
  return (
    /^[sy]([^A-Za-z0-9\s]).*?\1.*?\1/.test(value) ||
    /^\/.+\//.test(value) ||
    /^\d+[,\d]*[acdipqs]?$/.test(value)
  );
}

function stripRedirectTokens(tokens: string[]): string[] {
  const result: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (
      token === ">" ||
      token === ">>" ||
      token === "2>" ||
      token === "2>>" ||
      token === ">|" ||
      token === "<"
    ) {
      i += 1;
      continue;
    }

    if (token === "<<" || token === "<<-" || token === "<<~") {
      i += 1;
      continue;
    }

    if (
      token.startsWith(">>") ||
      token.startsWith(">") ||
      token.startsWith("2>>") ||
      token.startsWith("2>") ||
      token.startsWith("<<") ||
      token.startsWith("<")
    ) {
      continue;
    }

    result.push(token);
  }

  return result;
}

function stripHeredocBodies(cmd: string): string {
  const lines = cmd.split("\n");
  const result: string[] = [];
  let terminator: string | null = null;
  let justClosedHeredoc = false;

  for (const line of lines) {
    if (terminator !== null) {
      if (line.trim() === terminator) {
        terminator = null;
        justClosedHeredoc = true;
      }
      continue;
    }

    const match = line.match(/<<-?\s*(?:['"]([\w]+)['"]|([\w]+))/);
    if (match) {
      terminator = match.at(1) ?? match.at(2) ?? null;
    }

    if (justClosedHeredoc) {
      result.push("; " + line);
      justClosedHeredoc = false;
    } else {
      result.push(line);
    }
  }

  return result.join("\n");
}

function parseBashActions(cmd: string): FileTrackingAction[] {
  const actions: FileTrackingAction[] = [];

  for (const tokens of splitShellCommands(stripHeredocBodies(cmd))) {
    extractRedirectWriteTargets(tokens, actions);

    const command = stripShellCommandWrappers(stripRedirectTokens(tokens));
    if (command.length === 0) {
      continue;
    }

    if (command[0] === "git" && command[1] === "mv") {
      const operands = extractShellOperands(command.slice(2));
      if (operands.length === 2) {
        pushShellMove(actions, operands[0], operands[1]);
      }
      continue;
    }

    if (command[0] === "git" && command[1] === "rm") {
      for (const operand of extractShellOperands(command.slice(2))) {
        pushShellTouch(actions, operand, "delete");
      }
      continue;
    }

    if (command[0] === "mv") {
      const operands = extractShellOperands(command.slice(1));
      if (operands.length === 2) {
        pushShellMove(actions, operands[0], operands[1]);
      }
      continue;
    }

    if (
      command[0] === "rm" ||
      command[0] === "trash" ||
      command[0] === "trash-put" ||
      command[0] === "unlink"
    ) {
      for (const operand of extractShellOperands(command.slice(1))) {
        pushShellTouch(actions, operand, "delete");
      }
      continue;
    }

    if (command[0] === "sed") {
      if (command.some((t) => /^-[a-z]*i/.test(t))) {
        const hasExplicitExpr = command.some((t) => t === "-e" || t === "-f");
        const operands = extractShellOperands(command.slice(1));
        const fileOperands = hasExplicitExpr ? operands : operands.slice(1);
        for (const operand of fileOperands) {
          if (!looksLikeSedExpression(operand)) {
            pushShellTouch(actions, operand, "edit");
          }
        }
      }
      continue;
    }

    if (command[0] === "cp" || command[0] === "rsync") {
      const operands = extractShellOperands(command.slice(1));
      if (operands.length >= 2) {
        pushShellTouch(actions, operands[operands.length - 1], "write");
      }
      continue;
    }

    if (command[0] === "tee") {
      for (const operand of extractShellOperands(command.slice(1))) {
        pushShellTouch(actions, operand, "write");
      }
      continue;
    }

    if (command[0] === "touch") {
      for (const operand of extractShellOperands(command.slice(1))) {
        pushShellTouch(actions, operand, "write");
      }
      continue;
    }

    if (command[0] === "patch") {
      const operands = extractShellOperands(command.slice(1));
      if (operands.length >= 1) {
        pushShellTouch(actions, operands[0], "edit");
      }
      continue;
    }

    if (command[0] === "curl") {
      for (let i = 1; i < command.length; i++) {
        if ((command[i] === "-o" || command[i] === "--output") && i + 1 < command.length) {
          pushShellTouch(actions, command[i + 1], "write");
          break;
        }
      }
      continue;
    }

    if (command[0] === "wget") {
      for (let i = 1; i < command.length; i++) {
        if ((command[i] === "-O" || command[i] === "--output-document") && i + 1 < command.length) {
          pushShellTouch(actions, command[i + 1], "write");
          break;
        }
      }
      continue;
    }

    if (command[0] === "cat") {
      for (const operand of extractShellOperands(command.slice(1))) {
        pushShellTouch(actions, operand, "read");
      }
      continue;
    }

    if (command[0] === "head" || command[0] === "tail") {
      for (const operand of extractHeadTailReadOperands(command.slice(1))) {
        pushShellTouch(actions, operand, "read");
      }
      continue;
    }
  }

  return actions;
}

function parseRpExecActions(cmd: string): FileTrackingAction[] {
  const normalized = cmd.trim();
  if (!normalized) {
    return [];
  }

  const actions: FileTrackingAction[] = [];

  // Search both per-line (common single-line JSON) and full-string
  // (multi-line JSON objects) to catch all patterns.
  const jsonSearches: Array<
    [string, (args: Record<string, unknown>) => FileTrackingAction | null]
  > = [
    [
      "call read_file",
      (args) =>
        typeof args.path === "string"
          ? {
              kind: "touch" as const,
              path: stripReadSliceSuffix(args.path),
              operation: "read" as const,
            }
          : null,
    ],
    [
      "call apply_edits",
      (args) =>
        typeof args.path === "string"
          ? { kind: "touch" as const, path: args.path, operation: "edit" as const }
          : null,
    ],
    ["call file_actions", (args) => extractFileActionsFromJson(args)],
  ];

  // Per-line: each line independently (covers >99% of real input where
  // JSON objects are single-line).
  for (const line of normalized.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    for (const [prefix, build] of jsonSearches) {
      const args = extractJsonObject(trimmedLine, prefix);
      if (args) {
        const action = build(args);
        if (action) actions.push(action);
      }
    }
  }

  // Full-string fallback: search the entire normalized input for
  // patterns that may span lines (multi-line JSON objects). Only
  // add actions not already captured by the per-line scan.
  for (const [prefix, build] of jsonSearches) {
    const args = extractJsonObjectAnywhere(normalized, prefix);
    if (args) {
      const action = build(args);
      if (action && !actionAlreadyCaptured(actions, action)) {
        actions.push(action);
      }
    }
  }

  // Also scan for CLI-style patterns (on the full string, not per-line).
  if (commandStartsWith(normalized, "apply_edits")) {
    const targetPath = extractCliNamedArg(normalized, "path");
    if (targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "edit" });
    }
  }

  if (commandStartsWith(normalized, "file_actions")) {
    const action = extractCliNamedArg(normalized, "action");
    const targetPath = extractCliNamedArg(normalized, "path");
    const newPath = extractCliNamedArg(normalized, "new_path");
    if (action === "create" && targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "write" });
    }
    if (action === "delete" && targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "delete" });
    }
    if (action === "move" && targetPath && newPath) {
      actions.push({ kind: "move", from: targetPath, to: newPath });
    }
  }

  for (const command of splitShellCommands(normalized)) {
    if (command[0] !== "file") {
      continue;
    }

    if (command[1] === "delete") {
      for (const operand of extractShellOperands(command.slice(2))) {
        actions.push({ kind: "touch", path: operand, operation: "delete" });
      }
      continue;
    }

    if (command[1] === "move") {
      const operands = extractShellOperands(command.slice(2));
      if (operands.length === 2) {
        actions.push({ kind: "move", from: operands[0], to: operands[1] });
      }
    }
  }

  const readPath = extractReadPathFromCliCommand(normalized);
  if (readPath) {
    actions.push({ kind: "touch", path: readPath, operation: "read" });
  }

  return actions;
}

const PATH_LIKE_KEYS = [
  "path",
  "file_path",
  "filePath",
  "filepath",
  "file",
  "targetPath",
  "target_path",
] as const;

const MUTATING_TOOL_NAME_RE =
  /(?:write|edit|replace|patch|apply|create|delete|remove|move|rename|update|save|insert|append|upload|put|copy|truncate)/i;
const DIRECTORY_SEARCH_TOOL_NAMES = new Set([
  "find",
  "fd",
  "glob",
  "ls",
  "list",
  "list_dir",
  "list_directory",
  "tree",
]);
const TRIVIAL_DIRECTORY_PATHS = new Set(["", ".", "./", "..", "../", "/"]);
const CONTENT_BEARING_KEYS = [
  "content",
  "contents",
  "body",
  "edits",
  "oldText",
  "newText",
  "patch",
  "diff",
  "replacement",
  "replacement_lines",
  "changes",
] as const;

function findPathLikeArg(args: Record<string, unknown>, depth = 0): string | null {
  const direct = firstDefinedString(...PATH_LIKE_KEYS.map((key) => args[key]));
  if (direct) return direct;
  if (depth >= 2) return null;
  for (const nestedKey of ["args", "input", "params", "arguments"] as const) {
    const nested = args[nestedKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const found = findPathLikeArg(nested as Record<string, unknown>, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function hasContentBearingArgs(args: Record<string, unknown>): boolean {
  for (const key of CONTENT_BEARING_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

function getTrackedToolActions(name: string, args: Record<string, unknown>): FileTrackingAction[] {
  const pathLikeArg = findPathLikeArg(args);
  const lowerName = name.toLowerCase();

  if ((lowerName === "read" || lowerName === "write" || lowerName === "edit") && pathLikeArg) {
    return [{ kind: "touch", path: pathLikeArg, operation: lowerName }];
  }

  if (name === "rp") {
    const rpCall = typeof args.call === "string" ? args.call : null;
    const rpArgs =
      args.args && typeof args.args === "object" && !Array.isArray(args.args)
        ? (args.args as Record<string, unknown>)
        : null;
    if (!rpCall || !rpArgs) {
      return [];
    }

    if (rpCall === "read_file" && typeof rpArgs.path === "string") {
      return [{ kind: "touch", path: rpArgs.path, operation: "read" }];
    }

    if (rpCall === "apply_edits" && typeof rpArgs.path === "string") {
      return [{ kind: "touch", path: rpArgs.path, operation: "edit" }];
    }

    if (rpCall === "file_actions") {
      const action = typeof rpArgs.action === "string" ? rpArgs.action : "";
      if (action === "create" && typeof rpArgs.path === "string") {
        return [{ kind: "touch", path: rpArgs.path, operation: "write" }];
      }
      if (action === "delete" && typeof rpArgs.path === "string") {
        return [{ kind: "touch", path: rpArgs.path, operation: "delete" }];
      }
      if (
        action === "move" &&
        typeof rpArgs.path === "string" &&
        typeof rpArgs.new_path === "string"
      ) {
        return [{ kind: "move", from: rpArgs.path, to: rpArgs.new_path }];
      }
    }
  }

  if (name === "rp_exec") {
    const cmd = typeof args.cmd === "string" ? args.cmd : "";
    return parseRpExecActions(cmd);
  }

  if (name === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    return parseBashActions(command);
  }

  // Directory search roots (find/ls/tree/glob) and trivial directory paths
  // are not file touches; recording them makes the deterministic file list
  // show the workspace directory as if it were a file.
  if (DIRECTORY_SEARCH_TOOL_NAMES.has(lowerName)) return [];
  if (pathLikeArg !== null && TRIVIAL_DIRECTORY_PATHS.has(pathLikeArg.trim())) return [];

  // Arbitrary MCP/custom tools: a path-like argument is evidence of a file
  // touch even when the tool name is unknown. Classify obvious mutations as
  // edits/writes; otherwise record read activity rather than dropping it.
  if (pathLikeArg) {
    const mutating = MUTATING_TOOL_NAME_RE.test(name) || hasContentBearingArgs(args);
    let operation: FileTouchOperation = "read";
    if (/delete|remove/i.test(name)) operation = "delete";
    else if (mutating && /write|create|append|upload|put|copy/i.test(name)) operation = "write";
    else if (mutating) operation = "edit";
    return [{ kind: "touch", path: pathLikeArg, operation }];
  }

  return [];
}

// ── blackhole addition: result-text path recovery ─────────────────

/**
 * Anchor-based edit tools (pi-hashline-edit-pro `replace`/`insert`) carry no
 * path in their arguments — the file is resolved from the anchor internally.
 * The tool result text is the only place the resolved path appears, in one of
 * these shapes (verified against real sessions):
 *   "Successfully replaced in /abs/path.ts. Added 1 line(s), removed 1 line(s)."
 *   "Successfully replaced 3 block(s) in src/x.ts."
 *   "Successfully wrote 18601 bytes to tests/x.ts"
 *   "No changes made to src/x.ts."  (handled by the no-op filter)
 */
const RESULT_TOUCH_PATTERNS: Array<{ re: RegExp; op: FileTouchOperation }> = [
  {
    re: /\bSuccessfully replaced (?:\d+ block\(s\) )?in (\S+?)(?:\.\s|\.$|\s|$)/,
    op: "edit",
  },
  {
    re: /\bSuccessfully inserted[^\n]*?\bin (\S+?)(?:\.\s|\.$|\s|$)/,
    op: "edit",
  },
  {
    re: /\bSuccessfully wrote (?:\d+ bytes )?to (\S+?)(?:\.\s|\.$|\s|$)/,
    op: "write",
  },
];

/** Mutating-tool name guard so bash/build output can't trigger the fallback. */
const RESULT_FALLBACK_TOOL_RE =
  /(edit|replace|insert|patch|apply|write|save|update|create|remove|delete)/i;

function extractTouchActionsFromResultText(toolName: string, text: string): FileTrackingAction[] {
  if (!RESULT_FALLBACK_TOOL_RE.test(toolName)) {
    return [];
  }

  for (const { re, op } of RESULT_TOUCH_PATTERNS) {
    const match = text.match(re);
    if (match?.[1]) {
      return [{ kind: "touch", path: match[1], operation: op }];
    }
  }

  return [];
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((block) => {
      if (typeof block === "string") {
        return block;
      }
      if (!block || typeof block !== "object") {
        return "";
      }

      return typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "";
    })
    .filter(Boolean)
    .join("\n");
}

function getToolCallId(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  return firstDefinedString(
    (value as { id?: unknown }).id,
    (value as { toolCallId?: unknown }).toolCallId,
    (value as { tool_call_id?: unknown }).tool_call_id,
    (value as { tool_use_id?: unknown }).tool_use_id,
  );
}

/**
 * No-op edit detection — extended with the real-world pi / hashline result
 * shapes ("No changes made to <path>.", "Classification: noop").
 */
const NOOP_EDIT_RE =
  /applied:\s*0|no changes applied|no changes made|nothing to (?:do|change)|classification:\s*noop/i;

/**
 * Collect the files touched (read/written/edited/moved/deleted) across the
 * given session messages. Pure — no filesystem access.
 *
 * `cwd` enables merging of relative and absolute references to the same file.
 */
export function collectFilesTouched(
  messages: Message[],
  cwd?: string | null,
  sourceIndices?: readonly (number | undefined)[],
): FilesTouchedEntry[] {
  const toolCalls = new Map<string, { actions: FileTrackingAction[]; sourceIndex?: number }>();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const msg = messages[messageIndex];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) {
      continue;
    }
    const messageSourceIndex = sourceIndices?.[messageIndex];

    for (const block of msg.content) {
      if (typeof block !== "object" || (block as { type?: unknown }).type !== "toolCall") {
        continue;
      }

      const toolCallId = getToolCallId(block);
      const toolName =
        typeof (block as { name?: unknown }).name === "string"
          ? (block as { name: string }).name
          : "";
      const args = (block as { arguments?: unknown }).arguments;
      const argObject =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      if (!toolCallId || !toolName) {
        continue;
      }

      const actions = getTrackedToolActions(toolName, argObject);
      if (actions.length > 0) {
        toolCalls.set(toolCallId, {
          actions,
          ...(messageSourceIndex !== undefined ? { sourceIndex: messageSourceIndex } : {}),
        });
      }
    }
  }

  const touches: TrackedTouchRecord[] = [];
  const moves: FileMove[] = [];
  let eventOrder = 0;

  const pushActions = (
    actions: FileTrackingAction[] | undefined,
    timestamp: number,
    skipEdit = false,
    sourceIndex?: number,
  ): void => {
    if (!actions || actions.length === 0) return;
    for (const action of actions) {
      if (action.kind === "move") {
        eventOrder += 1;
        moves.push({ from: action.from, to: action.to, order: eventOrder });
        eventOrder += 1;
        touches.push({
          path: action.to,
          operation: "move",
          timestamp,
          order: eventOrder,
          ...(sourceIndex !== undefined ? { sourceIndex } : {}),
        });
        continue;
      }
      if (skipEdit && action.operation === "edit") continue;
      eventOrder += 1;
      touches.push({
        path: action.path,
        operation: action.operation,
        timestamp,
        order: eventOrder,
        ...(sourceIndex !== undefined ? { sourceIndex } : {}),
      });
    }
  };

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const msg = messages[messageIndex];
    if (!msg) continue;
    const messageSourceIndex = sourceIndices?.[messageIndex];
    // bashExecution is a pi session role not present in pi-ai's Message union —
    // widen the role check so TS doesn't narrow it away.
    const role = (msg as { role?: string }).role;
    if (role === "bashExecution") {
      const bashMsg = msg as unknown as { command?: unknown; timestamp?: unknown };
      const command = typeof bashMsg.command === "string" ? bashMsg.command : "";
      const actions = parseBashActions(command);
      const timestamp = typeof bashMsg.timestamp === "number" ? bashMsg.timestamp : 0;
      pushActions(actions, timestamp, false, messageSourceIndex);
      continue;
    }

    if (role !== "toolResult") {
      continue;
    }
    const toolResultMsg = msg as Extract<Message, { role: "toolResult" }>;
    const timestamp = msg.timestamp ?? 0;

    // Nested calls (e.g. codemode) are bounded metadata on the result — their
    // arguments may carry paths for arbitrary MCP tools; scan those too.
    const nestedCalls = (
      toolResultMsg as unknown as {
        nestedCalls?: { calls?: Array<{ name?: unknown; arguments?: unknown; status?: unknown }> };
      }
    ).nestedCalls?.calls;
    if (Array.isArray(nestedCalls)) {
      for (const call of nestedCalls) {
        if (call?.status === "error" || typeof call?.name !== "string") continue;
        const args = call.arguments;
        if (!args || typeof args !== "object" || Array.isArray(args)) continue;
        pushActions(
          getTrackedToolActions(call.name, args as Record<string, unknown>),
          timestamp,
          false,
          messageSourceIndex,
        );
      }
    }

    if (toolResultMsg.isError) {
      continue;
    }

    const toolCallId = getToolCallId(msg);
    if (!toolCallId) {
      continue;
    }

    const toolCall = toolCalls.get(toolCallId);
    let actions = toolCall?.actions;
    let touchSourceIndex = toolCall?.sourceIndex ?? messageSourceIndex;
    let isNoOpEdit = false;

    // Only materialize tool-result content for mutating results that need
    // no-op/path recovery. A huge read result (e.g. tens of MB JSON) must
    // never be joined into a string just to discover a path we already know.
    if (actions?.some((action) => action.kind === "touch" && action.operation === "edit")) {
      const toolResultText = extractTextFromContent(msg.content);
      isNoOpEdit = NOOP_EDIT_RE.test(toolResultText);
    }

    if (
      (!actions || actions.length === 0) &&
      RESULT_FALLBACK_TOOL_RE.test(toolResultMsg.toolName)
    ) {
      const toolResultText = extractTextFromContent(msg.content);
      actions = extractTouchActionsFromResultText(toolResultMsg.toolName, toolResultText);
      isNoOpEdit = isNoOpEdit || NOOP_EDIT_RE.test(toolResultText);
      touchSourceIndex = messageSourceIndex;
    }
    if (!actions || actions.length === 0) {
      continue;
    }

    pushActions(actions, timestamp, isNoOpEdit, touchSourceIndex);
  }

  const currentRoot = getCurrentRootInfo(cwd);
  const rootMappings = buildRootMappings(
    [...touches.map((touch) => touch.path), ...moves.flatMap((move) => [move.from, move.to])],
    currentRoot,
  );
  const sortedRootKeys = [...rootMappings.keys()].sort((left, right) => right.length - left.length);

  const normalizedMoves: FileMove[] = [];
  for (const move of moves) {
    const fromPath = normalizeTrackedPath(move.from, rootMappings, currentRoot, sortedRootKeys);
    const toPath = normalizeTrackedPath(move.to, rootMappings, currentRoot, sortedRootKeys);
    if (fromPath && toPath && fromPath !== toPath) {
      normalizedMoves.push({ from: fromPath, to: toPath, order: move.order });
    }
  }

  const merged = new Map<
    string,
    {
      operations: Set<FileTouchOperation>;
      counts: FileTouchCounts;
      firstTimestamp: number;
      lastTimestamp: number;
      firstSeen: number;
      lastSeen: number;
      lastOperation: FileTouchOperation;
      sourceIndices: number[];
    }
  >();
  let order = 0;
  const addSourceIndex = (existing: { sourceIndices: number[] }, sourceIndex?: number): void => {
    if (sourceIndex === undefined) return;
    if (existing.sourceIndices[existing.sourceIndices.length - 1] === sourceIndex) return;
    existing.sourceIndices.push(sourceIndex);
    if (existing.sourceIndices.length > MAX_SOURCE_INDICES_PER_FILE) {
      existing.sourceIndices.shift();
    }
  };
  for (const touch of touches) {
    const normalizedPath = normalizeTrackedPath(
      touch.path,
      rootMappings,
      currentRoot,
      sortedRootKeys,
    );
    const canonicalPath = resolveMoveRedirect(normalizedPath, normalizedMoves, touch.order);
    if (!canonicalPath) {
      continue;
    }

    order += 1;
    const existing = merged.get(canonicalPath);
    if (existing) {
      existing.operations.add(touch.operation);
      existing.counts[touch.operation] += 1;
      existing.firstTimestamp = Math.min(existing.firstTimestamp, touch.timestamp);
      existing.lastTimestamp = Math.max(existing.lastTimestamp, touch.timestamp);
      existing.lastSeen = order;
      existing.lastOperation = touch.operation;
      addSourceIndex(existing, touch.sourceIndex);
      continue;
    }

    const counts = emptyTouchCounts();
    counts[touch.operation] = 1;
    const sourceIndicesForFile: number[] = [];
    addSourceIndex({ sourceIndices: sourceIndicesForFile }, touch.sourceIndex);
    merged.set(canonicalPath, {
      operations: new Set([touch.operation]),
      counts,
      firstTimestamp: touch.timestamp,
      lastTimestamp: touch.timestamp,
      firstSeen: order,
      lastSeen: order,
      lastOperation: touch.operation,
      sourceIndices: sourceIndicesForFile,
    });
  }

  const prepared = [...merged.entries()]
    .map(([canonicalPath, value]) => {
      const resolvedPath = resolveCanonicalPath(canonicalPath, rootMappings, currentRoot);
      return {
        path: resolvedPath,
        operations: value.operations,
        counts: value.counts,
        lastOperation: value.lastOperation,
        firstTimestamp: value.firstTimestamp,
        lastTimestamp: value.lastTimestamp,
        firstSeen: value.firstSeen,
        lastSeen: value.lastSeen,
        sourceIndices: value.sourceIndices,
      };
    })
    .sort(
      (left, right) =>
        right.lastSeen - left.lastSeen ||
        right.lastTimestamp - left.lastTimestamp ||
        left.path.localeCompare(right.path),
    );

  return prepared;
}
