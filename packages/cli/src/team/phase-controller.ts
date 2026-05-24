import { isTerminalTeamTaskStatus } from "./contracts.js";
import { listTasks, readTeamPhase, writeTeamPhase } from "./team-ops.js";
import type { TeamPhaseState } from "./types.js";

export async function reconcileTeamPhase(cwd: string, teamName: string): Promise<TeamPhaseState> {
  const tasks = await listTasks(cwd, teamName);
  const current = await readTeamPhase(cwd, teamName);
  const allTerminal = tasks.length > 0 && tasks.every((task) => isTerminalTeamTaskStatus(task.status));
  const anyFailed = tasks.some((task) => task.status === "failed");
  if (allTerminal && !anyFailed && current?.phase !== "complete") return writeTeamPhase(cwd, teamName, "complete", "all_tasks_completed");
  if (allTerminal && anyFailed && current?.phase !== "failed") return writeTeamPhase(cwd, teamName, "failed", "tasks_failed");
  return current ?? writeTeamPhase(cwd, teamName, "team-exec", "phase_initialized");
}
