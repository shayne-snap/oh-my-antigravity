import { executeArtifactOperation, type ArtifactOperationName } from "./operations.js";

export interface ArtifactCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy artifact <list|read|write> [--input <json>] [--json]

Examples:
  omagy artifact write --input '{"path":".omagy/specs/feature.md","content":"# Feature\\n"}' --json
  omagy artifact read --input '{"path":".omagy/specs/feature.md","max_bytes":4000}' --json
  omagy artifact list --json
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

function operationForAction(action: string | undefined): ArtifactOperationName | undefined {
  if (action === "list") return "artifact_list";
  if (action === "read") return "artifact_read";
  if (action === "write") return "artifact_write";
  return undefined;
}

export async function artifactCommand(args: string[], deps: ArtifactCommandDeps = {}): Promise<void> {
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
    stderr.write(`omagy artifact: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  const envelope = await executeArtifactOperation(operation, input);
  const output = JSON.stringify(envelope, null, args.includes("--json") ? 0 : 2);
  if (!envelope.ok) {
    stderr.write(`omagy artifact: ${output}\n`);
    setExitCode(1);
    return;
  }
  stdout.write(`${output}\n`);
}
