import type { TeamTask, WorkerStatus } from "./types.js";

export interface RebalanceWorkerInput {
  name: string;
  role?: string;
  alive: boolean;
  status: WorkerStatus;
}

export interface RebalanceDecision {
  type: "assign" | "recommend";
  taskId?: string;
  workerName?: string;
  reason: string;
}

function depsCompleted(task: TeamTask, byId: Map<string, TeamTask>): boolean {
  const deps = task.depends_on ?? task.blocked_by ?? [];
  return deps.every((id) => byId.get(id)?.status === "completed");
}

function workerAvailable(worker: RebalanceWorkerInput): boolean {
  return worker.alive && (worker.status.state === "idle" || worker.status.state === "done" || worker.status.state === "unknown");
}

function chooseOwner(task: TeamTask, workers: RebalanceWorkerInput[], inFlight: Array<{ owner: string; role?: string }>): { worker: RebalanceWorkerInput; reason: string } {
  const load = new Map<string, number>();
  for (const item of inFlight) load.set(item.owner, (load.get(item.owner) ?? 0) + 1);
  const ranked = [...workers].sort((left, right) => {
    const roleDelta = (right.role === task.role ? 1 : 0) - (left.role === task.role ? 1 : 0);
    if (roleDelta !== 0) return roleDelta;
    const loadDelta = (load.get(left.name) ?? 0) - (load.get(right.name) ?? 0);
    if (loadDelta !== 0) return loadDelta;
    return left.name.localeCompare(right.name);
  });
  const worker = ranked[0]!;
  return {
    worker,
    reason: worker.role && worker.role === task.role ? `matches worker role ${worker.role}` : "balances current load",
  };
}

export function buildRebalanceDecisions(input: {
  tasks: TeamTask[];
  workers: RebalanceWorkerInput[];
  reclaimedTaskIds: string[];
}): RebalanceDecision[] {
  const byId = new Map(input.tasks.map((task) => [task.id, task] as const));
  const liveWorkers = input.workers.filter(workerAvailable);
  if (liveWorkers.length === 0) return [];

  const pending = input.tasks
    .filter((task) => task.status === "pending" && !task.owner && depsCompleted(task, byId))
    .sort((left, right) => {
      const reclaimedDelta = Number(!input.reclaimedTaskIds.includes(left.id)) - Number(!input.reclaimedTaskIds.includes(right.id));
      return reclaimedDelta || Number(left.id) - Number(right.id);
    });

  const inFlight = input.tasks
    .filter((task) => task.owner && task.status === "in_progress")
    .map((task) => ({ owner: task.owner as string, role: task.role }));

  return pending.map((task) => {
    const owner = chooseOwner(task, liveWorkers, inFlight);
    inFlight.push({ owner: owner.worker.name, role: task.role });
    return {
      type: "assign",
      taskId: task.id,
      workerName: owner.worker.name,
      reason: input.reclaimedTaskIds.includes(task.id)
        ? `reclaimed work is ready; ${owner.reason}`
        : `idle worker pickup; ${owner.reason}`,
    };
  });
}
