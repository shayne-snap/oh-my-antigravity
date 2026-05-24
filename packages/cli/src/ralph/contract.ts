export const RALPH_PHASES = [
  "starting",
  "executing",
  "verifying",
  "fixing",
  "blocked_on_user",
  "complete",
  "failed",
  "cancelled",
] as const;

export type RalphPhase = typeof RALPH_PHASES[number];

export interface RalphStateValidationResult {
  ok: boolean;
  state?: Record<string, unknown>;
  warning?: string;
  error?: string;
}

const RALPH_PHASE_SET = new Set<string>(RALPH_PHASES);
const RALPH_TERMINAL_PHASE_SET = new Set<RalphPhase>(["blocked_on_user", "complete", "failed", "cancelled"]);

const PHASE_ALIASES: Record<string, RalphPhase> = {
  start: "starting",
  started: "starting",
  execution: "executing",
  execute: "executing",
  verify: "verifying",
  verification: "verifying",
  fix: "fixing",
  blocked: "blocked_on_user",
  "blocked-on-user": "blocked_on_user",
  completed: "complete",
  done: "complete",
  fail: "failed",
  error: "failed",
  cancel: "cancelled",
  canceled: "cancelled",
};

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

export function normalizeRalphPhase(rawPhase: unknown): { phase?: RalphPhase; warning?: string; error?: string } {
  if (typeof rawPhase !== "string" || !rawPhase.trim()) {
    return { error: "ralph.current_phase must be a non-empty string" };
  }
  const normalized = rawPhase.trim().toLowerCase();
  if (RALPH_PHASE_SET.has(normalized)) return { phase: normalized as RalphPhase };
  const alias = PHASE_ALIASES[normalized];
  if (alias) {
    return {
      phase: alias,
      warning: `normalized Ralph phase "${rawPhase}" -> "${alias}"`,
    };
  }
  return { error: `ralph.current_phase must be one of: ${RALPH_PHASES.join(", ")}` };
}

export function isRalphTerminalPhase(value: unknown): boolean {
  return typeof value === "string" && RALPH_TERMINAL_PHASE_SET.has(value as RalphPhase);
}

export function validateAndNormalizeRalphState(
  candidate: Record<string, unknown>,
  options: { nowIso?: string } = {},
): RalphStateValidationResult {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const next: Record<string, unknown> = { ...candidate };
  let warning: string | undefined;

  if (typeof next.phase === "string" && typeof next.current_phase !== "string") {
    next.current_phase = next.phase;
  }

  if (next.active === true) {
    if (next.iteration == null) next.iteration = 0;
    if (next.max_iterations == null) next.max_iterations = 50;
    if (next.current_phase == null) next.current_phase = "starting";
    if (next.started_at == null) next.started_at = nowIso;
  }

  if (next.current_phase != null) {
    const phase = normalizeRalphPhase(next.current_phase);
    if (phase.error) return { ok: false, error: phase.error };
    next.current_phase = phase.phase;
    if (phase.warning) {
      warning = phase.warning;
      next.ralph_phase_normalized_from = candidate.current_phase;
    }
  }

  if (next.iteration != null) {
    const value = finiteNumber(next.iteration);
    if (value === null || !Number.isInteger(value) || value < 0) {
      return { ok: false, error: "ralph.iteration must be a finite integer >= 0" };
    }
  }

  if (next.max_iterations != null) {
    const value = finiteNumber(next.max_iterations);
    if (value === null || !Number.isInteger(value) || value <= 0) {
      return { ok: false, error: "ralph.max_iterations must be a finite integer > 0" };
    }
  }

  if (isRalphTerminalPhase(next.current_phase)) {
    if (next.active === true) return { ok: false, error: "terminal Ralph phases require active=false" };
    if (next.completed_at == null) next.completed_at = nowIso;
  }

  if (next.started_at != null && !isIsoTimestamp(next.started_at)) {
    return { ok: false, error: "ralph.started_at must be an ISO8601 timestamp" };
  }
  if (next.completed_at != null && !isIsoTimestamp(next.completed_at)) {
    return { ok: false, error: "ralph.completed_at must be an ISO8601 timestamp" };
  }

  return { ok: true, state: next, warning };
}
