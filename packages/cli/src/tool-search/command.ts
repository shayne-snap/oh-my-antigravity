import { executeToolSearchOperation } from "./operations.js";

export interface ToolSearchCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy tool-search [--input <json>] [--json]

Examples:
  omagy tool-search --json
  omagy tool-search --input '{"query":"mcp","scope":"all","limit":50}' --json
  omagy tool-search --input '{"query":"git status","scope":"agy-cache"}' --json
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

export async function toolSearchCommand(args: string[], deps: ToolSearchCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  if (args.includes("--help") || args.includes("-h") || args.includes("help")) {
    stdout.write(USAGE);
    return;
  }

  let input: Record<string, unknown>;
  try {
    input = parseInput(findArg(args, "--input"));
  } catch (error) {
    stderr.write(`omagy tool-search: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  try {
    const envelope = await executeToolSearchOperation(input);
    const output = JSON.stringify(envelope, null, args.includes("--json") ? 0 : 2);
    stdout.write(`${output}\n`);
  } catch (error) {
    stderr.write(`omagy tool-search: ${(error as Error).message}\n`);
    setExitCode(1);
  }
}
