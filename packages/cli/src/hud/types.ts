import type { ModeStateRef, RunState } from "../workflow/run-state.js";
import type { TeamPhaseState, TeamTask } from "../team/types.js";

export type HudPreset = "minimal" | "focused" | "full";

export interface HudActivityState {
  version: 1;
  turn_count: number;
  last_turn_at: string;
  last_event: "PreToolUse" | "PostToolUse" | "Stop";
  last_mode?: string;
}

export interface HudTeamSummary {
  team_name?: string;
  phase?: TeamPhaseState["phase"];
  worker_count?: number;
  tasks?: {
    total: number;
    pending: number;
    blocked: number;
    in_progress: number;
    completed: number;
    failed: number;
  };
}

export interface HudContext {
  command: "omagy hud";
  preset: HudPreset;
  cwd: string;
  branch: string | null;
  run_state: RunState | null;
  modes: ModeStateRef[];
  team: HudTeamSummary | null;
  hud_state: HudActivityState | null;
}

export type HudRenderableMode = {
  mode: string;
  active: boolean;
  phase: string;
  iteration?: number;
  max_iterations?: number;
};

export function countTasks(tasks: TeamTask[]): NonNullable<HudTeamSummary["tasks"]> {
  return {
    total: tasks.length,
    pending: tasks.filter((task) => task.status === "pending").length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    in_progress: tasks.filter((task) => task.status === "in_progress").length,
    completed: tasks.filter((task) => task.status === "completed").length,
    failed: tasks.filter((task) => task.status === "failed").length,
  };
}
