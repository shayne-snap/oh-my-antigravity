import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import {
  appendTeamEvent,
  cleanupTeamState,
  createTask,
  initTeamState,
  listTasks,
  readMailbox,
  readMonitorSnapshot,
  readTeamConfig,
  readTeamPhase,
  readWorkerHeartbeat,
  readWorkerStatus,
  reclaimExpiredTaskClaims,
  sanitizeTeamName,
  saveTeamConfig,
  updateTaskOwner,
  writeMonitorSnapshot,
  writeTeamPhase,
  writeWorkerInbox,
  writeWorkerStatus,
  writeLeaderAttentionState,
} from "./team-ops.js";
import { assertNoDuplicateHudWatchPanes, currentLeaderPane, hasCurrentTmuxClientContext, isPaneAlive, isTmuxAvailable, killPane, launchAgyWorkerPane, sendKeysToPane, waitForWorkerReady } from "./tmux.js";
import type { ApprovedPlanContext, TeamConfig, TeamLeaderAttentionState, TeamMonitorSnapshotState, TeamSnapshot, TeamTask, WorkerStartupEvidence } from "./types.js";
import { buildRebalanceDecisions } from "./rebalance-policy.js";
import { queueDirectMailboxMessage } from "./mcp-comm.js";
import { reconcileTeamPhase } from "./phase-controller.js";
import { createTeamContextSnapshot, writeTeamWorkerAgentsFile } from "./context.js";
import { generateInitialInbox, generateMailboxTriggerMessage } from "./worker-bootstrap.js";
import { scaleTeamConfig } from "./scaling.js";
import { resolveWorkerModelContract } from "./model-contract.js";
import { buildRepoAwareTeamExecutionPlan, remapRepoAwareMetadataToCreatedTasks } from "./repo-aware-decomposition.js";
import { readLatestTeamProgressEvidenceMs } from "./progress-evidence.js";
import { resolveLeaderNudgeIntent } from "./reminder-intents.js";
import { teamNudgeTracker } from "./idle-nudge.js";
import { buildApprovedTeamExecutionBinding, writePersistedApprovedTeamExecutionBinding } from "./approved-execution.js";
import {
  assertCleanLeaderWorkspaceForWorktrees,
  ensureWorkerWorktree,
  isGitRepository,
  planWorkerWorktree,
  removeWorkerWorktree,
  type EnsureWorkerWorktreeResult,
  type WorktreeMode,
} from "./worktree.js";

export interface StartTeamOptions {
  env?: NodeJS.ProcessEnv;
}

export interface TeamRuntime {
  teamName: string;
  cwd: string;
  sessionName: string;
  config: TeamConfig;
}

function slugifyTask(task: string): string {
  return sanitizeTeamName(task.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 34) || "team-task");
}

function buildApprovedPlanInboxSection(approvedPlan?: ApprovedPlanContext): string {
  if (!approvedPlan) return "";
  const testSpecs = approvedPlan.test_spec_paths.length > 0
    ? approvedPlan.test_spec_paths.map((path) => `   omagy artifact read --input '{"path":"${path}","max_bytes":16000}' --json`).join("\n")
    : "   <missing test spec paths>";
  const deepInterviewSpecs = approvedPlan.deep_interview_spec_paths.length > 0
    ? `\nDeep-interview specs:\n${approvedPlan.deep_interview_spec_paths.map((path) => `   omagy artifact read --input '{"path":"${path}","max_bytes":12000}' --json`).join("\n")}\n`
    : "";
  return `
## Approved Plan Context

This team was launched from an approved Omagy PRD/test-spec handoff.

Read the PRD before implementation:
   omagy artifact read --input '{"path":"${approvedPlan.source_path}","max_bytes":24000}' --json

Read the matching test spec(s):
${testSpecs}
${deepInterviewSpecs}
Approved launch command: ${approvedPlan.command}
`;
}

export function buildInitialInbox(teamName: string, workerName: string, task: string, stateRoot: string, approvedPlan?: ApprovedPlanContext): string {
  return generateInitialInbox(workerName, teamName, "implementer", [], { teamStateRoot: stateRoot, task, approvedPlan });
}

function distributeTasks(workerCount: number, tasks: TeamTask[]): TeamConfig["workers"] {
  return Array.from({ length: workerCount }, (_, index) => {
    const workerName = `worker-${index + 1}`;
    return {
      name: workerName,
      index: index + 1,
      role: "implementer",
      worker_cli: "agy" as const,
      assigned_tasks: tasks.filter((task) => task.owner === workerName).map((task) => task.id),
    };
  });
}

function assignWorkerLaunchContract(worker: TeamConfig["workers"][number], env: NodeJS.ProcessEnv): TeamConfig["workers"][number] {
  const contract = resolveWorkerModelContract({ role: worker.role, env });
  return {
    ...worker,
    ...(contract.model ? { model: contract.model } : {}),
    reasoning_effort: contract.reasoning_effort,
    worker_launch_args: contract.launch_args,
  };
}

export async function startTeam(
  task: string,
  options: { teamName?: string; workerCount?: number; explicitWorkerCount?: boolean; role?: string; cwd?: string; env?: NodeJS.ProcessEnv; worktree?: WorktreeMode | null; approvedPlan?: ApprovedPlanContext } = {},
): Promise<TeamRuntime> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const requestedWorkerCount = options.workerCount ?? 3;
  const role = options.role ?? "implementer";
  const teamName = sanitizeTeamName(options.teamName ?? slugifyTask(task));
  if (env.OMAGY_TEAM_WORKER?.trim()) throw new Error("nested team startup is blocked inside an Omagy team worker");
  if (!isTmuxAvailable(env)) throw new Error("Team mode requires tmux. Install tmux first.");
  if (!hasCurrentTmuxClientContext(env)) throw new Error("Team mode requires running from an attached tmux pane.");
  assertNoDuplicateHudWatchPanes(env);
  if (await readTeamConfig(cwd, teamName)) throw new Error(`team already exists: ${teamName}`);
  const worktreeMode = options.worktree ?? { enabled: true };
  const useWorktrees = worktreeMode.enabled && isGitRepository(cwd);
  if (worktreeMode.enabled && useWorktrees) assertCleanLeaderWorkspaceForWorktrees(cwd);
  const executionPlan = buildRepoAwareTeamExecutionPlan({
    task,
    workerCount: requestedWorkerCount,
    role,
    cwd,
    approvedPlanPath: options.approvedPlan?.source_path,
    explicitWorkerCount: options.explicitWorkerCount,
  });
  const workerCount = executionPlan.workerCount;

  const leaderPane = currentLeaderPane(env);
  const cfg = await initTeamState(teamName, task, role, workerCount, cwd, { leaderPaneId: leaderPane });
  if (options.approvedPlan) {
    cfg.approved_plan = options.approvedPlan;
    await writePersistedApprovedTeamExecutionBinding(cwd, teamName, buildApprovedTeamExecutionBinding(options.approvedPlan));
  }
  const provisioned: EnsureWorkerWorktreeResult[] = [];
  if (worktreeMode.enabled && !useWorktrees) {
    cfg.worktree = { enabled: false, mode: "shared", fallback_reason: "not_a_git_repository" };
  } else if (useWorktrees) {
    cfg.worktree = { enabled: true, mode: "branch", branch_prefix: worktreeMode.branchPrefix ?? `omagy/${teamName}` };
  } else {
    cfg.worktree = { enabled: false, mode: "disabled" };
  }
  cfg.context_snapshot_path = await createTeamContextSnapshot({
    cwd,
    teamName,
    task,
    role,
    workerCount,
    worktreeMode: cfg.worktree.mode,
    approvedPlanPath: cfg.approved_plan?.source_path,
  });
  cfg.worker_agents_path = await writeTeamWorkerAgentsFile({
    cwd,
    teamName,
    task,
    role,
    stateRoot: cfg.team_state_root,
    contextSnapshotPath: cfg.context_snapshot_path,
  });
  const createdTasks: TeamTask[] = [];
  const symbolicToTaskId = new Map<string, string>();
  for (const plannedTask of executionPlan.tasks) {
    const depends_on = (plannedTask.symbolic_depends_on ?? []).map((dep) => {
      const taskId = symbolicToTaskId.get(dep);
      if (!taskId) throw new Error(`team_dag_dependency_not_created:${plannedTask.node_id ?? plannedTask.subject}->${dep}`);
      return taskId;
    });
    const created = await createTask(cwd, teamName, {
      subject: plannedTask.subject,
      description: plannedTask.description,
      owner: plannedTask.owner,
      role: plannedTask.role,
      requires_code_change: plannedTask.requires_code_change,
      ...(depends_on.length > 0 ? { depends_on } : {}),
    });
    createdTasks.push(created);
    if (plannedTask.node_id) symbolicToTaskId.set(plannedTask.node_id, created.id);
  }
  cfg.decomposition = remapRepoAwareMetadataToCreatedTasks(executionPlan.metadata, executionPlan.tasks, createdTasks);
  cfg.workers = distributeTasks(workerCount, createdTasks).map((worker) => {
    const plannedRole = executionPlan.tasks.find((plannedTask) => plannedTask.owner === worker.name)?.role ?? role;
    return assignWorkerLaunchContract({ ...cfg.workers[worker.index - 1]!, ...worker, role: plannedRole }, env);
  });
  const workerPanes: Array<{ worker: string; paneId?: string; pid?: number }> = [];
  for (const worker of cfg.workers) {
    if (useWorktrees) {
      const planned = planWorkerWorktree({
        cwd,
        teamName,
        workerName: worker.name,
        branchPrefix: worktreeMode.branchPrefix ?? `omagy/${teamName}`,
      });
      const ensured = ensureWorkerWorktree(planned);
      provisioned.push(ensured);
      worker.working_dir = ensured.worktreePath;
      worker.worktree_path = ensured.worktreePath;
      worker.worktree_repo_root = ensured.repoRoot;
      worker.worktree_branch_name = ensured.branchName;
      worker.worktree_created = ensured.created;
      worker.worktree_mode = "branch";
      worker.worktree_base_ref = ensured.baseRef;
      cfg.worktree.repo_root = ensured.repoRoot;
      cfg.worktree.base_ref = ensured.baseRef;
    } else {
      worker.working_dir = cwd;
      worker.worktree_mode = cfg.worktree.mode;
    }
    await writeWorkerInbox(cwd, teamName, worker.name, generateInitialInbox(worker.name, teamName, worker.role, createdTasks, {
      teamStateRoot: cfg.team_state_root,
      task,
      approvedPlan: cfg.approved_plan,
      contextSnapshotPath: cfg.context_snapshot_path,
      workerAgentsPath: cfg.worker_agents_path,
    }));
    const pane = launchAgyWorkerPane({
      cwd,
      workerCwd: worker.working_dir,
      teamName,
      workerName: worker.name,
      role: worker.role,
      stateRoot: cfg.team_state_root,
      contextSnapshotPath: cfg.context_snapshot_path,
      workerAgentsPath: cfg.worker_agents_path,
      target: leaderPane ?? undefined,
      env,
      workerLaunchArgs: worker.worker_launch_args,
    });
    worker.pane_id = pane.paneId;
    worker.pid = pane.pid;
    workerPanes.push({ worker: worker.name, paneId: pane.paneId, pid: pane.pid });
    await writeWorkerStatus(cwd, teamName, worker.name, { state: "idle", updated_at: new Date().toISOString() });
    const ready = waitForWorkerReady(pane.paneId, env);
    await appendTeamEvent(cwd, teamName, {
      type: "worker_state_changed",
      worker: worker.name,
      state: ready.ready ? "idle" : "unknown",
      reason: ready.ready ? `worker_ready:${ready.reason}` : `worker_ready_unverified:${ready.reason}`,
    });
  }
  await saveTeamConfig(cwd, cfg);
  await appendTeamEvent(cwd, teamName, { type: "team_leader_nudge", worker: "leader-fixed", reason: "team_started" });
  return { teamName, cwd, sessionName: cfg.tmux_session, config: cfg };
}

export async function waitForWorkerStartupEvidence(params: { teamName: string; workerName: string; cwd: string; timeoutMs?: number; pollMs?: number }): Promise<WorkerStartupEvidence> {
  const timeoutMs = Math.max(1, params.timeoutMs ?? 10_000);
  const pollMs = Math.max(25, params.pollMs ?? 100);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const [tasks, status, heartbeat] = await Promise.all([
      listTasks(params.cwd, params.teamName),
      readWorkerStatus(params.cwd, params.teamName, params.workerName),
      readWorkerHeartbeat(params.cwd, params.teamName, params.workerName),
    ]);
    if (tasks.some((task) => task.owner === params.workerName && task.status === "in_progress")) return "task_claim";
    if ((heartbeat?.turn_count ?? 0) > 0) return "worker_progress";
    if (status.state === "idle" || status.reason?.includes("ACK")) return "ready_prompt";
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return "none";
}

function countTasks(tasks: TeamTask[]): TeamSnapshot["tasks"] {
  return {
    total: tasks.length,
    pending: tasks.filter((task) => task.status === "pending").length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    in_progress: tasks.filter((task) => task.status === "in_progress").length,
    completed: tasks.filter((task) => task.status === "completed").length,
    failed: tasks.filter((task) => task.status === "failed").length,
    items: tasks,
  };
}

export async function monitorTeam(teamName: string, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<TeamSnapshot | null> {
  const started = performance.now();
  const cfg = await readTeamConfig(cwd, teamName);
  if (!cfg) return null;
  const previous = await readMonitorSnapshot(cwd, cfg.name);
  const tasks = await listTasks(cwd, cfg.name);
  const byOwner = new Map<string, TeamTask[]>();
  for (const task of tasks) {
    if (!task.owner) continue;
    const entries = byOwner.get(task.owner) ?? [];
    entries.push(task);
    byOwner.set(task.owner, entries);
  }
  const workers: TeamSnapshot["workers"] = [];
  const deadWorkers: string[] = [];
  const nonReportingWorkers: string[] = [];
  const recommendations: string[] = [];
  const worktreeWarnings: string[] = [];
  const lastProgressAtByWorkerName = { ...(previous?.workerLastProgressAtByName ?? {}) };
  const lastIdleTransitionByWorkerName = { ...(previous?.lastIdleTransitionByWorkerName ?? {}) };
  const nowIso = new Date().toISOString();

  for (const worker of cfg.workers) {
    const alive = isPaneAlive(worker.pane_id, env);
    const status = await readWorkerStatus(cwd, cfg.name, worker.name);
    const heartbeat = await readWorkerHeartbeat(cwd, cfg.name, worker.name);
    const previousTurns = previous?.workerTurnCountByName[worker.name] ?? 0;
    const turnsWithoutProgress = heartbeat && status.state === "working" ? Math.max(0, heartbeat.turn_count - previousTurns) : 0;
    const previousState = previous?.workerStateByName[worker.name];
    const previousTaskId = previous?.workerTaskIdByName[worker.name] ?? "";
    const currentTaskId = status.current_task_id ?? "";
    const madeProgress = Boolean(
      heartbeat && heartbeat.turn_count > previousTurns
      || previousState !== status.state
      || previousTaskId !== currentTaskId,
    );
    if (madeProgress) lastProgressAtByWorkerName[worker.name] = heartbeat?.last_turn_at ?? status.updated_at ?? nowIso;
    if (status.state === "idle" && previousState && previousState !== "idle") {
      lastIdleTransitionByWorkerName[worker.name] = nowIso;
      await appendTeamEvent(cwd, cfg.name, { type: "worker_state_changed", worker: worker.name, state: "idle", prev_state: previousState, reason: "worker_idle_transition" }).catch(() => undefined);
    }
    workers.push({ name: worker.name, alive, status, heartbeat, assignedTasks: worker.assigned_tasks, turnsWithoutProgress });
    if (!alive) {
      deadWorkers.push(worker.name);
      for (const task of byOwner.get(worker.name) ?? []) {
        if (task.status === "pending" || task.status === "in_progress") {
          recommendations.push(`Recover task-${task.id} from dead ${worker.name}`);
          if (worker.worktree_path) worktreeWarnings.push(`Inspect ${worker.name} worktree before reassignment: ${worker.worktree_path}`);
        }
      }
      await appendTeamEvent(cwd, cfg.name, { type: "worker_stopped", worker: worker.name, reason: "pane_not_alive" }).catch(() => undefined);
    } else if (turnsWithoutProgress > 5) {
      nonReportingWorkers.push(worker.name);
      recommendations.push(`Send reminder to non-reporting ${worker.name}`);
    }
    const mailbox = await readMailbox(cwd, cfg.name, worker.name);
    for (const msg of mailbox.messages.filter((entry) => !entry.notified_at && !entry.delivered_at)) {
      await queueDirectMailboxMessage({
        teamName: cfg.name,
        fromWorker: msg.from_worker,
        toWorker: worker.name,
        toWorkerIndex: worker.index,
        toPaneId: worker.pane_id,
        body: msg.body,
        triggerMessage: generateMailboxTriggerMessage(worker.name, cfg.name, 1, cfg.team_state_root),
        cwd,
        notify: (target, message) => {
          const sent = sendKeysToPane(target.paneId, message, env);
          return { ok: sent, transport: sent ? "tmux_send_keys" : "none", reason: sent ? "tmux_send_keys" : "tmux_send_keys_failed" };
        },
      });
    }
  }
  const reclaimed = await reclaimExpiredTaskClaims(cwd, cfg.name, deadWorkers);
  const refreshedTasks = reclaimed.length > 0 ? await listTasks(cwd, cfg.name) : tasks;
  const rebalanceDecisions = buildRebalanceDecisions({
    tasks: refreshedTasks,
    workers,
    reclaimedTaskIds: reclaimed.map((task) => task.id),
  });
  for (const decision of rebalanceDecisions) {
    if (decision.type !== "assign" || !decision.taskId || !decision.workerName) continue;
    await updateTaskOwner(cwd, cfg.name, decision.taskId, decision.workerName);
    recommendations.push(`Assigned task-${decision.taskId} to ${decision.workerName}: ${decision.reason}`);
  }

  const finalTasks = rebalanceDecisions.length > 0 ? await listTasks(cwd, cfg.name) : refreshedTasks;
  const taskCounts = countTasks(finalTasks);
  const allTasksTerminal = taskCounts.pending === 0 && taskCounts.blocked === 0 && taskCounts.in_progress === 0;
  const phaseState = await reconcileTeamPhase(cwd, cfg.name);
  const phase = phaseState.phase;

  const allWorkersIdle = workers.length > 0 && workers.every((worker) => worker.alive && worker.status.state === "idle");
  const previousAllWorkersIdle = cfg.workers.length > 0 && cfg.workers.every((worker) => previous?.workerAliveByName[worker.name] && previous?.workerStateByName[worker.name] === "idle");
  const lastAllWorkersIdleEventAt = allWorkersIdle
    ? previousAllWorkersIdle ? previous?.lastAllWorkersIdleEventAt : nowIso
    : previous?.lastAllWorkersIdleEventAt;
  if (allWorkersIdle && !previousAllWorkersIdle) {
    await appendTeamEvent(cwd, cfg.name, { type: "team_leader_nudge", worker: "leader-fixed", reason: "all_workers_idle" }).catch(() => undefined);
  }

  const progressEvidenceMs = await readLatestTeamProgressEvidenceMs(cwd, cfg.name);
  const workerProgressTimes = Object.values(lastProgressAtByWorkerName).map((value) => new Date(value).getTime()).filter(Number.isFinite);
  const lastWorkerProgressMs = Math.max(
    workerProgressTimes.length > 0 ? Math.max(...workerProgressTimes) : 0,
    Number.isFinite(progressEvidenceMs) ? progressEvidenceMs : 0,
  );
  const lastWorkerProgressAt = lastWorkerProgressMs > 0 ? new Date(lastWorkerProgressMs).toISOString() : undefined;
  const staleWorkers = workers.filter((worker) => {
    const lastTurn = worker.heartbeat?.last_turn_at ? new Date(worker.heartbeat.last_turn_at).getTime() : 0;
    return !worker.alive || !lastTurn || Date.now() - lastTurn > 5 * 60 * 1000;
  }).map((worker) => worker.name);
  const staleWorkersWithWork = workers.filter((worker) => staleWorkers.includes(worker.name) && (byOwner.get(worker.name) ?? []).some((task) => task.status === "pending" || task.status === "in_progress")).map((worker) => worker.name);
  const attentionReasons = [
    ...(staleWorkersWithWork.length > 0 ? ["stale_workers_with_non_terminal_tasks"] : []),
    ...(nonReportingWorkers.length > 0 ? ["non_reporting_workers"] : []),
    ...(allWorkersIdle && taskCounts.pending > 0 ? ["all_workers_idle_with_pending_tasks"] : []),
  ];
  const leaderAttentionReason = attentionReasons[0];
  const reminderIntent = resolveLeaderNudgeIntent(leaderAttentionReason ?? (allWorkersIdle ? "all_workers_idle" : "stale_leader_panes_alive"), {
    leaderActionState: allTasksTerminal ? "done_waiting_on_leader" : undefined,
  });
  if (env.OMAGY_TEAM_IDLE_NUDGE === "1") {
    const delayMs = Number.parseInt(env.OMAGY_TEAM_IDLE_NUDGE_DELAY_MS ?? "30000", 10);
    const nudged = teamNudgeTracker(cfg.name, {
      delayMs: Number.isFinite(delayMs) ? Math.max(0, delayMs) : 30_000,
      scanIntervalMs: 0,
    }).checkAndNudge(cfg.workers.map((worker) => worker.pane_id).filter(Boolean) as string[], cfg.leader_pane_id, env);
    for (const paneId of nudged) {
      await appendTeamEvent(cwd, cfg.name, { type: "team_leader_nudge", worker: "leader-fixed", reason: `idle_worker_nudge:${paneId}` }).catch(() => undefined);
      recommendations.push(`Sent idle nudge to worker pane ${paneId}`);
    }
  }
  const oldestStaleMs = staleWorkersWithWork.flatMap((workerName) => {
    const worker = workers.find((entry) => entry.name === workerName);
    const lastTurn = worker?.heartbeat?.last_turn_at ? new Date(worker.heartbeat.last_turn_at).getTime() : 0;
    return lastTurn > 0 ? [Date.now() - lastTurn] : [0];
  }).sort((a, b) => b - a)[0] ?? 0;
  const leaderAttention: TeamLeaderAttentionState = {
    team_name: cfg.name,
    leader_stale: attentionReasons.length > 0,
    team_stalled: staleWorkersWithWork.length > 0 && taskCounts.pending + taskCounts.blocked + taskCounts.in_progress > 0,
    ...(leaderAttentionReason ? { leader_attention_reason: leaderAttentionReason } : {}),
    reminder_intent: reminderIntent,
    attention_reasons: attentionReasons,
    stalled_workers: staleWorkersWithWork,
    stalled_for_ms: oldestStaleMs,
    all_workers_idle: allWorkersIdle,
    ...(lastWorkerProgressAt ? { last_worker_progress_at: lastWorkerProgressAt } : {}),
    updated_at: nowIso,
  };
  await writeLeaderAttentionState(cwd, cfg.name, leaderAttention);

  const snapshot: TeamSnapshot = {
    teamName: cfg.name,
    phase: (await readTeamPhase(cwd, cfg.name))?.phase ?? phase,
    workers,
    tasks: taskCounts,
    allTasksTerminal,
    deadWorkers,
    nonReportingWorkers,
    recommendations,
    reclaimedTasks: reclaimed.map((task) => task.id),
    rebalanceDecisions,
    worktreeWarnings,
    approvedPlan: cfg.approved_plan,
    performance: { total_ms: performance.now() - started, updated_at: new Date().toISOString() },
  };
  const nextMonitorSnapshot: TeamMonitorSnapshotState = {
    taskStatusById: Object.fromEntries(finalTasks.map((task) => [task.id, task.status])),
    workerAliveByName: Object.fromEntries(workers.map((worker) => [worker.name, worker.alive])),
    workerStateByName: Object.fromEntries(workers.map((worker) => [worker.name, worker.status.state])),
    workerTurnCountByName: Object.fromEntries(workers.map((worker) => [worker.name, worker.heartbeat?.turn_count ?? 0])),
    workerTaskIdByName: Object.fromEntries(workers.map((worker) => [worker.name, worker.status.current_task_id ?? ""])),
    workerLastProgressAtByName: lastProgressAtByWorkerName,
    lastIdleTransitionByWorkerName,
    ...(lastAllWorkersIdleEventAt ? { lastAllWorkersIdleEventAt } : {}),
    mailboxNotifiedByMessageId: previous?.mailboxNotifiedByMessageId ?? {},
    completedEventTaskIds: previous?.completedEventTaskIds ?? {},
    leaderAttention,
  };
  await writeMonitorSnapshot(cwd, cfg.name, nextMonitorSnapshot);
  return snapshot;
}

export async function shutdownTeam(teamName: string, cwd = process.cwd(), options: { force?: boolean; confirmIssues?: boolean; removeWorktrees?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<{ killed_panes: string[]; removed_state: boolean }> {
  const env = options.env ?? process.env;
  const cfg = await readTeamConfig(cwd, teamName);
  if (!cfg) return { killed_panes: [], removed_state: false };
  const snapshot = await monitorTeam(cfg.name, cwd, env);
  if (!options.force && snapshot) {
    const gate = snapshot.tasks.pending + snapshot.tasks.blocked + snapshot.tasks.in_progress;
    if (gate > 0) throw new Error(`shutdown_gate_blocked:pending=${snapshot.tasks.pending},blocked=${snapshot.tasks.blocked},in_progress=${snapshot.tasks.in_progress},failed=${snapshot.tasks.failed}`);
    if (snapshot.tasks.failed > 0 && !options.confirmIssues) throw new Error(`shutdown_confirm_issues_required:failed=${snapshot.tasks.failed}:rerun=omagy team shutdown ${cfg.name} --confirm-issues`);
  }
  await appendTeamEvent(cwd, cfg.name, { type: options.force ? "shutdown_gate_forced" : "shutdown_gate", worker: "leader-fixed", reason: "shutdown" }).catch(() => undefined);
  const killed: string[] = [];
  for (const worker of cfg.workers) {
    if (worker.pane_id && worker.pane_id !== cfg.leader_pane_id && killPane(worker.pane_id, env)) killed.push(worker.pane_id);
    if (options.force && options.removeWorktrees && worker.worktree_path && worker.worktree_repo_root && worker.worktree_branch_name) {
      try {
        removeWorkerWorktree({
          repoRoot: worker.worktree_repo_root,
          worktreePath: worker.worktree_path,
          branchName: worker.worktree_branch_name,
          createdBranch: Boolean(worker.worktree_created),
        });
      } catch {
        // Worker worktree cleanup is best-effort during forced shutdown.
      }
    }
  }
  await writeTeamPhase(cwd, cfg.name, "cancelled", "shutdown");
  await cleanupTeamState(cwd, cfg.name);
  return { killed_panes: killed, removed_state: true };
}

export async function resumeTeam(teamName: string, cwd = process.cwd()): Promise<TeamRuntime | null> {
  const config = await readTeamConfig(cwd, teamName);
  if (!config) return null;
  return { teamName: config.name, cwd: resolve(cwd), sessionName: config.tmux_session, config };
}

export async function scaleTeamRuntime(teamName: string, desiredWorkerCount: number, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env, options: { force?: boolean } = {}): Promise<{ config: TeamConfig; added_workers: string[]; removed_workers: string[]; reassigned_tasks: Array<{ task_id: string; from_worker: string; to_worker: string }> }> {
  const before = await readTeamConfig(cwd, teamName);
  if (!before) throw new Error(`team not found: ${teamName}`);
  if (!Number.isInteger(desiredWorkerCount) || desiredWorkerCount < 1) throw new Error("desired worker count must be a positive integer");
  if (desiredWorkerCount === before.worker_count) return { config: before, added_workers: [], removed_workers: [], reassigned_tasks: [] };
  if (desiredWorkerCount > before.worker_count) {
    if (!isTmuxAvailable(env)) throw new Error("Team scale-up requires tmux. Install tmux first.");
    if (!hasCurrentTmuxClientContext(env)) throw new Error("Team scale-up requires running from an attached tmux pane.");
    assertNoDuplicateHudWatchPanes(env);
  }
  const removedWorkers = before.workers.slice(desiredWorkerCount);
  const removed = removedWorkers.map((worker) => worker.name);
  const liveWorkers = before.workers.slice(0, desiredWorkerCount);
  const tasksBeforeScale = await listTasks(cwd, before.name);
  const blockedInProgress = tasksBeforeScale.filter((task) => task.owner && removed.includes(task.owner) && task.status === "in_progress");
  if (blockedInProgress.length > 0 && !options.force) {
    throw new Error(`scale_down_blocked:in_progress=${blockedInProgress.map((task) => `${task.id}:${task.owner}`).join(",")}:rerun_with_force`);
  }
  const reassigned: Array<{ task_id: string; from_worker: string; to_worker: string }> = [];
  for (const task of tasksBeforeScale) {
    if (!task.owner || !removed.includes(task.owner)) continue;
    if (task.status !== "pending" && task.status !== "blocked" && task.status !== "in_progress") continue;
    const target = liveWorkers.find((worker) => worker.role === task.role) ?? liveWorkers[0];
    if (!target) throw new Error("scale_down_requires_at_least_one_live_worker");
    await updateTaskOwner(cwd, before.name, task.id, target.name);
    reassigned.push({ task_id: task.id, from_worker: task.owner, to_worker: target.name });
    await appendTeamEvent(cwd, before.name, {
      type: "team_leader_nudge",
      worker: "leader-fixed",
      task_id: task.id,
      reason: `scale_down_reassigned:${task.owner}->${target.name}`,
    }).catch(() => undefined);
  }
  for (const worker of removedWorkers) {
    if (worker.pane_id && worker.pane_id !== before.leader_pane_id) killPane(worker.pane_id, env);
    await writeWorkerStatus(cwd, before.name, worker.name, { state: "draining", reason: "team_scaled_down", updated_at: new Date().toISOString() }).catch(() => undefined);
  }
  let config = await scaleTeamConfig(cwd, teamName, desiredWorkerCount, before.agent_type);
  const added = config.workers.filter((worker) => worker.index > before.worker_count);
  const launched: string[] = [];
  for (const worker of added) {
    const task = await createTask(cwd, config.name, {
      subject: `${worker.role} lane ${worker.index}`,
      description: config.task,
      owner: worker.name,
      role: worker.role,
      requires_code_change: true,
    });
    config = (await readTeamConfig(cwd, config.name)) ?? config;
    const target = config.workers.find((entry) => entry.name === worker.name);
    if (!target) continue;
    Object.assign(target, assignWorkerLaunchContract(target, env));
    target.assigned_tasks = [...new Set([...target.assigned_tasks, task.id])];
    target.team_state_root = config.team_state_root;
    if (config.worktree.enabled && config.worktree.mode === "branch") {
      const planned = planWorkerWorktree({
        cwd,
        teamName: config.name,
        workerName: target.name,
        branchPrefix: config.worktree.branch_prefix ?? `omagy/${config.name}`,
      });
      const ensured = ensureWorkerWorktree(planned);
      target.working_dir = ensured.worktreePath;
      target.worktree_path = ensured.worktreePath;
      target.worktree_repo_root = ensured.repoRoot;
      target.worktree_branch_name = ensured.branchName;
      target.worktree_created = ensured.created;
      target.worktree_mode = "branch";
      target.worktree_base_ref = ensured.baseRef;
      config.worktree.repo_root = ensured.repoRoot;
      config.worktree.base_ref = ensured.baseRef;
    } else {
      target.working_dir = cwd;
      target.worktree_mode = config.worktree.mode;
    }
    await writeWorkerInbox(cwd, config.name, target.name, generateInitialInbox(target.name, config.name, target.role, [task], {
      teamStateRoot: config.team_state_root,
      task: config.task,
      approvedPlan: config.approved_plan,
      contextSnapshotPath: config.context_snapshot_path,
      workerAgentsPath: config.worker_agents_path,
    }));
    const pane = launchAgyWorkerPane({
      cwd,
      workerCwd: target.working_dir,
      teamName: config.name,
      workerName: target.name,
      role: target.role,
      stateRoot: config.team_state_root,
      contextSnapshotPath: config.context_snapshot_path,
      workerAgentsPath: config.worker_agents_path,
      target: config.leader_pane_id ?? undefined,
      env,
      workerLaunchArgs: target.worker_launch_args,
    });
    target.pane_id = pane.paneId;
    target.pid = pane.pid;
    await writeWorkerStatus(cwd, config.name, target.name, { state: "idle", reason: "team_scaled_up", updated_at: new Date().toISOString() });
    const ready = waitForWorkerReady(pane.paneId, env);
    await appendTeamEvent(cwd, config.name, {
      type: "worker_state_changed",
      worker: target.name,
      state: ready.ready ? "idle" : "unknown",
      reason: ready.ready ? `scale_up_worker_ready:${ready.reason}` : `scale_up_worker_ready_unverified:${ready.reason}`,
    }).catch(() => undefined);
    launched.push(target.name);
  }
  await saveTeamConfig(cwd, config);
  return { config, added_workers: launched, removed_workers: removed, reassigned_tasks: reassigned };
}

export async function diagnoseTeam(teamName: string, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown> | null> {
  const cfg = await readTeamConfig(cwd, teamName);
  if (!cfg) return null;
  const [snapshot, tasks] = await Promise.all([
    monitorTeam(teamName, cwd, env),
    listTasks(cwd, teamName),
  ]);
  const workersWithoutPane = cfg.workers.filter((worker) => !worker.pane_id).map((worker) => worker.name);
  const workersWithoutLaunchContract = cfg.workers.filter((worker) => !worker.reasoning_effort || !Array.isArray(worker.worker_launch_args)).map((worker) => worker.name);
  const nonTerminalTasks = tasks.filter((task) => task.status === "pending" || task.status === "blocked" || task.status === "in_progress");
  return {
    team_name: cfg.name,
    worker_count: cfg.worker_count,
    phase: snapshot?.phase ?? "unknown",
    context_snapshot_path: cfg.context_snapshot_path,
    worker_agents_path: cfg.worker_agents_path,
    decomposition: cfg.decomposition,
    workers_without_pane: workersWithoutPane,
    workers_without_launch_contract: workersWithoutLaunchContract,
    non_terminal_task_count: nonTerminalTasks.length,
    recommendations: [
      ...(workersWithoutPane.length > 0 ? [`inspect missing panes: ${workersWithoutPane.join(",")}`] : []),
      ...(workersWithoutLaunchContract.length > 0 ? [`refresh worker launch contract: ${workersWithoutLaunchContract.join(",")}`] : []),
      ...(snapshot?.recommendations ?? []),
    ],
    snapshot,
  };
}
