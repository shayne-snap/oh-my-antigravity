import { appendDeliveryLogEntry, readDeliveryLog } from "./team-ops.js";
import type { TeamDeliveryLogEntry } from "./types.js";

export async function recordDeliveryOutcome(cwd: string, teamName: string, entry: Omit<TeamDeliveryLogEntry, "recorded_at" | "team_name">): Promise<TeamDeliveryLogEntry> {
  return appendDeliveryLogEntry(cwd, teamName, entry);
}

export async function listDeliveryOutcomes(cwd: string, teamName: string): Promise<TeamDeliveryLogEntry[]> {
  return readDeliveryLog(cwd, teamName);
}
