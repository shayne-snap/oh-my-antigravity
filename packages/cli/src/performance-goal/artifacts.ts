import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { formatHostGoalReconciliation, reconcileHostGoalSnapshot } from "../ultragoal/artifacts.js";

export const PERFORMANCE_GOAL_ROOT = ".omagy/goals/performance";
export const PERFORMANCE_GOAL_STATE = "state.json";
export const PERFORMANCE_GOAL_LEDGER = "ledger.jsonl";
export const PERFORMANCE_GOAL_EVALUATOR = "evaluator.md";

export type PerformanceGoalStatus = "created" | "in_progress" | "validation_passed" | "validation_failed" | "blocked" | "complete";
export type PerformanceValidationStatus = "pass" | "fail" | "blocked";

export interface PerformanceGoalState {
  version: 1;
  workflow: "performance-goal";
  source: "omagy";
  agy_goal_adapter: "artifact";
  native_goal_parity: false;
  slug: string;
  objective: string;
  status: PerformanceGoalStatus;
  created_at: string;
  updated_at: string;
  started_at?: string;
  completed_at?: string;
  evaluator: {
    command: string;
    contract: string;
  };
  last_validation?: {
    status: PerformanceValidationStatus;
    evidence: string;
    recorded_at: string;
  };
  completion?: {
    evidence: string;
    host_goal_snapshot?: unknown;
    completed_at: string;
  };
  artifact_paths: {
    state: string;
    ledger: string;
    evaluator: string;
  };
}

export class PerformanceGoalError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PerformanceGoalError";
    this.code = code;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "performance-goal";
}

function repoRelative(cwd: string, path: string): string {
  return relative(cwd, path).split("\\").join("/");
}

function workflowDir(cwd: string, slug: string): string {
  return join(cwd, PERFORMANCE_GOAL_ROOT, slugify(slug));
}

export function performanceGoalStatePath(cwd: string, slug: string): string {
  return join(workflowDir(cwd, slug), PERFORMANCE_GOAL_STATE);
}

function performanceGoalLedgerPath(cwd: string, slug: string): string {
  return join(workflowDir(cwd, slug), PERFORMANCE_GOAL_LEDGER);
}

function performanceGoalEvaluatorPath(cwd: string, slug: string): string {
  return join(workflowDir(cwd, slug), PERFORMANCE_GOAL_EVALUATOR);
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new PerformanceGoalError("argument_required", `${label} is required`);
  return trimmed;
}

async function writeState(cwd: string, state: PerformanceGoalState): Promise<void> {
  await mkdir(workflowDir(cwd, state.slug), { recursive: true });
  await writeFile(performanceGoalStatePath(cwd, state.slug), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function appendLedger(cwd: string, slug: string, entry: Record<string, unknown>): Promise<void> {
  await mkdir(workflowDir(cwd, slug), { recursive: true });
  await appendFile(performanceGoalLedgerPath(cwd, slug), `${JSON.stringify({ ts: nowIso(), ...entry })}\n`, "utf8");
}

function evaluatorMarkdown(state: PerformanceGoalState): string {
  return [
    `# Performance Evaluator: ${state.slug}`,
    "",
    "## Objective",
    state.objective,
    "",
    "## Evaluator Command",
    "```sh",
    state.evaluator.command,
    "```",
    "",
    "## Pass/Fail Contract",
    state.evaluator.contract,
    "",
    "This evaluator must exist and produce concrete pass/fail evidence before the performance goal can be completed.",
    "",
  ].join("\n");
}

export async function createPerformanceGoal(cwd: string, options: { objective: string; evaluatorCommand: string; evaluatorContract: string; slug?: string; force?: boolean }): Promise<PerformanceGoalState> {
  const objective = requireText(options.objective, "objective");
  const evaluatorCommand = requireText(options.evaluatorCommand, "evaluator command");
  const evaluatorContract = requireText(options.evaluatorContract, "evaluator contract");
  const slug = slugify(options.slug ?? objective);
  const statePath = performanceGoalStatePath(cwd, slug);
  if (existsSync(statePath) && !options.force) {
    throw new PerformanceGoalError("goal_exists", `Performance goal already exists at ${repoRelative(cwd, statePath)}; pass --force to replace it`);
  }
  const now = nowIso();
  const state: PerformanceGoalState = {
    version: 1,
    workflow: "performance-goal",
    source: "omagy",
    agy_goal_adapter: "artifact",
    native_goal_parity: false,
    slug,
    objective,
    status: "created",
    created_at: now,
    updated_at: now,
    evaluator: { command: evaluatorCommand, contract: evaluatorContract },
    artifact_paths: {
      state: repoRelative(cwd, statePath),
      ledger: repoRelative(cwd, performanceGoalLedgerPath(cwd, slug)),
      evaluator: repoRelative(cwd, performanceGoalEvaluatorPath(cwd, slug)),
    },
  };
  await mkdir(workflowDir(cwd, slug), { recursive: true });
  await writeFile(performanceGoalLedgerPath(cwd, slug), "", "utf8");
  await writeFile(performanceGoalEvaluatorPath(cwd, slug), evaluatorMarkdown(state), "utf8");
  await writeState(cwd, state);
  await appendLedger(cwd, slug, { type: "workflow_created", status: state.status, message: "Performance goal created with evaluator contract" });
  return state;
}

export async function readPerformanceGoal(cwd: string, slug: string): Promise<PerformanceGoalState> {
  const path = performanceGoalStatePath(cwd, slug);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new PerformanceGoalError("goal_missing", `No performance goal found at ${repoRelative(cwd, path)}. Run \`omagy performance-goal create ...\` first.`);
  }
  const parsed = JSON.parse(raw) as PerformanceGoalState;
  if (parsed.version !== 1 || parsed.workflow !== "performance-goal" || !parsed.evaluator?.command) {
    throw new PerformanceGoalError("goal_invalid", `Invalid performance goal state at ${repoRelative(cwd, path)}.`);
  }
  return parsed;
}

export async function startPerformanceGoal(cwd: string, slug: string): Promise<{ state: PerformanceGoalState; handoff: string }> {
  const state = await readPerformanceGoal(cwd, slug);
  if (state.status === "created") {
    const now = nowIso();
    state.status = "in_progress";
    state.started_at = now;
    state.updated_at = now;
    await writeState(cwd, state);
  }
  await appendLedger(cwd, state.slug, { type: "goal_handoff_emitted", status: state.status, message: "Emitted artifact-backed agy performance goal handoff" });
  return { state, handoff: buildPerformanceGoalHandoff(state) };
}

export async function checkpointPerformanceGoal(cwd: string, options: { slug: string; status: PerformanceValidationStatus; evidence: string }): Promise<PerformanceGoalState> {
  const state = await readPerformanceGoal(cwd, options.slug);
  if (state.status === "complete") throw new PerformanceGoalError("goal_complete", `Performance goal ${state.slug} is already complete`);
  const evidence = requireText(options.evidence, "validation evidence");
  const now = nowIso();
  state.last_validation = { status: options.status, evidence, recorded_at: now };
  state.status = options.status === "pass" ? "validation_passed" : options.status === "fail" ? "validation_failed" : "blocked";
  state.updated_at = now;
  await writeState(cwd, state);
  await appendLedger(cwd, state.slug, { type: "validation_checkpoint", status: state.status, validation_status: options.status, evidence });
  return state;
}

export async function completePerformanceGoal(cwd: string, options: { slug: string; evidence?: string; hostGoalSnapshot?: unknown }): Promise<PerformanceGoalState> {
  const state = await readPerformanceGoal(cwd, options.slug);
  if (state.last_validation?.status !== "pass") {
    throw new PerformanceGoalError("validation_required", "Cannot complete performance goal until evaluator validation has a passing checkpoint. Run `omagy performance-goal checkpoint --status pass ...` first.");
  }
  if (options.hostGoalSnapshot !== undefined) {
    const reconciliation = reconcileHostGoalSnapshot(options.hostGoalSnapshot, {
      expectedObjective: state.objective,
      allowedStatuses: ["complete"],
      requireSnapshot: true,
    });
    if (!reconciliation.ok) throw new PerformanceGoalError("host_goal_mismatch", formatHostGoalReconciliation(reconciliation));
  }
  const now = nowIso();
  state.status = "complete";
  state.completed_at = now;
  state.updated_at = now;
  state.completion = { evidence: options.evidence?.trim() || state.last_validation.evidence, host_goal_snapshot: options.hostGoalSnapshot, completed_at: now };
  await writeState(cwd, state);
  await appendLedger(cwd, state.slug, { type: "goal_completed", status: state.status, evidence: state.completion.evidence, host_goal_provided: options.hostGoalSnapshot !== undefined });
  return state;
}

export function buildPerformanceGoalHandoff(state: PerformanceGoalState): string {
  return [
    "OMAGY PERFORMANCE GOAL HANDOFF",
    "Adapter: artifact-backed agy execution; agy native goal API is not assumed.",
    `State: ${state.artifact_paths.state}`,
    `Ledger: ${state.artifact_paths.ledger}`,
    `Evaluator: ${state.artifact_paths.evaluator}`,
    "",
    "Execution rules:",
    "- Optimize only against the evaluator command and pass/fail contract below.",
    "- Do not begin optimization without a repeatable evaluator or explicit benchmark evidence path.",
    "- Completion is blocked until evaluator evidence passes and is recorded with `omagy performance-goal checkpoint --status pass ...`.",
    "- If agy exposes or the user provides a host goal snapshot, pass it with `--host-goal-json`; otherwise the Omagy artifact state is the source of truth.",
    `- Finish by running: omagy performance-goal complete --slug ${state.slug} --evidence "<passing evaluator/tests/files evidence>"`,
    "- If the evaluator fails or blocks, checkpoint with --status fail or --status blocked and continue iterating.",
    "",
    "Evaluator command:",
    state.evaluator.command,
    "",
    "Evaluator pass/fail contract:",
    state.evaluator.contract,
    "",
    "Objective:",
    state.objective,
  ].join("\n");
}
