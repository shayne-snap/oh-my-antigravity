import { existsSync } from "node:fs";
import { relative } from "node:path";
import type { TeamDecompositionMetadata } from "./types.js";
import { allocateTasksToWorkers } from "./allocation-policy.js";
import { readTeamDagHandoffForPlan, type TeamDagNode } from "./dag-schema.js";
import { routeTaskToRole } from "./role-router.js";

export interface RepoAwareTask {
  node_id?: string;
  subject: string;
  description: string;
  owner: string;
  role: string;
  requires_code_change: boolean;
  file_paths?: string[];
  domains?: string[];
  lane?: string;
  symbolic_depends_on?: string[];
  acceptance?: string[];
  allocation_reason: string;
  role_routing_reason?: string;
}

export interface RepoAwareTeamExecutionPlan {
  workerCount: number;
  tasks: RepoAwareTask[];
  metadata: TeamDecompositionMetadata;
}

function normalizePath(path: string): string {
  return path.replace(/^\.\//, "");
}

function extractFilePaths(task: string): string[] {
  const matches = task.match(/(?:^|\s)([A-Za-z0-9_.@/-]+\.[A-Za-z0-9]+)(?=\s|$|[,，。:：])/g) ?? [];
  return [...new Set(matches.map((match) => normalizePath(match.trim())))];
}

function inferDomains(paths: string[], cwd: string): string[] {
  const domains = new Set<string>();
  for (const path of paths) {
    const normalized = normalizePath(path);
    const first = normalized.split("/")[0];
    if (first) domains.add(first);
    if (existsSync(`${cwd}/${normalized}`)) domains.add(relative(cwd, `${cwd}/${normalized}`).split("/")[0] ?? first);
  }
  return [...domains].filter(Boolean);
}

function buildDescription(task: string, lane: string, paths: string[], cwd: string): string {
  const parts = [task, `Lane: ${lane}`];
  if (paths.length > 0) {
    const existing = paths.filter((path) => existsSync(`${cwd}/${normalizePath(path)}`));
    const planned = paths.filter((path) => !existsSync(`${cwd}/${normalizePath(path)}`));
    parts.push(`File scope: ${paths.map(normalizePath).join(", ")}`);
    if (existing.length > 0) parts.push(`Existing paths: ${existing.map(normalizePath).join(", ")}`);
    if (planned.length > 0) parts.push(`Planned/new paths: ${planned.map(normalizePath).join(", ")}`);
  }
  return parts.join("\n");
}

export function buildRepoAwareTeamExecutionPlan(input: {
  task: string;
  workerCount: number;
  role: string;
  cwd: string;
  approvedPlanPath?: string;
  explicitWorkerCount?: boolean;
}): RepoAwareTeamExecutionPlan {
  const dagResolution = input.approvedPlanPath
    ? readTeamDagHandoffForPlan(input.cwd, input.approvedPlanPath)
    : { dag: null, source: "none" as const };
  if (dagResolution.error) throw new Error(`team_dag_invalid:${dagResolution.error}`);
  if (dagResolution.dag) {
    return buildDagExecutionPlan({
      task: input.task,
      requestedWorkerCount: input.workerCount,
      fallbackRole: input.role,
      explicitWorkerCount: Boolean(input.explicitWorkerCount),
      resolution: dagResolution,
    });
  }

  const workerCount = Math.max(1, input.workerCount);
  const paths = extractFilePaths(input.task);
  const domains = inferDomains(paths, input.cwd);
  const reserveVerifier = workerCount > 1;
  const implementationCount = reserveVerifier ? workerCount - 1 : workerCount;
  const tasks: RepoAwareTask[] = [];
  const allocationReasons: Record<string, string> = {};

  for (let index = 1; index <= implementationCount; index += 1) {
    const lane = implementationCount === 1 ? "implementation" : `implementation-${index}`;
    const owner = `worker-${index}`;
    const subject = `${input.role} ${lane}`;
    allocationReasons[owner] = paths.length > 0 ? "repo-aware path scope from task text" : "balanced implementation lane";
    tasks.push({
      subject,
      description: buildDescription(input.task, lane, paths, input.cwd),
      owner,
      role: input.role,
      requires_code_change: true,
      ...(paths.length > 0 ? { file_paths: paths } : {}),
      ...(domains.length > 0 ? { domains } : {}),
      lane,
      allocation_reason: allocationReasons[owner]!,
    });
  }

  if (reserveVerifier) {
    const owner = `worker-${workerCount}`;
    allocationReasons[owner] = "reserved verification lane";
    tasks.push({
      subject: "verification lane",
      description: [
        input.task,
        "Lane: verification",
        "Verify implementation evidence, tests, and cross-worker integration before the leader finalizes.",
      ].join("\n"),
      owner,
      role: "verifier",
      requires_code_change: false,
      ...(paths.length > 0 ? { file_paths: paths } : {}),
      ...(domains.length > 0 ? { domains } : {}),
      lane: "verification",
      allocation_reason: allocationReasons[owner]!,
    });
  }

  return {
    workerCount,
    tasks,
    metadata: {
      decomposition_source: "repo_aware_text",
      worker_count_requested: input.workerCount,
      worker_count_effective: workerCount,
      ready_lane_count: implementationCount,
      useful_lane_count: tasks.length,
      allocation_reasons: allocationReasons,
      ...(dagResolution.planSlug ? { dag_plan_slug: dagResolution.planSlug } : {}),
      ...(dagResolution.warning ? { dag_resolution_warning: dagResolution.warning } : {}),
      ...(dagResolution.source !== "none" || dagResolution.planSlug ? { fallback_reason: "no_team_dag_handoff" } : {}),
    },
  };
}

function clampWorkerCount(value: number, max = 20): number {
  return Math.max(1, Math.min(max, value));
}

function topologicalDagNodes(nodes: TeamDagNode[]): TeamDagNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: TeamDagNode[] = [];
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`cycle detected at node: ${id}`);
    const node = byId.get(id);
    if (!node) throw new Error(`unknown DAG node: ${id}`);
    visiting.add(id);
    for (const dep of node.depends_on ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
    ordered.push(node);
  };
  for (const node of nodes) visit(node.id);
  return ordered;
}

function buildDagExecutionPlan(input: {
  task: string;
  requestedWorkerCount: number;
  fallbackRole: string;
  explicitWorkerCount: boolean;
  resolution: ReturnType<typeof readTeamDagHandoffForPlan>;
}): RepoAwareTeamExecutionPlan {
  const dag = input.resolution.dag;
  if (!dag) throw new Error("team_dag_missing");
  const policy = dag.worker_policy;
  const maxCount = policy?.max_count ?? 20;
  const planSuggested = policy?.requested_count;
  const workerCountSource = input.explicitWorkerCount
    ? "cli-explicit"
    : planSuggested
      ? "plan-suggested"
      : "default-derived";
  const rawWorkerCount = input.explicitWorkerCount ? input.requestedWorkerCount : planSuggested ?? input.requestedWorkerCount;
  if (policy?.strict_max_count && rawWorkerCount > maxCount) {
    throw new Error(`team_dag_worker_count_exceeds_max:${rawWorkerCount}>${maxCount}`);
  }
  const workerCount = clampWorkerCount(rawWorkerCount, maxCount);
  const orderedNodes = topologicalDagNodes(dag.nodes);
  const workers = Array.from({ length: workerCount }, (_, index) => ({
    name: `worker-${index + 1}`,
    role: input.fallbackRole,
  }));
  const routedNodes = orderedNodes.map((node) => {
    const routed = node.role
      ? { role: node.role, reason: "role specified by Team DAG node" }
      : routeTaskToRole(node.subject, node.description, input.fallbackRole);
    return {
      node,
      role: routed.role,
      role_routing_reason: routed.reason,
    };
  });
  const allocated = allocateTasksToWorkers(
    routedNodes.map((entry) => ({
      subject: entry.node.subject,
      description: [
        entry.node.description,
        entry.node.acceptance?.length ? `Acceptance:\n${entry.node.acceptance.map((item) => `- ${item}`).join("\n")}` : "",
      ].filter(Boolean).join("\n"),
      role: entry.role,
      blocked_by: entry.node.depends_on,
      filePaths: entry.node.filePaths,
      domains: entry.node.domains,
      entry,
    })),
    workers,
  );
  const allocationReasons: Record<string, string> = {};
  const tasks: RepoAwareTask[] = allocated.map((allocatedTask) => {
    const { node, role_routing_reason } = allocatedTask.entry;
    allocationReasons[allocatedTask.owner] = allocatedTask.allocation_reason;
    return {
      node_id: node.id,
      subject: node.subject,
      description: allocatedTask.description,
      owner: allocatedTask.owner,
      role: allocatedTask.role ?? input.fallbackRole,
      requires_code_change: node.requires_code_change ?? true,
      file_paths: node.filePaths,
      domains: node.domains,
      lane: node.lane ?? node.id,
      symbolic_depends_on: node.depends_on,
      acceptance: node.acceptance,
      allocation_reason: allocatedTask.allocation_reason,
      role_routing_reason,
    };
  });
  return {
    workerCount,
    tasks,
    metadata: {
      decomposition_source: input.resolution.source === "sidecar" ? "dag_sidecar" : "dag_markdown",
      worker_count_requested: input.requestedWorkerCount,
      worker_count_effective: workerCount,
      worker_count_source: policy?.count_source ?? workerCountSource,
      ready_lane_count: tasks.filter((task) => (task.symbolic_depends_on?.length ?? 0) === 0).length,
      useful_lane_count: tasks.length,
      dag_artifact_path: input.resolution.path,
      dag_plan_slug: input.resolution.planSlug,
      dag_resolution_warning: input.resolution.warning,
      allocation_reasons: allocationReasons,
      node_dependencies: Object.fromEntries(tasks.map((task) => [task.node_id ?? task.subject, task.symbolic_depends_on ?? []])),
    },
  };
}

export function remapRepoAwareMetadataToCreatedTasks(
  metadata: TeamDecompositionMetadata,
  planned: RepoAwareTask[],
  created: Array<{ id: string }>,
): TeamDecompositionMetadata {
  const taskHints: NonNullable<TeamDecompositionMetadata["task_hints"]> = {};
  planned.forEach((task, index) => {
    const id = created[index]?.id;
    if (!id) return;
    taskHints[id] = {
      task_id: id,
      node_id: task.node_id,
      lane: task.lane,
      file_paths: task.file_paths,
      domains: task.domains,
      symbolic_depends_on: task.symbolic_depends_on,
      acceptance: task.acceptance,
      allocation_reason: task.allocation_reason,
      role_routing_reason: task.role_routing_reason,
    };
  });
  const node_id_to_task_id = { ...(metadata.node_id_to_task_id ?? {}) };
  planned.forEach((task, index) => {
    if (task.node_id && created[index]?.id) node_id_to_task_id[task.node_id] = created[index]!.id;
  });
  for (const task of planned) {
    const id = task.node_id ? node_id_to_task_id[task.node_id] : undefined;
    if (!id) continue;
    const hint = taskHints[id];
    if (!hint) continue;
    hint.depends_on = (task.symbolic_depends_on ?? []).map((dep) => node_id_to_task_id[dep]).filter((dep): dep is string => Boolean(dep));
  }
  return { ...metadata, task_hints: taskHints, node_id_to_task_id };
}
