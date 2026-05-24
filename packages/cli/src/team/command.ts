import { executeTeamApiOperation, resolveTeamApiOperation, TEAM_API_OPERATIONS } from "./api.js";
import { diagnoseTeam, monitorTeam, resumeTeam, scaleTeamRuntime, shutdownTeam, startTeam } from "./runtime.js";
import { readTeamEvents, waitForTeamEvent } from "./team-ops.js";
import { checkpointTeamWorkers, integrateTeamWorkers, writeTeamCommitHygieneContext } from "./commit-hygiene.js";
import { inspectTeamPaneStatus } from "./pane-status.js";
import { parseWorktreeMode, type WorktreeMode } from "./worktree.js";
import { executePlanOperation, type PlanEnvelope } from "../plan/operations.js";
import type { ApprovedPlanContext } from "./types.js";
import { homedir } from "node:os";
import { resolve, relative, isAbsolute } from "node:path";
import { resolveWorkingDirectoryForState } from "../state/paths.js";

const TEAM_HELP = `Usage:
  omagy team [--working-directory <path>] [N:role] [--worktree[=<branch-prefix>]|--no-worktree] "<task description>"
  omagy team [--working-directory <path>] from-plan [--json]
  omagy team [--working-directory <path>] status <team-name> [--json]
  omagy team [--working-directory <path>] resume <team-name> [--json]
  omagy team [--working-directory <path>] recover <team-name> [--json]
  omagy team [--working-directory <path>] rebalance <team-name> [--json]
  omagy team [--working-directory <path>] inspect <team-name> [--json]
  omagy team [--working-directory <path>] diagnose <team-name> [--json]
  omagy team [--working-directory <path>] scale <team-name> <worker-count> [--force] [--json]
  omagy team [--working-directory <path>] await <team-name> [--timeout-ms <ms>] [--after-event-id <id>] [--json]
  omagy team [--working-directory <path>] checkpoint <team-name> [--worker <name>|--all] [--json]
  omagy team [--working-directory <path>] integrate <team-name> [--worker <name>|--all] [--strategy merge|cherry-pick] [--json]
  omagy team [--working-directory <path>] commit-hygiene <team-name> [--json]
  omagy team [--working-directory <path>] shutdown <team-name> [--force] [--confirm-issues] [--remove-worktrees]
  omagy team [--working-directory <path>] api <operation> [--input <json>] [--json]
  omagy team api --help

Notes:
  omagy team is agy-only and requires an attached tmux leader pane for workers.
  In git repositories, workers use per-worker worktrees by default. Use --no-worktree to opt out.
  Use native Antigravity subagents for small in-session fanout; use omagy team for durable tmux/state coordination.
  Team state is file-backed under .omagy/state/team/<team>, but all mutation must go through omagy team api.
  Antigravity slash runs that execute from ~/.gemini/antigravity-cli/scratch must pass --working-directory <project-root>.
`;

const TEAM_API_HELP = `Usage:
  omagy team api <operation> [--input <json>] [--json]
  omagy team api <operation> --help

Supported operations:
  ${TEAM_API_OPERATIONS.join("\n  ")}

Examples:
  omagy team api list-tasks --input '{"team_name":"my-team"}' --json
  omagy team api claim-task --input '{"team_name":"my-team","task_id":"1","worker":"worker-1","expected_version":1}' --json

Safety:
  omagy team api is the only supported mutation surface for team state.
`;

function printJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function normalizeError(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/^([a-z0-9_-]+):(.+)$/i);
  if (match) return { code: match[1]!, message: match[2]! };
  return { code: "team_error", message };
}

export interface TeamWorkingDirectoryArgs {
  workingDirectory?: string;
  explicitWorkingDirectory: boolean;
  remainingArgs: string[];
}

const TEAM_WORKING_DIRECTORY_ENV = "OMAGY_WORKING_DIRECTORY";

export function parseTeamWorkingDirectoryArgs(args: string[], env: NodeJS.ProcessEnv = process.env): TeamWorkingDirectoryArgs {
  const remainingArgs: string[] = [];
  let workingDirectory: string | undefined;
  let explicitWorkingDirectory = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--working-directory" || arg === "--cwd") {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} requires a path`);
      workingDirectory = value;
      explicitWorkingDirectory = true;
      index += 1;
      continue;
    }
    if (arg.startsWith("--working-directory=")) {
      workingDirectory = arg.slice("--working-directory=".length);
      explicitWorkingDirectory = true;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      workingDirectory = arg.slice("--cwd=".length);
      explicitWorkingDirectory = true;
      continue;
    }
    remainingArgs.push(arg);
  }
  if (!explicitWorkingDirectory && typeof env[TEAM_WORKING_DIRECTORY_ENV] === "string" && env[TEAM_WORKING_DIRECTORY_ENV]!.trim()) {
    workingDirectory = env[TEAM_WORKING_DIRECTORY_ENV]!.trim();
    explicitWorkingDirectory = true;
  }
  return { workingDirectory, explicitWorkingDirectory, remainingArgs };
}

function isInsidePath(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function antigravityScratchRoot(): string {
  return resolve(homedir(), ".gemini", "antigravity-cli", "scratch");
}

export function isAntigravityScratchPath(path: string): boolean {
  return isInsidePath(resolve(path), antigravityScratchRoot());
}

export function resolveTeamCommandCwd(args: TeamWorkingDirectoryArgs): string {
  const cwd = resolveWorkingDirectoryForState(args.workingDirectory);
  if (!args.explicitWorkingDirectory && isAntigravityScratchPath(cwd)) {
    throw new Error(`team_requires_project_working_directory:current cwd is Antigravity scratch (${cwd}); pass --working-directory <project-root> or set ${TEAM_WORKING_DIRECTORY_ENV}`);
  }
  return cwd;
}

export function buildTeamFromPlanBlockedEnvelope(error: unknown, handoff: PlanEnvelope): Record<string, unknown> {
  const normalized = normalizeError(error);
  return {
    command: "omagy team from-plan",
    ok: false,
    status: "blocked",
    code: normalized.code,
    error: normalized.message,
    handoff,
  };
}

function parseStartArgs(args: string[]): { workerCount: number; explicitWorkerCount: boolean; role: string; task: string; worktree: WorktreeMode | null } {
  const parsedWorktree = parseWorktreeMode(args);
  const tokens = [...parsedWorktree.remainingArgs];
  let workerCount = 3;
  let explicitWorkerCount = false;
  let role = "implementer";
  const match = tokens[0]?.match(/^(\d+)(?::([a-z][a-z0-9-]*))?$/i);
  if (match) {
    workerCount = Number.parseInt(match[1]!, 10);
    explicitWorkerCount = true;
    role = match[2] ?? role;
    tokens.shift();
  }
  const task = tokens.join(" ").trim();
  if (!task) throw new Error('Usage: omagy team [N:role] "<task description>"');
  return { workerCount, explicitWorkerCount, role, task, worktree: parsedWorktree.mode };
}

export interface TeamFromPlanStart {
  task: string;
  workerCount: number;
  explicitWorkerCount: boolean;
  role: string;
  approvedPlan: ApprovedPlanContext;
  worktree: WorktreeMode | null;
}

export function resolveTeamStartFromPlan(envelope: PlanEnvelope, worktree: WorktreeMode | null = null): TeamFromPlanStart {
  if (!envelope.ok || envelope.status !== "resolved" || !envelope.hint) {
    throw new Error(`team_from_plan_${envelope.code ?? "unresolved"}:${envelope.error ?? envelope.status ?? "unresolved handoff"}`);
  }
  const hint = envelope.hint;
  if (hint.mode !== "team") throw new Error(`team_from_plan_wrong_mode:${hint.mode}`);
  return {
    task: hint.task,
    workerCount: hint.worker_count ?? 3,
    explicitWorkerCount: Boolean(hint.worker_count),
    role: hint.agent_type ?? "implementer",
    worktree,
    approvedPlan: {
      source_path: hint.source_path,
      test_spec_paths: hint.test_spec_paths,
      deep_interview_spec_paths: hint.deep_interview_spec_paths,
      command: hint.command,
      task: hint.task,
    },
  };
}

function parseInput(args: string[]): Record<string, unknown> {
  const index = args.indexOf("--input");
  const raw = index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--input="))?.slice("--input=".length);
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as Record<string, unknown>;
}

export async function teamCommand(args: string[]): Promise<void> {
  const parsedWorkingDirectory = parseTeamWorkingDirectoryArgs(args);
  const commandArgs = parsedWorkingDirectory.remainingArgs;
  const [subcommandRaw = "", ...rest] = commandArgs;
  const subcommand = subcommandRaw.toLowerCase();
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(TEAM_HELP);
    return;
  }

  const cwd = resolveTeamCommandCwd(parsedWorkingDirectory);

  if (subcommand === "api") {
    if (!rest[0] || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") {
      process.stdout.write(TEAM_API_HELP);
      return;
    }
    const operation = resolveTeamApiOperation(rest[0] ?? "");
    if (!operation) throw new Error(`Usage: omagy team api <operation> --input <json> [--json]\nSupported operations: ${TEAM_API_OPERATIONS.join(", ")}`);
    const envelope = await executeTeamApiOperation(operation, parseInput(rest.slice(1)), cwd);
    if (rest.includes("--json")) printJson(envelope);
    else if (envelope.ok) process.stdout.write(`ok operation=${operation}\n${JSON.stringify(envelope.data, null, 2)}\n`);
    else process.stderr.write(`error operation=${operation} code=${envelope.error.code}: ${envelope.error.message}\n`);
    if (!envelope.ok) process.exitCode = 1;
    return;
  }

  if (subcommand === "from-plan") {
    const parsedWorktree = parseWorktreeMode(rest);
    const input = parseInput(parsedWorktree.remainingArgs);
    const handoff = await executePlanOperation("plan_handoff", { ...input, mode: "team", workingDirectory: cwd });
    let resolved: TeamFromPlanStart;
    try {
      resolved = resolveTeamStartFromPlan(handoff, parsedWorktree.mode);
    } catch (error) {
      const normalized = normalizeError(error);
      if (rest.includes("--json")) {
        printJson(buildTeamFromPlanBlockedEnvelope(error, handoff));
      } else {
        process.stderr.write(`omagy team from-plan: ${normalized.message}\n`);
      }
      process.exitCode = 1;
      return;
    }
    const runtime = await startTeam(resolved.task, {
      workerCount: resolved.workerCount,
      explicitWorkerCount: resolved.explicitWorkerCount,
      role: resolved.role,
      worktree: resolved.worktree,
      approvedPlan: resolved.approvedPlan,
      cwd,
    });
    if (rest.includes("--json")) {
      printJson({
        command: "omagy team from-plan",
        status: "started",
        team_name: runtime.teamName,
        session_name: runtime.sessionName,
        approved_plan: resolved.approvedPlan,
        config: runtime.config,
      });
      return;
    }
    process.stdout.write(`Team started from approved plan: ${runtime.teamName}\n`);
    process.stdout.write(`approved_plan: ${resolved.approvedPlan.source_path}\n`);
    process.stdout.write(`test_specs: ${resolved.approvedPlan.test_spec_paths.join(", ")}\n`);
    process.stdout.write(`tmux target: ${runtime.sessionName}\n`);
    process.stdout.write(`workers: ${runtime.config.worker_count}\n`);
    process.stdout.write(`agent_type: ${runtime.config.agent_type}\n`);
    process.stdout.write(`leader_check: omagy team status ${runtime.teamName}\n`);
    return;
  }

  if (subcommand === "status") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team status <team-name> [--json]");
    const snapshot = await monitorTeam(name, cwd);
    if (rest.includes("--json")) {
      printJson({ command: "omagy team status", status: snapshot ? "ok" : "missing", snapshot });
      return;
    }
    if (!snapshot) {
      process.stdout.write(`No team state found for ${name}\n`);
      return;
    }
    process.stdout.write(`team=${snapshot.teamName} phase=${snapshot.phase}\n`);
    process.stdout.write(`workers: total=${snapshot.workers.length} dead=${snapshot.deadWorkers.length} non_reporting=${snapshot.nonReportingWorkers.length}\n`);
    process.stdout.write(`tasks: total=${snapshot.tasks.total} pending=${snapshot.tasks.pending} blocked=${snapshot.tasks.blocked} in_progress=${snapshot.tasks.in_progress} completed=${snapshot.tasks.completed} failed=${snapshot.tasks.failed}\n`);
    for (const recommendation of snapshot.recommendations) process.stdout.write(`recommendation: ${recommendation}\n`);
    for (const warning of snapshot.worktreeWarnings) process.stdout.write(`worktree-warning: ${warning}\n`);
    return;
  }

  if (subcommand === "resume") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team resume <team-name> [--json]");
    const runtime = await resumeTeam(name, cwd);
    if (rest.includes("--json")) {
      printJson({ command: "omagy team resume", status: runtime ? "ok" : "missing", runtime });
      return;
    }
    if (!runtime) process.stdout.write(`No team state found for ${name}\n`);
    else process.stdout.write(`team=${runtime.teamName} tmux_target=${runtime.sessionName} workers=${runtime.config.worker_count}\n`);
    return;
  }

  if (subcommand === "recover" || subcommand === "rebalance") {
    const name = rest[0];
    if (!name) throw new Error(`Usage: omagy team ${subcommand} <team-name> [--json]`);
    const snapshot = await monitorTeam(name, cwd);
    if (rest.includes("--json")) {
      printJson({ command: `omagy team ${subcommand}`, status: snapshot ? "ok" : "missing", snapshot });
      return;
    }
    if (!snapshot) {
      process.stdout.write(`No team state found for ${name}\n`);
      return;
    }
    process.stdout.write(`team=${snapshot.teamName} phase=${snapshot.phase}\n`);
    process.stdout.write(`reclaimed=${snapshot.reclaimedTasks.join(",") || "none"} rebalance_decisions=${snapshot.rebalanceDecisions.length}\n`);
    for (const decision of snapshot.rebalanceDecisions) process.stdout.write(`decision: task-${decision.taskId} -> ${decision.workerName}: ${decision.reason}\n`);
    for (const warning of snapshot.worktreeWarnings) process.stdout.write(`worktree-warning: ${warning}\n`);
    return;
  }

  if (subcommand === "inspect") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team inspect <team-name> [--json]");
    const inspect = await inspectTeamPaneStatus(cwd, name);
    if (rest.includes("--json")) printJson({ command: "omagy team inspect", status: inspect ? "ok" : "missing", inspect });
    else process.stdout.write(inspect ? `${JSON.stringify(inspect, null, 2)}\n` : `No team state found for ${name}\n`);
    return;
  }

  if (subcommand === "diagnose") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team diagnose <team-name> [--json]");
    const diagnosis = await diagnoseTeam(name, cwd);
    if (rest.includes("--json")) printJson({ command: "omagy team diagnose", status: diagnosis ? "ok" : "missing", diagnosis });
    else process.stdout.write(diagnosis ? `${JSON.stringify(diagnosis, null, 2)}\n` : `No team state found for ${name}\n`);
    return;
  }

  if (subcommand === "scale") {
    const name = rest[0];
    const count = Number.parseInt(rest[1] ?? "", 10);
    if (!name || !Number.isInteger(count)) throw new Error("Usage: omagy team scale <team-name> <worker-count> [--force] [--json]");
    const result = await scaleTeamRuntime(name, count, cwd, process.env, { force: rest.includes("--force") });
    if (rest.includes("--json")) printJson({ command: "omagy team scale", team_name: name, ...result });
    else process.stdout.write(`team=${name} worker_count=${result.config.worker_count} added=${result.added_workers.join(",") || "none"} removed=${result.removed_workers.join(",") || "none"} reassigned=${result.reassigned_tasks.length}\n`);
    return;
  }

  if (subcommand === "await") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team await <team-name> [--timeout-ms <ms>] [--after-event-id <id>] [--json]");
    const timeoutIndex = rest.indexOf("--timeout-ms");
    const afterIndex = rest.indexOf("--after-event-id");
    const timeoutMs = timeoutIndex >= 0 ? Number.parseInt(rest[timeoutIndex + 1] ?? "30000", 10) : 30_000;
    const afterEventId = afterIndex >= 0 ? rest[afterIndex + 1] : undefined;
    const baseline = afterEventId || (await readTeamEvents(cwd, name, { wakeableOnly: true })).at(-1)?.event_id || "";
    const result = await waitForTeamEvent(cwd, name, { afterEventId: baseline, timeoutMs, wakeableOnly: true });
    if (rest.includes("--json")) printJson({ team_name: name, ...result });
    else process.stdout.write(result.status === "event" ? `team=${name} event=${result.event.type} worker=${result.event.worker} cursor=${result.cursor}\n` : `No new event for ${name} before timeout (${timeoutMs}ms).\n`);
    return;
  }

  if (subcommand === "shutdown") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team shutdown <team-name> [--force] [--confirm-issues]");
    const summary = await shutdownTeam(name, cwd, { force: rest.includes("--force"), confirmIssues: rest.includes("--confirm-issues"), removeWorktrees: rest.includes("--remove-worktrees") });
    process.stdout.write(`Team shutdown complete: ${name}\n`);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  if (subcommand === "checkpoint") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team checkpoint <team-name> [--worker <name>|--all] [--json]");
    const workerIndex = rest.indexOf("--worker");
    const worker = workerIndex >= 0 ? rest[workerIndex + 1] : undefined;
    const entries = await checkpointTeamWorkers(name, cwd, worker);
    if (rest.includes("--json")) printJson({ command: "omagy team checkpoint", team_name: name, entries });
    else process.stdout.write(`checkpoint entries=${entries.length}\n${JSON.stringify(entries, null, 2)}\n`);
    return;
  }

  if (subcommand === "integrate") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team integrate <team-name> [--worker <name>|--all] [--strategy merge|cherry-pick] [--json]");
    const workerIndex = rest.indexOf("--worker");
    const strategyIndex = rest.indexOf("--strategy");
    const strategy = strategyIndex >= 0 ? rest[strategyIndex + 1] : "merge";
    if (strategy !== "merge" && strategy !== "cherry-pick") throw new Error("--strategy must be merge or cherry-pick");
    const entries = await integrateTeamWorkers(name, cwd, { workerName: workerIndex >= 0 ? rest[workerIndex + 1] : undefined, strategy });
    if (rest.includes("--json")) printJson({ command: "omagy team integrate", team_name: name, entries });
    else process.stdout.write(`integration entries=${entries.length}\n${JSON.stringify(entries, null, 2)}\n`);
    return;
  }

  if (subcommand === "commit-hygiene") {
    const name = rest[0];
    if (!name) throw new Error("Usage: omagy team commit-hygiene <team-name> [--json]");
    const result = await writeTeamCommitHygieneContext(name, cwd);
    if (rest.includes("--json")) printJson({ command: "omagy team commit-hygiene", team_name: name, json_path: result.jsonPath, markdown_path: result.markdownPath, context: result.context });
    else process.stdout.write(`commit hygiene report written:\n${result.markdownPath}\n${result.jsonPath}\n`);
    return;
  }

  const parsed = parseStartArgs(commandArgs);
  const runtime = await startTeam(parsed.task, { workerCount: parsed.workerCount, explicitWorkerCount: parsed.explicitWorkerCount, role: parsed.role, worktree: parsed.worktree, cwd });
  process.stdout.write(`Team started: ${runtime.teamName}\n`);
  process.stdout.write(`tmux target: ${runtime.sessionName}\n`);
  process.stdout.write(`workers: ${runtime.config.worker_count}\n`);
  process.stdout.write(`agent_type: ${runtime.config.agent_type}\n`);
  process.stdout.write(`worktree: ${runtime.config.worktree.mode}${runtime.config.worktree.branch_prefix ? ` (${runtime.config.worktree.branch_prefix})` : ""}\n`);
  process.stdout.write(`leader_check: omagy team status ${runtime.teamName}\n`);
  process.stdout.write(`leader_loop_hint: while ON, keep checking state (example: sleep 30 && omagy team status ${runtime.teamName})\n`);
}
