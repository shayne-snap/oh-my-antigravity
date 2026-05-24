import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { formatHostGoalReconciliation, reconcileHostGoalSnapshot } from "../ultragoal/artifacts.js";

export const AUTORESEARCH_GOAL_ROOT = ".omagy/goals/autoresearch";
export const AUTORESEARCH_GOAL_MISSION = "mission.json";
export const AUTORESEARCH_GOAL_RUBRIC = "rubric.md";
export const AUTORESEARCH_GOAL_LEDGER = "ledger.jsonl";
export const AUTORESEARCH_GOAL_COMPLETION = "completion.json";

export type AutoresearchGoalStatus = "created" | "in_progress" | "passed" | "failed" | "blocked" | "complete";
export type AutoresearchGoalVerdict = "pass" | "fail" | "blocked";

export interface AutoresearchGoalMission {
  version: 1;
  workflow: "autoresearch-goal";
  source: "omagy";
  agy_goal_adapter: "artifact";
  native_goal_parity: false;
  slug: string;
  topic: string;
  rubric: string;
  critic_command?: string;
  status: AutoresearchGoalStatus;
  created_at: string;
  updated_at: string;
  started_at?: string;
  completed_at?: string;
  artifact_paths: {
    mission: string;
    rubric: string;
    ledger: string;
    completion: string;
  };
}

export interface AutoresearchGoalCompletion {
  version: 1;
  workflow: "autoresearch-goal";
  slug: string;
  verdict: AutoresearchGoalVerdict;
  passed: boolean;
  summary: string;
  evidence: string;
  artifact_path?: string;
  critic_command?: string;
  recorded_at: string;
  host_goal_snapshot?: unknown;
}

export class AutoresearchGoalError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AutoresearchGoalError";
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
  return slug || "autoresearch-goal";
}

function repoRelative(cwd: string, path: string): string {
  return relative(cwd, path).split("\\").join("/");
}

function goalDir(cwd: string, slug: string): string {
  return join(cwd, AUTORESEARCH_GOAL_ROOT, slugify(slug));
}

export function autoresearchGoalMissionPath(cwd: string, slug: string): string {
  return join(goalDir(cwd, slug), AUTORESEARCH_GOAL_MISSION);
}

function autoresearchGoalRubricPath(cwd: string, slug: string): string {
  return join(goalDir(cwd, slug), AUTORESEARCH_GOAL_RUBRIC);
}

function autoresearchGoalLedgerPath(cwd: string, slug: string): string {
  return join(goalDir(cwd, slug), AUTORESEARCH_GOAL_LEDGER);
}

function autoresearchGoalCompletionPath(cwd: string, slug: string): string {
  return join(goalDir(cwd, slug), AUTORESEARCH_GOAL_COMPLETION);
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new AutoresearchGoalError("argument_required", `${label} is required`);
  return trimmed;
}

async function writeMission(cwd: string, mission: AutoresearchGoalMission): Promise<void> {
  await mkdir(goalDir(cwd, mission.slug), { recursive: true });
  await writeFile(autoresearchGoalMissionPath(cwd, mission.slug), `${JSON.stringify(mission, null, 2)}\n`, "utf8");
}

async function appendLedger(cwd: string, slug: string, entry: Record<string, unknown>): Promise<void> {
  await mkdir(goalDir(cwd, slug), { recursive: true });
  await appendFile(autoresearchGoalLedgerPath(cwd, slug), `${JSON.stringify({ ts: nowIso(), ...entry })}\n`, "utf8");
}

export async function createAutoresearchGoal(cwd: string, options: { topic: string; rubric: string; criticCommand?: string; slug?: string; force?: boolean }): Promise<AutoresearchGoalMission> {
  const topic = requireText(options.topic, "topic");
  const rubric = requireText(options.rubric, "rubric");
  const slug = slugify(options.slug ?? topic);
  const missionPath = autoresearchGoalMissionPath(cwd, slug);
  if (existsSync(missionPath) && !options.force) {
    throw new AutoresearchGoalError("goal_exists", `Autoresearch goal already exists at ${repoRelative(cwd, missionPath)}; pass --force to replace it`);
  }
  const now = nowIso();
  const mission: AutoresearchGoalMission = {
    version: 1,
    workflow: "autoresearch-goal",
    source: "omagy",
    agy_goal_adapter: "artifact",
    native_goal_parity: false,
    slug,
    topic,
    rubric,
    ...(options.criticCommand?.trim() ? { critic_command: options.criticCommand.trim() } : {}),
    status: "created",
    created_at: now,
    updated_at: now,
    artifact_paths: {
      mission: repoRelative(cwd, missionPath),
      rubric: repoRelative(cwd, autoresearchGoalRubricPath(cwd, slug)),
      ledger: repoRelative(cwd, autoresearchGoalLedgerPath(cwd, slug)),
      completion: repoRelative(cwd, autoresearchGoalCompletionPath(cwd, slug)),
    },
  };
  await mkdir(goalDir(cwd, slug), { recursive: true });
  await writeFile(autoresearchGoalRubricPath(cwd, slug), `${rubric}\n`, "utf8");
  await writeFile(autoresearchGoalLedgerPath(cwd, slug), "", "utf8");
  await writeMission(cwd, mission);
  await appendLedger(cwd, slug, { type: "workflow_created", status: mission.status, message: "Autoresearch goal created with professor-critic rubric" });
  return mission;
}

export async function readAutoresearchGoal(cwd: string, slug: string): Promise<AutoresearchGoalMission> {
  const path = autoresearchGoalMissionPath(cwd, slug);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new AutoresearchGoalError("goal_missing", `No autoresearch goal found at ${repoRelative(cwd, path)}. Run \`omagy autoresearch-goal create ...\` first.`);
  }
  const parsed = JSON.parse(raw) as AutoresearchGoalMission;
  if (parsed.version !== 1 || parsed.workflow !== "autoresearch-goal" || parsed.source !== "omagy") {
    throw new AutoresearchGoalError("goal_invalid", `Invalid autoresearch goal mission at ${repoRelative(cwd, path)}.`);
  }
  return parsed;
}

export async function readAutoresearchGoalCompletion(cwd: string, slug: string): Promise<AutoresearchGoalCompletion | null> {
  const path = autoresearchGoalCompletionPath(cwd, slug);
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8")) as AutoresearchGoalCompletion;
}

export async function startAutoresearchGoal(cwd: string, slug: string): Promise<{ mission: AutoresearchGoalMission; handoff: string }> {
  const mission = await readAutoresearchGoal(cwd, slug);
  if (mission.status === "created") {
    const now = nowIso();
    mission.status = "in_progress";
    mission.started_at = now;
    mission.updated_at = now;
    await writeMission(cwd, mission);
  }
  await appendLedger(cwd, mission.slug, { type: "goal_handoff_emitted", status: mission.status, message: "Emitted artifact-backed agy autoresearch goal handoff" });
  return { mission, handoff: buildAutoresearchGoalHandoff(mission) };
}

export async function recordAutoresearchGoalVerdict(cwd: string, options: { slug: string; verdict: AutoresearchGoalVerdict; evidence: string; summary?: string; artifactPath?: string }): Promise<{ mission: AutoresearchGoalMission; completion: AutoresearchGoalCompletion }> {
  const mission = await readAutoresearchGoal(cwd, options.slug);
  if (mission.status === "complete") throw new AutoresearchGoalError("goal_complete", `Autoresearch goal ${mission.slug} is already complete`);
  const evidence = requireText(options.evidence, "critic evidence");
  const now = nowIso();
  const completion: AutoresearchGoalCompletion = {
    version: 1,
    workflow: "autoresearch-goal",
    slug: mission.slug,
    verdict: options.verdict,
    passed: options.verdict === "pass",
    summary: options.summary?.trim() || evidence,
    evidence,
    ...(options.artifactPath?.trim() ? { artifact_path: options.artifactPath.trim() } : {}),
    ...(mission.critic_command ? { critic_command: mission.critic_command } : {}),
    recorded_at: now,
  };
  mission.status = options.verdict === "pass" ? "passed" : options.verdict === "fail" ? "failed" : "blocked";
  mission.updated_at = now;
  await writeMission(cwd, mission);
  await writeFile(autoresearchGoalCompletionPath(cwd, mission.slug), `${JSON.stringify(completion, null, 2)}\n`, "utf8");
  await appendLedger(cwd, mission.slug, { type: "critic_verdict", status: mission.status, verdict: options.verdict, evidence, artifact_path: options.artifactPath });
  return { mission, completion };
}

export async function completeAutoresearchGoal(cwd: string, options: { slug: string; evidence?: string; hostGoalSnapshot?: unknown }): Promise<{ mission: AutoresearchGoalMission; completion: AutoresearchGoalCompletion }> {
  const mission = await readAutoresearchGoal(cwd, options.slug);
  const completion = await readAutoresearchGoalCompletion(cwd, mission.slug);
  if (!completion || completion.verdict !== "pass" || !completion.passed) {
    throw new AutoresearchGoalError("validation_required", `Cannot complete autoresearch goal until professor-critic validation records verdict=pass in ${mission.artifact_paths.completion}.`);
  }
  if (options.hostGoalSnapshot !== undefined) {
    const reconciliation = reconcileHostGoalSnapshot(options.hostGoalSnapshot, {
      expectedObjective: buildAutoresearchGoalObjective(mission),
      acceptedObjectives: [buildLegacyAutoresearchGoalObjective(mission), mission.topic],
      allowedStatuses: ["complete"],
      requireSnapshot: true,
    });
    if (!reconciliation.ok) throw new AutoresearchGoalError("host_goal_mismatch", formatHostGoalReconciliation(reconciliation));
    completion.host_goal_snapshot = options.hostGoalSnapshot;
  }
  const now = nowIso();
  mission.status = "complete";
  mission.completed_at = now;
  mission.updated_at = now;
  completion.summary = options.evidence?.trim() || completion.summary;
  await writeMission(cwd, mission);
  await writeFile(autoresearchGoalCompletionPath(cwd, mission.slug), `${JSON.stringify(completion, null, 2)}\n`, "utf8");
  await appendLedger(cwd, mission.slug, { type: "goal_completed", status: mission.status, evidence: completion.evidence, host_goal_provided: options.hostGoalSnapshot !== undefined });
  return { mission, completion };
}

export function buildAutoresearchGoalObjective(mission: Pick<AutoresearchGoalMission, "topic" | "rubric" | "slug">): string {
  return [
    `Autoresearch goal: ${mission.topic}`,
    "",
    "Research methodology / professor-critic rubric:",
    mission.rubric,
    "",
    `Completion gate: record a passing professor-critic verdict with omagy autoresearch-goal verdict --slug ${mission.slug} --verdict pass --evidence "<critic artifact/evidence>", then run omagy autoresearch-goal complete --slug ${mission.slug} --evidence "<final audit evidence>".`,
  ].join("\n");
}

export function buildLegacyAutoresearchGoalObjective(mission: Pick<AutoresearchGoalMission, "topic" | "rubric" | "slug">): string {
  return [
    `Autoresearch goal: ${mission.topic}`,
    "",
    "Research methodology / professor-critic rubric:",
    mission.rubric,
    "",
    `Completion gate: professor-critic verdict must be pass before complete for ${mission.slug}.`,
  ].join("\n");
}

export function buildAutoresearchGoalHandoff(mission: AutoresearchGoalMission): string {
  return [
    "OMAGY AUTORESEARCH GOAL HANDOFF",
    "Adapter: artifact-backed agy execution; agy native goal API is not assumed.",
    `Mission: ${mission.artifact_paths.mission}`,
    `Rubric: ${mission.artifact_paths.rubric}`,
    `Ledger: ${mission.artifact_paths.ledger}`,
    `Completion: ${mission.artifact_paths.completion}`,
    "",
    "Execution rules:",
    "- Treat the mission artifacts as the source of truth; this command does not mutate hidden agy goal state.",
    "- Research iteratively against the professor-critic rubric below.",
    "- Record every pass, fail, or blocker with `omagy autoresearch-goal verdict ...`.",
    "- Completion is blocked until a professor-critic verdict records `pass`.",
    "- If agy exposes or the user provides a host goal snapshot, pass it with `--host-goal-json`; otherwise Omagy artifacts remain authoritative.",
    `- Finish by running: omagy autoresearch-goal complete --slug ${mission.slug} --evidence "<final audit evidence>"`,
    "",
    "Objective:",
    buildAutoresearchGoalObjective(mission),
    ...(mission.critic_command ? ["", "Professor-critic command:", mission.critic_command] : []),
  ].join("\n");
}
