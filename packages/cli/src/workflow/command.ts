import {
  cancelWorkflow,
  clearRunState,
  completeWorkflow,
  getRunContinuationSnapshot,
  nextInstructionFor,
  readActiveWorkflowRefs,
  readModeStateRefs,
  readRunState,
  workflowModes,
  type WorkflowMode,
} from "./run-state.js";
import { createRalphContextSnapshot } from "./context.js";

const WORKFLOW_HELP = `Usage:
  omagy workflow status [--json]
  omagy workflow next [--json]
  omagy workflow context --mode ralph --input <json> [--json]
  omagy workflow cancel [--mode <ultrawork|ultragoal|ultraqa|ralph|team|autopilot|pipeline|autoresearch>|--all] [--json]
  omagy workflow complete --mode <ultrawork|ultragoal|ultraqa|ralph> --input <json> [--json]
`;

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseInput(args: string[]): Record<string, unknown> {
  const index = args.indexOf("--input");
  const raw = index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--input="))?.slice("--input=".length);
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as Record<string, unknown>;
}

function parseMode(args: string[], fallback?: string): WorkflowMode {
  const index = args.indexOf("--mode");
  const value = index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--mode="))?.slice("--mode=".length) ?? fallback;
  if (value === "ultrawork" || value === "ultragoal" || value === "ultraqa" || value === "ralph" || value === "team" || value === "autopilot" || value === "pipeline" || value === "autoresearch") return value;
  throw new Error("--mode must be one of: ultrawork, ultragoal, ultraqa, ralph, team, autopilot, pipeline, autoresearch");
}

function wantsJson(args: string[]): boolean {
  return args.includes("--json");
}

export async function workflowCommand(args: string[]): Promise<void> {
  const [subcommandRaw = "", ...rest] = args;
  const subcommand = subcommandRaw.toLowerCase();
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(WORKFLOW_HELP);
    return;
  }

  if (subcommand === "status") {
    const [runState, modes] = await Promise.all([readRunState(process.cwd()), readModeStateRefs(process.cwd())]);
    const payload = { command: "omagy workflow status", run_state: runState, modes };
    if (wantsJson(rest)) printJson(payload);
    else {
      process.stdout.write(runState ? `workflow=${runState.mode} phase=${runState.current_phase} active=${runState.active} outcome=${runState.outcome}\n` : "No workflow run-state found.\n");
      for (const mode of modes) process.stdout.write(`mode=${mode.mode} active=${mode.state.active === true} phase=${String(mode.state.current_phase ?? mode.state.phase ?? "active")} path=${mode.path}\n`);
    }
    return;
  }

  if (subcommand === "next") {
    const active = await readActiveWorkflowRefs(process.cwd());
    const snapshot = getRunContinuationSnapshot(active[0] ?? await readRunState(process.cwd()));
    const payload = snapshot
      ? { command: "omagy workflow next", status: "active", snapshot, instruction: nextInstructionFor(snapshot) }
      : { command: "omagy workflow next", status: "idle", instruction: "No active Omagy workflow is currently blocking completion." };
    if (wantsJson(rest)) printJson(payload);
    else process.stdout.write(`${payload.instruction}\n`);
    return;
  }

  if (subcommand === "complete") {
    const mode = parseMode(rest);
    if (mode === "team") throw new Error("team completion is managed by omagy team shutdown/status, not workflow complete");
    if (mode === "autopilot") throw new Error("autopilot completion is managed by omagy autopilot complete, not workflow complete");
    if (mode === "pipeline") throw new Error("pipeline completion is managed by omagy pipeline complete, not workflow complete");
    if (mode === "autoresearch") throw new Error("autoresearch completion is managed by omagy autoresearch complete, not workflow complete");
    const result = await completeWorkflow(mode, parseInput(rest), process.cwd());
    if (wantsJson(rest)) printJson({ command: "omagy workflow complete", ...result });
    else process.stdout.write(`workflow complete: mode=${mode} phase=${result.run_state.current_phase}\n`);
    return;
  }

  if (subcommand === "context") {
    const mode = parseMode(rest);
    if (mode !== "ralph") throw new Error("workflow context currently supports --mode ralph only");
    const result = await createRalphContextSnapshot(parseInput(rest), process.cwd());
    if (wantsJson(rest)) printJson({ command: "omagy workflow context", ...result });
    else process.stdout.write(`workflow context: mode=ralph path=${result.path} reused=${result.reused}\n`);
    return;
  }

  if (subcommand === "cancel") {
    const all = rest.includes("--all");
    const modes = all ? workflowModes() : [parseMode(rest)];
    const results = [];
    for (const mode of modes) results.push(await cancelWorkflow(mode, process.cwd()));
    if (all) await clearRunState(process.cwd());
    if (wantsJson(rest)) printJson({ command: "omagy workflow cancel", results });
    else process.stdout.write(`workflow cancel: ${results.map((result) => result.mode).join(", ")}\n`);
    return;
  }

  throw new Error(WORKFLOW_HELP.trim());
}
