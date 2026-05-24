import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { getStatePath } from "../state/paths.js";
import type { QuestionAnswer, QuestionAnswerEntry, QuestionRecord, QuestionRendererState } from "./types.js";

export type QuestionRendererStrategy = "inside-tmux" | "inline-tty" | "test-noop" | "unsupported";

export interface LaunchQuestionRendererOptions {
  cwd: string;
  recordPath: string;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  nowIso?: string;
  platform?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
}

export type ExecTmuxSync = (args: string[]) => string;
export type SleepSync = (ms: number) => void;

const QUESTION_TEXT_SETTLE_MS = 120;
const QUESTION_SUBMIT_REPEAT_DELAY_MS = 100;
const QUESTION_RENDERER_PANE_SETTLE_MS = 120;

const TRACKED_WORKFLOW_MODES = ["doctor", "deep-interview", "review", "ultrawork", "ultragoal", "ultraqa", "ralph", "team", "pipeline", "autoresearch"];

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Keep this synchronous because tmux send-key ordering is timing-sensitive.
  }
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isPaneId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^%\d+$/.test(value.trim());
}

function hasInteractiveQuestionTty(options?: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean }): boolean {
  return Boolean(options?.stdinIsTTY ?? process.stdin.isTTY) && Boolean(options?.stdoutIsTTY ?? process.stdout.isTTY);
}

function hasExplicitQuestionPaneTarget(env: NodeJS.ProcessEnv): boolean {
  return isPaneId(safeString(env.OMAGY_QUESTION_RETURN_PANE || env.OMAGY_LEADER_PANE_ID).trim());
}

export function resolveQuestionRendererStrategy(
  env: NodeJS.ProcessEnv = process.env,
  options: { cwd?: string; sessionId?: string; platform?: string; stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {},
): QuestionRendererStrategy {
  if (safeString(env.OMAGY_QUESTION_TEST_RENDERER).trim() === "noop") return "test-noop";
  if (safeString(env.TMUX).trim() !== "" || hasExplicitQuestionPaneTarget(env)) return "inside-tmux";
  if (options.cwd && readPersistedQuestionReturnTarget(options.cwd, options.sessionId)) return "inside-tmux";
  if (hasInteractiveQuestionTty(options)) return "inline-tty";
  return "unsupported";
}

function defaultExecTmux(args: string[]): string {
  const tmux = process.env.TMUX_BINARY?.trim() || "tmux";
  const result = spawnSync(tmux, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `tmux ${args.join(" ")} failed`).trim());
  return result.stdout ?? "";
}

function lineCount(value: string | undefined): number {
  if (!value) return 0;
  return Math.max(1, value.split("\n").length);
}

export function estimateQuestionContentLines(record: QuestionRecord | null | undefined): number {
  if (!record) return 24;
  const questions = record.questions?.length
    ? record.questions
    : [{
        header: record.header,
        question: record.question,
        options: record.options,
        allow_other: record.allow_other,
        other_label: record.other_label,
        multi_select: record.multi_select,
        type: record.type,
        id: "q-1",
      }];
  let lines = 2;
  if (record.header) lines += lineCount(record.header);
  for (const question of questions) {
    lines += 2 + lineCount(question.question);
    if (question.header && question.header !== record.header) lines += lineCount(question.header);
    for (const option of question.options) lines += 1 + lineCount(option.description);
    if (question.allow_other) lines += 1;
    lines += 2;
  }
  if (questions.length > 1) lines += 3;
  return lines;
}

export function computeAdaptiveQuestionPaneHeight(availableHeight: number, estimatedContentLines: number): number {
  const safeAvailable = Number.isFinite(availableHeight) && availableHeight > 0 ? Math.floor(availableHeight) : 40;
  const maxHeight = Math.max(1, safeAvailable - 2);
  const minLarge = Math.min(Math.max(18, Math.floor(safeAvailable * 0.60)), maxHeight);
  const requested = Number.isFinite(estimatedContentLines) && estimatedContentLines > 0 ? Math.ceil(estimatedContentLines) : 24;
  return Math.min(Math.max(Math.max(requested, minLarge), Math.min(8, maxHeight)), maxHeight);
}

function readJsonFileIfExists(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function readQuestionRecordForSizing(recordPath: string): QuestionRecord | null {
  return readJsonFileIfExists(recordPath) as QuestionRecord | null;
}

function resolveAvailablePaneHeight(execTmux: ExecTmuxSync, target: string | undefined): number {
  const attempts = target
    ? [["display-message", "-p", "-t", target, "#{pane_height}"], ["display-message", "-p", "#{pane_height}"]]
    : [["display-message", "-p", "#{pane_height}"]];
  for (const args of attempts) {
    try {
      const parsed = Number.parseInt(execTmux(args).trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } catch {
      // Try next source.
    }
  }
  return 40;
}

function readPersistedQuestionReturnTarget(cwd: string, sessionId?: string): string | undefined {
  const candidatePaths: string[] = [];
  if (sessionId) {
    for (const mode of TRACKED_WORKFLOW_MODES) candidatePaths.push(getStatePath(mode, cwd, sessionId));
  }
  for (const mode of TRACKED_WORKFLOW_MODES) candidatePaths.push(getStatePath(mode, cwd));

  const seen = new Set<string>();
  for (const path of candidatePaths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const state = readJsonFileIfExists(path);
    if (state?.active !== true) continue;
    const pane = safeString(state.tmux_pane_id).trim();
    if (isPaneId(pane)) return pane;
  }
  return undefined;
}

function resolveReturnTarget(options: { cwd: string; env?: NodeJS.ProcessEnv; sessionId?: string }): string | undefined {
  const env = options.env ?? process.env;
  const explicitPane = safeString(env.OMAGY_QUESTION_RETURN_PANE || env.OMAGY_LEADER_PANE_ID).trim();
  if (isPaneId(explicitPane)) return explicitPane;
  const envPane = safeString(env.TMUX_PANE).trim();
  if (isPaneId(envPane)) return envPane;
  return readPersistedQuestionReturnTarget(options.cwd, options.sessionId);
}

function isCurrentTmuxSessionAttached(execTmux: ExecTmuxSync, env: NodeJS.ProcessEnv, targetPane?: string): boolean {
  const paneTarget = targetPane ?? safeString(env.TMUX_PANE).trim();
  const targetArgs = isPaneId(paneTarget) ? ["-t", paneTarget] : [];
  try {
    const attached = execTmux(["display-message", "-p", ...targetArgs, "#{session_attached}"]).trim();
    return Number.parseInt(attached, 10) > 0;
  } catch {
    return false;
  }
}

function resolveQuestionUiProcessArgs(recordPath: string): string[] {
  const omagyBin = process.argv[1];
  if (!omagyBin) throw new Error("Unable to resolve Omagy CLI entry path for question UI launch.");
  return [omagyBin, "question", "--ui", "--state-path", recordPath];
}

function buildQuestionUiTmuxArgs(recordPath: string, options: { sessionId?: string; returnTarget?: string }): string[] {
  return [
    ...(options.sessionId ? ["-e", `OMAGY_SESSION_ID=${options.sessionId}`] : []),
    ...(options.returnTarget ? [
      "-e",
      `OMAGY_QUESTION_RETURN_TARGET=${options.returnTarget}`,
      "-e",
      "OMAGY_QUESTION_RETURN_TRANSPORT=tmux-send-keys",
    ] : []),
    process.execPath,
    ...resolveQuestionUiProcessArgs(recordPath),
  ];
}

function parsePaneIdFromTmuxOutput(output: string): string | undefined {
  const match = output.match(/%\d+/);
  return match?.[0];
}

export function isLaunchedQuestionPaneAlive(paneId: string, execTmux: ExecTmuxSync = defaultExecTmux): boolean {
  if (!isPaneId(paneId)) return false;
  try {
    const status = execTmux(["list-panes", "-t", paneId, "-F", "#{pane_dead}\t#{pane_id}"]);
    return status.split("\n").map((line) => line.trim()).filter(Boolean).some((line) => {
      const [paneDead = "", resolvedPaneId = ""] = line.split("\t");
      return resolvedPaneId === paneId && paneDead !== "1";
    });
  } catch {
    return false;
  }
}

export function isQuestionRendererAlive(renderer: QuestionRendererState | undefined, execTmux: ExecTmuxSync = defaultExecTmux): boolean {
  if (!renderer) return true;
  if (renderer.renderer === "tmux-pane") return isLaunchedQuestionPaneAlive(renderer.target, execTmux);
  return true;
}

function sanitizeReplyInput(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function formatQuestionAnswerForInjection(answer: QuestionAnswer): string {
  const prefix = "[omagy question answered]";
  if (answer.kind === "other") return sanitizeReplyInput(`${prefix} ${answer.other_text ?? String(answer.value)}`);
  if (answer.kind === "multi") return sanitizeReplyInput(`${prefix} ${Array.isArray(answer.value) ? answer.value.join(", ") : String(answer.value)}`);
  return sanitizeReplyInput(`${prefix} ${String(answer.value)}`);
}

export function formatQuestionAnswersForInjection(answers: Array<{ question_id: string; answer: QuestionAnswer }>): string {
  const body = answers.map((entry) => {
    const value = Array.isArray(entry.answer.value) ? entry.answer.value.join(", ") : String(entry.answer.value);
    return `${entry.question_id}: ${value}`;
  }).join("; ");
  return sanitizeReplyInput(`[omagy question answered] ${body}`);
}

function buildSendPaneArgvs(paneId: string, text: string, submit: boolean): string[][] {
  return submit
    ? [["send-keys", "-t", paneId, text], ["send-keys", "-t", paneId, "Enter"]]
    : [["send-keys", "-t", paneId, text]];
}

export function injectQuestionAnswersToPane(
  paneId: string,
  answers: QuestionAnswerEntry[],
  execTmux: ExecTmuxSync = defaultExecTmux,
  sleepImpl: SleepSync = sleepSync,
): boolean {
  if (!isPaneId(paneId) || answers.length === 0) return false;
  const text = answers.length === 1 ? formatQuestionAnswerForInjection(answers[0]!.answer) : formatQuestionAnswersForInjection(answers);
  if (!text) return false;
  const argvs = buildSendPaneArgvs(paneId, text, true);
  for (const [index, argv] of argvs.entries()) {
    execTmux(argv);
    if (index < argvs.length - 1) sleepImpl(index === 0 ? QUESTION_TEXT_SETTLE_MS : QUESTION_SUBMIT_REPEAT_DELAY_MS);
  }
  return true;
}

export function launchQuestionRenderer(
  options: LaunchQuestionRendererOptions,
  deps: { strategy?: QuestionRendererStrategy; execTmux?: ExecTmuxSync; sleepSync?: SleepSync } = {},
): QuestionRendererState {
  const strategy = deps.strategy ?? resolveQuestionRendererStrategy(options.env ?? process.env, {
    cwd: options.cwd,
    sessionId: options.sessionId,
    platform: options.platform,
    stdinIsTTY: options.stdinIsTTY,
    stdoutIsTTY: options.stdoutIsTTY,
  });
  const execTmux = deps.execTmux ?? defaultExecTmux;
  const sleepImpl = deps.sleepSync ?? sleepSync;
  const launchedAt = options.nowIso ?? new Date().toISOString();
  const env = options.env ?? process.env;

  if (strategy === "unsupported") {
    throw new Error("omagy question cannot open a visible renderer because this process is outside an attached tmux pane and has no explicit tmux return bridge.");
  }

  const returnTarget = resolveReturnTarget({ cwd: options.cwd, env, sessionId: options.sessionId });
  if (strategy === "test-noop") {
    return { renderer: "test-noop", target: "test-noop-renderer", launched_at: launchedAt };
  }
  if (strategy === "inline-tty") {
    return { renderer: "inline-tty", target: "inline-tty", launched_at: launchedAt };
  }

  const attachedCheckTarget = safeString(env.TMUX).trim() ? returnTarget || safeString(env.TMUX_PANE).trim() || undefined : undefined;
  if (safeString(env.TMUX).trim() && !isCurrentTmuxSessionAttached(execTmux, env, attachedCheckTarget)) {
    throw new Error("omagy question cannot open a visible renderer because this tmux session has no attached client.");
  }

  const availableHeight = resolveAvailablePaneHeight(execTmux, returnTarget || safeString(env.TMUX_PANE).trim() || undefined);
  const requestedHeight = computeAdaptiveQuestionPaneHeight(availableHeight, estimateQuestionContentLines(readQuestionRecordForSizing(options.recordPath)));
  const rawPane = execTmux([
    "split-window",
    "-v",
    "-l",
    String(requestedHeight),
    ...(returnTarget ? ["-t", returnTarget] : []),
    "-P",
    "-F",
    "#{pane_id}",
    "-c",
    options.cwd,
    ...buildQuestionUiTmuxArgs(options.recordPath, { sessionId: options.sessionId, returnTarget }),
  ]);
  const paneId = parsePaneIdFromTmuxOutput(rawPane);
  if (!paneId) throw new Error(`Failed to create tmux split pane for omagy question UI (${basename(options.recordPath)}).`);
  sleepImpl(QUESTION_RENDERER_PANE_SETTLE_MS);
  if (!isLaunchedQuestionPaneAlive(paneId, execTmux)) {
    throw new Error(`Question UI pane ${paneId} disappeared immediately after launch.`);
  }
  return {
    renderer: "tmux-pane",
    target: paneId,
    launched_at: launchedAt,
    ...(returnTarget ? { return_target: returnTarget, return_transport: "tmux-send-keys" as const } : {}),
  };
}
