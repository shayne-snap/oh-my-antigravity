import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { getStateFilePath } from "../state/paths.js";
import { listTasks, readTeamConfig, readTeamPhase } from "../team/state.js";
import { readModeStateRefs, readRunState, type ModeStateRef } from "../workflow/run-state.js";
import { countTasks, type HudActivityState, type HudContext, type HudPreset, type HudTeamSummary } from "./types.js";

const HUD_STATE_FILE = "hud-state.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

async function readJson<T>(path: string): Promise<T | null> {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${dirname(path)}/.${basename(path)}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function readHudActivityState(cwd: string): Promise<HudActivityState | null> {
  const state = await readJson<HudActivityState>(getStateFilePath(HUD_STATE_FILE, cwd));
  if (!state || state.version !== 1) return null;
  return state;
}

export async function recordHudActivity(
  event: HudActivityState["last_event"],
  payload: Record<string, unknown>,
  options: { mode?: string } = {},
): Promise<HudActivityState> {
  const cwd = safeString(payload.cwd) || safeString(payload.working_directory) || safeString(payload.workingDirectory) || process.cwd();
  const path = getStateFilePath(HUD_STATE_FILE, cwd);
  const previous = await readHudActivityState(cwd);
  const now = new Date().toISOString();
  const mode = options.mode ?? safeString(payload.mode);
  const next: HudActivityState = {
    version: 1,
    turn_count: Math.max(0, previous?.turn_count ?? 0) + 1,
    last_turn_at: now,
    last_event: event,
    ...(mode ? { last_mode: mode } : previous?.last_mode ? { last_mode: previous.last_mode } : {}),
  };
  await writeJsonAtomic(path, next);
  return next;
}

export function readGitBranch(cwd: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const branch = result.status === 0 ? (result.stdout ?? "").trim() : "";
  return branch || null;
}

function teamNameFromRefs(refs: ModeStateRef[]): string | undefined {
  for (const ref of refs) {
    if (ref.mode !== "team") continue;
    const name = safeString(ref.state.team_name) || safeString(ref.state.teamName) || safeString(ref.state.name);
    if (name) return name;
  }
  return undefined;
}

async function readTeamSummary(cwd: string, refs: ModeStateRef[]): Promise<HudTeamSummary | null> {
  const teamName = teamNameFromRefs(refs);
  if (!teamName) return null;
  try {
    const [config, phase, tasks] = await Promise.all([
      readTeamConfig(cwd, teamName),
      readTeamPhase(cwd, teamName),
      listTasks(cwd, teamName),
    ]);
    return {
      team_name: teamName,
      ...(phase?.phase ? { phase: phase.phase } : {}),
      ...(config?.worker_count ? { worker_count: config.worker_count } : {}),
      tasks: countTasks(tasks),
    };
  } catch {
    return { team_name: teamName };
  }
}

export function modePhase(state: Record<string, unknown>): string {
  return safeString(state.current_phase) || safeString(state.phase) || "active";
}

export function modeIteration(state: Record<string, unknown>): { iteration?: number; max_iterations?: number } {
  const iteration = finiteNumber(state.iteration);
  const maxIterations = finiteNumber(state.max_iterations);
  return {
    ...(iteration !== undefined ? { iteration } : {}),
    ...(maxIterations !== undefined ? { max_iterations: maxIterations } : {}),
  };
}

export async function readHudContext(cwd: string, preset: HudPreset): Promise<HudContext> {
  const [runState, modes, hudState] = await Promise.all([
    readRunState(cwd),
    readModeStateRefs(cwd),
    readHudActivityState(cwd),
  ]);
  return {
    command: "omagy hud",
    preset,
    cwd,
    branch: readGitBranch(cwd),
    run_state: runState,
    modes,
    team: await readTeamSummary(cwd, modes.filter((ref) => ref.state.active === true)),
    hud_state: hudState,
  };
}

export function activeModes(ctx: HudContext): ModeStateRef[] {
  return ctx.modes.filter((ref) => isRecord(ref.state) && ref.state.active === true);
}
