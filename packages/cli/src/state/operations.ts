import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  getAllScopedStatePaths,
  getAuthoritativeActiveStateDirs,
  getBaseStateDir,
  getReadScopedStatePaths,
  getStatePath,
  resolveStateScope,
  resolveWorkingDirectoryForState,
  SUPPORTED_STATE_READ_MODES,
  validateSessionId,
  validateStateModeSegment,
  validateStrictReadableMode,
  type SupportedStateReadMode,
} from "./paths.js";
import { withModeRuntimeContext, type JsonObject } from "./mode-state-context.js";
import { reconcileWorkflowTransition, syncSkillActive, TRACKED_WORKFLOW_MODES, type TrackedWorkflowMode } from "../workflow/transition.js";
import { clearRunState, normalizeRalphStartState, normalizeUltraworkStartState, syncRunStateFromModeState, validateRalphState } from "../workflow/run-state.js";
import { validateRalphContextSnapshotPath } from "../workflow/context.js";
import { compatibilityRunOutcomeFromTerminalLifecycleOutcome, inferTerminalLifecycleOutcome } from "../workflow/run-outcome.js";

export type StateOperationName =
  | "state_read"
  | "state_write"
  | "state_clear"
  | "state_list_active"
  | "state_get_status";

export interface StateOperationResponse {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

interface StateOperationArgs extends JsonObject {
  mode?: unknown;
  workingDirectory?: unknown;
  session_id?: unknown;
  all_sessions?: unknown;
  state?: unknown;
}

const writeQueues = new Map<string, Promise<void>>();

function stringifyResponse(value: unknown): StateOperationResponse {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function errorResponse(message: string): StateOperationResponse {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function withStateWriteLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(path) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current, () => current);
  writeQueues.set(path, queued);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (writeQueues.get(path) === queued) writeQueues.delete(path);
  }
}

async function readJsonFile(path: string): Promise<JsonObject | undefined> {
  if (!existsSync(path)) return undefined;
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`state file is not a JSON object: ${path}`);
  }
  return parsed as JsonObject;
}

async function writeJsonAtomic(path: string, value: JsonObject): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tempPath, path);
}

function parseWorkingDirectory(input: StateOperationArgs): string {
  if (input.workingDirectory != null && typeof input.workingDirectory !== "string") {
    throw new Error("workingDirectory must be a string");
  }
  return resolveWorkingDirectoryForState(input.workingDirectory as string | undefined);
}

function getExplicitSessionId(input: StateOperationArgs): string | undefined {
  return validateSessionId(input.session_id);
}

function isActiveState(data: JsonObject | undefined): boolean {
  return data?.active === true;
}

function phaseOf(data: JsonObject | undefined): string | undefined {
  return typeof data?.current_phase === "string" ? data.current_phase : undefined;
}

function canonicalizeTerminalWorkflowState(data: JsonObject, now: string): JsonObject {
  const lifecycle = inferTerminalLifecycleOutcome(data, { includeQuestionEnforcement: true });
  if (!lifecycle) return data;
  return {
    ...data,
    active: false,
    lifecycle_outcome: lifecycle,
    run_outcome: compatibilityRunOutcomeFromTerminalLifecycleOutcome(lifecycle),
    completed_at: typeof data.completed_at === "string" && data.completed_at.trim() ? data.completed_at : now,
  };
}

function modeFromFileName(fileName: string): string | undefined {
  if (!fileName.endsWith("-state.json")) return undefined;
  return fileName.slice(0, -"-state.json".length);
}

async function stateRead(args: StateOperationArgs): Promise<StateOperationResponse> {
  const cwd = parseWorkingDirectory(args);
  const mode = validateStrictReadableMode(args.mode);
  const explicitSessionId = getExplicitSessionId(args);
  const paths = await getReadScopedStatePaths(mode, cwd, explicitSessionId);
  for (const path of paths) {
    const state = await readJsonFile(path);
    if (state) return stringifyResponse({ exists: true, mode, path, state });
  }
  return stringifyResponse({ exists: false, mode, paths });
}

async function stateWrite(args: StateOperationArgs): Promise<StateOperationResponse> {
  const cwd = parseWorkingDirectory(args);
  const mode = validateStateModeSegment(args.mode);
  const explicitSessionId = getExplicitSessionId(args);
  const scope = await resolveStateScope(cwd, explicitSessionId);
  const path = getStatePath(mode, cwd, scope.sessionId);
  let transitionMessage: string | undefined;

  return stringifyResponse(await withStateWriteLock(path, async () => {
    const existing = await readJsonFile(path);
    const now = new Date().toISOString();
    const { mode: _mode, workingDirectory: _workingDirectory, session_id: _sessionId, state, all_sessions: _allSessions, ...fields } = args;
    if (state != null && (typeof state !== "object" || Array.isArray(state))) {
      throw new Error("state must be a JSON object");
    }
    const rawNext: JsonObject = {
      ...(existing ?? {}),
      ...fields,
      ...((state as JsonObject | undefined) ?? {}),
      mode,
      session_id: scope.sessionId,
      active: fields.active ?? (state as JsonObject | undefined)?.active ?? true,
      updated_at: now,
    };
    if (typeof rawNext.phase === "string" && typeof rawNext.current_phase !== "string") {
      rawNext.current_phase = rawNext.phase;
    }
    const modeNormalizedNext = mode === "ralph"
      ? normalizeRalphStartState(rawNext, now)
      : mode === "ultrawork"
        ? normalizeUltraworkStartState(rawNext, now)
        : rawNext;
    const normalizedNext = (TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode)
      ? canonicalizeTerminalWorkflowState(modeNormalizedNext, now)
      : modeNormalizedNext;
    if (mode === "ralph") {
      const stateError = validateRalphState(normalizedNext);
      if (stateError) throw new Error(stateError);
      const contextError = validateRalphContextSnapshotPath(normalizedNext, cwd);
      if (contextError) throw new Error(contextError);
    }
    const next = await withModeRuntimeContext(existing, normalizedNext);
    if (next.active === true && (TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode)) {
      const transition = await reconcileWorkflowTransition(cwd, mode as TrackedWorkflowMode, scope.sessionId);
      transitionMessage = transition.transitionMessage;
    }
    await writeJsonAtomic(path, next);
    if ((TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode)) {
      await syncSkillActive(cwd, mode, next.active === true, scope.sessionId);
    }
    await syncRunStateFromModeState(mode, next, cwd, scope.sessionId, path);
    return { success: true, mode, path, scope: scope.source, ...(transitionMessage ? { transition: transitionMessage } : {}) };
  }));
}

async function unlinkIfExists(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function stateClear(args: StateOperationArgs): Promise<StateOperationResponse> {
  const cwd = parseWorkingDirectory(args);
  const mode = validateStateModeSegment(args.mode);
  const allSessions = args.all_sessions === true;

  if (allSessions) {
    const paths = await getAllScopedStatePaths(mode, cwd);
    const removed: string[] = [];
    for (const path of paths) {
      if (await unlinkIfExists(path)) removed.push(path);
    }
    return stringifyResponse({
      cleared: true,
      mode,
      all_sessions: true,
      removed,
      paths,
      warning: "all_sessions clears global and session-scoped state files",
    });
  }

  const explicitSessionId = getExplicitSessionId(args);
  const scope = await resolveStateScope(cwd, explicitSessionId);
  const path = getStatePath(mode, cwd, scope.sessionId);
  const rootPath = getStatePath(mode, cwd);
  const shouldShadowRoot =
    Boolean(scope.sessionId) &&
    path !== rootPath &&
    existsSync(rootPath) &&
    mode !== "skill-active";

  if (shouldShadowRoot) {
    const now = new Date().toISOString();
    await writeJsonAtomic(path, {
      mode,
      session_id: scope.sessionId,
      active: false,
      current_phase: "cleared",
      updated_at: now,
      completed_at: now,
    });
    if ((TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode)) {
      await syncSkillActive(cwd, mode, false, scope.sessionId);
      await clearRunState(cwd, scope.sessionId);
    }
    return stringifyResponse({ cleared: true, mode, path, shadowedRoot: true });
  }

  const removed = await unlinkIfExists(path);
  if ((TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode)) {
    await syncSkillActive(cwd, mode, false, scope.sessionId);
    await clearRunState(cwd, scope.sessionId);
  }
  return stringifyResponse({ cleared: true, mode, path, removed });
}

async function listActiveStateModes(args: StateOperationArgs): Promise<StateOperationResponse> {
  const cwd = parseWorkingDirectory(args);
  const explicitSessionId = getExplicitSessionId(args);
  const dirs = await getAuthoritativeActiveStateDirs(cwd, explicitSessionId);
  const active: Array<{ mode: SupportedStateReadMode; path: string; current_phase?: string }> = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const rawMode = modeFromFileName(entry.name);
      if (!rawMode || rawMode === "skill-active") continue;
      if (!SUPPORTED_STATE_READ_MODES.includes(rawMode as SupportedStateReadMode)) continue;
      if (seen.has(rawMode)) continue;
      const path = join(dir, entry.name);
      const data = await readJsonFile(path);
      if (!isActiveState(data)) continue;
      seen.add(rawMode);
      active.push({ mode: rawMode as SupportedStateReadMode, path, current_phase: phaseOf(data) });
    }
  }

  return stringifyResponse({ active });
}

async function listStateStatuses(args: StateOperationArgs): Promise<StateOperationResponse> {
  const cwd = parseWorkingDirectory(args);
  const explicitSessionId = getExplicitSessionId(args);
  const modes = args.mode == null ? SUPPORTED_STATE_READ_MODES : [validateStrictReadableMode(args.mode)];
  const statuses: Record<string, unknown> = {};

  for (const mode of modes) {
    const paths = await getReadScopedStatePaths(mode, cwd, explicitSessionId);
    let found = false;
    for (const path of paths) {
      try {
        const data = await readJsonFile(path);
        if (!data) continue;
        statuses[mode] = {
          exists: true,
          active: isActiveState(data),
          phase: phaseOf(data),
          path,
          data,
        };
        found = true;
        break;
      } catch (error) {
        statuses[mode] = {
          exists: true,
          active: false,
          path,
          error: (error as Error).message,
        };
        found = true;
        break;
      }
    }
    if (!found) statuses[mode] = { exists: false, active: false, paths };
  }

  return stringifyResponse({ statuses });
}

export async function executeStateOperation(name: StateOperationName, args: StateOperationArgs = {}): Promise<StateOperationResponse> {
  try {
    if (name === "state_read") return await stateRead(args);
    if (name === "state_write") return await stateWrite(args);
    if (name === "state_clear") return await stateClear(args);
    if (name === "state_list_active") return await listActiveStateModes(args);
    if (name === "state_get_status") return await listStateStatuses(args);
    return errorResponse(`Unknown state operation: ${name}`);
  } catch (error) {
    return errorResponse((error as Error).message);
  }
}

export async function clearAllState(workingDirectory?: string): Promise<void> {
  const dir = getBaseStateDir(workingDirectory);
  await rm(dir, { recursive: true, force: true });
}
