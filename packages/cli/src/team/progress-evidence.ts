import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { currentTaskBaselinePath } from "./current-task-baseline.js";

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseIsoMs(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

async function readJsonIfExists(path: string): Promise<Record<string, unknown> | null> {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function statMsIfExists(path: string): Promise<number> {
  if (!existsSync(path)) return Number.NaN;
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return Number.NaN;
  }
}

async function readTeamConfig(cwd: string, teamName: string): Promise<Record<string, unknown> | null> {
  const root = join(cwd, ".omagy", "state", "team", teamName);
  return await readJsonIfExists(join(root, "manifest.v2.json")) ?? await readJsonIfExists(join(root, "config.json"));
}

async function readTeamWorktreePaths(cwd: string, teamName: string): Promise<string[]> {
  const parsed = await readTeamConfig(cwd, teamName);
  const workers = Array.isArray(parsed?.workers) ? parsed.workers : [];
  const candidates = new Set<string>([resolve(cwd)]);
  for (const worker of workers) {
    if (!worker || typeof worker !== "object") continue;
    const worktreePath = safeString((worker as Record<string, unknown>).worktree_path).trim();
    const workingDir = safeString((worker as Record<string, unknown>).working_dir).trim();
    if (worktreePath) candidates.add(resolve(worktreePath));
    else if (workingDir) candidates.add(resolve(workingDir));
  }
  return [...candidates];
}

async function readLeaderAttentionProgressMs(cwd: string, teamName: string): Promise<number> {
  const attention = await readJsonIfExists(join(cwd, ".omagy", "state", "team", teamName, "monitor", "leader-attention.json"));
  return Math.max(
    parseIsoMs(attention?.last_worker_progress_at),
    parseIsoMs(attention?.last_leader_activity_at),
  );
}

async function readWorkerProgressMs(cwd: string, teamName: string): Promise<number[]> {
  const parsed = await readTeamConfig(cwd, teamName);
  const workers = Array.isArray(parsed?.workers) ? parsed.workers : [];
  return Promise.all(workers.map(async (worker) => {
    if (!worker || typeof worker !== "object") return Number.NaN;
    const name = safeString((worker as Record<string, unknown>).name).trim();
    if (!name) return Number.NaN;
    const status = await readJsonIfExists(join(cwd, ".omagy", "state", "team", teamName, "workers", name, "status.json"));
    const heartbeat = await readJsonIfExists(join(cwd, ".omagy", "state", "team", teamName, "workers", name, "heartbeat.json"));
    return Math.max(parseIsoMs(status?.updated_at), parseIsoMs(heartbeat?.last_turn_at));
  }));
}

async function readBaselineMsForPath(path: string): Promise<number> {
  return await statMsIfExists(currentTaskBaselinePath(path));
}

export async function readLatestTeamProgressEvidenceMs(cwd: string, teamName: string): Promise<number> {
  const worktreePaths = await readTeamWorktreePaths(cwd, teamName);
  const [leaderProgressMs, workerProgressMs, baselineMs] = await Promise.all([
    readLeaderAttentionProgressMs(cwd, teamName),
    readWorkerProgressMs(cwd, teamName),
    Promise.all(worktreePaths.map((worktreePath) => readBaselineMsForPath(worktreePath))),
  ]);
  const candidates = [leaderProgressMs, ...workerProgressMs, ...baselineMs].filter(Number.isFinite);
  return candidates.length > 0 ? Math.max(...candidates) : Number.NaN;
}

