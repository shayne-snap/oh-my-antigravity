import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getBaseStateDir, getStatePath } from "../state/paths.js";

export const TRACKED_WORKFLOW_MODES = ["team", "ralph", "ultrawork", "ultragoal", "ultraqa", "review", "deep-interview", "plan", "autopilot", "pipeline", "autoresearch"] as const;
export type TrackedWorkflowMode = (typeof TRACKED_WORKFLOW_MODES)[number];

const ALLOWED_OVERLAP_PAIRS = new Set([
  "ralph|team",
  "team|ultrawork",
  "team|ultragoal",
  "autopilot|deep-interview",
  "autopilot|plan",
  "autopilot|ultragoal",
  "autopilot|team",
  "autopilot|review",
  "autopilot|ultraqa",
  "pipeline|deep-interview",
  "pipeline|plan",
  "pipeline|ultragoal",
  "pipeline|team",
  "pipeline|review",
  "pipeline|ultraqa",
  "pipeline|ralph",
  "autoresearch|deep-interview",
]);
const AUTO_COMPLETE_TRANSITIONS = new Set([
  "deep-interview->team",
  "deep-interview->plan",
  "deep-interview->ralph",
  "deep-interview->ultrawork",
  "deep-interview->ultragoal",
  "deep-interview->review",
  "plan->team",
  "plan->ralph",
  "plan->ultragoal",
  "plan->autopilot",
  "plan->pipeline",
  "deep-interview->autoresearch",
  "review->ultraqa",
  "ultragoal->ultraqa",
  "ralph->ultraqa",
]);

function isTrackedWorkflowMode(mode: string): mode is TrackedWorkflowMode {
  return (TRACKED_WORKFLOW_MODES as readonly string[]).includes(mode);
}

function pairKey(a: string, b: string): string {
  return [a, b].sort((left, right) => left.localeCompare(right)).join("|");
}

function isAllowedOverlap(a: TrackedWorkflowMode, b: TrackedWorkflowMode): boolean {
  return ALLOWED_OVERLAP_PAIRS.has(pairKey(a, b));
}

function isAutoCompleteTransition(a: TrackedWorkflowMode, b: TrackedWorkflowMode): boolean {
  return AUTO_COMPLETE_TRANSITIONS.has(`${a}->${b}`);
}

export interface WorkflowTransitionDecision {
  allowed: boolean;
  kind: "allow" | "overlap" | "auto-complete" | "deny";
  currentModes: TrackedWorkflowMode[];
  requestedMode: TrackedWorkflowMode;
  resultingModes: TrackedWorkflowMode[];
  autoCompleteModes: TrackedWorkflowMode[];
  transitionMessage?: string;
}

export function evaluateWorkflowTransition(currentActiveModes: Iterable<string>, requestedMode: TrackedWorkflowMode): WorkflowTransitionDecision {
  const currentModes = [...new Set([...currentActiveModes].filter(isTrackedWorkflowMode))];
  if (currentModes.includes(requestedMode)) return { allowed: true, kind: "allow", currentModes, requestedMode, resultingModes: currentModes, autoCompleteModes: [] };
  if (currentModes.length === 0) return { allowed: true, kind: "allow", currentModes, requestedMode, resultingModes: [requestedMode], autoCompleteModes: [] };
  const autoCompleteModes = currentModes.filter((mode) => isAutoCompleteTransition(mode, requestedMode));
  const survivors = currentModes.filter((mode) => !autoCompleteModes.includes(mode));
  if (autoCompleteModes.length && survivors.every((mode) => isAllowedOverlap(mode, requestedMode))) {
    return {
      allowed: true,
      kind: "auto-complete",
      currentModes,
      requestedMode,
      resultingModes: [...new Set([...survivors, requestedMode])],
      autoCompleteModes,
      transitionMessage: `mode transiting: ${autoCompleteModes[0]} -> ${requestedMode}`,
    };
  }
  if (currentModes.every((mode) => isAllowedOverlap(mode, requestedMode))) {
    return { allowed: true, kind: "overlap", currentModes, requestedMode, resultingModes: [...new Set([...currentModes, requestedMode])], autoCompleteModes: [] };
  }
  return { allowed: false, kind: "deny", currentModes, requestedMode, resultingModes: currentModes, autoCompleteModes: [] };
}

export function buildWorkflowTransitionError(currentModes: Iterable<string>, requestedMode: TrackedWorkflowMode): string {
  const decision = evaluateWorkflowTransition(currentModes, requestedMode);
  const activeSet = decision.currentModes.join(", ") || "no tracked workflows";
  const overlap = [...decision.currentModes, requestedMode].join(" + ");
  return [
    `Cannot activate ${requestedMode}: ${activeSet} active.`,
    `Unsupported workflow overlap: ${overlap}.`,
    `Clear incompatible workflow state via omagy state clear --input '{"mode":"<mode>"}' --json.`,
    `If MCP state tools are enabled, use omagy_state_clear with the same mode.`,
  ].join(" ");
}

async function readActiveModes(cwd: string, sessionId?: string): Promise<TrackedWorkflowMode[]> {
  const active: TrackedWorkflowMode[] = [];
  for (const mode of TRACKED_WORKFLOW_MODES) {
    const path = getStatePath(mode, cwd, sessionId);
    if (!existsSync(path)) continue;
    const parsed = JSON.parse(await readFile(path, "utf8")) as { active?: unknown };
    if (parsed.active === true) active.push(mode);
  }
  return active;
}

async function completeMode(cwd: string, mode: TrackedWorkflowMode, target: TrackedWorkflowMode, sessionId?: string): Promise<string | null> {
  const path = getStatePath(mode, cwd, sessionId);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  if (parsed.active !== true) return null;
  const now = new Date().toISOString();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({
    ...parsed,
    active: false,
    current_phase: "completed",
    lifecycle_outcome: "finished",
    run_outcome: "finish",
    completed_at: now,
    auto_completed_reason: `mode transiting: ${mode} -> ${target}`,
    transition_target_mode: target,
  }, null, 2)}\n`, "utf8");
  return path;
}

export async function reconcileWorkflowTransition(cwd: string, requestedMode: TrackedWorkflowMode, sessionId?: string): Promise<{ transitionMessage?: string; completedPaths: string[] }> {
  const currentModes = await readActiveModes(cwd, sessionId);
  const decision = evaluateWorkflowTransition(currentModes, requestedMode);
  if (!decision.allowed) throw new Error(buildWorkflowTransitionError(currentModes, requestedMode));
  const completedPaths: string[] = [];
  for (const mode of decision.autoCompleteModes) {
    const completed = await completeMode(cwd, mode, requestedMode, sessionId);
    if (completed) completedPaths.push(completed);
  }
  await syncSkillActive(cwd, requestedMode, true, sessionId);
  for (const mode of decision.autoCompleteModes) await syncSkillActive(cwd, mode, false, sessionId);
  return { transitionMessage: decision.transitionMessage, completedPaths };
}

export async function syncSkillActive(cwd: string, mode: string, active: boolean, sessionId?: string): Promise<void> {
  const path = sessionId
    ? join(getBaseStateDir(cwd), "sessions", sessionId, "skill-active-state.json")
    : join(getBaseStateDir(cwd), "skill-active-state.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }
  const now = new Date().toISOString();
  const entries = Array.isArray(existing.active_skills) ? existing.active_skills.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object")) : [];
  const nextEntries = entries.filter((entry) => entry.skill !== mode);
  if (active) nextEntries.push({ skill: mode, active: true, phase: "active", activated_at: now, updated_at: now, ...(sessionId ? { session_id: sessionId } : {}) });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ ...existing, active: nextEntries.length > 0, skill: nextEntries.at(-1)?.skill ?? "", updated_at: now, active_skills: nextEntries }, null, 2)}\n`, "utf8");
}
