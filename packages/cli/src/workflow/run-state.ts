import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  getAuthoritativeActiveStateDirs,
  getReadScopedStateDirs,
  getStateFilePath,
  getStatePath,
  resolveStateScope,
  resolveWorkingDirectoryForState,
} from "../state/paths.js";
import { evaluateRalphCompletionAuditEvidence } from "../hook/completion-audit.js";
import { validateAndNormalizeRalphState } from "../ralph/contract.js";
import { evaluateReviewFreshness } from "../review/fingerprint.js";
import { readReviewStateRef } from "../review/state.js";
import { isCleanReviewVerdict, isNonCleanReviewVerdict, type ReviewVerdict } from "../review/types.js";
import { syncSkillActive, type TrackedWorkflowMode } from "./transition.js";
import {
  compatibilityRunOutcomeFromTerminalLifecycleOutcome,
  inferRunOutcome,
  inferTerminalLifecycleOutcome,
  isTerminalRunOutcome,
  type RunOutcome,
  type TerminalLifecycleOutcome,
} from "./run-outcome.js";

export type WorkflowMode = "ultrawork" | "ultragoal" | "ralph" | "team" | "ultraqa" | "autopilot" | "pipeline" | "autoresearch";
export type LifecycleOutcome = TerminalLifecycleOutcome;

export interface ModeStateRef {
  mode: TrackedWorkflowMode;
  path: string;
  state: Record<string, unknown>;
}

export interface RunState {
  version: 1;
  mode: string;
  active: boolean;
  outcome: RunOutcome;
  updated_at: string;
  current_phase: string;
  lifecycle_outcome?: LifecycleOutcome;
  started_at?: string;
  completed_at?: string;
  iteration?: number;
  max_iterations?: number;
  state_path?: string;
  stop_reason?: string;
}

export interface RunContinuationSnapshot {
  mode: string;
  phase: string;
  outcome: RunOutcome;
  lifecycleOutcome?: LifecycleOutcome;
  terminal: boolean;
  statePath?: string;
  state?: Record<string, unknown>;
}

const RUN_STATE_FILENAME = "run-state.json";
const WORKFLOW_MODES = new Set(["ultrawork", "ultragoal", "ralph", "team", "ultraqa", "autopilot", "pipeline", "autoresearch"]);
const TERMINAL_PHASES = new Set(["complete", "completed", "done", "failed", "cancelled", "canceled", "cleared", "blocked_on_user", "blocked", "team-complete", "team-completed", "team-shutdown"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return undefined;
  return value;
}

function hasSubstantiveValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value === true;
}

export function hasVerificationEvidence(state: Record<string, unknown>): boolean {
  return [
    state.verification_evidence,
    state.verificationEvidence,
    state.recent_tool_evidence,
    state.validation_evidence,
    state.evidence,
    state.tests,
  ].some(hasSubstantiveValue);
}

export function phaseOf(state: Record<string, unknown>): string {
  return (safeString(state.current_phase) || safeString(state.phase) || "active").toLowerCase();
}

export function isTerminalWorkflowState(state: Record<string, unknown>): boolean {
  return state.active === false || TERMINAL_PHASES.has(phaseOf(state));
}

function lifecycleOutcomeFor(state: Record<string, unknown>): LifecycleOutcome | undefined {
  return inferTerminalLifecycleOutcome(state, { includeQuestionEnforcement: true });
}

function outcomeFor(state: Record<string, unknown>): RunOutcome {
  const lifecycle = lifecycleOutcomeFor(state);
  if (lifecycle) return compatibilityRunOutcomeFromTerminalLifecycleOutcome(lifecycle);
  return inferRunOutcome(state);
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export function buildRunState(mode: string, state: Record<string, unknown>, options: { statePath?: string; nowIso?: string } = {}): RunState {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const lifecycle = lifecycleOutcomeFor(state);
  const active = state.active === true && lifecycle === undefined && !isTerminalWorkflowState(state);
  const next: RunState = {
    version: 1,
    mode,
    active,
    outcome: outcomeFor({ ...state, active }),
    updated_at: nowIso,
    current_phase: phaseOf(state),
    ...(lifecycle ? { lifecycle_outcome: lifecycle } : {}),
    ...(safeString(state.started_at) ? { started_at: safeString(state.started_at) } : {}),
    ...(safeString(state.completed_at) ? { completed_at: safeString(state.completed_at) } : {}),
    ...(options.statePath ? { state_path: options.statePath } : {}),
  };
  const iteration = finiteInteger(state.iteration);
  const maxIterations = finiteInteger(state.max_iterations);
  if (iteration !== undefined) next.iteration = iteration;
  if (maxIterations !== undefined) next.max_iterations = maxIterations;
  if (!next.active && !next.completed_at) next.completed_at = nowIso;
  return next;
}

export async function readRunState(workingDirectory?: string, explicitSessionId?: string): Promise<RunState | null> {
  const dirs = await getReadScopedStateDirs(workingDirectory, explicitSessionId);
  for (const path of dirs.map((dir) => join(dir, RUN_STATE_FILENAME))) {
    const parsed = await readJson(path);
    if (parsed) return buildRunState(safeString(parsed.mode) || "unknown", parsed, { statePath: safeString(parsed.state_path), nowIso: safeString(parsed.updated_at) || undefined });
  }
  return null;
}

export async function syncRunStateFromModeState(mode: string, state: Record<string, unknown>, workingDirectory?: string, explicitSessionId?: string, statePath?: string): Promise<RunState | null> {
  if (!WORKFLOW_MODES.has(mode)) return null;
  const scope = await resolveStateScope(workingDirectory, explicitSessionId);
  const path = getStateFilePath(RUN_STATE_FILENAME, workingDirectory, scope.sessionId);
  const next = buildRunState(mode, state, { statePath, nowIso: new Date().toISOString() });
  await writeJsonAtomic(path, next as unknown as Record<string, unknown>);
  return next;
}

export async function clearRunState(workingDirectory?: string, explicitSessionId?: string): Promise<boolean> {
  const scope = await resolveStateScope(workingDirectory, explicitSessionId);
  const path = getStateFilePath(RUN_STATE_FILENAME, workingDirectory, scope.sessionId);
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readModeStateRefs(cwd: string): Promise<ModeStateRef[]> {
  const dirs = await getAuthoritativeActiveStateDirs(cwd);
  const result: ModeStateRef[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith("-state.json")) continue;
      const mode = entry.name.slice(0, -"-state.json".length);
      if (!WORKFLOW_MODES.has(mode)) continue;
      const path = join(dir, entry.name);
      const state = await readJson(path);
      if (state) result.push({ mode: mode as TrackedWorkflowMode, path, state });
    }
  }
  return result;
}

export async function readActiveWorkflowRefs(cwd: string): Promise<ModeStateRef[]> {
  return (await readModeStateRefs(cwd)).filter((ref) => ref.state.active === true);
}

export function getRunContinuationSnapshot(ref: ModeStateRef | RunState | null | undefined): RunContinuationSnapshot | null {
  if (!ref) return null;
  if ("state" in ref) {
    const state = ref.state;
    const lifecycle = lifecycleOutcomeFor(state);
    const outcome = outcomeFor(state);
    return {
      mode: ref.mode,
      phase: phaseOf(state),
      outcome,
      ...(lifecycle ? { lifecycleOutcome: lifecycle } : {}),
      terminal: lifecycle !== undefined || isTerminalWorkflowState(state),
      statePath: ref.path,
      state,
    };
  }
  return {
    mode: ref.mode,
    phase: ref.current_phase,
    outcome: ref.outcome,
    ...(ref.lifecycle_outcome ? { lifecycleOutcome: ref.lifecycle_outcome } : {}),
    terminal: !ref.active || ref.lifecycle_outcome !== undefined || isTerminalRunOutcome(ref.outcome),
    statePath: ref.state_path,
  };
}

export function nextInstructionFor(snapshot: RunContinuationSnapshot): string {
  const state = snapshot.state;
  if (snapshot.mode !== "ultrawork" && state && (isNonCleanReviewVerdict(state.review_verdict) || safeString(state.return_to_fix_reason))) {
    return `Review returned findings; fix them before completing ${snapshot.mode}. Return-to-fix reason: ${safeString(state.return_to_fix_reason) || "review verdict is not clean"}.`;
  }
  if (snapshot.mode === "ralph") {
    return "Continue the Ralph loop: inspect current progress with `omagy ralph status --json`, run the next fix/verification step, then finish with `omagy ralph complete --input '<completion audit JSON>' --json`.";
  }
  if (snapshot.mode === "ultrawork") {
    return "Continue Ultrawork: execute the next acceptance-criteria step, run fresh verification, then finish with `omagy workflow complete --mode ultrawork --input '<verification evidence JSON>' --json`.";
  }
  if (snapshot.mode === "ultragoal") {
    return "Continue Ultragoal: inspect `omagy ultragoal status --json`, execute the current goal from `omagy ultragoal complete-goals`, then checkpoint with `omagy ultragoal checkpoint` and close the workflow after all goals are terminal.";
  }
  if (snapshot.mode === "ultraqa") {
    return "Continue UltraQA: inspect `omagy ultraqa status --json`, run the next adversarial scenario or diagnosis/fix step, then finish with `omagy ultraqa complete --input '<QA evidence JSON>' --json`.";
  }
  if (snapshot.mode === "team") {
    return "Continue Team coordination: run `omagy team status <team-name>`, recover/rebalance as needed, integrate/checkpoint worker work, then shutdown or mark the team state terminal.";
  }
  if (snapshot.mode === "autopilot") {
    return "Continue Autopilot: inspect `omagy autopilot next --json`, execute the current ralplan/ralph/code-review phase, then record the phase result with `omagy autopilot record-phase` or `omagy autopilot record-review`.";
  }
  if (snapshot.mode === "pipeline") {
    return "Continue Pipeline: inspect `omagy pipeline next --json`, run the current stage, then record it with `omagy pipeline record-stage --input '<stage result JSON>' --json`.";
  }
  if (snapshot.mode === "autoresearch") {
    return "Continue Autoresearch: keep researching until the configured completion artifact satisfies the validator, then run `omagy autoresearch complete --json`.";
  }
  return "Continue the active Omagy workflow until it reaches a terminal state with evidence.";
}

export function normalizeRalphStartState(state: Record<string, unknown>, nowIso = new Date().toISOString()): Record<string, unknown> {
  const validation = validateAndNormalizeRalphState(state, { nowIso });
  return validation.ok && validation.state ? validation.state : { ...state };
}

export function normalizeUltraworkStartState(state: Record<string, unknown>, nowIso = new Date().toISOString()): Record<string, unknown> {
  const next = { ...state };
  if (next.active === true) {
    if (next.reinforcement_count == null) next.reinforcement_count = 1;
    if (!safeString(next.current_phase) && !safeString(next.phase)) next.current_phase = "executing";
    if (!safeString(next.started_at)) next.started_at = nowIso;
  }
  return next;
}

export function validateRalphState(state: Record<string, unknown>): string | null {
  const validation = validateAndNormalizeRalphState(state);
  if (!validation.ok) return validation.error ?? "invalid Ralph state";
  return null;
}

export function shouldRalphBlockOnMaxIterations(state: Record<string, unknown>): boolean {
  const iteration = finiteInteger(state.iteration);
  const maxIterations = finiteInteger(state.max_iterations);
  return state.active === true && iteration !== undefined && maxIterations !== undefined && iteration >= maxIterations;
}

export async function markRalphBlockedOnMaxIterations(ref: ModeStateRef, cwd: string): Promise<Record<string, unknown>> {
  const now = new Date().toISOString();
  const next: Record<string, unknown> = {
    ...ref.state,
    active: false,
    current_phase: "blocked_on_user",
    lifecycle_outcome: "blocked",
    run_outcome: "blocked_on_user",
    completed_at: now,
    max_iterations_exceeded: true,
    stop_reason: "ralph_max_iterations_exceeded",
    updated_at: now,
  };
  await writeJsonAtomic(ref.path, next);
  await syncSkillActive(cwd, ref.mode, false);
  await syncRunStateFromModeState(ref.mode, next, cwd, undefined, ref.path);
  return next;
}

export async function markRalphCompletionAuditBlocked(ref: ModeStateRef, cwd: string, reason: string): Promise<Record<string, unknown>> {
  const now = new Date().toISOString();
  const next: Record<string, unknown> = {
    ...ref.state,
    active: true,
    current_phase: "verifying",
    run_outcome: "continue",
    completion_audit_gate: "blocked",
    completion_audit_missing_reason: reason,
    completion_audit_blocked_at: now,
    stop_reason: `missing_completion_audit:${reason}`,
    updated_at: now,
  };
  delete next.lifecycle_outcome;
  delete next.completed_at;
  await writeJsonAtomic(ref.path, next);
  await syncSkillActive(cwd, ref.mode, true);
  await syncRunStateFromModeState(ref.mode, next, cwd, undefined, ref.path);
  return next;
}

export function validateWorkflowCompletion(mode: WorkflowMode, state: Record<string, unknown>, cwd: string): string | null {
  if (mode === "ultrawork" && (completionReviewRequired(state) || completionReviewVerdict(state))) {
    return "ultrawork completion does not accept review_required or review_verdict; use /omagy:ralph for review-gated completion";
  }
  if (mode === "ultrawork" && !hasVerificationEvidence(state)) {
    return "ultrawork completion requires verification_evidence or recent_tool_evidence";
  }
  if (mode === "ultragoal" && !hasVerificationEvidence(state)) {
    return "ultragoal completion requires verification_evidence or recent_tool_evidence";
  }
  if (mode === "ultraqa") {
    const verdict = nestedRecord(state.qa_verdict);
    const matrix = state.scenario_matrix ?? state.scenarioMatrix;
    const hasMatrix = Array.isArray(matrix) ? matrix.length > 0 : hasSubstantiveValue(matrix) || hasSubstantiveValue(state.scenario_matrix_path);
    const cleanup = nestedRecord(state.cleanup) ?? nestedRecord(state.cleanup_status) ?? nestedRecord(state.cleanupStatus);
    const cleanupOk = cleanup?.status === "clean" || cleanup?.status === "kept-intentionally" || cleanup?.ok === true || state.cleanup_status === "clean";
    if (!verdict) return "ultraqa completion requires qa_verdict";
    if (verdict.clean !== true && verdict.skipped !== true) return "ultraqa completion requires qa_verdict.clean=true or qa_verdict.skipped=true";
    if (verdict.skipped !== true && !hasMatrix) return "ultraqa completion requires a non-empty scenario_matrix or scenario_matrix_path";
    if (verdict.skipped !== true && !hasVerificationEvidence(state)) return "ultraqa completion requires verification_evidence, recent_tool_evidence, validation_evidence, evidence, or tests";
    if (verdict.skipped !== true && cleanupOk !== true) return "ultraqa completion requires cleanup.status=clean, cleanup.ok=true, or cleanup_status=clean";
  }
  if (mode === "ralph") {
    const stateError = validateRalphState(state);
    if (stateError) return stateError;
    const audit = evaluateRalphCompletionAuditEvidence(state, cwd);
    if (!audit.complete) return `ralph completion audit is not passing: ${audit.reason}`;
  }
  return null;
}

function nestedRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function completionReviewRequired(state: Record<string, unknown>): boolean {
  if (state.review_required === true || state.reviewRequired === true) return true;
  const audit = nestedRecord(state.completion_audit) ?? nestedRecord(state.completionAudit);
  return audit?.review_required === true || audit?.reviewRequired === true;
}

function completionReviewVerdict(state: Record<string, unknown>): unknown {
  if (state.review_verdict != null) return state.review_verdict;
  if (state.reviewVerdict != null) return state.reviewVerdict;
  const audit = nestedRecord(state.completion_audit) ?? nestedRecord(state.completionAudit);
  return audit?.review_verdict ?? audit?.reviewVerdict;
}

function reviewFixReason(state: Record<string, unknown>, verdict: unknown): string {
  const explicit = safeString(state.return_to_fix_reason) || safeString(state.returnToFixReason);
  if (explicit) return explicit;
  if (isRecord(verdict)) return safeString(verdict.summary) || "Review returned findings; use them as return-to-fix input.";
  return "Review returned findings; use them as return-to-fix input.";
}

async function applyWorkflowReviewGate(state: Record<string, unknown>, cwd: string): Promise<string | null> {
  const required = completionReviewRequired(state);
  let verdict = completionReviewVerdict(state);
  if (!verdict && required) {
    const ref = await readReviewStateRef(cwd);
    if (ref) {
      const freshness = await evaluateReviewFreshness(ref.state, cwd);
      if (freshness.stale) {
        state.review_state_path = ref.path;
        state.review_stale_reason = freshness.reason;
        state.recorded_review_fingerprint = ref.state.review_fingerprint;
        state.current_review_fingerprint = freshness.current;
        return freshness.reason ?? "review gate is stale: current diff no longer matches recorded review evidence";
      }
      verdict = ref.state.review_verdict;
      state.review_verdict = ref.state.review_verdict;
      state.return_to_fix_reason = ref.state.return_to_fix_reason;
      state.review_state_path = ref.path;
    }
  }

  if (verdict && isNonCleanReviewVerdict(verdict)) {
    const reason = reviewFixReason(state, verdict);
    state.review_verdict = verdict as ReviewVerdict;
    state.return_to_fix_reason = reason;
    return `review gate is not clean: ${reason}`;
  }

  if (required && !isCleanReviewVerdict(verdict)) {
    return "workflow completion requires clean code-review evidence (APPROVE + CLEAR) when review_required=true";
  }

  if (verdict) state.review_verdict = verdict as ReviewVerdict;
  return null;
}

export async function completeWorkflow(mode: WorkflowMode, input: Record<string, unknown>, cwd = process.cwd()): Promise<{ mode: WorkflowMode; path: string; state: Record<string, unknown>; run_state: RunState }> {
  const workingDirectory = resolveWorkingDirectoryForState(cwd);
  const scope = await resolveStateScope(workingDirectory);
  const path = getStatePath(mode, workingDirectory, scope.sessionId);
  const existing = await readJson(path);
  const now = new Date().toISOString();
  const next: Record<string, unknown> = {
    ...(existing ?? {}),
    ...input,
    mode,
    active: false,
    current_phase: "complete",
    lifecycle_outcome: "finished",
    run_outcome: "finish",
    completed_at: now,
    updated_at: now,
  };
  const reviewError = mode === "ralph" ? await applyWorkflowReviewGate(next, workingDirectory) : null;
  if (reviewError) throw new Error(reviewError);
  const error = validateWorkflowCompletion(mode, next, workingDirectory);
  if (error) throw new Error(error);
  if (mode === "ralph") {
    delete next.completion_audit_gate;
    delete next.completion_audit_missing_reason;
    delete next.completion_audit_blocked_at;
    delete next.stop_reason;
  }
  await writeJsonAtomic(path, next);
  await syncSkillActive(workingDirectory, mode, false, scope.sessionId);
  const runState = await syncRunStateFromModeState(mode, next, workingDirectory, scope.sessionId, path);
  if (!runState) throw new Error("failed to sync run state");
  return { mode, path, state: next, run_state: runState };
}

export async function cancelWorkflow(mode: WorkflowMode, cwd = process.cwd()): Promise<{ mode: WorkflowMode; path: string; state: Record<string, unknown>; run_state: RunState }> {
  const workingDirectory = resolveWorkingDirectoryForState(cwd);
  const scope = await resolveStateScope(workingDirectory);
  const path = getStatePath(mode, workingDirectory, scope.sessionId);
  const existing = await readJson(path);
  const now = new Date().toISOString();
  const next: Record<string, unknown> = {
    ...(existing ?? {}),
    mode,
    active: false,
    current_phase: "cancelled",
    lifecycle_outcome: "userinterlude",
    run_outcome: "cancelled",
    completed_at: now,
    updated_at: now,
  };
  delete next.completion_audit;
  delete next.completionAudit;
  delete next.completion_audit_gate;
  delete next.completion_audit_missing_reason;
  delete next.completion_audit_blocked_at;
  await writeJsonAtomic(path, next);
  await syncSkillActive(workingDirectory, mode, false, scope.sessionId);
  const runState = await syncRunStateFromModeState(mode, next, workingDirectory, scope.sessionId, path);
  if (!runState) throw new Error("failed to sync run state");
  return { mode, path, state: next, run_state: runState };
}

export function workflowModes(): WorkflowMode[] {
  return ["ultrawork", "ultragoal", "ralph", "team", "ultraqa", "autopilot", "pipeline", "autoresearch"];
}
