import {
  appendTeamEvent,
  claimTask,
  cleanupTeamState,
  createTask,
  readDeliveryLog,
  readDispatchRequest,
  listDispatchRequests,
  listTasks,
  markMailboxDelivered,
  markMailboxNotified,
  readMailbox,
  readIdleState,
  readMonitorSnapshot,
  readShutdownAck,
  readShutdownRequest,
  readStallState,
  readTask,
  readTaskApproval,
  readTeamConfig,
  readTeamEvents,
  readTeamManifest,
  readWorkerHeartbeat,
  readWorkerStatus,
  releaseTaskClaim,
  sendMessage,
  transitionTaskStatus,
  updateTask,
  updateWorkerHeartbeat,
  writeWorkerIdentity,
  waitForTeamEvent,
  writeMonitorSnapshot,
  writeShutdownAck,
  writeShutdownRequest,
  writeTaskApproval,
  writeWorkerInbox,
  writeWorkerStatus,
} from "./team-ops.js";
import { diagnoseTeam, scaleTeamRuntime, shutdownTeam } from "./runtime.js";
import { inspectTeamPaneStatus } from "./pane-status.js";
import { isTeamTaskStatus, type TeamTaskStatus } from "./contracts.js";
import { readCurrentTaskBaseline } from "./current-task-baseline.js";
import { readLatestTeamProgressEvidenceMs } from "./progress-evidence.js";
import { readPersistedApprovedTeamExecutionBinding } from "./approved-execution.js";

export const TEAM_API_OPERATIONS = [
  "send-message",
  "broadcast",
  "mailbox-list",
  "mailbox-mark-delivered",
  "mailbox-mark-notified",
  "create-task",
  "read-task",
  "list-tasks",
  "update-task",
  "claim-task",
  "transition-task-status",
  "release-task-claim",
  "read-config",
  "read-manifest",
  "read-worker-status",
  "read-worker-heartbeat",
  "update-worker-heartbeat",
  "write-worker-identity",
  "write-worker-inbox",
  "append-event",
  "read-events",
  "await-event",
  "read-dispatch-request",
  "read-delivery-log",
  "read-idle-state",
  "read-stall-state",
  "inspect-pane-status",
  "diagnose-team",
  "scale-team",
  "get-summary",
  "cleanup",
  "orphan-cleanup",
  "write-shutdown-request",
  "write-shutdown-ack",
  "read-shutdown-ack",
  "read-monitor-snapshot",
  "write-monitor-snapshot",
  "read-task-approval",
  "write-task-approval",
  "read-current-task-baseline",
  "read-progress-evidence",
  "read-approved-execution",
] as const;

export type TeamApiOperation = (typeof TEAM_API_OPERATIONS)[number];

export type TeamApiEnvelope =
  | { ok: true; schema_version: 1; timestamp: string; command: string; operation: TeamApiOperation; data: Record<string, unknown> }
  | { ok: false; schema_version: 1; timestamp: string; command: string; operation: TeamApiOperation | "unknown"; error: { code: string; message: string; details?: Record<string, unknown> } };

function apiCommand(operation: TeamApiOperation | "unknown"): string {
  return operation === "unknown" ? "omagy team api" : `omagy team api ${operation}`;
}

function ok(operation: TeamApiOperation, data: Record<string, unknown>): TeamApiEnvelope {
  return { ok: true, schema_version: 1, timestamp: new Date().toISOString(), command: apiCommand(operation), operation, data };
}

function fail(operation: TeamApiOperation | "unknown", code: string, message: string, details?: Record<string, unknown>): TeamApiEnvelope {
  return { ok: false, schema_version: 1, timestamp: new Date().toISOString(), command: apiCommand(operation), operation, error: { code, message, ...(details ? { details } : {}) } };
}

export function resolveTeamApiOperation(raw: string): TeamApiOperation | null {
  const normalized = raw.trim();
  return TEAM_API_OPERATIONS.includes(normalized as TeamApiOperation) ? normalized as TeamApiOperation : null;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} is required`);
  return value.trim();
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
  const value = input[key];
  if (value == null) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) throw new Error(`${key} must be string[]`);
  return value;
}

function optionalBool(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  if (value == null) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be boolean`);
  return value;
}

function optionalNumber(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} must be number`);
  return value;
}

export async function executeTeamApiOperation(operation: TeamApiOperation, input: Record<string, unknown>, cwd = process.cwd()): Promise<TeamApiEnvelope> {
  try {
    const teamName = requireString(input, "team_name");
    if (operation === "send-message") {
      const msg = await sendMessage(cwd, teamName, requireString(input, "from_worker"), requireString(input, "to_worker"), requireString(input, "body"));
      return ok(operation, { message: msg });
    }
    if (operation === "broadcast") {
      const cfg = await readTeamConfig(cwd, teamName);
      if (!cfg) throw new Error(`team not found: ${teamName}`);
      const from = requireString(input, "from_worker");
      const messages = [];
      for (const worker of cfg.workers) {
        if (worker.name !== from) messages.push(await sendMessage(cwd, teamName, from, worker.name, requireString(input, "body")));
      }
      return ok(operation, { messages });
    }
    if (operation === "mailbox-list") {
      return ok(operation, { mailbox: await readMailbox(cwd, teamName, requireString(input, "worker")) });
    }
    if (operation === "mailbox-mark-delivered") {
      return ok(operation, { delivered: await markMailboxDelivered(cwd, teamName, requireString(input, "worker"), requireString(input, "message_id")) });
    }
    if (operation === "mailbox-mark-notified") {
      return ok(operation, { notified: await markMailboxNotified(cwd, teamName, requireString(input, "worker"), requireString(input, "message_id")) });
    }
    if (operation === "create-task") {
      const task = await createTask(cwd, teamName, {
        subject: requireString(input, "subject"),
        description: requireString(input, "description"),
        owner: optionalString(input, "owner"),
        role: optionalString(input, "role"),
        blocked_by: optionalStringArray(input, "blocked_by"),
        depends_on: optionalStringArray(input, "depends_on"),
        requires_code_change: optionalBool(input, "requires_code_change"),
      });
      return ok(operation, { task });
    }
    if (operation === "read-task") {
      return ok(operation, { task: await readTask(cwd, teamName, requireString(input, "task_id")) });
    }
    if (operation === "list-tasks") {
      return ok(operation, { tasks: await listTasks(cwd, teamName) });
    }
    if (operation === "update-task") {
      const patch = input.patch;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("patch must be an object");
      return ok(operation, { task: await updateTask(cwd, teamName, requireString(input, "task_id"), patch) });
    }
    if (operation === "claim-task") {
      const result = await claimTask(cwd, teamName, requireString(input, "task_id"), requireString(input, "worker"), optionalNumber(input, "expected_version"));
      return result.ok ? ok(operation, result) : fail(operation, result.error, result.error, result.dependencies ? { dependencies: result.dependencies } : undefined);
    }
    if (operation === "transition-task-status") {
      const from = requireString(input, "from");
      const to = requireString(input, "to");
      if (!isTeamTaskStatus(from) || !isTeamTaskStatus(to)) throw new Error("from/to must be valid task statuses");
      const result = await transitionTaskStatus(cwd, teamName, requireString(input, "task_id"), from as TeamTaskStatus, to as TeamTaskStatus, requireString(input, "claim_token"), {
        result: optionalString(input, "result"),
        error: optionalString(input, "error"),
      });
      return result.ok ? ok(operation, result) : fail(operation, result.error, result.error);
    }
    if (operation === "release-task-claim") {
      const result = await releaseTaskClaim(cwd, teamName, requireString(input, "task_id"), requireString(input, "claim_token"), requireString(input, "worker"));
      return result.ok ? ok(operation, result as Record<string, unknown>) : fail(operation, result.error ?? "release_failed", result.error ?? "release failed");
    }
    if (operation === "read-config") return ok(operation, { config: await readTeamConfig(cwd, teamName) });
    if (operation === "read-manifest") return ok(operation, { manifest: await readTeamManifest(cwd, teamName) });
    if (operation === "read-worker-status") return ok(operation, { status: await readWorkerStatus(cwd, teamName, requireString(input, "worker")) });
    if (operation === "read-worker-heartbeat") return ok(operation, { heartbeat: await readWorkerHeartbeat(cwd, teamName, requireString(input, "worker")) });
    if (operation === "update-worker-heartbeat") {
      const heartbeat = await updateWorkerHeartbeat(cwd, teamName, requireString(input, "worker"), {
        pid: optionalNumber(input, "pid") ?? process.pid,
        turn_count: optionalNumber(input, "turn_count") ?? 0,
        alive: optionalBool(input, "alive") ?? true,
        last_turn_at: optionalString(input, "last_turn_at") ?? new Date().toISOString(),
      });
      return ok(operation, { heartbeat });
    }
    if (operation === "write-worker-identity") {
      const identity = input.identity ?? input.patch ?? input;
      if (!identity || typeof identity !== "object" || Array.isArray(identity)) throw new Error("identity must be an object");
      return ok(operation, { identity: await writeWorkerIdentity(cwd, teamName, requireString(input, "worker"), identity) });
    }
    if (operation === "write-worker-inbox") return ok(operation, await writeWorkerInbox(cwd, teamName, requireString(input, "worker"), requireString(input, "content")));
    if (operation === "append-event") {
      const type = requireString(input, "type") as never;
      const event = await appendTeamEvent(cwd, teamName, { type, worker: requireString(input, "worker"), reason: optionalString(input, "reason") });
      return ok(operation, { event });
    }
    if (operation === "read-events") return ok(operation, { events: await readTeamEvents(cwd, teamName, { afterEventId: optionalString(input, "after_event_id"), wakeableOnly: optionalBool(input, "wakeable_only") }) });
    if (operation === "await-event") return ok(operation, await waitForTeamEvent(cwd, teamName, { afterEventId: optionalString(input, "after_event_id"), timeoutMs: optionalNumber(input, "timeout_ms"), wakeableOnly: optionalBool(input, "wakeable_only") }));
    if (operation === "read-dispatch-request") return ok(operation, { request: await readDispatchRequest(cwd, teamName, requireString(input, "request_id")) });
    if (operation === "read-delivery-log") return ok(operation, { entries: await readDeliveryLog(cwd, teamName) });
    if (operation === "read-idle-state") return ok(operation, { idle_state: await readIdleState(cwd, teamName) });
    if (operation === "read-stall-state") return ok(operation, { stall_state: await readStallState(cwd, teamName) });
    if (operation === "inspect-pane-status") return ok(operation, { inspect: await inspectTeamPaneStatus(cwd, teamName) });
    if (operation === "diagnose-team") return ok(operation, { diagnosis: await diagnoseTeam(teamName, cwd) });
    if (operation === "scale-team") return ok(operation, await scaleTeamRuntime(teamName, optionalNumber(input, "worker_count") ?? optionalNumber(input, "desired_worker_count") ?? 0, cwd, process.env, { force: optionalBool(input, "force") }));
    if (operation === "get-summary") {
      const tasks = await listTasks(cwd, teamName);
      return ok(operation, { task_count: tasks.length, config: await readTeamConfig(cwd, teamName), dispatch_requests: await listDispatchRequests(cwd, teamName) });
    }
    if (operation === "cleanup" || operation === "orphan-cleanup") {
      if (operation === "cleanup") await cleanupTeamState(cwd, teamName);
      else await shutdownTeam(teamName, cwd, { force: true });
      return ok(operation, { cleaned: true });
    }
    if (operation === "write-shutdown-request") {
      return ok(operation, { request: await writeShutdownRequest(cwd, teamName, { requested_by: optionalString(input, "requested_by"), force: optionalBool(input, "force"), reason: optionalString(input, "reason") }) });
    }
    if (operation === "write-shutdown-ack") {
      return ok(operation, { ack: await writeShutdownAck(cwd, teamName, requireString(input, "worker"), optionalString(input, "reason")) });
    }
    if (operation === "read-shutdown-ack") {
      const worker = optionalString(input, "worker");
      if (worker) return ok(operation, { ack: await readShutdownAck(cwd, teamName, worker) });
      return ok(operation, { request: await readShutdownRequest(cwd, teamName) });
    }
    if (operation === "read-monitor-snapshot") return ok(operation, { snapshot: await readMonitorSnapshot(cwd, teamName) });
    if (operation === "write-monitor-snapshot") {
      const snapshot = input.snapshot;
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("snapshot must be an object");
      return ok(operation, { snapshot: await writeMonitorSnapshot(cwd, teamName, snapshot as never) });
    }
    if (operation === "read-task-approval") return ok(operation, { approval: await readTaskApproval(cwd, teamName, requireString(input, "task_id")) });
    if (operation === "write-task-approval") {
      return ok(operation, { approval: await writeTaskApproval(cwd, teamName, requireString(input, "task_id"), { approved: optionalBool(input, "approved") ?? false, approved_by: optionalString(input, "approved_by"), reason: optionalString(input, "reason") }) });
    }
    if (operation === "read-current-task-baseline") return ok(operation, { baseline: readCurrentTaskBaseline(cwd) });
    if (operation === "read-progress-evidence") {
      const latestMs = await readLatestTeamProgressEvidenceMs(cwd, teamName);
      return ok(operation, {
        latest_progress_ms: Number.isFinite(latestMs) ? latestMs : null,
        latest_progress_at: Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : null,
      });
    }
    if (operation === "read-approved-execution") return ok(operation, { binding: await readPersistedApprovedTeamExecutionBinding(cwd, teamName) });
    return fail(operation, "unsupported_operation", `Unsupported operation: ${operation}`);
  } catch (error) {
    return fail(operation, "invalid_input", (error as Error).message);
  }
}
