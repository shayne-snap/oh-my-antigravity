import { spawn } from "node:child_process";
import type { NormalizedQuestionItem, QuestionAnswer, QuestionAnswerEntry, QuestionInput } from "./types.js";

export interface OmagyQuestionSuccessPayload {
  ok: true;
  question_id: string;
  session_id?: string;
  questions: NormalizedQuestionItem[];
  answers: QuestionAnswerEntry[];
  prompt?: QuestionInput | NormalizedQuestionItem;
  question?: QuestionInput | NormalizedQuestionItem;
  answer?: QuestionAnswer;
}

export interface OmagyQuestionErrorPayload {
  ok: false;
  question_id?: string;
  session_id?: string;
  error: { code: string; message: string };
}

export type OmagyQuestionPayload = OmagyQuestionSuccessPayload | OmagyQuestionErrorPayload;

export interface OmagyQuestionClientOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  argv1?: string | null;
  runner?: OmagyQuestionProcessRunner;
}

export interface OmagyQuestionProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type OmagyQuestionProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<OmagyQuestionProcessResult>;

export class OmagyQuestionError extends Error {
  readonly code: string;
  readonly payload?: OmagyQuestionErrorPayload;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(
    code: string,
    message: string,
    options: { payload?: OmagyQuestionErrorPayload; stdout?: string; stderr?: string; exitCode?: number | null } = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "OmagyQuestionError";
    this.code = code;
    this.payload = options.payload;
    this.stdout = options.stdout ?? "";
    this.stderr = options.stderr ?? "";
    this.exitCode = options.exitCode ?? null;
  }
}

export async function defaultOmagyQuestionProcessRunner(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<OmagyQuestionProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseQuestionStdout(stdout: string, stderr: string, exitCode: number | null): OmagyQuestionPayload {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new OmagyQuestionError("question_no_stdout", "omagy question did not emit a JSON response on stdout.", { stdout, stderr, exitCode });
  }
  try {
    return JSON.parse(trimmed) as OmagyQuestionPayload;
  } catch (error) {
    throw new OmagyQuestionError("question_invalid_stdout", `omagy question emitted invalid JSON on stdout: ${(error as Error).message}`, { stdout, stderr, exitCode });
  }
}

export async function runOmagyQuestion(
  input: (Partial<QuestionInput> & { question: string }) | { questions: Array<Partial<QuestionInput> & { question: string }>; header?: string; source?: string; session_id?: string },
  options: OmagyQuestionClientOptions = {},
): Promise<OmagyQuestionSuccessPayload> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const omagyBin = options.argv1 ?? process.argv[1];
  if (!omagyBin) throw new OmagyQuestionError("question_cli_not_found", "Could not resolve the omagy CLI entrypoint for blocking question execution.");
  const runner = options.runner ?? defaultOmagyQuestionProcessRunner;
  const result = await runner(process.execPath, [omagyBin, "question", "--json", "--input", JSON.stringify(input)], { cwd, env });
  const payload = parseQuestionStdout(result.stdout, result.stderr, result.code);
  if (!payload.ok) {
    throw new OmagyQuestionError(payload.error.code, payload.error.message, {
      payload,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
    });
  }
  if (result.code !== 0) {
    throw new OmagyQuestionError("question_nonzero_exit", `omagy question returned an answer but exited with code ${result.code}.`, {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
    });
  }
  return payload;
}
