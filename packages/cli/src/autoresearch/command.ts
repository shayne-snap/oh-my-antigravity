import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getStatePath, resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import { syncRunStateFromModeState } from "../workflow/run-state.js";
import { reconcileWorkflowTransition, syncSkillActive } from "../workflow/transition.js";

type AutoresearchValidationMode = "mission-validator-script" | "prompt-architect-artifact";

interface AutoresearchState {
  version: 1;
  mode: "autoresearch";
  active: boolean;
  current_phase: string;
  task: string;
  validation_mode: AutoresearchValidationMode;
  completion_artifact_path: string;
  mission_validator_command?: string;
  validator_prompt?: string;
  output_artifact_path?: string;
  started_at: string;
  updated_at: string;
  completed_at?: string;
  lifecycle_outcome?: string;
  run_outcome?: string;
  completion_validation?: Record<string, unknown>;
}

const AUTORESEARCH_HELP = `omagy autoresearch - Skill-first validator-gated research loop

Usage:
  omagy autoresearch start [task text...] --input <json> [--json]
  omagy autoresearch status [--json]
  omagy autoresearch complete [--json]
  omagy autoresearch cancel [--json]

Direct launch is intentionally unsupported. Use /omagy:deep-interview --autoresearch
for intake, then /omagy:autoresearch for execution.

Required state:
  validation_mode: mission-validator-script | prompt-architect-artifact
  completion_artifact_path: path to validator artifact JSON
  mission_validator_command: required for mission-validator-script
  validator_prompt: required for prompt-architect-artifact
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

function normalizeValidationMode(value: unknown): AutoresearchValidationMode {
  if (value === "mission-validator-script" || value === "prompt-architect-artifact") return value;
  throw new Error("validation_mode must be mission-validator-script or prompt-architect-artifact");
}

function validateStartInput(input: Record<string, unknown>, task: string): Omit<AutoresearchState, "started_at" | "updated_at"> {
  if (!task) throw new Error("autoresearch start requires task text or --input {\"task\":\"...\"}");
  const validationMode = normalizeValidationMode(input.validation_mode);
  const completionArtifactPath = stringValue(input.completion_artifact_path);
  if (!completionArtifactPath) throw new Error("completion_artifact_path is required");
  const state: Omit<AutoresearchState, "started_at" | "updated_at"> = {
    version: 1,
    mode: "autoresearch",
    active: true,
    current_phase: "researching",
    task,
    validation_mode: validationMode,
    completion_artifact_path: completionArtifactPath,
  };
  if (validationMode === "mission-validator-script") {
    const command = stringValue(input.mission_validator_command);
    if (!command) throw new Error("mission_validator_command is required for mission-validator-script");
    state.mission_validator_command = command;
  } else {
    const prompt = stringValue(input.validator_prompt);
    if (!prompt) throw new Error("validator_prompt is required for prompt-architect-artifact");
    state.validator_prompt = prompt;
    const output = stringValue(input.output_artifact_path);
    if (output) state.output_artifact_path = output;
  }
  return state;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function readState(path: string): Promise<AutoresearchState | null> {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(await readFile(path, "utf8")) as AutoresearchState;
  if (parsed.version !== 1 || parsed.mode !== "autoresearch") throw new Error(`invalid autoresearch state at ${path}`);
  return parsed;
}

async function syncAutoresearchState(cwd: string, path: string, state: AutoresearchState, sessionId?: string): Promise<void> {
  await writeJsonAtomic(path, state);
  await syncSkillActive(cwd, "autoresearch", state.active, sessionId);
  await syncRunStateFromModeState("autoresearch", state as unknown as Record<string, unknown>, cwd, sessionId, path);
}

async function startAutoresearch(args: string[]): Promise<{ state: AutoresearchState; path: string }> {
  const input = parseInput(args);
  const task = stringValue(input.task) || positionalText(args);
  const base = validateStartInput(input, task);
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  await reconcileWorkflowTransition(cwd, "autoresearch", scope.sessionId);
  const path = getStatePath("autoresearch", cwd, scope.sessionId);
  const now = nowIso();
  const state: AutoresearchState = { ...base, started_at: now, updated_at: now };
  await syncAutoresearchState(cwd, path, state, scope.sessionId);
  return { state, path };
}

async function loadAutoresearch(): Promise<{ cwd: string; path: string; sessionId?: string; state: AutoresearchState }> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const path = getStatePath("autoresearch", cwd, scope.sessionId);
  const state = await readState(path);
  if (!state) throw new Error("No autoresearch state found. Run `omagy autoresearch start --input ...` first.");
  return { cwd, path, sessionId: scope.sessionId, state };
}

async function readCompletionArtifact(state: AutoresearchState, cwd: string): Promise<Record<string, unknown>> {
  const path = state.completion_artifact_path.startsWith("/") ? state.completion_artifact_path : join(cwd, state.completion_artifact_path);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new Error(`completion artifact is missing: ${state.completion_artifact_path}`);
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("completion artifact must be a JSON object");
  return parsed as Record<string, unknown>;
}

function validateCompletionArtifact(state: AutoresearchState, artifact: Record<string, unknown>): string | null {
  if (state.validation_mode === "mission-validator-script") {
    if (artifact.passed === true || artifact.status === "passed") return null;
    return "mission-validator-script completion artifact must include passed=true or status=passed";
  }
  const review = artifact.architect_review;
  const verdict = review && typeof review === "object" && !Array.isArray(review) ? (review as Record<string, unknown>).verdict : undefined;
  const output = stringValue(artifact.output_artifact_path) || stringValue(state.output_artifact_path);
  if (verdict !== "approved") return "prompt-architect-artifact completion artifact must include architect_review.verdict=approved";
  if (!output) return "prompt-architect-artifact completion requires output_artifact_path";
  return null;
}

async function completeAutoresearch(): Promise<{ state: AutoresearchState; path: string; artifact: Record<string, unknown> }> {
  const { cwd, path, sessionId, state } = await loadAutoresearch();
  const artifact = await readCompletionArtifact(state, cwd);
  const error = validateCompletionArtifact(state, artifact);
  if (error) throw new Error(error);
  const now = nowIso();
  state.active = false;
  state.current_phase = "complete";
  state.lifecycle_outcome = "finished";
  state.run_outcome = "finish";
  state.completed_at = now;
  state.updated_at = now;
  state.completion_validation = {
    passed: true,
    validation_mode: state.validation_mode,
    completion_artifact_path: state.completion_artifact_path,
  };
  if (state.validation_mode === "prompt-architect-artifact") {
    state.output_artifact_path = stringValue(artifact.output_artifact_path) || state.output_artifact_path;
  }
  await syncAutoresearchState(cwd, path, state, sessionId);
  return { state, path, artifact };
}

async function cancelAutoresearch(): Promise<{ state: AutoresearchState; path: string }> {
  const { cwd, path, sessionId, state } = await loadAutoresearch();
  const now = nowIso();
  state.active = false;
  state.current_phase = "cancelled";
  state.lifecycle_outcome = "userinterlude";
  state.run_outcome = "cancelled";
  state.completed_at = now;
  state.updated_at = now;
  await syncAutoresearchState(cwd, path, state, sessionId);
  return { state, path };
}

async function statusAutoresearch(): Promise<{ state: AutoresearchState | null; path: string }> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const path = getStatePath("autoresearch", cwd, scope.sessionId);
  return { state: await readState(path), path };
}

export async function autoresearchCommand(args: string[]): Promise<void> {
  const [commandRaw = "help", ...rest] = args;
  const command = commandRaw.toLowerCase();
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(`${AUTORESEARCH_HELP}\n`);
      return;
    }
    if (command !== "start" && command !== "status" && command !== "complete" && command !== "cancel") {
      throw new Error(`Direct autoresearch launch is unsupported. Use /omagy:autoresearch, or run one of: start, status, complete, cancel.\n\n${AUTORESEARCH_HELP}`);
    }
    if (command === "start") {
      const result = await startAutoresearch(rest);
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy autoresearch start", ...result });
      else process.stdout.write(`autoresearch started: mode=${result.state.validation_mode} artifact=${result.state.completion_artifact_path}\n`);
      return;
    }
    if (command === "status") {
      const result = await statusAutoresearch();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy autoresearch status", ...result });
      else process.stdout.write(result.state ? `autoresearch: phase=${result.state.current_phase} active=${result.state.active} mode=${result.state.validation_mode}\n` : "No autoresearch state found.\n");
      return;
    }
    if (command === "complete") {
      const result = await completeAutoresearch();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy autoresearch complete", ...result });
      else process.stdout.write("autoresearch complete\n");
      return;
    }
    if (command === "cancel") {
      const result = await cancelAutoresearch();
      if (wantsJson(rest)) printJson({ ok: true, command: "omagy autoresearch cancel", ...result });
      else process.stdout.write("autoresearch cancelled\n");
      return;
    }
  } catch (error) {
    process.stderr.write(`[autoresearch] ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
