export const TEAM_NAME_SAFE_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const WORKER_NAME_SAFE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TASK_ID_SAFE_PATTERN = /^\d{1,20}$/;

export const TEAM_TASK_STATUSES = ["pending", "blocked", "in_progress", "completed", "failed"] as const;
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number];

export const TEAM_TERMINAL_TASK_STATUSES = new Set<TeamTaskStatus>(["completed", "failed"]);
export const TEAM_TASK_STATUS_TRANSITIONS: Record<TeamTaskStatus, readonly TeamTaskStatus[]> = {
  pending: [],
  blocked: [],
  in_progress: ["completed", "failed"],
  completed: [],
  failed: [],
};

export function isTeamTaskStatus(value: unknown): value is TeamTaskStatus {
  return TEAM_TASK_STATUSES.includes(value as TeamTaskStatus);
}

export function isTerminalTeamTaskStatus(status: TeamTaskStatus): boolean {
  return TEAM_TERMINAL_TASK_STATUSES.has(status);
}

export function canTransitionTeamTaskStatus(from: TeamTaskStatus, to: TeamTaskStatus): boolean {
  return TEAM_TASK_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export const TEAM_DISPATCH_REQUEST_STATUSES = ["pending", "notified", "delivered", "failed"] as const;
export type TeamDispatchRequestStatus = (typeof TEAM_DISPATCH_REQUEST_STATUSES)[number];

export const TEAM_DISPATCH_REQUEST_STATUS_TRANSITIONS: Record<TeamDispatchRequestStatus, readonly TeamDispatchRequestStatus[]> = {
  pending: ["notified", "failed"],
  notified: ["delivered", "failed"],
  delivered: [],
  failed: [],
};

export function isTeamDispatchRequestStatus(value: unknown): value is TeamDispatchRequestStatus {
  return TEAM_DISPATCH_REQUEST_STATUSES.includes(value as TeamDispatchRequestStatus);
}

export function canTransitionTeamDispatchRequestStatus(from: TeamDispatchRequestStatus, to: TeamDispatchRequestStatus): boolean {
  return TEAM_DISPATCH_REQUEST_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export const TEAM_PHASES = ["team-plan", "team-prd", "team-exec", "team-verify", "team-fix", "complete", "failed", "cancelled"] as const;
export type TeamPhase = (typeof TEAM_PHASES)[number];

export const TEAM_EVENT_TYPES = [
  "task_completed",
  "task_failed",
  "task_reassigned",
  "worker_state_changed",
  "worker_idle",
  "worker_stopped",
  "message_received",
  "all_workers_idle",
  "shutdown_ack",
  "shutdown_gate",
  "shutdown_gate_forced",
  "team_leader_nudge",
] as const;
export type TeamEventType = (typeof TEAM_EVENT_TYPES)[number];

export const TEAM_WAKEABLE_EVENT_TYPES = new Set<TeamEventType>([
  "task_completed",
  "task_failed",
  "task_reassigned",
  "worker_state_changed",
  "worker_stopped",
  "message_received",
  "all_workers_idle",
  "team_leader_nudge",
]);

export function isWakeableTeamEventType(type: TeamEventType): boolean {
  return TEAM_WAKEABLE_EVENT_TYPES.has(type);
}
