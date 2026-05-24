import { markQuestionAnswered, markQuestionPrompting, markQuestionTerminalError, readQuestionRecord } from "./state.js";
import { isMultiAnswerableQuestion } from "./types.js";
import type { NormalizedQuestionItem, QuestionAnswer, QuestionAnswerEntry, QuestionRecord } from "./types.js";

interface QuestionUiDeps {
  input?: {
    setEncoding(encoding: string): void;
    on(event: "data", handler: (chunk: string) => void): void;
    on(event: "end", handler: () => void): void;
  };
  output?: { write(data: string): void };
  env?: NodeJS.ProcessEnv;
  injectAnswersToPane?: (paneId: string, answers: QuestionAnswerEntry[]) => boolean;
}

function recordQuestions(record: QuestionRecord): NormalizedQuestionItem[] {
  if (record.questions?.length) return record.questions;
  return [{
    id: "q-1",
    ...(record.header ? { header: record.header } : {}),
    question: record.question,
    options: record.options,
    allow_other: record.allow_other,
    other_label: record.other_label,
    multi_select: record.multi_select,
    type: record.type ?? (record.multi_select ? "multi-answerable" : "single-answerable"),
  }];
}

function renderQuestion(record: QuestionRecord): string {
  const lines: string[] = [];
  if (record.header) lines.push(record.header, "");
  recordQuestions(record).forEach((question, questionIndex) => {
    if (question.header && question.header !== record.header) lines.push(question.header);
    if (recordQuestions(record).length > 1) lines.push(`Question ${questionIndex + 1} of ${recordQuestions(record).length}`);
    lines.push(question.question);
    question.options.forEach((option, index) => {
      lines.push(`  ${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ""}`);
    });
    if (question.allow_other) lines.push(`  ${question.options.length + 1}. ${question.other_label}`);
    lines.push(isMultiAnswerableQuestion(question) ? "Select one or more numbers separated by comma." : "Select one number.");
    lines.push("");
  });
  lines.push("Answer:");
  return `${lines.join("\n")} `;
}

function readLine(input = process.stdin): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) resolve(data.split(/\r?\n/)[0] ?? "");
    });
    input.on("end", () => resolve(data.trim()));
  });
}

function parseSelection(raw: string, optionCount: number, multi: boolean): number[] {
  const parts = multi ? raw.split(",") : [raw];
  const values = parts.map((part) => Number.parseInt(part.trim(), 10)).filter((value) => Number.isFinite(value));
  if (values.length === 0) throw new Error("No valid option selected.");
  if (!multi && values.length !== 1) throw new Error("Select exactly one option.");
  if (values.some((value) => value < 1 || value > optionCount)) throw new Error("Selected option is out of range.");
  return [...new Set(values)];
}

function buildAnswer(question: NormalizedQuestionItem, selections: number[]): QuestionAnswer {
  const optionCount = question.options.length;
  const otherIndex = optionCount + 1;
  const selectedOptions = selections.filter((value) => value <= optionCount).map((value) => question.options[value - 1]!);
  const includesOther = question.allow_other && selections.includes(otherIndex);
  if (includesOther) {
    throw new Error("Inline UI cannot collect free-text Other yet; submit Other answers with --answer-question-id.");
  }

  if (isMultiAnswerableQuestion(question)) {
    const values = selectedOptions.map((option) => option.value);
    return {
      kind: "multi",
      value: values,
      selected_labels: selectedOptions.map((option) => option.label),
      selected_values: values,
    };
  }

  const selected = selectedOptions[0];
  if (!selected) throw new Error("No option selected.");
  return { kind: "option", value: selected.value, selected_labels: [selected.label], selected_values: [selected.value] };
}

export async function runQuestionUi(recordPath: string, deps: QuestionUiDeps = {}): Promise<void> {
  const output = deps.output ?? process.stdout;
  const record = await readQuestionRecord(recordPath);
  if (!record) throw new Error(`Question record not found: ${recordPath}`);
  await markQuestionPrompting(recordPath, record.renderer ?? {
    renderer: "inline-tty",
    target: "inline-tty",
    launched_at: new Date().toISOString(),
    ...(deps.env?.OMAGY_QUESTION_RETURN_TARGET ? {
      return_target: deps.env.OMAGY_QUESTION_RETURN_TARGET,
      return_transport: deps.env.OMAGY_QUESTION_RETURN_TRANSPORT === "tmux-send-keys" ? "tmux-send-keys" : undefined,
    } : {}),
  });
  output.write(renderQuestion(record));
  try {
    const line = await readLine(deps.input ?? process.stdin);
    const questions = recordQuestions(record);
    if (questions.length !== 1) throw new Error("Inline UI currently supports one question; use --answer-question-id for batch answers.");
    const question = questions[0]!;
    const selections = parseSelection(line, question.options.length + (question.allow_other ? 1 : 0), isMultiAnswerableQuestion(question));
    const answer = buildAnswer(question, selections);
    await markQuestionAnswered(recordPath, answer, { injectAnswersToPane: deps.injectAnswersToPane });
  } catch (error) {
    await markQuestionTerminalError(recordPath, "error", "question_ui_failed", (error as Error).message);
    throw error;
  }
}
