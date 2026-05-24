import { memoryCommand } from "../memory/command.js";

export interface NoteCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const NOTE_ACTIONS: Record<string, string> = {
  read: "notepad-read",
  "write-priority": "notepad-write-priority",
  "write-working": "notepad-write-working",
  "write-manual": "notepad-write-manual",
  prune: "notepad-prune",
  stats: "notepad-stats",
};

const USAGE = `Usage: omagy note <read|write-priority|write-working|write-manual|prune|stats> [--input <json>] [--json]

Examples:
  omagy note write-priority --input '{"content":"Finish release checklist"}' --json
  omagy note write-working --input '{"content":"Build passed"}' --json
  omagy note read --input '{"section":"priority"}' --json
`;

export async function noteCommand(args: string[], deps: NoteCommandDeps = {}): Promise<void> {
  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    (deps.stdout ?? process.stdout).write(USAGE);
    return;
  }

  const memoryAction = NOTE_ACTIONS[action];
  if (!memoryAction) {
    (deps.stderr ?? process.stderr).write(`${USAGE}\n`);
    (deps.setExitCode ?? ((code: number) => { process.exitCode = code; }))(1);
    return;
  }

  await memoryCommand([memoryAction, ...args.slice(1)], deps);
}
