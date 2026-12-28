import { AgentSession, type CompactionResult } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { debugLog } from "./debug-log.js";

const REGISTRY_KEY = Symbol.for("pi-blackhole:inline-compaction-adapter:v1");

interface TurnContextLike {
  messages: unknown[];
  [key: string]: unknown;
}

interface TurnLike {
  context: TurnContextLike;
}

interface NextTurnSnapshotLike {
  context?: TurnContextLike;
  [key: string]: unknown;
}

type PrepareNextTurn = (
  turn: TurnLike,
  signal: AbortSignal,
) => Promise<NextTurnSnapshotLike | undefined>;

interface AgentLike {
  state: { messages: unknown[] };
  prepareNextTurnWithContext?: PrepareNextTurn;
}

interface SessionManagerLike {
  buildSessionContext(): { messages: unknown[] };
}

export interface CompactionSettingsLike {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

export type PrepareCompactionLike = (
  pathEntries: unknown[],
  settings: CompactionSettingsLike,
) => unknown | undefined;

/**
 * The session model, as far as settings resolution cares about it. Pi resolves
 * `compaction.modelOverrides["<provider>/<id>"]` by passing the model, so a
 * probe that omits it answers a different question than the host will ask.
 */
export interface ModelLike {
  provider?: string;
  id?: string;
}

interface SettingsManagerLike {
  getCompactionSettings?(model?: ModelLike): CompactionSettingsLike;
}

interface PatchableSession {
  agent: AgentLike;
  sessionManager: SessionManagerLike;
  settingsManager?: SettingsManagerLike;
  abort(): Promise<void>;
  compact(customInstructions?: string): Promise<CompactionResult>;
  _bindExtensionCore(runner: unknown): unknown;
  _emit?(event: unknown): void;
  _compactionAbortController?: AbortController;
  _autoCompactionAbortController?: AbortController;
}

type PatchableSessionPrototype = Pick<PatchableSession, "abort" | "compact" | "_bindExtensionCore">;

interface PatchableSessionClass {
  prototype: PatchableSessionPrototype;
}

/**
 * Marks an installation as belonging to one resolved host. Its presence means
 * "use this host's helper, even if it exposes none" so a session can never
 * borrow the helper of a different host.
 */
interface HostPrepareBinding {
  prepareCompaction?: PrepareCompactionLike;
}

interface InstalledAdapter {
  status: InlineCompactionAdapterStatus;
  originalCompact?: PatchableSession["compact"];
  prototype?: PatchableSessionPrototype;
  hostBinding?: HostPrepareBinding;
}

interface SessionRecord {
  session: PatchableSession;
  originalCompact: PatchableSession["compact"];
  /** Installation that produced this record, used to detect no-op rebinds. */
  install: InstalledAdapter;
  hostBinding?: HostPrepareBinding;
}

interface AdapterRegistry {
  installs: WeakMap<object, InstalledAdapter>;
  sessions: WeakMap<object, SessionRecord>;
  refreshInstalled: WeakSet<object>;
  refreshPending: WeakSet<object>;
  compactionInFlight: WeakSet<object>;
  hostCandidateCount?: number;
  capturedSessionCount?: number;
  prepareCompaction?: PrepareCompactionLike;
  prepareCompactionSource?: string;
  prepareCompactionFailure?: string;
}

export interface InlineCompactionAdapterStatus {
  supported: boolean;
  reason?: string;
}

export interface InlineCompactionInstallOptions {
  sessionClass?: PatchableSessionClass;
  prepareCompaction?: PrepareCompactionLike;
  /**
   * Preparation helper resolved for the same host as `sessionClass`. When the
   * property is present, sessions captured from this class bind to it —
   * including an explicit `undefined`, meaning that host exposes none — so the
   * session never borrows another host's helper. Omit the property to keep the
   * shared `prepareCompaction` behavior.
   */
  hostPrepareCompaction?: PrepareCompactionLike;
}

export interface HostInlineCompactionInstallOptions {
  entrypoint?: string;
  stack?: string;
  prepareCompaction?: PrepareCompactionLike;
}

export interface PrepareCompactionStatus {
  resolved: boolean;
  source?: string;
  failure?: string;
}

/** Which of the host's two manual-compaction refusals a branch would hit. */
export type CompactionIneligibility = "already_compacted" | "too_small";

export type InlineCompaction = (
  sessionManager: object,
  customInstructions?: string,
) => Promise<CompactionResult>;

export class InlineCompactionUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InlineCompactionUnavailableError";
  }
}

function getRegistry(): AdapterRegistry {
  const host = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const existing = host[REGISTRY_KEY] as AdapterRegistry | undefined;
  if (existing) {
    existing.hostCandidateCount ??= 0;
    existing.capturedSessionCount ??= 0;
    return existing;
  }

  const registry: AdapterRegistry = {
    installs: new WeakMap(),
    sessions: new WeakMap(),
    refreshInstalled: new WeakSet(),
    refreshPending: new WeakSet(),
    compactionInFlight: new WeakSet(),
    hostCandidateCount: 0,
    capturedSessionCount: 0,
  };
  host[REGISTRY_KEY] = registry;
  return registry;
}

function maskNonCodeText(source: string): string {
  const masked = source.split("");
  const blank = (position: number) => {
    if (masked[position] !== "\n" && masked[position] !== "\r") {
      masked[position] = " ";
    }
  };

  const maskQuoted = (start: number, delimiter: string): number => {
    let index = start;
    blank(index++);
    while (index < source.length) {
      const value = source[index];
      blank(index++);
      if (value === "\\" && index < source.length) {
        blank(index++);
        continue;
      }
      if (value === delimiter) break;
    }
    return index;
  };

  const maskLineComment = (start: number): number => {
    let index = start;
    blank(index++);
    blank(index++);
    while (index < source.length && source[index] !== "\n") blank(index++);
    return index;
  };

  const maskBlockComment = (start: number): number => {
    let index = start;
    blank(index++);
    blank(index++);
    while (index < source.length) {
      const value = source[index];
      const next = source[index + 1];
      blank(index++);
      if (value === "*" && next === "/") {
        blank(index++);
        break;
      }
    }
    return index;
  };

  function maskTemplateExpression(start: number): number {
    let index = start;
    let braceDepth = 1;
    while (index < source.length && braceDepth > 0) {
      const current = source[index];
      const next = source[index + 1];
      if (current === '"' || current === "'") {
        index = maskQuoted(index, current);
        continue;
      }
      if (current === "`") {
        index = maskTemplate(index);
        continue;
      }
      if (current === "/" && next === "/") {
        index = maskLineComment(index);
        continue;
      }
      if (current === "/" && next === "*") {
        index = maskBlockComment(index);
        continue;
      }
      if (current === "{") braceDepth += 1;
      if (current === "}") braceDepth -= 1;
      blank(index++);
    }
    return index;
  }

  function maskTemplate(start: number): number {
    let index = start;
    blank(index++);
    while (index < source.length) {
      const current = source[index];
      const next = source[index + 1];
      if (current === "\\") {
        blank(index++);
        if (index < source.length) blank(index++);
        continue;
      }
      if (current === "`") {
        blank(index++);
        break;
      }
      if (current === "$" && next === "{") {
        blank(index++);
        blank(index++);
        index = maskTemplateExpression(index);
        continue;
      }
      blank(index++);
    }
    return index;
  }

  let index = 0;
  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];
    if (current === '"' || current === "'") {
      index = maskQuoted(index, current);
      continue;
    }
    if (current === "`") {
      index = maskTemplate(index);
      continue;
    }
    if (current === "/" && next === "/") {
      index = maskLineComment(index);
      continue;
    }
    if (current === "/" && next === "*") {
      index = maskBlockComment(index);
      continue;
    }
    index += 1;
  }

  return masked.join("");
}

function countMethodCalls(source: string, method: string): number {
  const pattern = new RegExp(`this\\.${method}\\s*\\(\\s*\\)`, "g");
  return source.match(pattern)?.length ?? 0;
}

const AGENT_MESSAGES_ASSIGN = /\bagent\.state\.messages\s*=/;

/**
 * `compact()` must repoint the agent at the finalized context. Pi 0.87 moved
 * that write into a helper (`_refreshFinalizedContext()`), so accept an
 * assignment found one call level deep in a method defined on the session
 * class's own prototype; a missing, inherited, or non-assigning helper still
 * fails closed.
 */
function assignsAgentMessages(source: string, prototype: PatchableSessionPrototype): boolean {
  if (AGENT_MESSAGES_ASSIGN.test(source)) return true;
  for (const match of source.matchAll(/\bthis\.([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1];
    const method: unknown = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    if (typeof method !== "function") continue;
    const methodSource = maskNonCodeText(Function.prototype.toString.call(method));
    if (AGENT_MESSAGES_ASSIGN.test(methodSource)) return true;
  }
  return false;
}

function delegatesToCapturedCompact(source: string): boolean {
  return (
    /\b[A-Za-z_$][\w$]*\s*(?:\?\.|\.)\s*(?:apply|call)\s*\(\s*this\b/.test(source) ||
    /\b[A-Za-z_$][\w$]*\s*\.\s*bind\s*\(\s*this\b/.test(source) ||
    /\bReflect\s*\.\s*apply\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*this\b/.test(source)
  );
}

/**
 * Validate the current Pi `AgentSession.compact()` contract. Returns a
 * human-readable reason when the class is unsupported so callers can report
 * why inline compaction degrades. A thin delegating wrapper installed by
 * another extension is accepted because it hides the original method; the
 * runtime quiesce invariant still verifies that the underlying compact()
 * invoked the intercepted abort hook.
 */
function validateCompactShape(prototype: PatchableSessionPrototype): string | undefined {
  if (typeof prototype.compact !== "function") {
    return "AgentSession.compact() is missing";
  }
  if (typeof prototype.abort !== "function") {
    return "AgentSession.abort() is missing";
  }
  if (typeof prototype._bindExtensionCore !== "function") {
    return "AgentSession._bindExtensionCore() is missing";
  }

  const source = maskNonCodeText(Function.prototype.toString.call(prototype.compact));
  const abortCalls = countMethodCalls(source, "abort");
  if (
    abortCalls === 1 &&
    source.includes("appendCompaction") &&
    assignsAgentMessages(source, prototype)
  ) {
    return undefined;
  }
  if (
    abortCalls === 0 &&
    !source.includes("appendCompaction") &&
    delegatesToCapturedCompact(source)
  ) {
    return undefined;
  }
  return "unsupported AgentSession.compact() shape";
}

function shadowProperty(target: object, key: string, value: unknown): () => void {
  const record = target as Record<string, unknown>;
  const ownDescriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: ownDescriptor?.enumerable ?? false,
    writable: true,
    value,
  });

  return () => {
    if (ownDescriptor) {
      Object.defineProperty(target, key, ownDescriptor);
    } else {
      delete record[key];
    }
  };
}

function installNextTurnRefresh(session: PatchableSession, registry: AdapterRegistry): void {
  const agent = session.agent;
  if (registry.refreshInstalled.has(agent)) return;

  const previous = agent.prepareNextTurnWithContext;
  agent.prepareNextTurnWithContext = async (turn, signal) => {
    const snapshot = await previous?.call(agent, turn, signal);
    if (!registry.refreshPending.has(session)) return snapshot;

    registry.refreshPending.delete(session);
    const context = snapshot?.context ?? turn.context;
    return {
      ...snapshot,
      context: {
        ...context,
        messages: session.agent.state.messages.slice(),
      },
    };
  };
  registry.refreshInstalled.add(agent);
}

function registerSession(
  session: PatchableSession,
  installed: InstalledAdapter,
  registry: AdapterRegistry,
): void {
  if (!installed.originalCompact) return;
  if (
    !session.sessionManager ||
    typeof session.sessionManager !== "object" ||
    typeof session.sessionManager.buildSessionContext !== "function"
  ) {
    return;
  }

  const previous = registry.sessions.get(session.sessionManager);
  if (
    previous &&
    previous.session === session &&
    previous.install !== installed &&
    previous.hostBinding
  ) {
    // A broader (usually inherited) patch rebound the same session after the
    // innermost patch already bound it to its own host: keep that host binding.
    // A different session using this manager, or a rebind by the same
    // installation (e.g. after the host helper was refreshed), falls through and
    // replaces the record.
    installNextTurnRefresh(session, registry);
    return;
  }

  if (!registry.sessions.has(session.sessionManager)) {
    registry.capturedSessionCount = (registry.capturedSessionCount ?? 0) + 1;
  }
  registry.sessions.set(session.sessionManager, {
    session,
    originalCompact: installed.originalCompact,
    install: installed,
    hostBinding: installed.hostBinding,
  });
  installNextTurnRefresh(session, registry);
}

function findPiPackageRoot(startPath: string): string | undefined {
  let current: string;
  try {
    current = dirname(realpathSync(startPath));
  } catch {
    return undefined;
  }

  const filesystemRoot = parse(current).root;
  while (current !== filesystemRoot) {
    const packagePath = join(current, "package.json");
    if (existsSync(packagePath)) {
      try {
        const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as {
          name?: string;
        };
        if (manifest.name === "@earendil-works/pi-coding-agent") return current;
      } catch {
        // Keep walking: an unrelated malformed package must not select a host.
      }
    }
    current = dirname(current);
  }
  return undefined;
}

export function parseHostFramePaths(stack: string): string[] {
  const paths: string[] = [];
  for (const line of stack.split("\n")) {
    const match = line.match(/\((.+):\d+:\d+\)\s*$/) ?? line.match(/\bat (.+):\d+:\d+\s*$/);
    if (!match?.[1]) continue;
    const rawPath = match[1].trim();
    if (
      !rawPath.startsWith("file://") &&
      !rawPath.startsWith("/") &&
      !rawPath.startsWith("\\\\") &&
      !/^[A-Za-z]:[\\/]/.test(rawPath)
    ) {
      continue;
    }
    try {
      paths.push(rawPath.startsWith("file://") ? fileURLToPath(rawPath) : rawPath);
    } catch {
      // Ignore malformed stack locations and continue to the CLI entrypoint.
    }
  }
  return paths;
}

function findBundledRuntimeModule(entrypoint: string, packageRoot: string): string | undefined {
  let resolvedEntrypoint: string;
  let source: string;
  try {
    resolvedEntrypoint = realpathSync(entrypoint);
    source = readFileSync(resolvedEntrypoint, "utf8");
  } catch {
    return undefined;
  }

  // Pi 0.86 wraps the bundled ESM launcher in a createRequire bootstrap. Follow
  // that local file without executing it or leaving this Pi package. A target
  // that is missing, unreadable, or out of package keeps the launcher's own
  // source, so the direct-import scan below still runs.
  const bootstrap = source.match(
    /\bcreateRequire\s*\(\s*import\.meta\.url\s*\)\s*\(\s*["'](\.[^"']+)["']\s*\)/,
  );
  if (bootstrap) {
    try {
      const runtime = realpathSync(join(dirname(resolvedEntrypoint), bootstrap[1]));
      if (findPiPackageRoot(runtime) === packageRoot) {
        const runtimeSource = readFileSync(runtime, "utf8");
        resolvedEntrypoint = runtime;
        source = runtimeSource;
      }
    } catch {
      // Keep the launcher source and fall through to the direct imports.
    }
  }

  const namedImport = /\bimport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(namedImport)) {
    const names = match[1].split(",").map((name) => name.trim().split(/\s+as\s+/)[0]);
    const specifier = match[2];
    if (!names.includes("main") || !specifier.startsWith(".")) continue;

    try {
      const candidate = realpathSync(join(dirname(resolvedEntrypoint), specifier));
      if (findPiPackageRoot(candidate) === packageRoot) return candidate;
    } catch {
      // Keep searching other named imports before falling back to dist/index.js.
    }
  }

  return undefined;
}

const RELATIVE_MODULE_SPECIFIER = /\bfrom\s*["'](\.[^"']+)["']|\bimport\s*["'](\.[^"']+)["']/g;
const EXPORTS_AGENT_SESSION =
  /^[ \t]*export\s+(?:default\s+)?(?:class|function|const|let|var)\s+AgentSession\b|^[ \t]*export\s*\{[^}]*\bAgentSession\b[^}]*\}(?!\s*from)/m;

/**
 * Follow static relative imports/exports from an already-loaded host module to
 * the module that defines `AgentSession`. Unbundled Pi's CLI points at
 * `main.js` (which exports no session), while the live session class comes
 * from a transitively imported module; importing that cached module avoids
 * loading the whole modular barrel.
 */
function findAgentSessionModule(startModule: string, packageRoot: string): string | undefined {
  let resolvedStart: string;
  try {
    resolvedStart = realpathSync(startModule);
  } catch {
    return undefined;
  }

  const queue = [resolvedStart];
  const visited = new Set<string>();
  for (let index = 0; index < queue.length && index < 512; index += 1) {
    const modulePath = queue[index];
    if (visited.has(modulePath)) continue;
    visited.add(modulePath);
    if (!isWithinDirectory(modulePath, packageRoot)) continue;

    let source: string;
    try {
      source = readFileSync(modulePath, "utf8");
    } catch {
      continue;
    }
    if (EXPORTS_AGENT_SESSION.test(source)) return modulePath;

    for (const match of source.matchAll(RELATIVE_MODULE_SPECIFIER)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      let target: string;
      try {
        target = realpathSync(join(dirname(modulePath), specifier));
      } catch {
        continue;
      }
      if (!isWithinDirectory(target, packageRoot) || visited.has(target)) continue;
      queue.push(target);
    }
  }
  return undefined;
}

/**
 * Resolve the host's `prepareCompaction` once per package root. The shared
 * registry entry keeps the single-host diagnostics contract; the returned map
 * lets each installed host bind the helper it actually owns.
 */
async function resolveHostPrepareCompaction(
  packageRoots: Iterable<string>,
  registry: AdapterRegistry,
): Promise<Map<string, PrepareCompactionLike | undefined>> {
  const byRoot = new Map<string, PrepareCompactionLike | undefined>();
  const failureReasons: string[] = [];
  let attemptedPaths = false;
  let firstResolved: { prepare: PrepareCompactionLike; source: string } | undefined;

  for (const packageRoot of packageRoots) {
    let resolvedForRoot: PrepareCompactionLike | undefined;
    for (const subpath of [
      join("dist", "core", "compaction", "index.js"),
      join("dist", "core", "compaction", "compaction.js"),
    ]) {
      const fullPath = join(packageRoot, subpath);
      if (existsSync(fullPath)) {
        attemptedPaths = true;
        try {
          const compModule = (await import(pathToFileURL(fullPath).href)) as {
            prepareCompaction?: PrepareCompactionLike;
          };
          if (typeof compModule.prepareCompaction === "function") {
            resolvedForRoot = compModule.prepareCompaction;
            firstResolved ??= { prepare: resolvedForRoot, source: fullPath };
            break;
          }
          failureReasons.push(`${fullPath}: prepareCompaction is not a function`);
        } catch (error) {
          failureReasons.push(
            `${fullPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    byRoot.set(packageRoot, resolvedForRoot);
  }

  if (registry.prepareCompaction && registry.prepareCompactionSource !== "injected") {
    // A real host helper is already recorded; keep its diagnostics untouched.
    return byRoot;
  }

  if (firstResolved) {
    registry.prepareCompaction = firstResolved.prepare;
    registry.prepareCompactionSource = firstResolved.source;
    registry.prepareCompactionFailure = undefined;
    debugLog("inline_compaction.prepare_compaction", {
      resolved: true,
      source: firstResolved.source,
    });
    return byRoot;
  }

  const failure =
    failureReasons.length > 0
      ? failureReasons.join("; ")
      : attemptedPaths
        ? "compaction module found but prepareCompaction was not exported"
        : "no candidate compaction module paths found";
  registry.prepareCompactionFailure = failure;
  debugLog("inline_compaction.prepare_compaction", {
    resolved: false,
    failure,
  });
  return byRoot;
}

function isWithinDirectory(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function installHostInlineCompactionAdapter(
  options: HostInlineCompactionInstallOptions = {},
): Promise<InlineCompactionAdapterStatus> {
  const packageRoots = new Set<string>();
  const authoritativeRoots = new Set<string>();
  const hostPaths = new Set<string>();
  const stackHostPaths = new Set<string>();
  const stack = options.stack ?? new Error().stack ?? "";
  for (const framePath of parseHostFramePaths(stack)) {
    hostPaths.add(framePath);
    stackHostPaths.add(framePath);
  }

  const entrypoint = options.entrypoint ?? process.argv[1];
  if (entrypoint) hostPaths.add(entrypoint);

  for (const hostPath of hostPaths) {
    const root = findPiPackageRoot(hostPath);
    if (!root) continue;
    packageRoots.add(root);
    let resolvedHostPath = hostPath;
    try {
      resolvedHostPath = realpathSync(hostPath);
    } catch {
      // Keep the supplied path; only an actual dist/bundle path selects the bundled host.
    }
    if (isWithinDirectory(resolvedHostPath, join(root, "dist", "bundle"))) {
      authoritativeRoots.add(root);
    }
  }

  const registry = getRegistry();
  if ("prepareCompaction" in options) {
    registry.prepareCompaction = options.prepareCompaction;
    registry.prepareCompactionSource = options.prepareCompaction ? "injected" : undefined;
    registry.prepareCompactionFailure = undefined;
  }

  const prepareByRoot = await resolveHostPrepareCompaction(packageRoots, registry);

  // Fast candidates first: per package root, pi's already-loaded bundled
  // runtime chunk (cache-hit, ~0-10ms). A resolved chunk path only proves the
  // entrypoint imports *some* local module — it does not prove AgentSession is
  // exported (pi's unbundled dist/cli.js imports dist/main.js, which is not the
  // module barrel). The modular dist/index.js barrel (fresh graph, ~400-500ms)
  // is therefore tried per root only after that root's fast candidates ran.
  const fastCandidates = new Map<string, string>();
  const attemptedPaths = new Set<string>();
  for (const hostPath of hostPaths) {
    for (const packageRoot of packageRoots) {
      if (findPiPackageRoot(hostPath) !== packageRoot) continue;
      let resolvedHostPath = hostPath;
      try {
        resolvedHostPath = realpathSync(hostPath);
      } catch {
        // Keep the supplied path when it cannot be resolved.
      }
      const isBundledHostPath = isWithinDirectory(
        resolvedHostPath,
        join(packageRoot, "dist", "bundle"),
      );
      if (isBundledHostPath) {
        authoritativeRoots.add(packageRoot);
        // A stack frame from an already-loaded bundle chunk is a cache-hit
        // candidate itself, even when process.argv[1] is not Pi's CLI.
        if (stackHostPaths.has(hostPath) && !fastCandidates.has(resolvedHostPath)) {
          fastCandidates.set(resolvedHostPath, packageRoot);
          attemptedPaths.add(resolvedHostPath);
        }
      }
      const runtimeModule = findBundledRuntimeModule(hostPath, packageRoot);
      if (runtimeModule) {
        const isBundledModule = isWithinDirectory(
          runtimeModule,
          join(packageRoot, "dist", "bundle"),
        );
        if (isBundledModule) authoritativeRoots.add(packageRoot);
        const candidate = isBundledModule
          ? runtimeModule
          : (findAgentSessionModule(runtimeModule, packageRoot) ?? runtimeModule);
        if (!fastCandidates.has(candidate)) {
          fastCandidates.set(candidate, packageRoot);
          attemptedPaths.add(candidate);
        }
      } else if (!isBundledHostPath) {
        const agentModule = findAgentSessionModule(resolvedHostPath, packageRoot);
        if (agentModule && !fastCandidates.has(agentModule)) {
          fastCandidates.set(agentModule, packageRoot);
          attemptedPaths.add(agentModule);
        }
      }
    }
  }

  const failureReasons: string[] = [];
  const supportedRoots = new Set<string>();
  let supportedStatus: InlineCompactionAdapterStatus | undefined;
  let attemptedCount = 0;

  const attempt = async (modulePath: string, packageRoot: string): Promise<void> => {
    attemptedCount += 1;
    try {
      const hostModule = (await import(pathToFileURL(modulePath).href)) as {
        AgentSession?: PatchableSessionClass;
      };
      if (!hostModule.AgentSession) {
        failureReasons.push(`${modulePath}: AgentSession export missing`);
        return;
      }
      // A resolved module exporting AgentSession identifies the live host;
      // a rejected shape must not authorize loading another copy from its
      // package (the modular barrel is dead when this host runs bundled).
      authoritativeRoots.add(packageRoot);

      const status = installInlineCompactionAdapter({
        sessionClass: hostModule.AgentSession,
        hostPrepareCompaction:
          "prepareCompaction" in options
            ? options.prepareCompaction
            : prepareByRoot.get(packageRoot),
      });
      if (status.supported) {
        supportedStatus ??= status;
        supportedRoots.add(packageRoot);
      } else {
        failureReasons.push(`${modulePath}: ${status.reason ?? "unsupported"}`);
      }
    } catch (error) {
      failureReasons.push(
        `${modulePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  for (const [modulePath, packageRoot] of fastCandidates) {
    await attempt(modulePath, packageRoot);
  }

  // Same-root fallback barrel only for roots where discovery found no live
  // AgentSession module at all. Once a candidate exported AgentSession (or the
  // host runs from dist/bundle), importing the modular barrel patches an
  // unused copy, lies about support, and pays a fresh dependency graph.
  for (const packageRoot of packageRoots) {
    if (supportedRoots.has(packageRoot) || authoritativeRoots.has(packageRoot)) continue;
    const modulePath = join(packageRoot, "dist", "index.js");
    if (attemptedPaths.has(modulePath)) continue;
    attemptedPaths.add(modulePath);
    await attempt(modulePath, packageRoot);
  }
  getRegistry().hostCandidateCount = attemptedCount;

  if (supportedStatus) return supportedStatus;
  const details = failureReasons.length > 0 ? ` (${failureReasons.join("; ")})` : "";
  return {
    supported: false,
    reason:
      "Blackhole inline compaction is unavailable: host AgentSession module could not be resolved" +
      details,
  };
}

export function installInlineCompactionAdapter(
  options: InlineCompactionInstallOptions = {},
): InlineCompactionAdapterStatus {
  const sessionClass = options.sessionClass ?? (AgentSession as unknown as PatchableSessionClass);
  const prototype = sessionClass.prototype;
  const registry = getRegistry();
  if ("prepareCompaction" in options) {
    registry.prepareCompaction = options.prepareCompaction;
    registry.prepareCompactionSource = options.prepareCompaction ? "injected" : undefined;
    registry.prepareCompactionFailure = undefined;
  }
  const hostBinding =
    "hostPrepareCompaction" in options
      ? { prepareCompaction: options.hostPrepareCompaction }
      : undefined;
  const existing = registry.installs.get(prototype);
  if (existing) {
    if (hostBinding) existing.hostBinding = hostBinding;
    return existing.status;
  }

  const shapeFailure = validateCompactShape(prototype);
  if (shapeFailure) {
    const status = { supported: false, reason: shapeFailure };
    registry.installs.set(prototype, { status });
    return status;
  }

  const originalCompact = prototype.compact;
  const originalBindExtensionCore = prototype._bindExtensionCore;
  const installed: InstalledAdapter = {
    status: { supported: true },
    originalCompact,
    prototype,
    hostBinding,
  };

  prototype._bindExtensionCore = function patchedBindExtensionCore(
    this: PatchableSession,
    runner: unknown,
  ): unknown {
    registerSession(this, installed, registry);
    return originalBindExtensionCore.call(this, runner);
  };

  registry.installs.set(prototype, installed);
  return installed.status;
}

function getToolCallId(block: unknown): string | undefined {
  if (!block || typeof block !== "object") return undefined;
  const value = block as { type?: unknown; id?: unknown };
  return value.type === "toolCall" && typeof value.id === "string" ? value.id : undefined;
}

function hasTrailingUnpairedToolCall(messages: unknown[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") continue;

    const value = message as {
      role?: unknown;
      content?: unknown;
      stopReason?: unknown;
    };
    if (value.role !== "assistant") continue;

    // A non-array content means the model produced a text response and moved on;
    // any earlier unpaired tool calls were superseded by this turn.
    if (!Array.isArray(value.content)) return false;

    // Skip aborted/errored turns — Pi drops these from API replay and excludes
    // their tool calls from pending tracking (see pi-ai `transform-messages.js`).
    // Only the latest *successful* assistant tool batch can still be in flight.
    const stopReason = value.stopReason;
    if (stopReason === "error" || stopReason === "aborted") continue;

    const pending = new Set<string>();
    for (const block of value.content) {
      const id = getToolCallId(block);
      if (id) pending.add(id);
    }
    if (pending.size === 0) return false;

    for (let resultIndex = index + 1; resultIndex < messages.length; resultIndex += 1) {
      const result = messages[resultIndex];
      if (!result || typeof result !== "object") continue;
      const resultValue = result as { role?: unknown; toolCallId?: unknown };
      if (resultValue.role === "toolResult" && typeof resultValue.toolCallId === "string") {
        pending.delete(resultValue.toolCallId);
      }
    }

    // A later assistant message proves any older unmatched call was superseded,
    // not still executing. Only the newest assistant tool batch can be in flight.
    return pending.size > 0;
  }

  return false;
}

/**
 * Best-effort check for an in-flight trailing tool call on the session's
 * current projected messages. Used by callers that must avoid compacting
 * before a tool result is paired (the inline compactor repeats the check on
 * the real AgentSession messages).
 */
export function hasPendingToolCall(
  sessionManager: { buildSessionContext?: () => { messages?: unknown[] } | undefined } | undefined,
): boolean {
  try {
    const ctx = sessionManager?.buildSessionContext?.();
    return Array.isArray(ctx?.messages) && hasTrailingUnpairedToolCall(ctx.messages);
  } catch {
    return false;
  }
}

/**
 * Events `AgentSession.compact()` labels "manual" that actually describe the
 * automatic, in-run compaction Blackhole performs at an awaited turn boundary.
 *
 * Pi's public event stream (relayed verbatim by RPC/SDK clients) uses `reason`
 * to tell a user-initiated `/compact` between runs apart from an automatic
 * in-run compaction: a "manual" start opens a new turn and a "manual" end
 * closes processing. An inline attempt runs while the agent loop is still
 * open, so advertising itself as manual makes a frontend end the turn
 * mid-run. Pi's `compact()` hardcodes "manual" with no way to override it, so
 * the adapter rewrites the label for the duration of the attempt. Blackhole's
 * mid-run path is always the token-threshold trigger (Pi's own overflow path
 * enters through `_runAutoCompaction`, never this call).
 */
const INLINE_COMPACTION_REASON = "threshold" as const;

/**
 * Return `event` with its `reason` corrected for an inline compaction, or the
 * same reference when it is not a compaction-lifecycle event. Only "manual"
 * is rewritten, so a genuine overflow/threshold label is never clobbered.
 */
function relabelInlineCompactionReason(event: unknown): unknown {
  if (!event || typeof event !== "object") return event;
  const value = event as { type?: unknown; reason?: unknown; source?: unknown };
  if (value.reason !== "manual") return event;
  if (
    value.type === "compaction_start" ||
    value.type === "compaction_end" ||
    (value.type === "summarization_retry_attempt_start" && value.source === "compaction")
  ) {
    return { ...value, reason: INLINE_COMPACTION_REASON };
  }
  return event;
}

/**
 * Run Pi's native compaction pipeline at an awaited turn_end boundary without
 * aborting the active agent run. This is intentionally private to Blackhole:
 * callers must ensure all tools for the turn have completed.
 */
export async function compactInlineAtTurnBoundary(
  sessionManager: object,
  customInstructions?: string,
): Promise<CompactionResult> {
  const registry = getRegistry();
  const record = registry.sessions.get(sessionManager);
  if (!record) {
    throw new InlineCompactionUnavailableError(
      "Blackhole inline compaction is unavailable: owning AgentSession was not captured or Pi internals are unsupported" +
        ` (host candidates: ${registry.hostCandidateCount ?? 0}; captured sessions: ${registry.capturedSessionCount ?? 0})`,
    );
  }

  const { session, originalCompact } = record;
  // Use the live prototype method so wrappers installed after Blackhole keep
  // observing the call; fall back to the captured method if it disappeared.
  const liveCompact = record.install.prototype?.compact;
  const compactToRun = typeof liveCompact === "function" ? liveCompact : originalCompact;
  if (
    registry.compactionInFlight.has(session) ||
    session._compactionAbortController ||
    session._autoCompactionAbortController
  ) {
    throw new Error("Compaction already in progress");
  }

  const activeMessages = session.sessionManager.buildSessionContext().messages;
  if (hasTrailingUnpairedToolCall(activeMessages)) {
    throw new Error("Cannot compact inline while a tool call is still in flight");
  }

  registry.compactionInFlight.add(session);
  const restores: Array<() => void> = [];
  const realAbort = session.abort;
  let abortSuppressed = false;
  const messagesBefore = session.agent.state.messages;

  let result!: CompactionResult;
  let operationFailed = false;
  let operationError: unknown;
  const cleanupErrors: unknown[] = [];

  try {
    try {
      restores.push(
        shadowProperty(
          session,
          "abort",
          async function inlineAbort(this: PatchableSession): Promise<void> {
            if (!abortSuppressed) {
              abortSuppressed = true;
              return;
            }
            this._compactionAbortController?.abort();
            await realAbort.call(this);
          },
        ),
      );

      const realEmit = session._emit;
      if (typeof realEmit === "function") {
        restores.push(
          shadowProperty(
            session,
            "_emit",
            function inlineEmit(this: PatchableSession, event: unknown): void {
              realEmit.call(this, relabelInlineCompactionReason(event));
            },
          ),
        );
      }

      result = await compactToRun.call(session, customInstructions);
      // Mark the refresh before validating the quiesce invariant. If a future Pi
      // shape mutates state but does not invoke the expected hook, the error stays
      // explicit while the still-active loop is prevented from using stale context.
      registry.refreshPending.add(session);
      if (!abortSuppressed) {
        throw new InlineCompactionUnavailableError(
          "Blackhole inline compaction invariant failed: Pi quiesce hooks were not invoked as expected",
        );
      }
    } catch (error) {
      if (session.agent.state.messages !== messagesBefore) {
        registry.refreshPending.add(session);
      }
      operationFailed = true;
      operationError = error;
    }
  } finally {
    registry.compactionInFlight.delete(session);
    for (let index = restores.length - 1; index >= 0; index -= 1) {
      try {
        restores[index]();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }

  if (operationFailed) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [operationError, ...cleanupErrors],
        "Blackhole inline compaction failed and could not restore all session properties",
      );
    }
    throw operationError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      "Blackhole inline compaction could not restore all session properties",
    );
  }
  return result;
}

export function getCapturedCompactionSettings(
  sessionManager: object,
  model?: ModelLike,
): CompactionSettingsLike | undefined {
  const registry = getRegistry();
  const record = registry.sessions.get(sessionManager);
  if (record?.session?.settingsManager?.getCompactionSettings) {
    // The host resolves per-model keepRecentTokens/reserveTokens overrides only
    // when it is handed the model; asking without it silently falls back to the
    // ordinary setting and can disagree with what compact() will use.
    return record.session.settingsManager.getCompactionSettings(model);
  }
  return undefined;
}

export function getPrepareCompactionStatus(sessionManager?: object): PrepareCompactionStatus {
  const registry = getRegistry();
  const binding = sessionManager ? registry.sessions.get(sessionManager)?.hostBinding : undefined;
  if (binding) {
    // Host-bound session: report that host's own helper, not whichever host the
    // shared registry resolved first.
    return { resolved: typeof binding.prepareCompaction === "function" };
  }
  return {
    resolved: typeof registry.prepareCompaction === "function",
    source: registry.prepareCompactionSource,
    failure: registry.prepareCompactionFailure,
  };
}

/**
 * Which of the host's two manual-compaction refusals this branch would hit, or
 * `null` when it may compact.
 *
 * Pi's `compact()` throws a distinct message for each refusal — "Already
 * compacted" when the branch ends in a compaction entry, "Nothing to compact
 * (session too small)" when `prepareCompaction` finds nothing to summarize — so
 * a caller that has to report the refusal needs to tell them apart. Mirrors
 * `AgentSession.compact()`'s own discrimination rather than re-deriving it.
 *
 * Fails open (`null`) in every case where the host's answer is unknown: no
 * `prepareCompaction`, no captured session, no settings, or a throwing probe.
 */
export function getCompactionIneligibility(
  sessionManager: object,
  entries: unknown[],
  customSettings?: CompactionSettingsLike,
  model?: ModelLike,
): CompactionIneligibility | null {
  const registry = getRegistry();
  const record = registry.sessions.get(sessionManager);
  // A host-bound session uses the helper resolved for its own host — never the
  // helper another discovered host happened to resolve first.
  const prepare = record?.hostBinding
    ? record.hostBinding.prepareCompaction
    : registry.prepareCompaction;
  if (typeof prepare !== "function") {
    // Unknown host capability: do not permanently disable compaction.
    return null;
  }

  try {
    const settings = customSettings ?? getCapturedCompactionSettings(sessionManager, model);
    if (!settings) {
      // Session not captured / settings unavailable: unknown host capability, do not block.
      return null;
    }

    const prep = prepare(entries, settings);
    if (prep !== undefined) return null;
    const lastEntry = entries[entries.length - 1] as { type?: unknown } | undefined;
    return lastEntry?.type === "compaction" ? "already_compacted" : "too_small";
  } catch {
    // Fail-open on unexpected error during settings resolution or preparation check so compaction is not blocked.
    return null;
  }
}

export function isCompactionEligible(
  sessionManager: object,
  entries: unknown[],
  customSettings?: CompactionSettingsLike,
  model?: ModelLike,
): boolean {
  return getCompactionIneligibility(sessionManager, entries, customSettings, model) === null;
}
