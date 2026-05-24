import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getStatePath, resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import { syncRunStateFromModeState } from "../workflow/run-state.js";
import { reconcileWorkflowTransition, syncSkillActive } from "../workflow/transition.js";

const DEFAULT_STAGES = ["deep-interview", "ralplan", "ultragoal", "code-review", "ultraqa"] as const;
const BUILT_IN_STAGES = new Set([...DEFAULT_STAGES, "team", "team-exec", "ralph-verify"]);

type PipelineStageStatus = "completed" | "skipped" | "failed" | "blocked";

interface PipelineStageResult {
  stage: string;
  status: PipelineStageStatus;
  artifacts: Record<string, unknown>;
  recorded_at: string;
  duration_ms?: number;
}

interface PipelineState {
  version: 1;
  mode: "pipeline";
  active: boolean;
  current_phase: string;
  task: string;
  pipeline_name: string;
  pipeline_stages: string[];
  pipeline_stage_index: number;
  pipeline_stage_results: Record<string, PipelineStageResult>;
  handoff_artifacts: Record<string, unknown>;
  review_cycle: number;
  review_verdict?: unknown;
  qa_verdict?: unknown;
  return_to_ralplan_reason?: string;
  pipeline_max_ralph_iterations: number;
  pipeline_worker_count: number;
  pipeline_agent_type: string;
  started_at: string;
  updated_at: string;
  completed_at?: string;
  lifecycle_outcome?: string;
  run_outcome?: string;
}

const PIPELINE_HELP = `omagy pipeline - Configurable OMX-style pipeline orchestrator for agy/Omagy

Usage:
  omagy pipeline start [task text...] [--input <json>] [--json]
  omagy pipeline status [--json]
  omagy pipeline next [--json]
  omagy pipeline record-stage --input <json> [--json]
  omagy pipeline complete [--json]
  omagy pipeline cancel [--json]

Default stages:
  deep-interview -> ralplan -> ultragoal (+ team if needed) -> code-review -> ultraqa
`;

function nowIso(): string {
  return new Date().toISOString();
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function wantsJson(args: readonly string[]): boolean {
  return args.includes("--json");
}

function readValue(args: readonly string[], flag: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function parseInput(args: readonly string[]): Record<string, unknown> {
  const raw = readValue(args, "--input");
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as Record<string, unknown>;
}

function positionalText(args: readonly string[]): string {
  const valueTaking = new Set(["--input"]);
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (valueTaking.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    words.push(arg);
  }
  return words.join(" ").trim();
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function integerValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeStages(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : DEFAULT_STAGES;
  const stages = raw.map((stage) => stringValue(stage)).filter(Boolean);
  if (stages.length === 0) throw new Error("pipeline stages must not be empty");
  for (const stage of stages) {
    if (!BUILT_IN_STAGES.has(stage)) throw new Error(`unsupported pipeline stage: ${stage}`);
  }
  return stages;
}

function currentStage(state: PipelineState): string | undefined {
  return state.pipeline_stages[state.pipeline_stage_index];
}

function isCleanReview(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const verdict = value as Record<string, unknown>;
  return verdict.final_recommendation === "APPROVE" && verdict.architecture_status === "CLEAR";
}

function isCleanQa(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const verdict = value as Record<string, unknown>;
  return verdict.clean === true || verdict.skipped === true;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function readState(path: string): Promise<PipelineState | null> {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(await readFile(path, "utf8")) as PipelineState;
  if (parsed.version !== 1 || parsed.mode !== "pipeline") throw new Error(`invalid pipeline state at ${path}`);
  return parsed;
}

async function syncPipelineState(cwd: string, path: string, state: PipelineState, sessionId?: string): Promise<void> {
  await writeJsonAtomic(path, state);
  await syncSkillActive(cwd, "pipeline", state.active, sessionId);
  await syncRunStateFromModeState("pipeline", state as unknown as Record<string, unknown>, cwd, sessionId, path);
}

function instructionFor(stage: string, state: PipelineState): string {
  const task = JSON.stringify(state.task);
  if (stage === "deep-interview") return `Run /omagy:deep-interview ${state.task}, then record with omagy pipeline record-stage --input '{"stage":"deep-interview","status":"completed","artifacts":{"spec_path":"<path>"}}' --json`;
  if (stage === "ralplan") return `Run /omagy:ralplan ${state.task}, then record PRD/test-spec artifacts with omagy pipeline record-stage --input '{"stage":"ralplan","status":"completed","artifacts":{"prd_path":"<path>","test_spec_path":"<path>"}}' --json`;
  if (stage === "ultragoal") return `Run /omagy:ultragoal for task ${task}; if parallel execution is warranted set artifacts.team_required=true, then record the stage.`;
  if (stage === "team") return "Run /omagy:team from the active Ultragoal story, then record stage=team after integration evidence exists.";
  if (stage === "team-exec") return "Run the explicit legacy team-exec adapter, then record stage=team-exec.";
  if (stage === "ralph-verify") return "Run the explicit legacy ralph-verify adapter, then record stage=ralph-verify.";
  if (stage === "code-review") return "Run /omagy:code-review; record review_verdict in artifacts.review_verdict. Non-clean review returns the pipeline to ralplan.";
  if (stage === "ultraqa") return "Run /omagy:ultraqa after a clean review; record qa_verdict in artifacts.qa_verdict. Non-clean QA returns the pipeline to ralplan.";
  return `Run stage ${stage}, then record it with omagy pipeline record-stage.`;
}

async function startPipeline(args: string[]): Promise<{ state: PipelineState; path: string }> {
  const input = parseInput(args);
  const task = stringValue(input.task) || positionalText(args);
  if (!task) throw new Error("pipeline start requires task text or --input {\"task\":\"...\"}");
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  await reconcileWorkflowTransition(cwd, "pipeline", scope.sessionId);
  const path = getStatePath("pipeline", cwd, scope.sessionId);
  const now = nowIso();
  const stages = normalizeStages(input.stages);
  const state: PipelineState = {
    version: 1,
    mode: "pipeline",
    active: true,
    current_phase: `stage:${stages[0]}`,
    task,
    pipeline_name: stringValue(input.pipeline_name) || stringValue(input.name) || "autopilot-default",
    pipeline_stages: stages,
    pipeline_stage_index: 0,
    pipeline_stage_results: {},
    handoff_artifacts: recordValue(input.handoff_artifacts),
    review_cycle: integerValue(input.review_cycle, 0),
    pipeline_max_ralph_iterations: integerValue(input.maxRalphIterations ?? input.pipeline_max_ralph_iterations, 10),
    pipeline_worker_count: integerValue(input.workerCount ?? input.pipeline_worker_count, 2),
    pipeline_agent_type: stringValue(input.agentType) || stringValue(input.pipeline_agent_type) || "executor",
    started_at: now,
    updated_at: now,
  };
  await syncPipelineState(cwd, path, state, scope.sessionId);
  return { state, path };
}

function mergeArtifacts(state: PipelineState, artifacts: Record<string, unknown>): Record<string, unknown> {
  return { ...state.handoff_artifacts, ...artifacts };
}

function insertTeamIfNeeded(state: PipelineState, artifacts: Record<string, unknown>): void {
  if (state.pipeline_stages[state.pipeline_stage_index] !== "ultragoal") return;
  if (artifacts.team_required !== true && artifacts.teamRequired !== true) return;
  if (state.pipeline_stages.includes("team")) return;
  const codeReviewIndex = state.pipeline_stages.indexOf("code-review");
  const insertAt = codeReviewIndex >= 0 ? codeReviewIndex : state.pipeline_stage_index + 1;
  state.pipeline_stages.splice(insertAt, 0, "team");
}

function advanceAfterRecord(state: PipelineState, stage: string, status: PipelineStageStatus, artifacts: Record<string, unknown>): void {
  if (status === "failed" || status === "blocked") {
    state.active = false;
    state.current_phase = status;
    state.lifecycle_outcome = status === "blocked" ? "blocked" : "failed";
    state.run_outcome = status === "blocked" ? "blocked_on_user" : "failed";
    state.completed_at = nowIso();
    return;
  }

  if (stage === "code-review") {
    state.review_verdict = artifacts.review_verdict ?? artifacts.verdict ?? artifacts;
    if (!isCleanReview(state.review_verdict)) {
      state.review_cycle += 1;
      if (state.review_cycle >= state.pipeline_max_ralph_iterations) {
        state.active = false;
        state.current_phase = "blocked";
        state.lifecycle_outcome = "blocked";
        state.run_outcome = "blocked_on_user";
        state.return_to_ralplan_reason = "code-review remained non-clean after retry ceiling";
        state.completed_at = nowIso();
        return;
      }
      const ralplanIndex = state.pipeline_stages.indexOf("ralplan");
      state.pipeline_stage_index = ralplanIndex >= 0 ? ralplanIndex : 0;
      state.current_phase = `stage:${state.pipeline_stages[state.pipeline_stage_index]}`;
      state.return_to_ralplan_reason = "code-review returned non-clean verdict";
      return;
    }
  }

  if (stage === "ultraqa") {
    state.qa_verdict = artifacts.qa_verdict ?? artifacts.verdict ?? artifacts;
    if (!isCleanQa(state.qa_verdict)) {
      state.review_cycle += 1;
      if (state.review_cycle >= state.pipeline_max_ralph_iterations) {
        state.active = false;
        state.current_phase = "blocked";
        state.lifecycle_outcome = "blocked";
        state.run_outcome = "blocked_on_user";
        state.return_to_ralplan_reason = "ultraqa remained non-clean after retry ceiling";
        state.completed_at = nowIso();
        return;
      }
      const ralplanIndex = state.pipeline_stages.indexOf("ralplan");
      state.pipeline_stage_index = ralplanIndex >= 0 ? ralplanIndex : 0;
      state.current_phase = `stage:${state.pipeline_stages[state.pipeline_stage_index]}`;
      state.return_to_ralplan_reason = "ultraqa returned non-clean verdict";
      return;
    }
  }

  state.pipeline_stage_index += 1;
  if (state.pipeline_stage_index >= state.pipeline_stages.length) {
    state.active = false;
    state.current_phase = "complete";
    state.lifecycle_outcome = "finished";
    state.run_outcome = "finish";
    state.completed_at = nowIso();
    return;
  }
  state.current_phase = `stage:${state.pipeline_stages[state.pipeline_stage_index]}`;
}

async function loadActivePipeline(): Promise<{ cwd: string; path: string; sessionId?: string; state: PipelineState }> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const path = getStatePath("pipeline", cwd, scope.sessionId);
  const state = await readState(path);
  if (!state) throw new Error("No pipeline state found. Run `omagy pipeline start ...` first.");
  return { cwd, path, sessionId: scope.sessionId, state };
}

async function recordStage(args: string[]): Promise<{ state: PipelineState; path: string }> {
  const input = parseInput(args);
  const { cwd, path, sessionId, state } = await loadActivePipeline();
  if (state.active !== true) throw new Error("pipeline is not active");
  const stage = stringValue(input.stage);
  if (!stage) throw new Error("record-stage requires input.stage");
  const expected = currentStage(state);
  if (stage !== expected) throw new Error(`record-stage expected current stage ${expected}, got ${stage}`);
  const status = stringValue(input.status) as PipelineStageStatus || "completed";
  if (!["completed", "skipped", "failed", "blocked"].includes(status)) throw new Error("record-stage status must be completed, skipped, failed, or blocked");
  const artifacts = recordValue(input.artifacts);
  insertTeamIfNeeded(state, artifacts);
  const now = nowIso();
  state.pipeline_stage_results[stage] = {
    stage,
    status,
    artifacts,
    recorded_at: now,
    ...(typeof input.duration_ms === "number" ? { duration_ms: input.duration_ms } : {}),
  };
  state.handoff_artifacts = mergeArtifacts(state, artifacts);
  state.updated_at = now;
  delete state.return_to_ralplan_reason;
  advanceAfterRecord(state, stage, status, artifacts);
  await syncPipelineState(cwd, path, state, sessionId);
  return { state, path };
}

async function completePipeline(): Promise<{ state: PipelineState; path: string }> {
  const { cwd, path, sessionId, state } = await loadActivePipeline();
  const missing = state.pipeline_stages.filter((stage) => !state.pipeline_stage_results[stage] && stage !== "team");
  if (missing.length > 0) throw new Error(`pipeline cannot complete until stages are recorded: ${missing.join(", ")}`);
  const now = nowIso();
  state.active = false;
  state.current_phase = "complete";
  state.lifecycle_outcome = "finished";
  state.run_outcome = "finish";
  state.completed_at = now;
  state.updated_at = now;
  await syncPipelineState(cwd, path, state, sessionId);
  return { state, path };
}

async function cancelPipeline(): Promise<{ state: PipelineState; path: string }> {
  const { cwd, path, sessionId, state } = await loadActivePipeline();
  const now = nowIso();
  state.active = false;
  state.current_phase = "cancelled";
  state.lifecycle_outcome = "userinterlude";
  state.run_outcome = "cancelled";
  state.completed_at = now;
  state.updated_at = now;
  await syncPipelineState(cwd, path, state, sessionId);
  return { state, path };
}

async function statusPipeline(): Promise<{ state: PipelineState | null; path: string }> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const path = getStatePath("pipeline", cwd, scope.sessionId);
  return { state: await readState(path), path };
}

export async function pipelineCommand(args: string[]): Promise<void> {
  const [commandRaw = "help", ...rest] = args;
  const command = commandRaw.toLowerCase();
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(`${PIPELINE_HELP}\n`);
      return;
    }
    if (command === "start") {
      const result = await startPipeline(rest);
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy pipeline start", ...result, next_instruction: instructionFor(currentStage(result.state)!, result.state) });
      else process.stdout.write(`pipeline started: ${result.state.pipeline_name} stage=${currentStage(result.state)}\n${instructionFor(currentStage(result.state)!, result.state)}\n`);
      return;
    }
    if (command === "status") {
      const result = await statusPipeline();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy pipeline status", ...result, current_stage: result.state ? currentStage(result.state) : null });
      else process.stdout.write(result.state ? `pipeline: ${result.state.pipeline_name} phase=${result.state.current_phase} active=${result.state.active}\n` : "No pipeline state found.\n");
      return;
    }
    if (command === "next") {
      const { state, path } = await loadActivePipeline();
      const stage = currentStage(state);
      const payload = stage
        ? { ok: true, command: "omagy pipeline next", path, stage, instruction: instructionFor(stage, state), state }
        : { ok: true, command: "omagy pipeline next", path, stage: null, instruction: "Pipeline is complete.", state };
      if (wantsJson(rest)) printJson(payload);
      else process.stdout.write(`${payload.instruction}\n`);
      return;
    }
    if (command === "record-stage" || command === "record") {
      const result = await recordStage(rest);
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy pipeline record-stage", ...result, current_stage: currentStage(result.state) ?? null });
      else process.stdout.write(`pipeline recorded: phase=${result.state.current_phase}\n`);
      return;
    }
    if (command === "complete") {
      const result = await completePipeline();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy pipeline complete", ...result });
      else process.stdout.write("pipeline complete\n");
      return;
    }
    if (command === "cancel") {
      const result = await cancelPipeline();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy pipeline cancel", ...result });
      else process.stdout.write("pipeline cancelled\n");
      return;
    }
    throw new Error(PIPELINE_HELP.trim());
  } catch (error) {
    process.stderr.write(`[pipeline] ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
