import { appendQuestionEvent } from "./events.js";
import { injectQuestionAnswersToPane, isQuestionRendererAlive, launchQuestionRenderer } from "./renderer.js";
import {
  createQuestionRecord,
  markQuestionPrompting,
  markQuestionTerminalError,
  QuestionSubmitError,
  submitQuestionAnswerById,
  waitForQuestionTerminalState,
} from "./state.js";
import { normalizeQuestionInput } from "./types.js";
import { readCurrentSessionId, resolveWorkingDirectoryForState } from "../state/paths.js";
import { runQuestionUi } from "./ui.js";
import type { QuestionAnswerEntry, QuestionInput, QuestionRecord } from "./types.js";

const DEFAULT_QUESTION_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

export const QUESTION_HELP = `omagy question - Omagy-owned blocking user question entrypoint

Usage:
  omagy question --input '<json>' [--json]
  omagy question --ui --state-path <absolute-or-relative-record-path>
  omagy question --answer-question-id <id> --answer '<json>' [--session-id <id>] [--json]

Input schema:
  {
    "question": "What should Omagy do next?",
    "questions": [
      {"id":"next-step","question":"What should Omagy do next?","options":[{"label":"Proceed","value":"proceed"}],"allow_other":false}
    ],
    "options": [{"label":"Proceed","value":"proceed","description":"Continue"}],
    "allow_other": true,
    "other_label": "Other",
    "type": "single-answerable",
    "source": "deep-interview",
    "session_id": "optional-session-id"
  }
`;

interface ParsedQuestionArgs {
  help: boolean;
  json: boolean;
  ui: boolean;
  input?: string;
  statePath?: string;
  answerQuestionId?: string;
  answer?: string;
  sessionId?: string;
}

export interface QuestionCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

function parseQuestionArgs(args: string[]): ParsedQuestionArgs {
  const parsed: ParsedQuestionArgs = { help: false, json: false, ui: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h" || arg === "help") parsed.help = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--ui") parsed.ui = true;
    else if (arg === "--input") {
      const next = args[index + 1];
      if (!next) throw new Error("Missing JSON value after --input");
      parsed.input = next;
      index += 1;
    } else if (arg.startsWith("--input=")) parsed.input = arg.slice("--input=".length);
    else if (arg === "--state-path") {
      const next = args[index + 1];
      if (!next) throw new Error("Missing path value after --state-path");
      parsed.statePath = next;
      index += 1;
    } else if (arg.startsWith("--state-path=")) parsed.statePath = arg.slice("--state-path=".length);
    else if (arg === "--answer-question-id") {
      const next = args[index + 1];
      if (!next) throw new Error("Missing question id after --answer-question-id");
      parsed.answerQuestionId = next;
      index += 1;
    } else if (arg.startsWith("--answer-question-id=")) parsed.answerQuestionId = arg.slice("--answer-question-id=".length);
    else if (arg === "--answer") {
      const next = args[index + 1];
      if (!next) throw new Error("Missing JSON value after --answer");
      parsed.answer = next;
      index += 1;
    } else if (arg.startsWith("--answer=")) parsed.answer = arg.slice("--answer=".length);
    else if (arg === "--session-id") {
      const next = args[index + 1];
      if (!next) throw new Error("Missing session id after --session-id");
      parsed.sessionId = next;
      index += 1;
    } else if (arg.startsWith("--session-id=")) parsed.sessionId = arg.slice("--session-id=".length);
    else throw new Error(`Unknown question argument: ${arg}`);
  }
  return parsed;
}

function parseQuestionWaitTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.OMAGY_QUESTION_WAIT_TIMEOUT_MS ?? "").trim();
  if (!raw) return DEFAULT_QUESTION_WAIT_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_QUESTION_WAIT_TIMEOUT_MS;
}

function printJson(stdout: Pick<NodeJS.WriteStream, "write">, payload: unknown, compact: boolean): void {
  stdout.write(`${JSON.stringify(payload, null, compact ? 0 : 2)}\n`);
}

function singleQuestionProjection(record: QuestionRecord): Record<string, unknown> {
  const isSingle = (record.questions ?? []).length === 1;
  if (!isSingle) return {};
  return {
    prompt: {
      question: record.question,
      options: record.options,
      allow_other: record.allow_other,
      other_label: record.other_label,
      multi_select: record.multi_select,
      type: record.type,
      source: record.source,
    },
    question: record.questions?.[0],
    answer: record.answers?.[0]?.answer,
  };
}

function successPayload(record: QuestionRecord, recordPath: string): Record<string, unknown> {
  const answers = record.answers ?? [];
  return {
    ok: true,
    question_id: record.question_id,
    ...(record.session_id ? { session_id: record.session_id } : {}),
    status: record.status,
    questions: record.questions ?? [],
    answers,
    record_path: recordPath,
    ...singleQuestionProjection(record),
  };
}

async function handleAnswerSubmission(
  parsed: ParsedQuestionArgs,
  stdout: Pick<NodeJS.WriteStream, "write">,
  compact: boolean,
): Promise<void> {
  if (!parsed.answerQuestionId) throw new Error("--answer-question-id is required");
  if (!parsed.answer) throw new Error("--answer-question-id requires --answer");
  let answerPayload: unknown;
  try {
    answerPayload = JSON.parse(parsed.answer);
  } catch (error) {
    throw new Error(`--answer must be valid JSON: ${(error as Error).message}`);
  }
  const { record, recordPath } = await submitQuestionAnswerById(
    process.cwd(),
    parsed.answerQuestionId,
    answerPayload,
    { sessionId: parsed.sessionId, injectAnswersToPane: injectQuestionAnswersToPane },
  );
  printJson(stdout, successPayload(record, recordPath), compact);
}

export async function questionCommand(args: string[], deps: QuestionCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  try {
    const parsed = parseQuestionArgs(args);
    if (parsed.help || args.length === 0) {
      stdout.write(QUESTION_HELP);
      return;
    }

    if (parsed.ui) {
      if (!parsed.statePath) throw new Error("--ui requires --state-path");
      await runQuestionUi(parsed.statePath, { env: process.env, injectAnswersToPane: injectQuestionAnswersToPane });
      return;
    }

    if (parsed.answerQuestionId) {
      try {
        await handleAnswerSubmission(parsed, stdout, parsed.json);
      } catch (error) {
        const code = error instanceof QuestionSubmitError ? error.code : "question_submit_failed";
        printJson(stdout, {
          ok: false,
          question_id: parsed.answerQuestionId,
          session_id: parsed.sessionId,
          error: { code, message: (error as Error).message },
        }, parsed.json);
        setExitCode(1);
      }
      return;
    }

    if (!parsed.input) throw new Error("omagy question requires --input in normal mode");
    let rawInput: unknown;
    try {
      rawInput = JSON.parse(parsed.input);
    } catch (error) {
      throw new Error(`--input must be valid JSON: ${(error as Error).message}`);
    }

    const input = normalizeQuestionInput(rawInput);
    const cwd = resolveWorkingDirectoryForState();
    const sessionId = input.session_id || await readCurrentSessionId(cwd);
    const waitTimeoutMs = parseQuestionWaitTimeoutMs();
    const { recordPath } = await createQuestionRecord(cwd, input as QuestionInput, sessionId, new Date(), {
      emitEvent: true,
      timeoutMs: waitTimeoutMs,
    });

    let finalRecord: QuestionRecord;
    try {
      const renderer = launchQuestionRenderer({ cwd, recordPath, sessionId });
      await markQuestionPrompting(recordPath, renderer);
      finalRecord = await waitForQuestionTerminalState(recordPath, {
        timeoutMs: waitTimeoutMs,
        rendererAlive: (record) => isQuestionRendererAlive(record.renderer),
      });
    } catch (error) {
      const errored = await markQuestionTerminalError(recordPath, "error", "question_runtime_failed", (error as Error).message).catch(() => null);
      if (errored) await appendQuestionEvent(cwd, "question-error", errored, { recordPath, timeoutMs: waitTimeoutMs });
      throw error;
    }

    if (finalRecord.status !== "answered") {
      printJson(stdout, {
        ok: false,
        question_id: finalRecord.question_id,
        session_id: finalRecord.session_id,
        error: {
          code: `question_${finalRecord.status}`,
          message: finalRecord.error?.message ?? `Question ended with status ${finalRecord.status}`,
        },
      }, parsed.json);
      setExitCode(1);
      return;
    }

    printJson(stdout, successPayload(finalRecord, recordPath), parsed.json);
  } catch (error) {
    stderr.write(`omagy question: ${(error as Error).message}\n`);
    setExitCode(1);
  }
}
