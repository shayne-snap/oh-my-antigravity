import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovedPlanContext } from "./types.js";
import { teamRoot } from "./state/paths.js";

export interface ApprovedTeamExecutionBinding {
  prd_path: string;
  task: string;
  command?: string;
  test_spec_paths: string[];
  deep_interview_spec_paths: string[];
  checkpoint_policy: "leader_owned_plan_completion";
}

export function normalizeApprovedTeamExecutionBinding(value: unknown): ApprovedTeamExecutionBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.prd_path !== "string" || typeof raw.task !== "string") return null;
  const prdPath = raw.prd_path.trim();
  const task = raw.task.trim();
  if (!prdPath || !task) return null;
  const command = typeof raw.command === "string" && raw.command.trim() ? raw.command.trim() : undefined;
  const testSpecPaths = Array.isArray(raw.test_spec_paths) && raw.test_spec_paths.every((entry) => typeof entry === "string")
    ? raw.test_spec_paths.map((entry) => entry.trim()).filter(Boolean)
    : [];
  const deepInterviewSpecPaths = Array.isArray(raw.deep_interview_spec_paths) && raw.deep_interview_spec_paths.every((entry) => typeof entry === "string")
    ? raw.deep_interview_spec_paths.map((entry) => entry.trim()).filter(Boolean)
    : [];
  const checkpointPolicy = raw.checkpoint_policy === "leader_owned_plan_completion"
    ? "leader_owned_plan_completion"
    : "leader_owned_plan_completion";
  return {
    prd_path: prdPath,
    task,
    ...(command ? { command } : {}),
    test_spec_paths: testSpecPaths,
    deep_interview_spec_paths: deepInterviewSpecPaths,
    checkpoint_policy: checkpointPolicy,
  };
}

export function buildApprovedTeamExecutionBinding(approvedPlan: ApprovedPlanContext): ApprovedTeamExecutionBinding {
  return {
    prd_path: approvedPlan.source_path,
    task: approvedPlan.task,
    command: approvedPlan.command,
    test_spec_paths: approvedPlan.test_spec_paths,
    deep_interview_spec_paths: approvedPlan.deep_interview_spec_paths,
    checkpoint_policy: "leader_owned_plan_completion",
  };
}

export function approvedTeamExecutionBindingPath(cwd: string, teamName: string): string {
  return join(teamRoot(cwd, teamName), "approved-execution.json");
}

export async function writePersistedApprovedTeamExecutionBinding(cwd: string, teamName: string, binding: ApprovedTeamExecutionBinding | null | undefined): Promise<void> {
  const path = approvedTeamExecutionBindingPath(cwd, teamName);
  const normalized = normalizeApprovedTeamExecutionBinding(binding);
  if (!normalized) {
    await rm(path, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
}

export async function readPersistedApprovedTeamExecutionBinding(cwd: string, teamName: string): Promise<ApprovedTeamExecutionBinding | null> {
  const path = approvedTeamExecutionBindingPath(cwd, teamName);
  if (!existsSync(path)) return null;
  try {
    return normalizeApprovedTeamExecutionBinding(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return null;
  }
}

export function renderLeaderOwnedApprovedExecutionSection(binding: ApprovedTeamExecutionBinding | null | undefined): string | undefined {
  if (!binding) return undefined;
  return [
    "### Leader-owned approved execution context",
    "",
    `- Approved PRD: ${binding.prd_path}`,
    ...(binding.test_spec_paths.length > 0 ? [`- Test specs: ${binding.test_spec_paths.join(", ")}`] : []),
    ...(binding.deep_interview_spec_paths.length > 0 ? [`- Deep-interview specs: ${binding.deep_interview_spec_paths.join(", ")}`] : []),
    `- Task: ${binding.task}`,
    ...(binding.command ? [`- Approved launch command: ${binding.command}`] : []),
    `- Checkpoint policy: ${binding.checkpoint_policy}`,
    "- Team workers provide task/evidence updates only; the leader owns final plan completion, checkpoint, integration, and shutdown.",
    "- Workers must not create independent approved-plan ledgers, mutate `.omagy/plans`, or claim the plan is complete without leader verification.",
  ].join("\n");
}

export function renderApprovedExecutionGuidanceLines(binding: ApprovedTeamExecutionBinding | null | undefined): string[] {
  if (!binding) return [];
  return [
    "approved_execution_guidance:",
    `  prd_path: ${binding.prd_path}`,
    `  checkpoint_policy: ${binding.checkpoint_policy}`,
    "  worker_boundary: workers provide task/evidence updates only; leader owns final plan completion",
    "  evidence_requirements: team tasks terminal; verification passed; leader reviewed PRD/test-spec acceptance; checkpoint/integrate/shutdown completed as applicable",
  ];
}
