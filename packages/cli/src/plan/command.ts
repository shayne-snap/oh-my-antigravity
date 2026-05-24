import { executePlanOperation, type PlanOperationName } from "./operations.js";

export interface PlanCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy plan <status|start|draft|record-review|complete|cancel|handoff> [--mode <team|ralph|ultragoal>] [--input <json>] [--json]

Examples:
  omagy plan status --json
  omagy plan start --mode consensus --input '{"task":"plan the feature"}' --json
  omagy plan draft --input '{"slug":"feature","content":"# Draft\\n","kind":"plan"}' --json
  omagy plan record-review --input '{"role":"critic","verdict":"approve","summary":"ready"}' --json
  omagy plan complete --input '{"prd_path":".omagy/plans/prd-<timestamp>-feature.md"}' --json
  omagy plan handoff --mode team --input '{"prd_path":".omagy/plans/prd-<timestamp>-feature.md"}' --json
  omagy plan handoff --mode ultragoal --input '{"prd_path":".omagy/plans/prd-<timestamp>-feature.md"}' --json
`;

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): Record<string, unknown> {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function operationForAction(action: string | undefined): PlanOperationName | undefined {
  if (action === "status") return "plan_status";
  if (action === "start") return "plan_start";
  if (action === "draft") return "plan_draft";
  if (action === "record-review") return "plan_record_review";
  if (action === "complete") return "plan_complete";
  if (action === "cancel") return "plan_cancel";
  if (action === "handoff") return "plan_handoff";
  return undefined;
}

export async function planCommand(args: string[], deps: PlanCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    stdout.write(USAGE);
    return;
  }

  const operation = operationForAction(action);
  if (!operation) {
    stderr.write(`${USAGE}\n`);
    setExitCode(1);
    return;
  }

  let input: Record<string, unknown>;
  try {
    input = parseInput(findArg(args, "--input"));
  } catch (error) {
    stderr.write(`omagy plan: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  const mode = findArg(args, "--mode");
  if (mode) input.mode = mode;
  const envelope = await executePlanOperation(operation, input);
  const output = JSON.stringify(envelope, null, args.includes("--json") ? 0 : 2);
  if (!envelope.ok) {
    stderr.write(`omagy plan: ${output}\n`);
    setExitCode(1);
    return;
  }
  stdout.write(`${output}\n`);
}
