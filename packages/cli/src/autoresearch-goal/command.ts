import { readFile } from "node:fs/promises";
import {
  AutoresearchGoalError,
  completeAutoresearchGoal,
  createAutoresearchGoal,
  readAutoresearchGoal,
  readAutoresearchGoalCompletion,
  recordAutoresearchGoalVerdict,
  startAutoresearchGoal,
  type AutoresearchGoalVerdict,
} from "./artifacts.js";

export const AUTORESEARCH_GOAL_HELP = `omagy autoresearch-goal - Professor-critic research workflow with durable Omagy artifacts for agy

Usage:
  omagy autoresearch-goal create --topic <text> --rubric <text> [--critic-command <cmd>] [--slug <slug>] [--force] [--json]
  omagy autoresearch-goal start --slug <slug> [--json]
  omagy autoresearch-goal verdict --slug <slug> --verdict <pass|fail|blocked> --evidence <text> [--summary <text>] [--artifact <path>] [--json]
  omagy autoresearch-goal complete --slug <slug> [--evidence <text>] [--host-goal-json <json-or-path>] [--json]
  omagy autoresearch-goal status --slug <slug> [--json]

Artifacts:
  .omagy/goals/autoresearch/<slug>/mission.json
  .omagy/goals/autoresearch/<slug>/rubric.md
  .omagy/goals/autoresearch/<slug>/ledger.jsonl
  .omagy/goals/autoresearch/<slug>/completion.json

agy integration:
  agy native goal APIs are not assumed. Omagy owns artifact-backed research
  state and gates completion on a passing professor-critic verdict. If a host
  goal snapshot is available, pass it with --host-goal-json for reconciliation.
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
  if (!value || value.startsWith("--")) throw new AutoresearchGoalError("argument_required", `Missing value for ${flag}.`);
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
    throw new AutoresearchGoalError("json_invalid", `${label} is neither valid JSON nor a readable path: ${(error as Error).message}`);
  }
}

function positionalText(args: readonly string[]): string {
  const valueTaking = new Set(["--topic", "--topic-file", "--rubric", "--rubric-file", "--critic-command", "--slug", "--verdict", "--evidence", "--summary", "--artifact", "--host-goal-json"]);
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (valueTaking.has(arg)) { i += 1; continue; }
    if (arg.startsWith("--")) continue;
    words.push(arg);
  }
  return words.join(" ").trim();
}

function parseVerdict(raw: string | undefined): AutoresearchGoalVerdict {
  if (raw === "pass" || raw === "fail" || raw === "blocked") return raw;
  throw new AutoresearchGoalError("verdict_invalid", "Missing or invalid --verdict; expected pass, fail, or blocked.");
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export async function autoresearchGoalCommand(args: string[]): Promise<void> {
  const command = args[0] ?? "help";
  const rest = args.slice(1);
  const json = hasFlag(rest, "--json");
  const cwd = process.cwd();
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(`${AUTORESEARCH_GOAL_HELP}\n`);
      return;
    }
    if (command === "create" || command === "init") {
      const topic = (await readTextArg(rest, "--topic", "--topic-file")) ?? positionalText(rest);
      const mission = await createAutoresearchGoal(cwd, {
        topic,
        rubric: (await readTextArg(rest, "--rubric", "--rubric-file")) ?? "",
        criticCommand: readValue(rest, "--critic-command"),
        slug: readValue(rest, "--slug"),
        force: hasFlag(rest, "--force"),
      });
      if (json) printJson({ ok: true, mission });
      else process.stdout.write(`autoresearch goal created: ${mission.slug}\nmission: ${mission.artifact_paths.mission}\nrubric: ${mission.artifact_paths.rubric}\nledger: ${mission.artifact_paths.ledger}\n`);
      return;
    }
    if (command === "start" || command === "handoff") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new AutoresearchGoalError("argument_required", "Missing --slug.");
      const result = await startAutoresearchGoal(cwd, slug);
      if (json) printJson({ ok: true, mission: result.mission, handoff: result.handoff });
      else process.stdout.write(`${result.handoff}\n`);
      return;
    }
    if (command === "verdict" || command === "checkpoint") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new AutoresearchGoalError("argument_required", "Missing --slug.");
      const result = await recordAutoresearchGoalVerdict(cwd, {
        slug,
        verdict: parseVerdict(readValue(rest, "--verdict")),
        evidence: readValue(rest, "--evidence") ?? "",
        summary: readValue(rest, "--summary"),
        artifactPath: readValue(rest, "--artifact"),
      });
      if (json) printJson({ ok: true, mission: result.mission, completion: result.completion });
      else process.stdout.write(`autoresearch goal verdict: ${result.mission.slug} -> ${result.completion.verdict}\n`);
      return;
    }
    if (command === "complete") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new AutoresearchGoalError("argument_required", "Missing --slug.");
      const result = await completeAutoresearchGoal(cwd, {
        slug,
        evidence: readValue(rest, "--evidence"),
        hostGoalSnapshot: await readJsonInput(readValue(rest, "--host-goal-json"), "--host-goal-json"),
      });
      if (json) printJson({ ok: true, mission: result.mission, completion: result.completion });
      else process.stdout.write(`autoresearch goal complete: ${result.mission.slug}\n`);
      return;
    }
    if (command === "status") {
      const slug = readValue(rest, "--slug");
      if (!slug) throw new AutoresearchGoalError("argument_required", "Missing --slug.");
      const mission = await readAutoresearchGoal(cwd, slug);
      const completion = await readAutoresearchGoalCompletion(cwd, slug);
      if (json) printJson({ ok: true, mission, completion });
      else {
        process.stdout.write(`autoresearch-goal: ${mission.slug} [${mission.status}] ${mission.topic}\n`);
        process.stdout.write(`completion: ${completion ? `${completion.verdict} (${completion.recorded_at})` : "missing"}\n`);
        process.stdout.write(`mission: ${mission.artifact_paths.mission}\n`);
        process.stdout.write(`ledger: ${mission.artifact_paths.ledger}\n`);
      }
      return;
    }
    throw new AutoresearchGoalError("command_unknown", `Unknown autoresearch-goal command: ${command}\n\n${AUTORESEARCH_GOAL_HELP}`);
  } catch (error) {
    if (error instanceof AutoresearchGoalError) {
      process.stderr.write(`[autoresearch-goal] ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
