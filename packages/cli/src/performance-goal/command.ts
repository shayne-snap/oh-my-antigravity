import { readFile } from "node:fs/promises";
import {
  buildPerformanceGoalHandoff,
  checkpointPerformanceGoal,
  completePerformanceGoal,
  createPerformanceGoal,
  PerformanceGoalError,
  readPerformanceGoal,
  startPerformanceGoal,
  type PerformanceGoalState,
  type PerformanceValidationStatus,
} from "./artifacts.js";

export const PERFORMANCE_GOAL_HELP = `omagy performance-goal - Evaluator-gated performance optimization workflow for agy/Omagy

Usage:
  omagy performance-goal create --objective <text> --evaluator-command <cmd> --evaluator-contract <text> [--slug <slug>] [--force] [--json]
  omagy performance-goal start --slug <slug> [--json]
  omagy performance-goal checkpoint --slug <slug> --status <pass|fail|blocked> --evidence <text> [--json]
  omagy performance-goal complete --slug <slug> [--evidence <text>] [--host-goal-json <json-or-path>] [--json]
  omagy performance-goal status --slug <slug> [--json]

Artifacts:
  .omagy/goals/performance/<slug>/state.json
  .omagy/goals/performance/<slug>/evaluator.md
  .omagy/goals/performance/<slug>/ledger.jsonl

agy integration:
  agy native goal APIs are not assumed. Omagy owns artifact-backed performance
  state and gates completion on a passing evaluator checkpoint. If a host goal
  snapshot is available, pass it with --host-goal-json for objective/status reconciliation.
`;

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readValue(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length);
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new PerformanceGoalError("argument_required", `Missing value for ${flag}.`);
  return value;
}

async function readTextArg(args: readonly string[], valueFlag: string, fileFlag: string): Promise<string | undefined> {
  const direct = readValue(args, valueFlag);
  if (direct !== undefined) return direct;
  const file = readValue(args, fileFlag);
  return file ? readFile(file, "utf8") : undefined;
}

async function readJsonInput(raw: string | undefined, label: string): Promise<unknown> {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed) as unknown;
    return JSON.parse(await readFile(trimmed, "utf8")) as unknown;
  } catch (error) {
    throw new PerformanceGoalError("json_invalid", `${label} is neither valid JSON nor a readable path: ${(error as Error).message}`);
  }
}

function positionalText(args: readonly string[]): string {
  const valueTaking = new Set(["--objective", "--objective-file", "--evaluator-command", "--evaluator-contract", "--evaluator-contract-file", "--slug", "--status", "--evidence", "--host-goal-json"]);
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (valueTaking.has(arg)) { i += 1; continue; }
    if (arg.startsWith("--")) continue;
    words.push(arg);
  }
  return words.join(" ").trim();
}

function parseValidationStatus(raw: string | undefined): PerformanceValidationStatus {
  if (raw === "pass" || raw === "fail" || raw === "blocked") return raw;
  throw new PerformanceGoalError("status_invalid", "Missing or invalid --status; expected pass, fail, or blocked.");
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printStatus(state: PerformanceGoalState): void {
  process.stdout.write(`performance-goal: ${state.slug} [${state.status}]\n`);
  process.stdout.write(`objective: ${state.objective}\n`);
  process.stdout.write(`evaluator: ${state.evaluator.command}\n`);
  if (state.last_validation) process.stdout.write(`last validation: ${state.last_validation.status} - ${state.last_validation.evidence}\n`);
  process.stdout.write(`state: ${state.artifact_paths.state}\n`);
  process.stdout.write(`ledger: ${state.artifact_paths.ledger}\n`);
}

export async function performanceGoalCommand(args: string[]): Promise<void> {
  const command = args[0] ?? "help";
  const rest = args.slice(1);
  const json = hasFlag(rest, "--json");
  const cwd = process.cwd();
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(`${PERFORMANCE_GOAL_HELP}\n`);
      return;
    }
    if (command === "create") {
      const objective = (await readTextArg(rest, "--objective", "--objective-file")) ?? positionalText(rest);
      const state = await createPerformanceGoal(cwd, {
        objective,
        evaluatorCommand: readValue(rest, "--evaluator-command") ?? "",
        evaluatorContract: (await readTextArg(rest, "--evaluator-contract", "--evaluator-contract-file")) ?? "",
        slug: readValue(rest, "--slug"),
        force: hasFlag(rest, "--force"),
      });
      if (json) printJson({ ok: true, state });
      else process.stdout.write(`performance goal created: ${state.slug}\nstate: ${state.artifact_paths.state}\nevaluator: ${state.artifact_paths.evaluator}\nledger: ${state.artifact_paths.ledger}\n`);
      return;
    }
    if (command === "start") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new PerformanceGoalError("argument_required", "Missing --slug.");
      const result = await startPerformanceGoal(cwd, slug);
      if (json) printJson({ ok: true, state: result.state, handoff: result.handoff });
      else process.stdout.write(`${result.handoff}\n`);
      return;
    }
    if (command === "checkpoint") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new PerformanceGoalError("argument_required", "Missing --slug.");
      const state = await checkpointPerformanceGoal(cwd, { slug, status: parseValidationStatus(readValue(rest, "--status")), evidence: readValue(rest, "--evidence") ?? "" });
      if (json) printJson({ ok: true, state });
      else printStatus(state);
      return;
    }
    if (command === "complete") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new PerformanceGoalError("argument_required", "Missing --slug.");
      const state = await completePerformanceGoal(cwd, {
        slug,
        evidence: readValue(rest, "--evidence"),
        hostGoalSnapshot: await readJsonInput(readValue(rest, "--host-goal-json"), "--host-goal-json"),
      });
      if (json) printJson({ ok: true, state, handoff: buildPerformanceGoalHandoff(state) });
      else printStatus(state);
      return;
    }
    if (command === "status") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new PerformanceGoalError("argument_required", "Missing --slug.");
      const state = await readPerformanceGoal(cwd, slug);
      if (json) printJson({ ok: true, state });
      else printStatus(state);
      return;
    }
    throw new PerformanceGoalError("command_unknown", `Unknown performance-goal command: ${command}\n\n${PERFORMANCE_GOAL_HELP}`);
  } catch (error) {
    if (error instanceof PerformanceGoalError) {
      process.stderr.write(`[performance-goal] ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
