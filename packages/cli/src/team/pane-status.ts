import { join } from "node:path";
import { readTeamConfig, teamRoot } from "./team-ops.js";

export interface TeamPaneInspectPaths {
  team_root: string;
  monitor_snapshot: string;
  leader_attention: string;
  dispatch_requests: string;
  delivery_log: string;
  shutdown_request: string;
  worker_paths: Array<{ worker: string; status: string; heartbeat: string; inbox: string; shutdown_ack: string }>;
}

export async function inspectTeamPaneStatus(cwd: string, teamName: string): Promise<TeamPaneInspectPaths | null> {
  const config = await readTeamConfig(cwd, teamName);
  if (!config) return null;
  const root = teamRoot(cwd, teamName);
  return {
    team_root: root,
    monitor_snapshot: join(root, "monitor", "snapshot.json"),
    leader_attention: join(root, "monitor", "leader-attention.json"),
    dispatch_requests: join(root, "dispatch", "requests"),
    delivery_log: join(root, "dispatch", "delivery-log.jsonl"),
    shutdown_request: join(root, "shutdown", "request.json"),
    worker_paths: config.workers.map((worker) => ({
      worker: worker.name,
      status: join(root, "workers", worker.name, "status.json"),
      heartbeat: join(root, "workers", worker.name, "heartbeat.json"),
      inbox: join(root, "workers", worker.name, "inbox.md"),
      shutdown_ack: join(root, "shutdown", "acks", `${worker.name}.json`),
    })),
  };
}
