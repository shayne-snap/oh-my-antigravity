import { executeExploreOperation } from "./operations.js";

export interface ExploreCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy explore --prompt "<prompt>" [--json|--verbose]
   or: omagy explore --prompt-file <file> [--json|--verbose]

Examples:
  omagy explore --prompt "package.json" --json
  omagy explore --prompt "cat README.md"
  omagy explore --prompt "search for plan record"
  omagy explore --prompt "run git status --short"
`;

interface ParsedExploreArgs {
  prompt?: string;
  promptFile?: string;
  json?: boolean;
  verbose?: boolean;
}

function parseExploreArgs(args: readonly string[]): ParsedExploreArgs {
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let json = false;
  let verbose = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--verbose") {
      verbose = true;
      continue;
    }
    if (token === "--help" || token === "-h" || token === "help") {
      throw new Error(USAGE);
    }
    if (token === "--prompt") {
      const remaining = args.slice(i + 1).filter((arg) => {
        if (arg === "--json") {
          json = true;
          return false;
        }
        if (arg === "--verbose") {
          verbose = true;
          return false;
        }
        return true;
      });
      if (remaining.length === 0 || remaining[0]?.startsWith("-")) throw new Error(`Missing text after --prompt.\n${USAGE}`);
      if (remaining.includes("--prompt-file")) throw new Error(`Choose exactly one of --prompt or --prompt-file.\n${USAGE}`);
      if (prompt !== undefined) throw new Error(`Duplicate --prompt provided.\n${USAGE}`);
      prompt = remaining.join(" ").trim();
      break;
    }
    if (token.startsWith("--prompt=")) {
      if (prompt !== undefined) throw new Error(`Duplicate --prompt provided.\n${USAGE}`);
      prompt = token.slice("--prompt=".length).trim();
      continue;
    }
    if (token === "--prompt-file") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error(`Missing path after --prompt-file.\n${USAGE}`);
      if (promptFile !== undefined) throw new Error(`Duplicate --prompt-file provided.\n${USAGE}`);
      promptFile = value;
      i += 1;
      continue;
    }
    if (token.startsWith("--prompt-file=")) {
      if (promptFile !== undefined) throw new Error(`Duplicate --prompt-file provided.\n${USAGE}`);
      promptFile = token.slice("--prompt-file=".length).trim();
      continue;
    }
    throw new Error(`Unknown argument: ${token}\n${USAGE}`);
  }
  if (prompt && promptFile) throw new Error(`Choose exactly one of --prompt or --prompt-file.\n${USAGE}`);
  if (!prompt && !promptFile) throw new Error(`Missing prompt. Provide --prompt or --prompt-file.\n${USAGE}`);
  return { ...(prompt ? { prompt } : {}), ...(promptFile ? { promptFile } : {}), ...(json ? { json } : {}), ...(verbose ? { verbose } : {}) };
}

function renderText(envelope: Awaited<ReturnType<typeof executeExploreOperation>>): string {
  if (!envelope.ok) return `omagy explore: ${envelope.error ?? envelope.code ?? "failed"}\n`;
  const header = `[omagy explore] backend=${envelope.backend} reason=${envelope.reason ?? "matched"}`;
  if (envelope.backend === "read-only-shell") {
    const parts = [header];
    if (envelope.stdout) parts.push(envelope.stdout.trimEnd());
    if (envelope.stderr) parts.push(envelope.stderr.trimEnd());
    return `${parts.filter(Boolean).join("\n")}\n`;
  }
  return `${[header, ...(envelope.results ?? []).map((line) => `- ${line}`)].join("\n")}\n`;
}

export async function exploreCommand(args: string[], deps: ExploreCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  let parsed: ParsedExploreArgs;
  try {
    parsed = parseExploreArgs(args);
  } catch (error) {
    const message = (error as Error).message;
    if (message === USAGE) {
      stdout.write(USAGE);
      return;
    }
    stderr.write(`omagy explore: ${message}\n`);
    setExitCode(1);
    return;
  }

  const envelope = await executeExploreOperation({ prompt: parsed.prompt, promptFile: parsed.promptFile });
  if (parsed.verbose && envelope.ok && !parsed.json) {
    stderr.write(`[omagy explore] cwd=${envelope.cwd ?? process.cwd()} truncated=${envelope.truncated === true}\n`);
  }
  if (parsed.json) {
    const output = JSON.stringify(envelope);
    if (!envelope.ok) {
      stderr.write(`omagy explore: ${output}\n`);
      setExitCode(1);
      return;
    }
    stdout.write(`${output}\n`);
    return;
  }
  const output = renderText(envelope);
  if (!envelope.ok) {
    stderr.write(output);
    setExitCode(1);
    return;
  }
  stdout.write(output);
}
