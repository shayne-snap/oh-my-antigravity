import { executeAnalyzeOperation } from "./operations.js";

export interface AnalyzeCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy analyze --prompt "<question>" [--probe "<narrow lookup>"] [--json]
   or: omagy analyze --prompt-file <file> [--probe "<narrow lookup>"] [--json]

Examples:
  omagy analyze --prompt "why does ralph require completion_audit?" --json
  omagy analyze --prompt "how is plan handoff wired?" --probe "search for handoff"
`;

interface ParsedAnalyzeArgs {
  prompt?: string;
  promptFile?: string;
  probe?: string;
  json?: boolean;
}

function parseAnalyzeArgs(args: readonly string[]): ParsedAnalyzeArgs {
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let probe: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h" || token === "help") throw new Error(USAGE);
    if (token === "--prompt") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error(`Missing text after --prompt.\n${USAGE}`);
      if (prompt !== undefined) throw new Error(`Duplicate --prompt provided.\n${USAGE}`);
      prompt = value;
      i += 1;
      continue;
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
    if (token === "--probe") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error(`Missing text after --probe.\n${USAGE}`);
      if (probe !== undefined) throw new Error(`Duplicate --probe provided.\n${USAGE}`);
      probe = value;
      i += 1;
      continue;
    }
    if (token.startsWith("--probe=")) {
      if (probe !== undefined) throw new Error(`Duplicate --probe provided.\n${USAGE}`);
      probe = token.slice("--probe=".length).trim();
      continue;
    }
    throw new Error(`Unknown argument: ${token}\n${USAGE}`);
  }
  if (prompt && promptFile) throw new Error(`Choose exactly one of --prompt or --prompt-file.\n${USAGE}`);
  if (!prompt && !promptFile) throw new Error(`Missing prompt. Provide --prompt or --prompt-file.\n${USAGE}`);
  return { ...(prompt ? { prompt } : {}), ...(promptFile ? { promptFile } : {}), ...(probe ? { probe } : {}), ...(json ? { json } : {}) };
}

function renderText(envelope: Awaited<ReturnType<typeof executeAnalyzeOperation>>): string {
  if (!envelope.ok) return `omagy analyze: ${envelope.error ?? envelope.code ?? "failed"}\n`;
  const lines = [
    "[omagy analyze] read-only-analysis",
    `Question: ${envelope.question}`,
    `Initial probe: ${envelope.explore_probe?.ok ? "matched" : envelope.explore_probe?.code ?? "not matched"}`,
    "",
    "Output contract:",
    "- Question",
    "- Ranked synthesis with confidence",
    "- Evidence",
    "- Inference",
    "- Unknowns / limits",
    "",
    envelope.next_instruction ?? "",
  ];
  return `${lines.filter((line) => line !== undefined).join("\n")}\n`;
}

export async function analyzeCommand(args: string[], deps: AnalyzeCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  let parsed: ParsedAnalyzeArgs;
  try {
    parsed = parseAnalyzeArgs(args);
  } catch (error) {
    const message = (error as Error).message;
    if (message === USAGE) {
      stdout.write(USAGE);
      return;
    }
    stderr.write(`omagy analyze: ${message}\n`);
    setExitCode(1);
    return;
  }

  const envelope = await executeAnalyzeOperation({ prompt: parsed.prompt, promptFile: parsed.promptFile, probe: parsed.probe });
  if (parsed.json) {
    const output = JSON.stringify(envelope);
    if (!envelope.ok) {
      stderr.write(`omagy analyze: ${output}\n`);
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

