import { activeModes, modeIteration, modePhase } from "./state.js";
import type { HudContext, HudPreset } from "./types.js";

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
const SEP = " | ";

export interface RenderHudOptions {
  maxWidth?: number;
}

function sanitizeDynamicText(value: string): string {
  return value.replace(CONTROL_CHARS_RE, "");
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_SGR_RE, "");
}

function visibleLength(value: string): number {
  return stripAnsi(value).length;
}

function ellipsize(value: string, maxWidth: number): string {
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return "";
  if (visibleLength(value) <= maxWidth) return value;
  const plain = stripAnsi(value);
  if (maxWidth <= 1) return ".";
  if (maxWidth <= 4) return `${plain.slice(0, Math.max(0, maxWidth - 1))}.`;
  const head = Math.max(1, Math.ceil((maxWidth - 1) / 2));
  const tail = Math.max(1, Math.floor((maxWidth - 1) / 2));
  return `${plain.slice(0, head)}.${plain.slice(-tail)}`;
}

function lastActivityAge(lastTurnAt: string | undefined): string | null {
  if (!lastTurnAt) return null;
  const parsed = new Date(lastTurnAt).getTime();
  if (!Number.isFinite(parsed)) return null;
  const seconds = Math.max(0, Math.round((Date.now() - parsed) / 1000));
  if (seconds < 60) return `last:${seconds}s`;
  return `last:${Math.round(seconds / 60)}m`;
}

function renderWorkflowMode(mode: string, state: Record<string, unknown>, preset: HudPreset): string {
  const phase = sanitizeDynamicText(modePhase(state));
  if (mode === "ralph") {
    const { iteration, max_iterations: maxIterations } = modeIteration(state);
    if (iteration !== undefined && maxIterations !== undefined) return `ralph:${iteration}/${maxIterations}`;
    return preset === "minimal" ? "ralph" : `ralph:${phase}`;
  }
  if (mode === "ultrawork") return preset === "minimal" ? "ultrawork" : `ultrawork:${phase}`;
  if (mode === "team") return preset === "minimal" ? "team" : `team:${phase}`;
  return preset === "minimal" ? sanitizeDynamicText(mode) : `${sanitizeDynamicText(mode)}:${phase}`;
}

function renderTeam(ctx: HudContext, preset: HudPreset): string | null {
  if (!ctx.team) return null;
  const name = ctx.team.team_name ? sanitizeDynamicText(ctx.team.team_name) : "";
  if (preset === "minimal") {
    if (ctx.team.worker_count) return `team:${ctx.team.worker_count}w`;
    return name ? `team:${name}` : "team";
  }
  const tasks = ctx.team.tasks;
  const phase = ctx.team.phase ? sanitizeDynamicText(ctx.team.phase) : undefined;
  const left = name ? `team:${name}` : "team";
  if (!tasks) return phase ? `${left}:${phase}` : left;
  return `${left}:${phase ?? "active"} tasks:${tasks.completed}/${tasks.total} blocked:${tasks.blocked} failed:${tasks.failed}`;
}

function renderParts(ctx: HudContext, preset: HudPreset): string[] {
  const parts: string[] = [];
  if (ctx.branch) parts.push(sanitizeDynamicText(ctx.branch));

  const active = activeModes(ctx);
  const renderedModes = new Set<string>();
  for (const ref of active) {
    if (ref.mode === "team") continue;
    renderedModes.add(ref.mode);
    parts.push(renderWorkflowMode(ref.mode, ref.state, preset));
  }
  const team = renderTeam(ctx, preset);
  if (team) {
    renderedModes.add("team");
    parts.push(team);
  }

  if (preset !== "minimal" && ctx.run_state) {
    parts.push(`run:${sanitizeDynamicText(ctx.run_state.mode)}:${sanitizeDynamicText(ctx.run_state.current_phase)}`);
  }
  if (preset !== "minimal") {
    const age = lastActivityAge(ctx.hud_state?.last_turn_at);
    if (age) parts.push(age);
    if (ctx.hud_state?.turn_count) parts.push(`turns:${ctx.hud_state.turn_count}`);
  }
  if (preset === "full") {
    parts.push(`modes:${ctx.modes.length}`);
    if (ctx.hud_state?.last_event) parts.push(`event:${ctx.hud_state.last_event}`);
    for (const ref of active) {
      if (renderedModes.has(ref.mode)) continue;
      parts.push(renderWorkflowMode(ref.mode, ref.state, preset));
    }
  }

  return parts;
}

export function renderHud(ctx: HudContext, options: RenderHudOptions = {}): string {
  const label = "[OMAGY]";
  const parts = renderParts(ctx, ctx.preset);
  const line = `${label} ${(parts.length ? parts : ["No active modes."]).join(SEP)}`;
  const width = options.maxWidth;
  if (!width || !Number.isFinite(width)) return line;
  return ellipsize(line, Math.max(12, Math.floor(width)));
}

export function countRenderedHudLines(text: string): number {
  return text.replace(/\r/g, "").split("\n").length;
}
