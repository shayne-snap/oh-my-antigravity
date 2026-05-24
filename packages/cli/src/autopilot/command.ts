import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import {
  getReadScopedStatePaths,
  getStatePath,
  resolveStateScope,
  resolveWorkingDirectoryForState,
} from "../state/paths.js";
import { syncRunStateFromModeState } from "../workflow/run-state.js";
import { syncSkillActive } from "../workflow/transition.js";
import { isCleanReviewVerdict, isNonCleanReviewVerdict, type ReviewVerdict } from "../review/types.js";

type JsonObject = Record<string, unknown>;
type AutopilotPhase = "deep-interview" | "ralplan" | "ultragoal" | "team" | "code-review" | "ultraqa" | "complete" | "blocked" | "cancelled";
type AutopilotExecutablePhase = "deep-interview" | "ralplan" | "ultragoal" | "team";

interface AutopilotHandoffArtifacts {
  context_snapshot_path: string;
  deep_interview: JsonObject | null;
  ralplan: JsonObject | null;
  ultragoal: JsonObject | null;
  team: JsonObject | null;
  code_review: JsonObject | null;
  ultraqa: JsonObject | null;
}

interface AutopilotState {
  version: 1;
  mode: "autopilot";
  active: boolean;
  current_phase: AutopilotPhase;
  task: string;
  desired_outcome: string;
  iteration: number;
  review_cycle: number;
  qa_cycle: number;
  max_iterations: number;
  max_repeated_review_failures: number;
  max_repeated_qa_failures: number;
  team_required: boolean;
  phase_cycle: ["deep-interview", "ralplan", "ultragoal", "team", "code-review", "ultraqa"];
  handoff_artifacts: AutopilotHandoffArtifacts;
  review_verdict: ReviewVerdict | JsonObject | null;
  qa_verdict: JsonObject | null;
  return_to_ralplan_reason: string | null;
  return_to_ultragoal_reason: string | null;
  repeated_review_failure_count: number;
  repeated_qa_failure_count: number;
  last_review_reason: string | null;
  last_qa_reason: string | null;
  started_at: string;
  updated_at: string;
  completed_at?: string;
  blocked_reason?: string;
  cancelled_at?: string;
  lifecycle_outcome?: "finished" | "blocked" | "userinterlude";
  run_outcome?: "finish" | "blocked_on_user" | "cancelled" | "continue";
}

interface AutopilotArgs extends JsonObject {
  workingDirectory?: unknown;
  task?: unknown;
  desired_outcome?: unknown;
  desiredOutcome?: unknown;
  known_facts?: unknown;
  knownFacts?: unknown;
  constraints?: unknown;
  unknowns?: unknown;
  touchpoints?: unknown;
  reuse?: unknown;
  max_iterations?: unknown;
  max_repeated_review_failures?: unknown;
  max_repeated_qa_failures?: unknown;
  skip_deep_interview?: unknown;
  skipDeepInterview?: unknown;
  team_required?: unknown;
  teamRequired?: unknown;
  phase?: unknown;
  artifacts?: unknown;
  review_verdict?: unknown;
  reviewVerdict?: unknown;
  qa_verdict?: unknown;
  qaVerdict?: unknown;
  return_to_ralplan_reason?: unknown;
  returnToRalplanReason?: unknown;
  return_to_ultragoal_reason?: unknown;
  returnToUltragoalReason?: unknown;
  review_report_path?: unknown;
  review_report_json_path?: unknown;
  qa_report_path?: unknown;
  qa_report_json_path?: unknown;
  scenario_matrix_path?: unknown;
  evidence?: unknown;
}

export const AUTOPILOT_HELP = `Usage:
  omagy autopilot [task text...] [--json]
  omagy autopilot start [--input <json>] [--json] [task text...]
  omagy autopilot status [--json]
  omagy autopilot next [--json]
  omagy autopilot record-phase --input <json> [--json]
  omagy autopilot record-review --input <json> [--json]
  omagy autopilot record-qa --input <json> [--json]
  omagy autopilot complete [--json]
  omagy autopilot cancel [--json]

Contract:
  /omagy:deep-interview -> /omagy:ralplan -> /omagy:ultragoal -> /omagy:team when needed -> /omagy:code-review -> /omagy:ultraqa
`;

function wantsJson(args: string[]): boolean {
  return args.includes("--json");
}

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function parseInput(args: string[]): AutopilotArgs {
  const raw = findArg(args, "--input");
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as AutopilotArgs;
}

function positionalTask(args: string[]): string {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--json") continue;
    if (arg === "--input") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--input=")) continue;
    if (arg.startsWith("-")) continue;
    result.push(arg);
  }
  return result.join(" ").trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requiredString(value: unknown, name: string): string {
  const text = optionalString(value);
  if (!text) throw new Error(`${name} must be a non-empty string`);
  return text;
}

function optionalPositiveInteger(value: unknown, fallback: number, name: string): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asJsonObject(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be a JSON object`);
  return value as JsonObject;
}

function slugPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "autopilot";
}

function timestampForPath(now: string): string {
  return now.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function readJson(path: string): Promise<JsonObject | null> {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : null;
}

async function autopilotStatePath(cwd: string): Promise<string> {
  const scope = await resolveStateScope(cwd);
  return getStatePath("autopilot", cwd, scope.sessionId);
}

async function readAutopilotState(cwd: string): Promise<{ path: string; state: AutopilotState } | null> {
  for (const path of await getReadScopedStatePaths("autopilot", cwd)) {
    const parsed = await readJson(path);
    if (parsed) return { path, state: parsed as unknown as AutopilotState };
  }
  return null;
}

async function persistAutopilotState(cwd: string, path: string, state: AutopilotState): Promise<void> {
  await writeJsonAtomic(path, state);
  const scope = await resolveStateScope(cwd);
  await syncSkillActive(cwd, "autopilot", state.active === true, scope.sessionId);
  await syncRunStateFromModeState("autopilot", state as unknown as JsonObject, cwd, scope.sessionId, path);
}

async function listContextSnapshots(cwd: string, slug: string): Promise<string[]> {
  const dir = join(cwd, ".omagy", "context");
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(`${slug}-`) && entry.name.endsWith(".md"))
    .map((entry) => `.omagy/context/${entry.name}`)
    .sort();
}

function renderContextSnapshot(args: AutopilotArgs, task: string, desiredOutcome: string): string {
  const list = (value: unknown): string[] => Array.isArray(value) ? value.map((entry) => String(entry)).filter(Boolean) : optionalString(value) ? [String(value)] : [];
  const section = (title: string, values: string[]): string[] => [
    `## ${title}`,
    "",
    ...(values.length ? values.map((value) => `- ${value}`) : ["- (none recorded)"]),
    "",
  ];
  return [
    "# Autopilot Context Snapshot",
    "",
    `Task: ${task}`,
    `Desired outcome: ${desiredOutcome}`,
    "",
    ...section("Known Facts / Evidence", list(args.known_facts ?? args.knownFacts)),
    ...section("Constraints", list(args.constraints)),
    ...section("Unknowns / Open Questions", list(args.unknowns)),
    ...section("Likely Codebase Touchpoints", list(args.touchpoints)),
  ].join("\n");
}

async function ensureContextSnapshot(cwd: string, args: AutopilotArgs, task: string, desiredOutcome: string, now: string): Promise<{ path: string; reused: boolean }> {
  const slug = slugPart(task);
  if (args.reuse !== false) {
    const existing = await listContextSnapshots(cwd, slug);
    const latest = existing.at(-1);
    if (latest) return { path: latest, reused: true };
  }
  const path = `.omagy/context/${slug}-${timestampForPath(now)}.md`;
  const absolute = join(cwd, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, renderContextSnapshot(args, task, desiredOutcome), "utf8");
  return { path, reused: false };
}

function reviewReason(verdict: unknown, fallback?: string): string {
  const explicit = optionalString(fallback);
  if (explicit) return explicit;
  if (verdict && typeof verdict === "object" && !Array.isArray(verdict)) {
    const record = verdict as JsonObject;
    return optionalString(record.summary) ?? "Code review is not clean; return findings to ralplan.";
  }
  return "Code review is not clean; return findings to ralplan.";
}

function qaReason(verdict: unknown, fallback?: string): string {
  const explicit = optionalString(fallback);
  if (explicit) return explicit;
  if (verdict && typeof verdict === "object" && !Array.isArray(verdict)) {
    const record = verdict as JsonObject;
    return optionalString(record.summary) ?? "UltraQA is not clean; return findings to execution.";
  }
  return "UltraQA is not clean; return findings to execution.";
}

function artifactRequiresTeam(value: JsonObject): boolean {
  return value.team_required === true || value.teamRequired === true || value.needs_team === true || value.needsTeam === true || value.execution_owner === "team" || value.executionOwner === "team";
}

function isCleanQaVerdict(verdict: unknown): boolean {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return false;
  const record = verdict as JsonObject;
  return record.clean === true || record.skipped === true;
}

function isNonCleanQaVerdict(verdict: unknown): boolean {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return false;
  const record = verdict as JsonObject;
  return record.clean === false || record.status === "fail" || record.status === "failed" || record.final_recommendation === "FAIL";
}

function instructionFor(state: AutopilotState): string {
  if (state.current_phase === "deep-interview") {
    return `Run /omagy:deep-interview from ${state.handoff_artifacts.context_snapshot_path}. Record crystallized spec and handoff with omagy autopilot record-phase --input '{"phase":"deep-interview","artifacts":{"spec_path":"<path>","handoff_path":"<path>","ambiguity_score":0.18}}' --json.`;
  }
  if (state.current_phase === "ralplan") {
    const reason = state.return_to_ralplan_reason ? ` Review return reason: ${state.return_to_ralplan_reason}` : "";
    return `Run /omagy:ralplan from ${state.handoff_artifacts.context_snapshot_path}.${reason} Complete with omagy autopilot record-phase --input '{"phase":"ralplan","artifacts":{"prd_path":"<path>","test_spec_paths":["<path>"]}}' --json.`;
  }
  if (state.current_phase === "ultragoal") {
    const reason = state.return_to_ultragoal_reason ? ` QA return reason: ${state.return_to_ultragoal_reason}` : "";
    return `Run /omagy:ultragoal from the approved ralplan handoff.${reason} Record execution evidence with omagy autopilot record-phase --input '{"phase":"ultragoal","artifacts":{"goals_path":".omagy/ultragoal/goals.json","ledger_path":".omagy/ultragoal/ledger.jsonl","verification_evidence":["..."],"changed_files":["..."],"team_required":false}}' --json.`;
  }
  if (state.current_phase === "team") {
    return "Run /omagy:team for the approved parallel handoff. Record team evidence with omagy autopilot record-phase --input '{\"phase\":\"team\",\"artifacts\":{\"team_name\":\"<team>\",\"task_count\":3,\"verification_evidence\":[\"...\"]}}' --json.";
  }
  if (state.current_phase === "code-review") {
    return "Run /omagy:code-review on the Ultragoal/Team diff and artifacts. Record the verdict with omagy autopilot record-review --input '{\"review_verdict\":{...},\"review_report_path\":\"...\"}' --json.";
  }
  if (state.current_phase === "ultraqa") {
    return "Run /omagy:ultraqa after the clean code-review verdict. Record QA with omagy autopilot record-qa --input '{\"qa_verdict\":{\"clean\":true,\"summary\":\"...\"},\"scenario_matrix_path\":\".omagy/reports/ultraqa-report.md\",\"evidence\":[\"...\"]}' --json.";
  }
  if (state.current_phase === "complete") return "Autopilot is complete after clean code-review and UltraQA gates.";
  if (state.current_phase === "blocked") return `Autopilot is blocked: ${state.blocked_reason ?? "unknown blocker"}.`;
  return "Autopilot is cancelled; preserved handoff artifacts may be used to resume manually.";
}

export async function startAutopilot(args: AutopilotArgs): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const existing = await readAutopilotState(cwd);
  if (existing?.state.active === true) throw new Error("An active autopilot workflow already exists.");
  const now = new Date().toISOString();
  const task = requiredString(args.task, "task");
  const desiredOutcome = optionalString(args.desired_outcome ?? args.desiredOutcome) ?? task;
  const context = await ensureContextSnapshot(cwd, args, task, desiredOutcome, now);
  const state: AutopilotState = {
    version: 1,
    mode: "autopilot",
    active: true,
    current_phase: optionalBoolean(args.skip_deep_interview ?? args.skipDeepInterview) === true ? "ralplan" : "deep-interview",
    task,
    desired_outcome: desiredOutcome,
    iteration: 1,
    review_cycle: 0,
    qa_cycle: 0,
    max_iterations: optionalPositiveInteger(args.max_iterations, 10, "max_iterations"),
    max_repeated_review_failures: optionalPositiveInteger(args.max_repeated_review_failures, 3, "max_repeated_review_failures"),
    max_repeated_qa_failures: optionalPositiveInteger(args.max_repeated_qa_failures, 3, "max_repeated_qa_failures"),
    team_required: optionalBoolean(args.team_required ?? args.teamRequired) === true,
    phase_cycle: ["deep-interview", "ralplan", "ultragoal", "team", "code-review", "ultraqa"],
    handoff_artifacts: {
      context_snapshot_path: context.path,
      deep_interview: null,
      ralplan: null,
      ultragoal: null,
      team: null,
      code_review: null,
      ultraqa: null,
    },
    review_verdict: null,
    qa_verdict: null,
    return_to_ralplan_reason: null,
    return_to_ultragoal_reason: null,
    repeated_review_failure_count: 0,
    repeated_qa_failure_count: 0,
    last_review_reason: null,
    last_qa_reason: null,
    started_at: now,
    updated_at: now,
    run_outcome: "continue",
  };
  const path = await autopilotStatePath(cwd);
  await persistAutopilotState(cwd, path, state);
  return { command: "omagy autopilot start", status: "active", path, context_snapshot_path: context.path, context_reused: context.reused, state, instruction: instructionFor(state) };
}

export async function statusAutopilot(args: AutopilotArgs = {}): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  if (!ref) return { command: "omagy autopilot status", status: "missing", active: false, instruction: "No Autopilot state found." };
  return { command: "omagy autopilot status", status: ref.state.active ? "active" : ref.state.current_phase, active: ref.state.active, path: ref.path, state: ref.state, instruction: instructionFor(ref.state) };
}

export async function nextAutopilot(args: AutopilotArgs = {}): Promise<JsonObject> {
  const status = await statusAutopilot(args);
  if (status.status === "missing") return { command: "omagy autopilot next", status: "idle", instruction: "No active Autopilot workflow exists." };
  return { command: "omagy autopilot next", status: status.status, state: status.state, instruction: status.instruction };
}

export async function recordAutopilotPhase(args: AutopilotArgs): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  if (!ref?.state.active) throw new Error("No active autopilot workflow exists.");
  const phase = requiredString(args.phase, "phase") as AutopilotExecutablePhase;
  if (phase !== "deep-interview" && phase !== "ralplan" && phase !== "ultragoal" && phase !== "team") throw new Error("phase must be deep-interview, ralplan, ultragoal, or team");
  if (ref.state.current_phase !== phase) throw new Error(`autopilot is in phase ${ref.state.current_phase}, not ${phase}`);
  const artifacts = asJsonObject(args.artifacts, "artifacts");
  const now = new Date().toISOString();
  const teamRequired = ref.state.team_required || artifactRequiresTeam(artifacts);
  const nextPhase: AutopilotPhase =
    phase === "deep-interview" ? "ralplan"
      : phase === "ralplan" ? "ultragoal"
        : phase === "ultragoal" ? teamRequired ? "team" : "code-review"
          : "code-review";
  const next: AutopilotState = {
    ...ref.state,
    current_phase: nextPhase,
    team_required: teamRequired,
    return_to_ultragoal_reason: phase === "ultragoal" ? null : ref.state.return_to_ultragoal_reason,
    updated_at: now,
    handoff_artifacts: {
      ...ref.state.handoff_artifacts,
      [phase === "deep-interview" ? "deep_interview" : phase]: artifacts,
    },
  };
  await persistAutopilotState(cwd, ref.path, next);
  return { command: "omagy autopilot record-phase", status: "recorded", path: ref.path, state: next, instruction: instructionFor(next) };
}

export async function recordAutopilotReview(args: AutopilotArgs): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  if (!ref?.state.active) throw new Error("No active autopilot workflow exists.");
  if (ref.state.current_phase !== "code-review") throw new Error(`autopilot is in phase ${ref.state.current_phase}, not code-review`);
  const verdict = asJsonObject(args.review_verdict ?? args.reviewVerdict, "review_verdict") as ReviewVerdict | JsonObject;
  const reviewArtifacts: JsonObject = {
    review_verdict: verdict,
    ...(optionalString(args.review_report_path) ? { review_report_path: optionalString(args.review_report_path) } : {}),
    ...(optionalString(args.review_report_json_path) ? { review_report_json_path: optionalString(args.review_report_json_path) } : {}),
    ...(args.evidence ? { evidence: args.evidence } : {}),
  };
  const now = new Date().toISOString();
  if (isCleanReviewVerdict(verdict)) {
    const next: AutopilotState = {
      ...ref.state,
      active: true,
      current_phase: "ultraqa",
      review_verdict: verdict,
      return_to_ralplan_reason: null,
      updated_at: now,
      run_outcome: "continue",
      handoff_artifacts: {
        ...ref.state.handoff_artifacts,
        code_review: reviewArtifacts,
      },
    };
    await persistAutopilotState(cwd, ref.path, next);
    return { command: "omagy autopilot record-review", status: "qa_required", path: ref.path, state: next, instruction: instructionFor(next) };
  }
  if (!isNonCleanReviewVerdict(verdict)) throw new Error("review_verdict must be a clean or non-clean review verdict");
  const reason = reviewReason(verdict, optionalString(args.return_to_ralplan_reason ?? args.returnToRalplanReason));
  const reasonHash = createHash("sha256").update(reason).digest("hex");
  const previousHash = ref.state.last_review_reason ? createHash("sha256").update(ref.state.last_review_reason).digest("hex") : null;
  const repeated = previousHash === reasonHash ? ref.state.repeated_review_failure_count + 1 : 1;
  const reviewCycle = ref.state.review_cycle + 1;
  const blocked = repeated >= ref.state.max_repeated_review_failures || reviewCycle >= ref.state.max_iterations;
  const next: AutopilotState = {
    ...ref.state,
    active: !blocked,
    current_phase: blocked ? "blocked" : "ralplan",
    iteration: ref.state.iteration + 1,
    review_cycle: reviewCycle,
    review_verdict: verdict,
    return_to_ralplan_reason: reason,
    repeated_review_failure_count: repeated,
    last_review_reason: reason,
    updated_at: now,
    ...(blocked ? {
      completed_at: now,
      blocked_reason: repeated >= ref.state.max_repeated_review_failures
        ? "same review failure recurred without meaningful new plan"
        : "autopilot max_iterations exceeded",
      lifecycle_outcome: "blocked" as const,
      run_outcome: "blocked_on_user" as const,
    } : { run_outcome: "continue" as const }),
    handoff_artifacts: {
      ...ref.state.handoff_artifacts,
      code_review: reviewArtifacts,
    },
  };
  await persistAutopilotState(cwd, ref.path, next);
  return { command: "omagy autopilot record-review", status: blocked ? "blocked" : "return_to_ralplan", path: ref.path, state: next, instruction: instructionFor(next) };
}

export async function recordAutopilotQa(args: AutopilotArgs): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  if (!ref?.state.active) throw new Error("No active autopilot workflow exists.");
  if (ref.state.current_phase !== "ultraqa") throw new Error(`autopilot is in phase ${ref.state.current_phase}, not ultraqa`);
  const verdict = asJsonObject(args.qa_verdict ?? args.qaVerdict, "qa_verdict");
  const qaArtifacts: JsonObject = {
    qa_verdict: verdict,
    ...(optionalString(args.qa_report_path) ? { qa_report_path: optionalString(args.qa_report_path) } : {}),
    ...(optionalString(args.qa_report_json_path) ? { qa_report_json_path: optionalString(args.qa_report_json_path) } : {}),
    ...(optionalString(args.scenario_matrix_path) ? { scenario_matrix_path: optionalString(args.scenario_matrix_path) } : {}),
    ...(args.evidence ? { evidence: args.evidence } : {}),
  };
  const now = new Date().toISOString();
  if (isCleanQaVerdict(verdict)) {
    const next: AutopilotState = {
      ...ref.state,
      active: false,
      current_phase: "complete",
      qa_verdict: verdict,
      return_to_ultragoal_reason: null,
      updated_at: now,
      completed_at: now,
      lifecycle_outcome: "finished",
      run_outcome: "finish",
      handoff_artifacts: {
        ...ref.state.handoff_artifacts,
        ultraqa: qaArtifacts,
      },
    };
    await persistAutopilotState(cwd, ref.path, next);
    return { command: "omagy autopilot record-qa", status: "complete", path: ref.path, state: next, instruction: instructionFor(next) };
  }
  if (!isNonCleanQaVerdict(verdict)) throw new Error("qa_verdict must be clean/skipped or non-clean");
  const reason = qaReason(verdict, optionalString(args.return_to_ultragoal_reason ?? args.returnToUltragoalReason));
  const reasonHash = createHash("sha256").update(reason).digest("hex");
  const previousHash = ref.state.last_qa_reason ? createHash("sha256").update(ref.state.last_qa_reason).digest("hex") : null;
  const repeated = previousHash === reasonHash ? ref.state.repeated_qa_failure_count + 1 : 1;
  const qaCycle = ref.state.qa_cycle + 1;
  const blocked = repeated >= ref.state.max_repeated_qa_failures || (ref.state.review_cycle + qaCycle) >= ref.state.max_iterations;
  const next: AutopilotState = {
    ...ref.state,
    active: !blocked,
    current_phase: blocked ? "blocked" : "ultragoal",
    iteration: ref.state.iteration + 1,
    qa_cycle: qaCycle,
    qa_verdict: verdict,
    return_to_ultragoal_reason: reason,
    repeated_qa_failure_count: repeated,
    last_qa_reason: reason,
    updated_at: now,
    ...(blocked ? {
      completed_at: now,
      blocked_reason: repeated >= ref.state.max_repeated_qa_failures
        ? "same UltraQA failure recurred without meaningful execution change"
        : "autopilot max_iterations exceeded",
      lifecycle_outcome: "blocked" as const,
      run_outcome: "blocked_on_user" as const,
    } : { run_outcome: "continue" as const }),
    handoff_artifacts: {
      ...ref.state.handoff_artifacts,
      ultraqa: qaArtifacts,
    },
  };
  await persistAutopilotState(cwd, ref.path, next);
  return { command: "omagy autopilot record-qa", status: blocked ? "blocked" : "return_to_ultragoal", path: ref.path, state: next, instruction: instructionFor(next) };
}

export async function completeAutopilot(args: AutopilotArgs = {}): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  if (!ref) throw new Error("No autopilot workflow exists.");
  if (!isCleanReviewVerdict(ref.state.review_verdict)) throw new Error("autopilot cannot complete without a clean code-review verdict (APPROVE + CLEAR)");
  if (!isCleanQaVerdict(ref.state.qa_verdict)) throw new Error("autopilot cannot complete without a clean or explicitly skipped UltraQA verdict");
  const now = new Date().toISOString();
  const next: AutopilotState = {
    ...ref.state,
    active: false,
    current_phase: "complete",
    return_to_ralplan_reason: null,
    updated_at: now,
    completed_at: ref.state.completed_at ?? now,
    lifecycle_outcome: "finished",
    run_outcome: "finish",
  };
  await persistAutopilotState(cwd, ref.path, next);
  return { command: "omagy autopilot complete", status: "complete", path: ref.path, state: next };
}

export async function cancelAutopilot(args: AutopilotArgs = {}): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(optionalString(args.workingDirectory));
  const ref = await readAutopilotState(cwd);
  const now = new Date().toISOString();
  const base = ref?.state ?? {
    version: 1,
    mode: "autopilot",
    task: "",
    desired_outcome: "",
    iteration: 1,
    review_cycle: 0,
    qa_cycle: 0,
    max_iterations: 10,
    max_repeated_review_failures: 3,
    max_repeated_qa_failures: 3,
    team_required: false,
    phase_cycle: ["deep-interview", "ralplan", "ultragoal", "team", "code-review", "ultraqa"],
    handoff_artifacts: { context_snapshot_path: "", deep_interview: null, ralplan: null, ultragoal: null, team: null, code_review: null, ultraqa: null },
    review_verdict: null,
    qa_verdict: null,
    return_to_ralplan_reason: null,
    return_to_ultragoal_reason: null,
    repeated_review_failure_count: 0,
    repeated_qa_failure_count: 0,
    last_review_reason: null,
    last_qa_reason: null,
    started_at: now,
    updated_at: now,
  } as AutopilotState;
  const path = ref?.path ?? await autopilotStatePath(cwd);
  const next: AutopilotState = {
    ...base,
    active: false,
    current_phase: "cancelled",
    updated_at: now,
    cancelled_at: now,
    completed_at: now,
    lifecycle_outcome: "userinterlude",
    run_outcome: "cancelled",
  };
  await persistAutopilotState(cwd, path, next);
  return { command: "omagy autopilot cancel", status: "cancelled", path, state: next };
}

export async function autopilotCommand(args: string[]): Promise<void> {
  const [subcommandRaw = "", ...rest] = args;
  const subcommand = subcommandRaw.toLowerCase();
  const print = (value: unknown): void => {
    process.stdout.write(`${JSON.stringify(value, null, wantsJson(rest) || wantsJson(args) ? 0 : 2)}\n`);
  };
  try {
    if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
      process.stdout.write(AUTOPILOT_HELP);
      return;
    }
    if (subcommand === "status") return print(await statusAutopilot(parseInput(rest)));
    if (subcommand === "next") return print(await nextAutopilot(parseInput(rest)));
    if (subcommand === "record-phase") return print(await recordAutopilotPhase(parseInput(rest)));
    if (subcommand === "record-review") return print(await recordAutopilotReview(parseInput(rest)));
    if (subcommand === "record-qa") return print(await recordAutopilotQa(parseInput(rest)));
    if (subcommand === "complete") return print(await completeAutopilot(parseInput(rest)));
    if (subcommand === "cancel") return print(await cancelAutopilot(parseInput(rest)));
    const input = parseInput(subcommand === "start" ? rest : args);
    const task = positionalTask(subcommand === "start" ? rest : args) || optionalString(input.task);
    return print(await startAutopilot({ ...input, task }));
  } catch (error) {
    process.stderr.write(`omagy autopilot: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
