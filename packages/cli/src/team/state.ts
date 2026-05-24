import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { readJson, withLock, writeAtomic, writeJson } from "./state/io.js";
export {
  assertTaskId,
  assertTeamName,
  assertWorkerName,
  configPath,
  dispatchPath,
  eventsPath,
  leaderAttentionPath,
  mailboxPath,
  manifestPath,
  monitorSnapshotPath,
  phasePath,
  sanitizeTeamName,
  shutdownAckPath,
  shutdownRequestPath,
  taskApprovalPath,
  taskPath,
  teamRoot,
  workerDir,
} from "./state/paths.js";
import {
  assertTaskId,
  assertTeamName,
  assertWorkerName,
  configPath,
  dispatchPath,
  eventsPath,
  leaderAttentionPath,
  mailboxPath,
  manifestPath,
  monitorSnapshotPath,
  phasePath,
  shutdownAckPath,
  shutdownRequestPath,
  taskApprovalPath,
  taskPath,
  teamRoot,
  workerDir,
} from "./state/paths.js";
import {
  canTransitionTeamDispatchRequestStatus,
  canTransitionTeamTaskStatus,
  isTeamTaskStatus,
  isTerminalTeamTaskStatus,
  isWakeableTeamEventType,
  type TeamDispatchRequestStatus,
  type TeamEventType,
  type TeamPhase,
  type TeamTaskStatus,
} from "./contracts.js";
import type {
  TeamConfig,
  TeamDeliveryLogEntry,
  TeamDispatchRequest,
  TeamEvent,
  TeamMailbox,
  TeamMailboxMessage,
  TeamManifest,
  TeamLeaderAttentionState,
  TeamMonitorSnapshotState,
  TeamPhaseState,
  TeamShutdownAck,
  TeamShutdownRequest,
  TeamStallState,
  TeamIdleState,
  TeamTaskApproval,
  TeamTaskPatch,
  TeamTask,
  WorkerIdentityPatch,
  WorkerHeartbeat,
  WorkerInfo,
  WorkerStatus,
} from "./types.js";

export { withLock, writeAtomic } from "./state/io.js";

const DEFAULT_MAX_WORKERS = 20;
const CLAIM_LEASE_MS = 15 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function initTeamState(
  teamName: string,
  task: string,
  role: string,
  workerCount: number,
  cwd: string,
  options: { leaderPaneId?: string | null; workerPanes?: Array<{ worker: string; paneId?: string; pid?: number }> } = {},
): Promise<TeamConfig> {
  const name = assertTeamName(teamName);
  if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > DEFAULT_MAX_WORKERS) {
    throw new Error(`worker count must be 1-${DEFAULT_MAX_WORKERS}`);
  }
  if (existsSync(configPath(cwd, name))) throw new Error(`team already exists: ${name}`);
  const now = new Date().toISOString();
  const root = teamRoot(cwd, name);
  const workers: WorkerInfo[] = Array.from({ length: workerCount }, (_, index) => {
    const worker = `worker-${index + 1}`;
    const pane = options.workerPanes?.find((entry) => entry.worker === worker);
    return {
      name: worker,
      index: index + 1,
      role,
      worker_cli: "agy",
      assigned_tasks: [],
      ...(pane?.paneId ? { pane_id: pane.paneId } : {}),
      ...(pane?.pid ? { pid: pane.pid } : {}),
      working_dir: resolve(cwd),
      team_state_root: root,
    };
  });
  const cfg: TeamConfig = {
    schema_version: 1,
    name,
    task,
    agent_type: role,
    worker_count: workerCount,
    max_workers: DEFAULT_MAX_WORKERS,
    workers,
    created_at: now,
    tmux_session: `omagy-team-${name}`,
    next_task_id: 1,
    leader_cwd: resolve(cwd),
    team_state_root: root,
    worker_launch_mode: "interactive",
    leader_pane_id: options.leaderPaneId ?? null,
    worktree: {
      enabled: false,
      mode: "disabled",
    },
  };
  const manifest: TeamManifest = {
    schema_version: 1,
    name,
    task,
    leader: { worker_id: "leader-fixed", cwd: resolve(cwd), ...(options.leaderPaneId ? { pane_id: options.leaderPaneId } : {}) },
    policy: { display_mode: "split_pane", worker_launch_mode: "interactive", dispatch_mode: "tmux_send_keys", dispatch_ack_timeout_ms: 10_000 },
    governance: { delegation_only: false, nested_teams_allowed: false, one_team_per_leader_session: true, cleanup_requires_all_workers_inactive: true },
    tmux_session: cfg.tmux_session,
    worker_count: workerCount,
    workers,
    created_at: now,
  };
  await writeJson(configPath(cwd, name), cfg);
  await writeJson(manifestPath(cwd, name), manifest);
  await writeJson(phasePath(cwd, name), { phase: "team-exec", updated_at: now } satisfies TeamPhaseState);
  for (const worker of workers) {
    await writeJson(join(workerDir(cwd, name, worker.name), "identity.json"), worker);
    await writeJson(join(workerDir(cwd, name, worker.name), "status.json"), { state: "idle", updated_at: now } satisfies WorkerStatus);
    await writeJson(mailboxPath(cwd, name, worker.name), { worker: worker.name, messages: [] } satisfies TeamMailbox);
  }
  await writeJson(mailboxPath(cwd, name, "leader-fixed"), { worker: "leader-fixed", messages: [] } satisfies TeamMailbox);
  await appendTeamEvent(cwd, name, { type: "worker_state_changed", worker: "leader-fixed", reason: "team_initialized" });
  return cfg;
}

export async function readTeamConfig(cwd: string, teamName: string): Promise<TeamConfig | null> {
  return readJson<TeamConfig>(configPath(cwd, assertTeamName(teamName)));
}

export async function saveTeamConfig(cwd: string, config: TeamConfig): Promise<void> {
  await writeJson(configPath(cwd, config.name), config);
}

export async function readTeamManifest(cwd: string, teamName: string): Promise<TeamManifest | null> {
  return readJson<TeamManifest>(manifestPath(cwd, assertTeamName(teamName)));
}

export async function readTeamPhase(cwd: string, teamName: string): Promise<TeamPhaseState | null> {
  return readJson<TeamPhaseState>(phasePath(cwd, assertTeamName(teamName)));
}

export async function writeTeamPhase(cwd: string, teamName: string, phase: TeamPhase, reason?: string): Promise<TeamPhaseState> {
  const state = { phase, updated_at: new Date().toISOString(), ...(reason ? { reason } : {}) };
  await writeJson(phasePath(cwd, teamName), state);
  return state;
}

export async function createTask(
  cwd: string,
  teamName: string,
  input: { subject: string; description: string; owner?: string; blocked_by?: string[]; depends_on?: string[]; role?: string; requires_code_change?: boolean },
): Promise<TeamTask> {
  const name = assertTeamName(teamName);
  return withLock(configPath(cwd, name), async () => {
    const cfg = await readTeamConfig(cwd, name);
    if (!cfg) throw new Error(`team not found: ${name}`);
    const taskId = String(cfg.next_task_id);
    cfg.next_task_id += 1;
    const now = new Date().toISOString();
    const task: TeamTask = {
      id: taskId,
      subject: input.subject,
      description: input.description,
      status: input.blocked_by?.length || input.depends_on?.length ? "blocked" : "pending",
      ...(input.owner ? { owner: assertWorkerName(input.owner) } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.blocked_by ? { blocked_by: input.blocked_by.map(assertTaskId) } : {}),
      ...(input.depends_on ? { depends_on: input.depends_on.map(assertTaskId) } : {}),
      ...(typeof input.requires_code_change === "boolean" ? { requires_code_change: input.requires_code_change } : {}),
      version: 1,
      created_at: now,
    };
    await saveTeamConfig(cwd, cfg);
    await writeJson(taskPath(cwd, name, taskId), task);
    return task;
  });
}

export async function readTask(cwd: string, teamName: string, taskId: string): Promise<TeamTask | null> {
  return readJson<TeamTask>(taskPath(cwd, teamName, taskId));
}

export async function updateTask(cwd: string, teamName: string, taskId: string, patch: TeamTaskPatch): Promise<TeamTask | null> {
  const name = assertTeamName(teamName);
  const id = assertTaskId(taskId);
  return withLock(taskPath(cwd, name, id), async () => {
    const task = await readTask(cwd, name, id);
    if (!task) return null;
    const nextStatus = patch.status;
    if (nextStatus && !isTeamTaskStatus(nextStatus)) throw new Error("status must be a valid team task status");
    const updated: TeamTask = {
      ...task,
      ...(patch.subject != null ? { subject: patch.subject } : {}),
      ...(patch.description != null ? { description: patch.description } : {}),
      ...(nextStatus ? { status: nextStatus } : {}),
      ...(typeof patch.requires_code_change === "boolean" ? { requires_code_change: patch.requires_code_change } : {}),
      ...(patch.role != null ? { role: patch.role } : {}),
      ...(patch.owner === null ? { owner: undefined } : patch.owner ? { owner: assertWorkerName(patch.owner) } : {}),
      ...(patch.result != null ? { result: patch.result } : {}),
      ...(patch.error != null ? { error: patch.error } : {}),
      ...(patch.blocked_by ? { blocked_by: patch.blocked_by.map(assertTaskId) } : {}),
      ...(patch.depends_on ? { depends_on: patch.depends_on.map(assertTaskId) } : {}),
      version: task.version + 1,
    };
    await writeJson(taskPath(cwd, name, id), updated);
    return updated;
  });
}

export async function listTasks(cwd: string, teamName: string): Promise<TeamTask[]> {
  const dir = join(teamRoot(cwd, teamName), "tasks");
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const tasks = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => readJson<TeamTask>(join(dir, entry.name))));
  return tasks.filter((task): task is TeamTask => Boolean(task)).sort((a, b) => Number(a.id) - Number(b.id));
}

async function dependenciesCompleted(cwd: string, teamName: string, task: TeamTask): Promise<{ ok: true } | { ok: false; deps: string[] }> {
  const deps = task.depends_on ?? task.blocked_by ?? [];
  if (deps.length === 0) return { ok: true };
  const states = await Promise.all(deps.map((dep) => readTask(cwd, teamName, dep)));
  const incomplete = deps.filter((_, index) => states[index]?.status !== "completed");
  return incomplete.length === 0 ? { ok: true } : { ok: false, deps: incomplete };
}

export async function claimTask(cwd: string, teamName: string, taskId: string, worker: string, expectedVersion?: number): Promise<{ ok: true; task: TeamTask; claimToken: string } | { ok: false; error: string; dependencies?: string[] }> {
  const name = assertTeamName(teamName);
  const id = assertTaskId(taskId);
  const workerName = assertWorkerName(worker);
  return withLock(taskPath(cwd, name, id), async () => {
    const cfg = await readTeamConfig(cwd, name);
    if (!cfg?.workers.some((entry) => entry.name === workerName)) return { ok: false, error: "worker_not_found" };
    const task = await readTask(cwd, name, id);
    if (!task) return { ok: false, error: "task_not_found" };
    if (expectedVersion != null && task.version !== expectedVersion) return { ok: false, error: "claim_conflict" };
    if (isTerminalTeamTaskStatus(task.status)) return { ok: false, error: "already_terminal" };
    const readiness = await dependenciesCompleted(cwd, name, task);
    if (!readiness.ok) return { ok: false, error: "blocked_dependency", dependencies: readiness.deps };
    if (task.status === "in_progress" && task.claim && new Date(task.claim.leased_until) > new Date()) return { ok: false, error: "claim_conflict" };
    if (task.owner && task.owner !== workerName && task.status !== "in_progress") return { ok: false, error: "claim_conflict" };
    const token = randomUUID();
    const updated: TeamTask = {
      ...task,
      status: "in_progress",
      owner: workerName,
      claim: { owner: workerName, token, leased_until: new Date(Date.now() + CLAIM_LEASE_MS).toISOString() },
      version: task.version + 1,
    };
    await writeJson(taskPath(cwd, name, id), updated);
    await writeWorkerStatus(cwd, name, workerName, { state: "working", current_task_id: id, updated_at: new Date().toISOString() });
    return { ok: true, task: updated, claimToken: token };
  });
}

export async function transitionTaskStatus(
  cwd: string,
  teamName: string,
  taskId: string,
  from: TeamTaskStatus,
  to: TeamTaskStatus,
  claimToken: string,
  data: { result?: string; error?: string } = {},
): Promise<{ ok: true; task: TeamTask } | { ok: false; error: string }> {
  const name = assertTeamName(teamName);
  const id = assertTaskId(taskId);
  if (!isTeamTaskStatus(from) || !isTeamTaskStatus(to) || !canTransitionTeamTaskStatus(from, to)) return { ok: false, error: "invalid_transition" };
  return withLock(taskPath(cwd, name, id), async () => {
    const task = await readTask(cwd, name, id);
    if (!task) return { ok: false, error: "task_not_found" };
    if (task.status !== from || !task.claim || task.claim.token !== claimToken) return { ok: false, error: "claim_conflict" };
    if (new Date(task.claim.leased_until) <= new Date()) return { ok: false, error: "lease_expired" };
    const updated: TeamTask = {
      ...task,
      status: to,
      completed_at: new Date().toISOString(),
      claim: undefined,
      result: to === "completed" ? data.result : undefined,
      error: to === "failed" ? data.error : undefined,
      version: task.version + 1,
    };
    await writeJson(taskPath(cwd, name, id), updated);
    await writeWorkerStatus(cwd, name, task.owner ?? "leader-fixed", { state: to === "completed" ? "done" : "failed", current_task_id: id, reason: updated.error, updated_at: new Date().toISOString() });
    await appendTeamEvent(cwd, name, { type: to === "completed" ? "task_completed" : "task_failed", worker: task.owner ?? "unknown", task_id: id, reason: to === "completed" ? updated.result : updated.error });
    return { ok: true, task: updated };
  });
}

export async function releaseTaskClaim(cwd: string, teamName: string, taskId: string, claimToken: string, worker: string): Promise<{ ok: boolean; error?: string; task?: TeamTask }> {
  const name = assertTeamName(teamName);
  const id = assertTaskId(taskId);
  const workerName = assertWorkerName(worker);
  return withLock(taskPath(cwd, name, id), async () => {
    const task = await readTask(cwd, name, id);
    if (!task) return { ok: false, error: "task_not_found" };
    if (!task.claim || task.claim.token !== claimToken || task.claim.owner !== workerName) return { ok: false, error: "claim_conflict" };
    const updated: TeamTask = { ...task, status: "pending", claim: undefined, owner: undefined, version: task.version + 1 };
    await writeJson(taskPath(cwd, name, id), updated);
    await writeWorkerStatus(cwd, name, workerName, { state: "idle", updated_at: new Date().toISOString() });
    return { ok: true, task: updated };
  });
}

export async function updateTaskOwner(cwd: string, teamName: string, taskId: string, owner: string | null): Promise<TeamTask | null> {
  const name = assertTeamName(teamName);
  const id = assertTaskId(taskId);
  return withLock(taskPath(cwd, name, id), async () => {
    const task = await readTask(cwd, name, id);
    if (!task) return null;
    const updated: TeamTask = {
      ...task,
      ...(owner ? { owner: assertWorkerName(owner) } : { owner: undefined }),
      version: task.version + 1,
    };
    await writeJson(taskPath(cwd, name, id), updated);
    return updated;
  });
}

export async function reclaimExpiredTaskClaims(cwd: string, teamName: string, workersToReclaim: string[] = []): Promise<TeamTask[]> {
  const name = assertTeamName(teamName);
  const workerSet = new Set(workersToReclaim.map(assertWorkerName));
  const tasks = await listTasks(cwd, name);
  const reclaimed: TeamTask[] = [];
  for (const task of tasks) {
    if (!task.claim) continue;
    const expired = new Date(task.claim.leased_until) <= new Date();
    const workerDead = workerSet.has(task.claim.owner);
    if (!expired && !workerDead) continue;
    const updated = await withLock(taskPath(cwd, name, task.id), async () => {
      const current = await readTask(cwd, name, task.id);
      if (!current?.claim) return null;
      const currentExpired = new Date(current.claim.leased_until) <= new Date();
      const currentWorkerDead = workerSet.has(current.claim.owner);
      if (!currentExpired && !currentWorkerDead) return null;
      const next: TeamTask = {
        ...current,
        status: "pending",
        owner: undefined,
        claim: undefined,
        version: current.version + 1,
      };
      await writeJson(taskPath(cwd, name, current.id), next);
      await appendTeamEvent(cwd, name, {
        type: "task_reassigned",
        worker: current.claim.owner,
        task_id: current.id,
        reason: currentWorkerDead ? "worker_dead_reclaim" : "claim_expired_reclaim",
      });
      return next;
    });
    if (updated) reclaimed.push(updated);
  }
  return reclaimed;
}

export async function writeWorkerStatus(cwd: string, teamName: string, worker: string, status: WorkerStatus): Promise<WorkerStatus> {
  const path = join(workerDir(cwd, teamName, worker), "status.json");
  const previous = await readJson<WorkerStatus>(path);
  await writeJson(path, status);
  if (previous?.state !== status.state) {
    await appendTeamEvent(cwd, teamName, { type: "worker_state_changed", worker, state: status.state, prev_state: previous?.state });
  }
  return status;
}

export async function readWorkerStatus(cwd: string, teamName: string, worker: string): Promise<WorkerStatus> {
  return await readJson<WorkerStatus>(join(workerDir(cwd, teamName, worker), "status.json")) ?? { state: "unknown", updated_at: new Date().toISOString() };
}

export async function writeWorkerIdentity(cwd: string, teamName: string, worker: string, patch: WorkerIdentityPatch): Promise<WorkerInfo> {
  const name = assertTeamName(teamName);
  const workerName = assertWorkerName(worker);
  return withLock(configPath(cwd, name), async () => {
    const cfg = await readTeamConfig(cwd, name);
    if (!cfg) throw new Error(`team not found: ${name}`);
    const index = cfg.workers.findIndex((entry) => entry.name === workerName);
    if (index < 0) throw new Error(`worker not found: ${workerName}`);
    if (patch.name && assertWorkerName(patch.name) !== workerName) throw new Error("patch.name must match worker");
    if (patch.worker_cli && patch.worker_cli !== "agy") throw new Error("worker_cli must be agy");
    const current = cfg.workers[index]!;
    const next: WorkerInfo = {
      ...current,
      ...patch,
      name: workerName,
      index: patch.index ?? current.index,
      worker_cli: "agy",
    };
    cfg.workers[index] = next;
    await saveTeamConfig(cwd, cfg);
    const manifest = await readTeamManifest(cwd, name);
    if (manifest) {
      manifest.workers = manifest.workers.map((entry) => entry.name === workerName ? next : entry);
      await writeJson(manifestPath(cwd, name), manifest);
    }
    await writeJson(join(workerDir(cwd, name, workerName), "identity.json"), next);
    await appendTeamEvent(cwd, name, { type: "worker_state_changed", worker: workerName, reason: "worker_identity_updated" });
    return next;
  });
}

export async function updateWorkerHeartbeat(cwd: string, teamName: string, worker: string, heartbeat: WorkerHeartbeat): Promise<WorkerHeartbeat> {
  await writeJson(join(workerDir(cwd, teamName, worker), "heartbeat.json"), heartbeat);
  return heartbeat;
}

export async function readWorkerHeartbeat(cwd: string, teamName: string, worker: string): Promise<WorkerHeartbeat | null> {
  return readJson<WorkerHeartbeat>(join(workerDir(cwd, teamName, worker), "heartbeat.json"));
}

export async function writeWorkerInbox(cwd: string, teamName: string, worker: string, content: string): Promise<{ path: string }> {
  const path = join(workerDir(cwd, teamName, worker), "inbox.md");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
  return { path };
}

export async function readMailbox(cwd: string, teamName: string, worker: string): Promise<TeamMailbox> {
  return await readJson<TeamMailbox>(mailboxPath(cwd, teamName, worker)) ?? { worker, messages: [] };
}

export async function sendMessage(cwd: string, teamName: string, fromWorker: string, toWorker: string, body: string): Promise<TeamMailboxMessage> {
  const name = assertTeamName(teamName);
  const from = assertWorkerName(fromWorker);
  const to = assertWorkerName(toWorker);
  return withLock(mailboxPath(cwd, name, to), async () => {
    const box = await readMailbox(cwd, name, to);
    const existing = box.messages.find((msg) => msg.from_worker === from && msg.to_worker === to && msg.body === body && !msg.delivered_at);
    if (existing) return existing;
    const msg: TeamMailboxMessage = { message_id: randomUUID(), from_worker: from, to_worker: to, body, created_at: new Date().toISOString() };
    box.messages.push(msg);
    await writeJson(mailboxPath(cwd, name, to), box);
    await appendTeamEvent(cwd, name, { type: "message_received", worker: to, message_id: msg.message_id });
    return msg;
  });
}

export async function markMailboxDelivered(cwd: string, teamName: string, worker: string, messageId: string): Promise<boolean> {
  const name = assertTeamName(teamName);
  const target = assertWorkerName(worker);
  return withLock(mailboxPath(cwd, name, target), async () => {
    const box = await readMailbox(cwd, name, target);
    const msg = box.messages.find((entry) => entry.message_id === messageId);
    if (!msg) return false;
    msg.delivered_at ??= new Date().toISOString();
    await writeJson(mailboxPath(cwd, name, target), box);
    return true;
  });
}

export async function markMailboxNotified(cwd: string, teamName: string, worker: string, messageId: string): Promise<boolean> {
  const name = assertTeamName(teamName);
  const target = assertWorkerName(worker);
  return withLock(mailboxPath(cwd, name, target), async () => {
    const box = await readMailbox(cwd, name, target);
    const msg = box.messages.find((entry) => entry.message_id === messageId);
    if (!msg) return false;
    msg.notified_at ??= new Date().toISOString();
    await writeJson(mailboxPath(cwd, name, target), box);
    return true;
  });
}

export async function appendTeamEvent(cwd: string, teamName: string, event: Omit<TeamEvent, "event_id" | "team" | "created_at">): Promise<TeamEvent> {
  const record: TeamEvent = { ...event, event_id: `${Date.now()}-${randomUUID()}`, team: assertTeamName(teamName), created_at: new Date().toISOString() };
  const path = eventsPath(cwd, teamName);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export async function readTeamEvents(cwd: string, teamName: string, options: { afterEventId?: string; wakeableOnly?: boolean } = {}): Promise<TeamEvent[]> {
  const path = eventsPath(cwd, teamName);
  if (!existsSync(path)) return [];
  const events = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as TeamEvent];
    } catch {
      return [];
    }
  });
  const afterIndex = options.afterEventId ? events.findIndex((event) => event.event_id === options.afterEventId) : -1;
  const sliced = afterIndex >= 0 ? events.slice(afterIndex + 1) : events;
  return options.wakeableOnly ? sliced.filter((event) => isWakeableTeamEventType(event.type)) : sliced;
}

export async function waitForTeamEvent(cwd: string, teamName: string, options: { afterEventId?: string; timeoutMs?: number; pollMs?: number; wakeableOnly?: boolean } = {}): Promise<{ status: "event"; cursor: string; event: TeamEvent } | { status: "timeout"; cursor: string }> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
  const pollMs = Math.max(25, options.pollMs ?? 100);
  const deadline = Date.now() + timeoutMs;
  let cursor = options.afterEventId ?? "";
  while (Date.now() <= deadline) {
    const events = await readTeamEvents(cwd, teamName, { afterEventId: cursor || undefined, wakeableOnly: options.wakeableOnly });
    if (events[0]) return { status: "event", cursor: events[0].event_id, event: events[0] };
    const all = await readTeamEvents(cwd, teamName);
    cursor = cursor || all.at(-1)?.event_id || "";
    await sleep(pollMs);
  }
  return { status: "timeout", cursor };
}

export async function enqueueDispatchRequest(cwd: string, teamName: string, input: Omit<TeamDispatchRequest, "request_id" | "team_name" | "status" | "attempt_count" | "created_at" | "updated_at" | "transport_preference" | "fallback_allowed"> & { fallback_allowed?: boolean }): Promise<TeamDispatchRequest> {
  const existing = (await listDispatchRequests(cwd, teamName)).find((request) => {
    if (request.to_worker !== input.to_worker) return false;
    if (request.message_id && input.message_id && request.message_id !== input.message_id) return false;
    if (request.status !== "pending" && request.status !== "notified") return false;
    return request.trigger_message === input.trigger_message || (Boolean(request.message_id) && request.message_id === input.message_id);
  });
  if (existing) return existing;
  const now = new Date().toISOString();
  const request: TeamDispatchRequest = {
    ...input,
    request_id: randomUUID(),
    team_name: assertTeamName(teamName),
    transport_preference: "tmux_send_keys",
    fallback_allowed: input.fallback_allowed ?? true,
    status: "pending",
    attempt_count: 0,
    created_at: now,
    updated_at: now,
  };
  await writeJson(dispatchPath(cwd, teamName, request.request_id), request);
  return request;
}

export async function listDispatchRequests(cwd: string, teamName: string): Promise<TeamDispatchRequest[]> {
  const dir = join(teamRoot(cwd, teamName), "dispatch", "requests");
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const requests = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => readJson<TeamDispatchRequest>(join(dir, entry.name))));
  return requests.filter((request): request is TeamDispatchRequest => Boolean(request)).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function readDispatchRequest(cwd: string, teamName: string, requestId: string): Promise<TeamDispatchRequest | null> {
  return readJson<TeamDispatchRequest>(dispatchPath(cwd, teamName, requestId));
}

export async function transitionDispatchRequest(cwd: string, teamName: string, requestId: string, to: TeamDispatchRequestStatus, reason?: string): Promise<TeamDispatchRequest | null> {
  const path = dispatchPath(cwd, teamName, requestId);
  return withLock(path, async () => {
    const request = await readJson<TeamDispatchRequest>(path);
    if (!request) return null;
    if (!canTransitionTeamDispatchRequestStatus(request.status, to)) throw new Error(`invalid dispatch transition: ${request.status} -> ${to}`);
    const now = new Date().toISOString();
    const next: TeamDispatchRequest = {
      ...request,
      status: to,
      updated_at: now,
      attempt_count: request.attempt_count + 1,
      ...(to === "notified" ? { notified_at: now } : {}),
      ...(to === "delivered" ? { delivered_at: now } : {}),
      ...(to === "failed" ? { failed_at: now } : {}),
      ...(reason ? { last_reason: reason } : {}),
    };
    await writeJson(path, next);
    return next;
  });
}

export async function markDispatchRequestNotified(cwd: string, teamName: string, requestId: string, reason?: string): Promise<TeamDispatchRequest | null> {
  return transitionDispatchRequest(cwd, teamName, requestId, "notified", reason);
}

export async function markDispatchRequestDelivered(cwd: string, teamName: string, requestId: string, reason?: string): Promise<TeamDispatchRequest | null> {
  return transitionDispatchRequest(cwd, teamName, requestId, "delivered", reason);
}

export async function appendDeliveryLogEntry(cwd: string, teamName: string, entry: Omit<TeamDeliveryLogEntry, "recorded_at" | "team_name">): Promise<TeamDeliveryLogEntry> {
  const record: TeamDeliveryLogEntry = { ...entry, team_name: assertTeamName(teamName), recorded_at: new Date().toISOString() };
  const path = join(teamRoot(cwd, teamName), "dispatch", "delivery-log.jsonl");
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export async function readDeliveryLog(cwd: string, teamName: string): Promise<TeamDeliveryLogEntry[]> {
  const path = join(teamRoot(cwd, teamName), "dispatch", "delivery-log.jsonl");
  if (!existsSync(path)) return [];
  return (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as TeamDeliveryLogEntry];
    } catch {
      return [];
    }
  });
}

export async function readMonitorSnapshot(cwd: string, teamName: string): Promise<TeamMonitorSnapshotState | null> {
  return readJson<TeamMonitorSnapshotState>(monitorSnapshotPath(cwd, teamName));
}

export async function writeMonitorSnapshot(cwd: string, teamName: string, snapshot: TeamMonitorSnapshotState): Promise<TeamMonitorSnapshotState> {
  await writeJson(monitorSnapshotPath(cwd, teamName), snapshot);
  return snapshot;
}

export async function readLeaderAttentionState(cwd: string, teamName: string): Promise<TeamLeaderAttentionState | null> {
  return readJson<TeamLeaderAttentionState>(leaderAttentionPath(cwd, teamName));
}

export async function writeLeaderAttentionState(cwd: string, teamName: string, state: TeamLeaderAttentionState): Promise<TeamLeaderAttentionState> {
  await writeJson(leaderAttentionPath(cwd, teamName), state);
  return state;
}

export async function writeShutdownRequest(cwd: string, teamName: string, input: { requested_by?: string; force?: boolean; reason?: string } = {}): Promise<TeamShutdownRequest> {
  const name = assertTeamName(teamName);
  const request: TeamShutdownRequest = {
    team_name: name,
    requested_by: input.requested_by ? assertWorkerName(input.requested_by) : "leader-fixed",
    force: input.force ?? false,
    ...(input.reason ? { reason: input.reason } : {}),
    requested_at: new Date().toISOString(),
  };
  await writeJson(shutdownRequestPath(cwd, name), request);
  await appendTeamEvent(cwd, name, { type: "shutdown_gate", worker: request.requested_by, reason: request.reason ?? "shutdown_requested" });
  return request;
}

export async function readShutdownRequest(cwd: string, teamName: string): Promise<TeamShutdownRequest | null> {
  return readJson<TeamShutdownRequest>(shutdownRequestPath(cwd, teamName));
}

export async function writeShutdownAck(cwd: string, teamName: string, worker: string, reason?: string): Promise<TeamShutdownAck> {
  const name = assertTeamName(teamName);
  const ack: TeamShutdownAck = {
    team_name: name,
    worker: assertWorkerName(worker),
    status: "acknowledged",
    ...(reason ? { reason } : {}),
    acknowledged_at: new Date().toISOString(),
  };
  await writeJson(shutdownAckPath(cwd, name, ack.worker), ack);
  await appendTeamEvent(cwd, name, { type: "shutdown_ack", worker: ack.worker, reason });
  return ack;
}

export async function readShutdownAck(cwd: string, teamName: string, worker: string): Promise<TeamShutdownAck | null> {
  return readJson<TeamShutdownAck>(shutdownAckPath(cwd, teamName, worker));
}

export async function writeTaskApproval(cwd: string, teamName: string, taskId: string, input: { approved: boolean; approved_by?: string; reason?: string }): Promise<TeamTaskApproval> {
  const approval: TeamTaskApproval = {
    team_name: assertTeamName(teamName),
    task_id: assertTaskId(taskId),
    approved: input.approved,
    approved_by: input.approved_by ? assertWorkerName(input.approved_by) : "leader-fixed",
    ...(input.reason ? { reason: input.reason } : {}),
    updated_at: new Date().toISOString(),
  };
  await writeJson(taskApprovalPath(cwd, approval.team_name, approval.task_id), approval);
  return approval;
}

export async function readTaskApproval(cwd: string, teamName: string, taskId: string): Promise<TeamTaskApproval | null> {
  return readJson<TeamTaskApproval>(taskApprovalPath(cwd, teamName, taskId));
}

export async function readIdleState(cwd: string, teamName: string): Promise<TeamIdleState> {
  const name = assertTeamName(teamName);
  const [tasks, config, snapshot] = await Promise.all([listTasks(cwd, name), readTeamConfig(cwd, name), readMonitorSnapshot(cwd, name)]);
  const workers = await Promise.all((config?.workers ?? []).map(async (worker) => {
    const status = await readWorkerStatus(cwd, name, worker.name);
    const alive = snapshot?.workerAliveByName[worker.name] ?? true;
    return { name: worker.name, state: status.state, alive };
  }));
  const pending = tasks.filter((task) => task.status === "pending").length;
  const blocked = tasks.filter((task) => task.status === "blocked").length;
  const inProgress = tasks.filter((task) => task.status === "in_progress").length;
  const failed = tasks.filter((task) => task.status === "failed").length;
  const idleWorkers = workers.filter((worker) => worker.alive && worker.state === "idle").map((worker) => worker.name);
  const nonIdleWorkers = workers.filter((worker) => !worker.alive || worker.state !== "idle").map((worker) => worker.name);
  const allWorkersIdle = workers.length > 0 && nonIdleWorkers.length === 0;
  const nonTerminal = tasks.filter((task) => !isTerminalTeamTaskStatus(task.status)).map((task) => task.id);
  return {
    team_name: name,
    idle_worker_count: idleWorkers.length,
    idle_workers: idleWorkers,
    non_idle_workers: nonIdleWorkers,
    all_workers_idle: allWorkersIdle,
    last_idle_transition_by_worker: snapshot?.lastIdleTransitionByWorkerName ?? {},
    ...(snapshot?.lastAllWorkersIdleEventAt ? { last_all_workers_idle_event: snapshot.lastAllWorkersIdleEventAt } : {}),
    tasks: {
      pending,
      blocked,
      in_progress: inProgress,
      failed,
      non_terminal: nonTerminal,
    },
    idle: pending === 0 && blocked === 0 && inProgress === 0 && workers.every((worker) => worker.state !== "working"),
    pending,
    blocked,
    in_progress: inProgress,
    failed,
    workers,
  };
}

export async function readStallState(cwd: string, teamName: string): Promise<TeamStallState> {
  const name = assertTeamName(teamName);
  const [tasks, config, attention, idleState] = await Promise.all([listTasks(cwd, name), readTeamConfig(cwd, name), readLeaderAttentionState(cwd, name), readIdleState(cwd, name)]);
  const staleWorkers: string[] = [];
  const now = Date.now();
  for (const worker of config?.workers ?? []) {
    const heartbeat = await readWorkerHeartbeat(cwd, name, worker.name);
    const stale = !heartbeat || now - new Date(heartbeat.last_turn_at).getTime() > 5 * 60 * 1000;
    if (stale) staleWorkers.push(worker.name);
  }
  const nonTerminalTasks = tasks.filter((task) => !isTerminalTeamTaskStatus(task.status)).map((task) => task.id);
  const fallbackStalled = staleWorkers.length > 0 && nonTerminalTasks.length > 0;
  const attentionReasons = attention?.attention_reasons ?? (fallbackStalled ? ["stale_workers_with_non_terminal_tasks"] : []);
  const pendingMessages = await Promise.all((config?.workers ?? []).map((worker) => readMailbox(cwd, name, worker.name)));
  const pendingMessageCount = pendingMessages.reduce((count, mailbox) => count + mailbox.messages.filter((message) => !message.delivered_at).length, 0);
  return {
    team_name: name,
    team_stalled: attention?.team_stalled ?? fallbackStalled,
    leader_stale: attention?.leader_stale ?? fallbackStalled,
    ...(attention?.leader_attention_reason ? { leader_attention_reason: attention.leader_attention_reason } : fallbackStalled ? { leader_attention_reason: "stale_workers_with_non_terminal_tasks" } : {}),
    ...(attention?.reminder_intent ? { reminder_intent: attention.reminder_intent } : {}),
    attention_reasons: attentionReasons,
    stalled_workers: attention?.stalled_workers ?? staleWorkers,
    stalled_for_ms: attention?.stalled_for_ms ?? 0,
    all_workers_idle: attention?.all_workers_idle ?? idleState.all_workers_idle,
    pending_messages: pendingMessageCount,
    stalled: attention?.team_stalled ?? fallbackStalled,
    stale_workers: staleWorkers,
    non_terminal_tasks: nonTerminalTasks,
    ...(attentionReasons[0] ? { reason: attentionReasons[0] } : {}),
  };
}

export async function cleanupTeamState(cwd: string, teamName: string): Promise<void> {
  await rm(teamRoot(cwd, teamName), { recursive: true, force: true });
}
