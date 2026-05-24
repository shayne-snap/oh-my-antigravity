import { configPath, readTeamConfig, saveTeamConfig, withLock } from "./team-ops.js";
import type { TeamConfig, WorkerInfo } from "./types.js";

export async function scaleTeamConfig(cwd: string, teamName: string, desiredWorkerCount: number, role = "implementer"): Promise<TeamConfig> {
  if (!Number.isInteger(desiredWorkerCount) || desiredWorkerCount < 1) throw new Error("desired worker count must be a positive integer");
  return withLock(configPath(cwd, teamName), async () => {
    const config = await readTeamConfig(cwd, teamName);
    if (!config) throw new Error(`team not found: ${teamName}`);
    if (desiredWorkerCount > config.max_workers) throw new Error(`desired worker count exceeds max_workers=${config.max_workers}`);
    if (desiredWorkerCount === config.worker_count) return config;
    const nextWorkers: WorkerInfo[] = [...config.workers];
    for (let index = nextWorkers.length + 1; index <= desiredWorkerCount; index += 1) {
      nextWorkers.push({
        name: `worker-${index}`,
        index,
        role,
        worker_cli: "agy",
        assigned_tasks: [],
        working_dir: config.leader_cwd,
        team_state_root: config.team_state_root,
        worktree_mode: config.worktree.mode,
      });
    }
    const next: TeamConfig = {
      ...config,
      worker_count: desiredWorkerCount,
      workers: nextWorkers.slice(0, desiredWorkerCount),
    };
    await saveTeamConfig(cwd, next);
    return next;
  });
}
