import { join, resolve } from "node:path";
import { getBaseStateDir } from "../../state/paths.js";
import { TASK_ID_SAFE_PATTERN, TEAM_NAME_SAFE_PATTERN, WORKER_NAME_SAFE_PATTERN } from "../contracts.js";

export function sanitizeTeamName(raw: string): string {
  const value = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  const normalized = value || "team";
  if (!TEAM_NAME_SAFE_PATTERN.test(normalized)) throw new Error(`invalid team name: ${raw}`);
  return normalized;
}

export function assertTeamName(name: string): string {
  const normalized = name.trim();
  if (!TEAM_NAME_SAFE_PATTERN.test(normalized)) throw new Error(`team_name must match ${TEAM_NAME_SAFE_PATTERN.source}`);
  return normalized;
}

export function assertWorkerName(name: string): string {
  const normalized = name.trim();
  if (normalized !== "leader-fixed" && !WORKER_NAME_SAFE_PATTERN.test(normalized)) {
    throw new Error(`worker must match ${WORKER_NAME_SAFE_PATTERN.source}`);
  }
  return normalized;
}

export function assertTaskId(taskId: string): string {
  const normalized = taskId.trim().replace(/^task-/, "");
  if (!TASK_ID_SAFE_PATTERN.test(normalized)) throw new Error(`task_id must match ${TASK_ID_SAFE_PATTERN.source}`);
  return normalized;
}

export function teamRoot(cwd: string, teamName: string): string {
  return join(getBaseStateDir(resolve(cwd)), "team", assertTeamName(teamName));
}

export function configPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "config.json");
}

export function manifestPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "manifest.v2.json");
}

export function phasePath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "phase.json");
}

export function eventsPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "events.jsonl");
}

export function taskPath(cwd: string, teamName: string, taskId: string): string {
  return join(teamRoot(cwd, teamName), "tasks", `task-${assertTaskId(taskId)}.json`);
}

export function workerDir(cwd: string, teamName: string, worker: string): string {
  return join(teamRoot(cwd, teamName), "workers", assertWorkerName(worker));
}

export function mailboxPath(cwd: string, teamName: string, worker: string): string {
  return join(teamRoot(cwd, teamName), "mailbox", `${assertWorkerName(worker)}.json`);
}

export function dispatchPath(cwd: string, teamName: string, requestId: string): string {
  const safe = requestId.trim();
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(safe) || safe.includes("..")) throw new Error("request_id is invalid");
  return join(teamRoot(cwd, teamName), "dispatch", "requests", `${safe}.json`);
}

export function monitorSnapshotPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "monitor", "snapshot.json");
}

export function leaderAttentionPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "monitor", "leader-attention.json");
}

export function shutdownRequestPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "shutdown", "request.json");
}

export function shutdownAckPath(cwd: string, teamName: string, worker: string): string {
  return join(teamRoot(cwd, teamName), "shutdown", "acks", `${assertWorkerName(worker)}.json`);
}

export function taskApprovalPath(cwd: string, teamName: string, taskId: string): string {
  return join(teamRoot(cwd, teamName), "approvals", `task-${assertTaskId(taskId)}.json`);
}
