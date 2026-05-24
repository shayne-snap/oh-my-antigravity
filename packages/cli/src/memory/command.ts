import { executeMemoryOperation, type MemoryOperationName } from "./operations.js";

export interface MemoryCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy memory <read|write|add-note|add-directive|notepad-read|notepad-write-priority|notepad-write-working|notepad-write-manual|notepad-prune|notepad-stats> [--input <json>] [--json]

Examples:
  omagy memory add-note --input '{"category":"build","content":"npm test passes"}' --json
  omagy memory add-directive --input '{"directive":"Keep review fail-closed","priority":"high"}' --json
  omagy memory notepad-write-priority --input '{"content":"Finish review gate first"}' --json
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

function operationForAction(action: string | undefined): MemoryOperationName | undefined {
  if (action === "read") return "memory_read";
  if (action === "write") return "memory_write";
  if (action === "add-note") return "memory_add_note";
  if (action === "add-directive") return "memory_add_directive";
  if (action === "notepad-read") return "notepad_read";
  if (action === "notepad-write-priority") return "notepad_write_priority";
  if (action === "notepad-write-working") return "notepad_write_working";
  if (action === "notepad-write-manual") return "notepad_write_manual";
  if (action === "notepad-prune") return "notepad_prune";
  if (action === "notepad-stats") return "notepad_stats";
  return undefined;
}

export async function memoryCommand(args: string[], deps: MemoryCommandDeps = {}): Promise<void> {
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
    stderr.write(`omagy memory: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  const envelope = await executeMemoryOperation(operation, input);
  const output = JSON.stringify(envelope, null, args.includes("--json") ? 0 : 2);
  if (!envelope.ok) {
    stderr.write(`omagy memory: ${output}\n`);
    setExitCode(1);
    return;
  }
  stdout.write(`${output}\n`);
}
