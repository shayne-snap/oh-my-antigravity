import { delimiter, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const STATE_MODE_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const STATE_FILE_SUFFIX = "-state.json";
const STATE_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const WORKDIR_ALLOWLIST_ENV = "OMAGY_MCP_WORKDIR_ROOTS";
const OMAGY_ROOT_ENV = "OMAGY_ROOT";
const OMAGY_STATE_ROOT_ENV = "OMAGY_STATE_ROOT";

export const SUPPORTED_STATE_READ_MODES = [
  "doctor",
  "autopilot",
  "pipeline",
  "autoresearch",
  "deep-interview",
  "plan",
  "ralplan",
  "review",
  "ultrawork",
  "ultragoal",
  "ultraqa",
  "ralph",
  "team",
  "skill-active",
] as const;

export type SupportedStateReadMode = (typeof SUPPORTED_STATE_READ_MODES)[number];
export type StateFileScope = "root" | "session";
export type StateScopeSource = "explicit" | "session" | "root";

export interface ModeStateFileRef {
  mode: string;
  path: string;
  scope: StateFileScope;
}

export interface ResolvedStateScope {
  source: StateScopeSource;
  sessionId?: string;
  stateDir: string;
}

export function validateSessionId(sessionId: unknown): string | undefined {
  if (sessionId == null) return undefined;
  if (typeof sessionId !== "string") throw new Error("session_id must be a string");
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("session_id must match ^[A-Za-z0-9_-]{1,64}$");
  }
  return sessionId;
}

export function validateStateModeSegment(mode: unknown): string {
  if (typeof mode !== "string") throw new Error("mode must be a string");
  const normalized = mode.trim();
  if (!normalized) throw new Error("mode must be a non-empty string");
  if (normalized.includes("..")) throw new Error('mode must not contain ".."');
  if (normalized.includes("/") || normalized.includes("\\")) {
    throw new Error("mode must not contain path separators");
  }
  if (!STATE_MODE_SEGMENT_PATTERN.test(normalized)) {
    throw new Error("mode must match ^[A-Za-z0-9_-]{1,64}$");
  }
  return normalized;
}

export function validateStrictReadableMode(mode: unknown): SupportedStateReadMode {
  const normalized = validateStateModeSegment(mode);
  if (!SUPPORTED_STATE_READ_MODES.includes(normalized as SupportedStateReadMode)) {
    throw new Error(`mode must be one of: ${SUPPORTED_STATE_READ_MODES.join(", ")}`);
  }
  return normalized as SupportedStateReadMode;
}

function getStateFilename(mode: string): string {
  return `${validateStateModeSegment(mode)}${STATE_FILE_SUFFIX}`;
}

export function validateStateFileName(fileName: unknown): string {
  if (typeof fileName !== "string") throw new Error("fileName must be a string");
  const normalized = fileName.trim();
  if (!normalized) throw new Error("fileName must be a non-empty string");
  if (normalized.includes("..")) throw new Error('fileName must not contain ".."');
  if (normalized.includes("/") || normalized.includes("\\")) {
    throw new Error("fileName must not contain path separators");
  }
  if (!STATE_FILE_NAME_PATTERN.test(normalized)) {
    throw new Error("fileName must match ^[A-Za-z0-9._-]{1,128}$");
  }
  return normalized;
}

function convertWindowsToWslPath(raw: string): string {
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(raw);
  if (!match) return raw;
  const drive = match[1]!.toLowerCase();
  const rest = String(match[2] || "").replace(/\\/g, "/");
  const mountRoot = `/mnt/${drive}`;
  if (!existsSync(mountRoot)) return raw;
  return rest ? `${mountRoot}/${rest}` : mountRoot;
}

function convertWslToWindowsPath(raw: string): string {
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(raw);
  if (!match) return raw;
  const drive = match[1]!.toUpperCase();
  const rest = String(match[2] || "").replace(/\//g, "\\");
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

export function resolveWorkingDirectoryForState(workingDirectory?: string): string {
  const raw = typeof workingDirectory === "string" ? workingDirectory.trim() : "";
  if (raw.includes("\0")) throw new Error("workingDirectory contains a NUL byte");
  if (!raw) return enforceWorkingDirectoryPolicy(resolvePath(process.cwd()));

  let normalized = raw;
  if (process.platform === "win32") {
    if (normalized.startsWith("/mnt/")) normalized = convertWslToWindowsPath(normalized);
  } else if (/^[a-zA-Z]:[\\/]/.test(normalized)) {
    const converted = convertWindowsToWslPath(normalized);
    if (converted === normalized) {
      throw new Error("workingDirectory Windows path is not available on this host");
    }
    normalized = converted;
  }

  if (normalized.includes("\0")) throw new Error("workingDirectory contains a NUL byte");
  return enforceWorkingDirectoryPolicy(resolvePath(normalized));
}

function canonicalizeExistingPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let current = path;
  const suffixes: string[] = [];
  while (true) {
    const parent = resolvePath(current, "..");
    if (parent === current) break;
    suffixes.unshift(current.substring(parent.length).replace(/^[\\/]+/, ""));
    current = parent;
    try {
      const realParent = realpathSync.native(current);
      return suffixes.reduce((acc, segment) => resolvePath(acc, segment), realParent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  return path;
}

function parseAllowedWorkingDirectoryRoots(): string[] {
  const raw = process.env[WORKDIR_ALLOWLIST_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const roots = raw
    .split(delimiter)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      if (part.includes("\0")) {
        throw new Error(`${WORKDIR_ALLOWLIST_ENV} contains an invalid root with a NUL byte`);
      }
      const resolvedRoot = resolvePath(part);
      const realRoot = canonicalizeExistingPath(resolvedRoot);
      if (realRoot !== resolvedRoot) {
        throw new Error(`${WORKDIR_ALLOWLIST_ENV} root "${resolvedRoot}" resolves through a symlink to "${realRoot}"`);
      }
      return realRoot;
    });
  return [...new Set(roots)];
}

function isWithinRoot(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function enforceWorkingDirectoryPolicy(resolvedWorkingDirectory: string): string {
  const roots = parseAllowedWorkingDirectoryRoots();
  if (roots.length === 0) return resolvedWorkingDirectory;
  const canonicalWorkingDirectory = canonicalizeExistingPath(resolvedWorkingDirectory);
  const allowed = roots.some((root) => isWithinRoot(canonicalWorkingDirectory, root));
  if (!allowed) {
    throw new Error(`workingDirectory "${canonicalWorkingDirectory}" is outside allowed roots (${WORKDIR_ALLOWLIST_ENV})`);
  }
  return canonicalWorkingDirectory;
}

export function getBaseStateDir(workingDirectory?: string): string {
  const rootOverride = process.env[OMAGY_ROOT_ENV]?.trim() || process.env[OMAGY_STATE_ROOT_ENV]?.trim();
  if (typeof rootOverride === "string" && rootOverride !== "") {
    try {
      return join(resolveWorkingDirectoryForState(rootOverride), ".omagy", "state");
    } catch {
      // Fall back to the caller working directory.
    }
  }
  return join(resolveWorkingDirectoryForState(workingDirectory), ".omagy", "state");
}

export function getStateDir(workingDirectory?: string, sessionId?: string): string {
  const base = getBaseStateDir(workingDirectory);
  return sessionId ? join(base, "sessions", sessionId) : base;
}

export function getStatePath(mode: string, workingDirectory?: string, sessionId?: string): string {
  return join(getStateDir(workingDirectory, sessionId), getStateFilename(mode));
}

export function getStateFilePath(fileName: string, workingDirectory?: string, sessionId?: string): string {
  return join(getStateDir(workingDirectory, sessionId), validateStateFileName(fileName));
}

function readSessionIdFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidate = env.OMAGY_SESSION_ID;
  if (typeof candidate !== "string" || candidate.trim() === "") return undefined;
  return validateSessionId(candidate.trim());
}

async function readSessionIdFromBaseStateDir(cwd: string, baseStateDir = getBaseStateDir(cwd)): Promise<string | undefined> {
  const sessionPath = join(baseStateDir, "session.json");
  if (!existsSync(sessionPath)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(sessionPath, "utf-8")) as { session_id?: unknown; working_directory?: unknown };
    const sessionId = validateSessionId(parsed.session_id);
    if (!sessionId) return undefined;
    if (typeof parsed.working_directory === "string" && resolvePath(parsed.working_directory) !== resolvePath(cwd)) {
      return undefined;
    }
    return sessionId;
  } catch {
    return undefined;
  }
}

export async function readCurrentSessionId(workingDirectory?: string): Promise<string | undefined> {
  const cwd = resolveWorkingDirectoryForState(workingDirectory);
  const envSessionId = readSessionIdFromEnvironment();
  if (envSessionId) {
    const envScopedDir = getStateDir(cwd, envSessionId);
    if (existsSync(envScopedDir)) return envSessionId;
  }
  return readSessionIdFromBaseStateDir(cwd);
}

export async function resolveStateScope(workingDirectory?: string, explicitSessionId?: string): Promise<ResolvedStateScope> {
  const validatedExplicit = validateSessionId(explicitSessionId);
  if (validatedExplicit) {
    return {
      source: "explicit",
      sessionId: validatedExplicit,
      stateDir: getStateDir(workingDirectory, validatedExplicit),
    };
  }

  const currentSessionId = await readCurrentSessionId(workingDirectory);
  if (currentSessionId) {
    return {
      source: "session",
      sessionId: currentSessionId,
      stateDir: getStateDir(workingDirectory, currentSessionId),
    };
  }

  return { source: "root", stateDir: getStateDir(workingDirectory) };
}

export async function getReadScopedStateDirs(workingDirectory?: string, explicitSessionId?: string): Promise<string[]> {
  const scope = await resolveStateScope(workingDirectory, explicitSessionId);
  if (scope.source === "root") return [scope.stateDir];
  if (scope.source === "explicit" && !existsSync(scope.stateDir)) {
    return [scope.stateDir, getBaseStateDir(workingDirectory)];
  }
  return [scope.stateDir, getBaseStateDir(workingDirectory)];
}

export async function getAuthoritativeActiveStateDirs(workingDirectory?: string, explicitSessionId?: string): Promise<string[]> {
  const scope = await resolveStateScope(workingDirectory, explicitSessionId);
  return [scope.stateDir];
}

export async function getReadScopedStatePaths(mode: string, workingDirectory?: string, explicitSessionId?: string): Promise<string[]> {
  const dirs = await getReadScopedStateDirs(workingDirectory, explicitSessionId);
  const fileName = getStateFilename(mode);
  return dirs.map((dir) => join(dir, fileName));
}

export async function getAllSessionScopedStateDirs(workingDirectory?: string): Promise<string[]> {
  const sessionsRoot = join(getBaseStateDir(workingDirectory), "sessions");
  if (!existsSync(sessionsRoot)) return [];
  const entries = await readdir(sessionsRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && SESSION_ID_PATTERN.test(entry.name))
    .map((entry) => join(sessionsRoot, entry.name));
}

export async function getAllSessionScopedStatePaths(mode: string, workingDirectory?: string): Promise<string[]> {
  const dirs = await getAllSessionScopedStateDirs(workingDirectory);
  const fileName = getStateFilename(mode);
  return dirs.map((dir) => join(dir, fileName));
}

export async function getAllScopedStatePaths(mode: string, workingDirectory?: string): Promise<string[]> {
  return [
    getStatePath(mode, workingDirectory),
    ...(await getAllSessionScopedStatePaths(mode, workingDirectory)),
  ];
}
