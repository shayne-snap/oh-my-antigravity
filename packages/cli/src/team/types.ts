import type { TeamDispatchRequestStatus, TeamEventType, TeamPhase, TeamTaskStatus } from "./contracts.js";
import type { TeamReminderIntent } from "./reminder-intents.js";

export interface WorkerInfo {
  name: string;
  index: number;
  role: string;
  worker_cli: "agy";
  model?: string;
  reasoning_effort?: TeamReasoningEffort;
  worker_launch_args?: string[];
  assigned_tasks: string[];
  pane_id?: string;
  pid?: number;
  working_dir?: string;
  team_state_root?: string;
  worktree_path?: string;
  worktree_repo_root?: string;
  worktree_branch_name?: string | null;
  worktree_created?: boolean;
  worktree_mode?: "disabled" | "shared" | "branch";
  worktree_base_ref?: string;
}

export type TeamReasoningEffort = "low" | "medium" | "high" | "xhigh";

export type WorkerIdentityPatch = Partial<Omit<WorkerInfo, "name" | "index" | "worker_cli">> & {
  name?: string;
  index?: number;
  worker_cli?: "agy";
};

export interface ApprovedPlanContext {
  source_path: string;
  test_spec_paths: string[];
  deep_interview_spec_paths: string[];
  command: string;
  task: string;
}

export interface TeamConfig {
  schema_version: 1;
  name: string;
  task: string;
  agent_type: string;
  worker_count: number;
  max_workers: number;
  workers: WorkerInfo[];
  created_at: string;
  tmux_session: string;
  next_task_id: number;
  leader_cwd: string;
  team_state_root: string;
  worker_launch_mode: "interactive";
  leader_pane_id: string | null;
  context_snapshot_path?: string;
  worker_agents_path?: string;
  worktree: {
    enabled: boolean;
    mode: "disabled" | "shared" | "branch";
    branch_prefix?: string;
    repo_root?: string;
    base_ref?: string;
    fallback_reason?: string;
  };
  approved_plan?: ApprovedPlanContext;
  decomposition?: TeamDecompositionMetadata;
}

export interface RepoAwareTaskHint {
  task_id?: string;
  node_id?: string;
  lane?: string;
  file_paths?: string[];
  domains?: string[];
  symbolic_depends_on?: string[];
  depends_on?: string[];
  acceptance?: string[];
  allocation_reason?: string;
  role_routing_reason?: string;
}

export interface TeamDecompositionMetadata {
  decomposition_source: "dag_sidecar" | "dag_markdown" | "repo_aware_text";
  worker_count_requested: number;
  worker_count_effective: number;
  worker_count_source?: "cli-explicit" | "plan-suggested" | "default-derived";
  ready_lane_count: number;
  useful_lane_count: number;
  dag_artifact_path?: string;
  dag_plan_slug?: string;
  dag_resolution_warning?: string;
  fallback_reason?: string;
  allocation_reasons: Record<string, string>;
  node_dependencies?: Record<string, string[]>;
  node_id_to_task_id?: Record<string, string>;
  task_hints?: Record<string, RepoAwareTaskHint>;
}

export interface TeamManifest {
  schema_version: 1;
  name: string;
  task: string;
  leader: {
    worker_id: "leader-fixed";
    session_id?: string;
    pane_id?: string;
    cwd: string;
  };
  policy: {
    display_mode: "split_pane";
    worker_launch_mode: "interactive";
    dispatch_mode: "tmux_send_keys";
    dispatch_ack_timeout_ms: number;
  };
  governance: {
    delegation_only: boolean;
    nested_teams_allowed: boolean;
    one_team_per_leader_session: boolean;
    cleanup_requires_all_workers_inactive: boolean;
  };
  tmux_session: string;
  worker_count: number;
  workers: WorkerInfo[];
  created_at: string;
}

export interface WorkerStatus {
  state: "idle" | "working" | "blocked" | "done" | "failed" | "draining" | "unknown";
  current_task_id?: string;
  reason?: string;
  updated_at: string;
}

export interface WorkerHeartbeat {
  pid: number;
  last_turn_at: string;
  turn_count: number;
  alive: boolean;
}

export interface TeamTaskClaim {
  owner: string;
  token: string;
  leased_until: string;
}

export interface TeamTask {
  id: string;
  subject: string;
  description: string;
  status: TeamTaskStatus;
  requires_code_change?: boolean;
  role?: string;
  owner?: string;
  result?: string;
  error?: string;
  blocked_by?: string[];
  depends_on?: string[];
  version: number;
  claim?: TeamTaskClaim;
  created_at: string;
  completed_at?: string;
}

export interface TeamTaskPatch {
  subject?: string;
  description?: string;
  status?: TeamTaskStatus;
  requires_code_change?: boolean;
  role?: string;
  owner?: string | null;
  result?: string;
  error?: string;
  blocked_by?: string[];
  depends_on?: string[];
}

export interface TeamMailboxMessage {
  message_id: string;
  from_worker: string;
  to_worker: string;
  body: string;
  created_at: string;
  notified_at?: string;
  delivered_at?: string;
}

export interface TeamMailbox {
  worker: string;
  messages: TeamMailboxMessage[];
}

export interface TeamDispatchRequest {
  request_id: string;
  kind: "inbox" | "mailbox" | "nudge";
  team_name: string;
  to_worker: string;
  worker_index?: number;
  pane_id?: string;
  trigger_message: string;
  message_id?: string;
  transport_preference: "tmux_send_keys";
  fallback_allowed: boolean;
  status: TeamDispatchRequestStatus;
  attempt_count: number;
  created_at: string;
  updated_at: string;
  notified_at?: string;
  delivered_at?: string;
  failed_at?: string;
  last_reason?: string;
}

export type DispatchTransport = "tmux_send_keys" | "mailbox" | "none";

export interface DispatchOutcome {
  ok: boolean;
  transport: DispatchTransport;
  reason: string;
  request_id?: string;
  message_id?: string;
  to_worker?: string;
}

export interface TeamDeliveryLogEntry {
  recorded_at: string;
  team_name: string;
  request_id?: string;
  message_id?: string;
  to_worker: string;
  transport: DispatchTransport;
  status: "queued" | "notified" | "delivered" | "failed";
  reason: string;
}

export interface TeamEvent {
  event_id: string;
  team: string;
  type: TeamEventType;
  worker: string;
  task_id?: string;
  message_id?: string | null;
  reason?: string;
  state?: WorkerStatus["state"];
  prev_state?: WorkerStatus["state"];
  created_at: string;
  metadata?: Record<string, unknown>;
}

export interface TeamMonitorSnapshotState {
  taskStatusById: Record<string, TeamTaskStatus>;
  workerAliveByName: Record<string, boolean>;
  workerStateByName: Record<string, WorkerStatus["state"]>;
  workerTurnCountByName: Record<string, number>;
  workerTaskIdByName: Record<string, string>;
  workerLastProgressAtByName?: Record<string, string>;
  lastIdleTransitionByWorkerName?: Record<string, string>;
  lastAllWorkersIdleEventAt?: string;
  mailboxNotifiedByMessageId: Record<string, string>;
  completedEventTaskIds: Record<string, boolean>;
  leaderAttention?: TeamLeaderAttentionState;
}

export interface TeamShutdownRequest {
  team_name: string;
  requested_by: string;
  force: boolean;
  reason?: string;
  requested_at: string;
}

export interface TeamShutdownAck {
  team_name: string;
  worker: string;
  status: "acknowledged";
  reason?: string;
  acknowledged_at: string;
}

export interface TeamTaskApproval {
  team_name: string;
  task_id: string;
  approved: boolean;
  approved_by: string;
  reason?: string;
  updated_at: string;
}

export interface TeamIdleState {
  team_name: string;
  idle_worker_count: number;
  idle_workers: string[];
  non_idle_workers: string[];
  all_workers_idle: boolean;
  last_idle_transition_by_worker: Record<string, string>;
  last_all_workers_idle_event?: string;
  tasks: {
    pending: number;
    blocked: number;
    in_progress: number;
    failed: number;
    non_terminal: string[];
  };
  idle: boolean;
  pending: number;
  blocked: number;
  in_progress: number;
  failed: number;
  workers: Array<{ name: string; state: WorkerStatus["state"]; alive: boolean }>;
}

export interface TeamLeaderAttentionState {
  team_name: string;
  leader_stale: boolean;
  team_stalled: boolean;
  leader_attention_reason?: string;
  reminder_intent?: TeamReminderIntent;
  attention_reasons: string[];
  stalled_workers: string[];
  stalled_for_ms: number;
  all_workers_idle: boolean;
  last_leader_activity_at?: string;
  last_worker_progress_at?: string;
  updated_at: string;
}

export interface TeamStallState {
  team_name: string;
  team_stalled: boolean;
  leader_stale: boolean;
  leader_attention_reason?: string;
  reminder_intent?: TeamReminderIntent;
  attention_reasons: string[];
  stalled_workers: string[];
  stalled_for_ms: number;
  all_workers_idle: boolean;
  pending_messages: number;
  stalled: boolean;
  stale_workers: string[];
  non_terminal_tasks: string[];
  reason?: string;
}

export interface TeamPhaseState {
  phase: TeamPhase;
  updated_at: string;
  reason?: string;
}

export type WorkerStartupEvidence = "task_claim" | "worker_progress" | "ready_prompt" | "none";

export interface TeamSnapshot {
  teamName: string;
  phase: TeamPhase;
  workers: Array<{
    name: string;
    alive: boolean;
    status: WorkerStatus;
    heartbeat: WorkerHeartbeat | null;
    assignedTasks: string[];
    turnsWithoutProgress: number;
  }>;
  tasks: {
    total: number;
    pending: number;
    blocked: number;
    in_progress: number;
    completed: number;
    failed: number;
    items: TeamTask[];
  };
  allTasksTerminal: boolean;
  deadWorkers: string[];
  nonReportingWorkers: string[];
  recommendations: string[];
  reclaimedTasks: string[];
  rebalanceDecisions: Array<{
    type: "assign" | "recommend";
    taskId?: string;
    workerName?: string;
    reason: string;
  }>;
  worktreeWarnings: string[];
  approvedPlan?: ApprovedPlanContext;
  performance?: {
    total_ms: number;
    updated_at: string;
  };
}
