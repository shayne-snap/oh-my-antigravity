import { executeStateOperation, type StateOperationName } from "./operations.js";
import type { JsonObject } from "./mode-state-context.js";

export interface StateCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy state <read|write|clear|list-active|get-status> [--input <json>] [--json]

Examples:
  omagy state write --input '{"mode":"deep-interview","state":{"active":true,"current_phase":"questions"}}'
  omagy state read --input '{"mode":"deep-interview"}'
  omagy state list-active
  omagy state get-status --json
`;

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function parseStateInput(raw: string | undefined): JsonObject {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input must be a JSON object");
  }
  return parsed as JsonObject;
}

function operationForAction(action: string | undefined): StateOperationName | undefined {
  if (action === "read") return "state_read";
  if (action === "write") return "state_write";
  if (action === "clear") return "state_clear";
  if (action === "list-active") return "state_list_active";
  if (action === "get-status") return "state_get_status";
  return undefined;
}

function compactJson(text: string): string {
  return JSON.stringify(JSON.parse(text));
}

export async function stateCommand(args: string[], deps: StateCommandDeps = {}): Promise<void> {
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

  let input: JsonObject;
  try {
    input = parseStateInput(findArg(args, "--input"));
  } catch (error) {
    stderr.write(`omagy state: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  const response = await executeStateOperation(operation, input);
  const text = response.content.map((item) => item.text).join("\n");
  if (response.isError) {
    stderr.write(`omagy state: ${text}\n`);
    setExitCode(1);
    return;
  }

  stdout.write(`${shouldJson(args) ? compactJson(text) : text}\n`);
}
