import { completeWorkflow } from "../workflow/run-state.js";
import { executeStateOperation } from "../state/operations.js";

export const ULTRAQA_HELP = `omagy ultraqa - Adversarial dynamic E2E QA workflow for agy/Omagy

Usage:
  omagy ultraqa start [--goal <text>] [--json]
  omagy ultraqa status [--json]
  omagy ultraqa record-scenario --input <json> [--json]
  omagy ultraqa complete --input <json> [--json]

Completion input must include:
  qa_verdict.clean=true or qa_verdict.skipped=true
  scenario_matrix or scenario_matrix_path unless skipped
  verification_evidence or equivalent evidence unless skipped
  cleanup.status=clean, cleanup.ok=true, or cleanup_status=clean unless skipped
`;

type JsonObject = Record<string, unknown>;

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
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function parseInput(args: readonly string[]): JsonObject {
  const raw = readValue(args, "--input");
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as JsonObject;
}

function positionalText(args: readonly string[]): string {
  const valueTaking = new Set(["--goal", "--input"]);
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (valueTaking.has(arg)) { i += 1; continue; }
    if (arg.startsWith("--")) continue;
    words.push(arg);
  }
  return words.join(" ").trim();
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function parseStateResponse(response: Awaited<ReturnType<typeof executeStateOperation>>): JsonObject {
  const text = response.content.map((item) => item.text).join("\n");
  if (response.isError) throw new Error(text);
  return JSON.parse(text) as JsonObject;
}

async function readUltraqaState(cwd: string): Promise<JsonObject | null> {
  const result = parseStateResponse(await executeStateOperation("state_read", { workingDirectory: cwd, mode: "ultraqa" }));
  return result.exists === true ? result.state as JsonObject : null;
}

async function writeUltraqaState(cwd: string, state: JsonObject): Promise<JsonObject> {
  return parseStateResponse(await executeStateOperation("state_write", { workingDirectory: cwd, mode: "ultraqa", state }));
}

function scenarioId(index: number): string {
  return `ADV-E2E-${String(index + 1).padStart(3, "0")}`;
}

export async function ultraqaCommand(args: string[]): Promise<void> {
  const command = args[0] ?? "help";
  const rest = args.slice(1);
  const json = hasFlag(rest, "--json");
  const cwd = process.cwd();

  try {
    if (command === "help" || command === "--help" || command === "-h") {
      process.stdout.write(`${ULTRAQA_HELP}\n`);
      return;
    }

    if (command === "start") {
      const goal = readValue(rest, "--goal") ?? positionalText(rest);
      const startedAt = new Date().toISOString();
      const result = await writeUltraqaState(cwd, {
        active: true,
        current_phase: "planning",
        iteration: 1,
        max_iterations: 5,
        started_at: startedAt,
        goal,
        scenario_matrix: [],
      });
      const payload = {
        ok: true,
        command: "omagy ultraqa start",
        ...result,
        instruction: "Build the adversarial scenario matrix, run baseline verification, then execute dynamic E2E scenarios before completing UltraQA.",
      };
      if (json) printJson(payload);
      else process.stdout.write(`ultraqa started: ${goal || "custom QA goal"}\n`);
      return;
    }

    if (command === "status") {
      const state = await readUltraqaState(cwd);
      const payload = state
        ? { ok: true, command: "omagy ultraqa status", exists: true, active: state.active === true, phase: state.current_phase ?? state.phase, state }
        : { ok: true, command: "omagy ultraqa status", exists: false, active: false };
      if (json) printJson(payload);
      else process.stdout.write(state ? `ultraqa: active=${state.active === true} phase=${String(state.current_phase ?? state.phase ?? "active")}\n` : "No UltraQA state found.\n");
      return;
    }

    if (command === "record-scenario") {
      const input = parseInput(rest);
      const previous = await readUltraqaState(cwd) ?? { active: true, current_phase: "adversarial-e2e", iteration: 1, max_iterations: 5 };
      const matrix = Array.isArray(previous.scenario_matrix) ? previous.scenario_matrix as unknown[] : [];
      const row: JsonObject = {
        id: typeof input.id === "string" && input.id.trim() ? input.id.trim() : scenarioId(matrix.length),
        status: input.status ?? "pending",
        ...input,
        recorded_at: new Date().toISOString(),
      };
      const result = await writeUltraqaState(cwd, {
        ...previous,
        active: previous.active !== false,
        current_phase: input.current_phase ?? "adversarial-e2e",
        scenario_matrix: [...matrix, row],
      });
      if (json) printJson({ ok: true, command: "omagy ultraqa record-scenario", row, ...result });
      else process.stdout.write(`ultraqa scenario recorded: ${row.id}\n`);
      return;
    }

    if (command === "complete") {
      const input = parseInput(rest);
      const result = await completeWorkflow("ultraqa", input, cwd);
      if (json) printJson({ ok: true, command: "omagy ultraqa complete", ...result });
      else process.stdout.write(`ultraqa complete: phase=${result.run_state.current_phase}\n`);
      return;
    }

    throw new Error(ULTRAQA_HELP.trim());
  } catch (error) {
    process.stderr.write(`omagy ultraqa: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
