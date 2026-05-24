import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { getStateDir, getStateFilePath, resolveStateScope } from "../state/paths.js";

export type RalphProgressStatus = "pass" | "fail" | "blocked" | "info";

export interface RalphProgressEntry {
  kind: string;
  status: RalphProgressStatus;
  summary: string;
  recorded_at?: string;
  iteration?: number;
  phase?: string;
  command?: string;
  evidence?: unknown[];
  next_actions?: string[];
  details?: Record<string, unknown>;
}

export interface RalphVisualFeedback {
  score: number;
  verdict: string;
  category_match: boolean;
  differences: string[];
  suggestions: string[];
  reasoning?: string;
  threshold?: number;
}

export interface RalphProgressLedger {
  schema_version: number;
  created_at: string;
  updated_at: string;
  entries: RalphProgressEntry[];
  visual_feedback: Array<Record<string, unknown>>;
}

export interface RalphLedgerSummary {
  path: string;
  entry_count: number;
  visual_feedback_count: number;
  latest_entry?: RalphProgressEntry;
}

const LEDGER_FILE = "ralph-progress.json";
const DEFAULT_VISUAL_THRESHOLD = 90;
const VISUAL_NEXT_ACTIONS_LIMIT = 8;
const ENTRY_LIMIT = 300;
const VISUAL_FEEDBACK_LIMIT = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => safeString(item)).filter(Boolean);
}

function nowIso(): string {
  return new Date().toISOString();
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export function resolveRalphProgressPath(cwd: string, sessionId?: string): string {
  return getStateFilePath(LEDGER_FILE, cwd, sessionId);
}

function emptyLedger(timestamp = nowIso()): RalphProgressLedger {
  return {
    schema_version: 2,
    created_at: timestamp,
    updated_at: timestamp,
    entries: [],
    visual_feedback: [],
  };
}

function normalizeLedger(value: unknown): RalphProgressLedger {
  const timestamp = nowIso();
  if (!isRecord(value)) return emptyLedger(timestamp);
  return {
    schema_version: typeof value.schema_version === "number" ? value.schema_version : 2,
    created_at: safeString(value.created_at) || timestamp,
    updated_at: safeString(value.updated_at) || timestamp,
    entries: Array.isArray(value.entries)
      ? value.entries.filter(isRecord).map((entry) => normalizeProgressEntry(entry, { allowInfoDefault: true }))
      : [],
    visual_feedback: Array.isArray(value.visual_feedback) ? value.visual_feedback.filter(isRecord) : [],
  };
}

export async function ensureRalphProgressLedger(cwd: string, sessionId?: string): Promise<{ path: string; ledger: RalphProgressLedger }> {
  const path = resolveRalphProgressPath(cwd, sessionId);
  if (!existsSync(path)) {
    const ledger = emptyLedger();
    await writeJsonAtomic(path, ledger);
    return { path, ledger };
  }
  const ledger = await readRalphProgressLedger(cwd, sessionId);
  return { path, ledger };
}

export async function readRalphProgressLedger(cwd: string, sessionId?: string): Promise<RalphProgressLedger> {
  const path = resolveRalphProgressPath(cwd, sessionId);
  if (!existsSync(path)) {
    const { ledger } = await ensureRalphProgressLedger(cwd, sessionId);
    return ledger;
  }
  try {
    return normalizeLedger(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return emptyLedger();
  }
}

function normalizeProgressEntry(input: Record<string, unknown>, options: { allowInfoDefault?: boolean } = {}): RalphProgressEntry {
  const kind = safeString(input.kind);
  const summary = safeString(input.summary);
  if (!kind) throw new Error("progress entry kind must be a non-empty string");
  if (!summary) throw new Error("progress entry summary must be a non-empty string");

  const rawStatus = safeString(input.status) || (options.allowInfoDefault ? "info" : "");
  if (!["pass", "fail", "blocked", "info"].includes(rawStatus)) {
    throw new Error("progress entry status must be one of: pass, fail, blocked, info");
  }

  const entry: RalphProgressEntry = {
    kind,
    status: rawStatus as RalphProgressStatus,
    summary,
    recorded_at: safeString(input.recorded_at) || nowIso(),
  };
  if (typeof input.iteration === "number" && Number.isInteger(input.iteration) && input.iteration >= 0) entry.iteration = input.iteration;
  if (safeString(input.phase)) entry.phase = safeString(input.phase);
  if (safeString(input.command)) entry.command = safeString(input.command);
  if (Array.isArray(input.evidence)) entry.evidence = input.evidence;
  const nextActions = stringArray(input.next_actions);
  if (nextActions.length) entry.next_actions = nextActions;
  if (isRecord(input.details)) entry.details = input.details;
  return entry;
}

export async function recordRalphProgressEntry(cwd: string, input: Record<string, unknown>, sessionId?: string): Promise<{ path: string; entry: RalphProgressEntry; summary: RalphLedgerSummary }> {
  const path = resolveRalphProgressPath(cwd, sessionId);
  const ledger = await readRalphProgressLedger(cwd, sessionId);
  const entry = normalizeProgressEntry(input);
  ledger.entries = [...ledger.entries, entry].slice(-ENTRY_LIMIT);
  ledger.updated_at = entry.recorded_at ?? nowIso();
  await writeJsonAtomic(path, ledger);
  return { path, entry, summary: summarizeRalphProgressLedger(path, ledger) };
}

function normalizeVisualFeedback(input: Record<string, unknown>): Record<string, unknown> {
  const score = Number(input.score);
  if (!Number.isFinite(score)) throw new Error("visual feedback score must be a finite number");
  const verdict = safeString(input.verdict);
  if (!verdict) throw new Error("visual feedback verdict must be a non-empty string");
  if (typeof input.category_match !== "boolean") throw new Error("visual feedback category_match must be a boolean");
  const differences = stringArray(input.differences);
  const suggestions = stringArray(input.suggestions);
  const threshold = Number.isFinite(Number(input.threshold)) ? Number(input.threshold) : DEFAULT_VISUAL_THRESHOLD;
  const nextActions = [
    ...suggestions,
    ...differences.map((difference) => `Resolve difference: ${difference}`),
  ].map((line) => line.trim()).filter(Boolean).slice(0, VISUAL_NEXT_ACTIONS_LIMIT);
  return {
    recorded_at: nowIso(),
    score,
    verdict,
    category_match: input.category_match,
    threshold,
    passes_threshold: score >= threshold,
    differences,
    suggestions,
    reasoning: safeString(input.reasoning),
    next_actions: nextActions,
    qualitative_feedback: {
      summary: safeString(input.reasoning) || verdict,
      next_actions: nextActions,
    },
  };
}

export async function recordRalphVisualFeedback(cwd: string, input: Record<string, unknown>, sessionId?: string): Promise<{ path: string; feedback: Record<string, unknown>; summary: RalphLedgerSummary }> {
  const path = resolveRalphProgressPath(cwd, sessionId);
  const ledger = await readRalphProgressLedger(cwd, sessionId);
  const feedback = normalizeVisualFeedback(input);
  ledger.visual_feedback = [...ledger.visual_feedback, feedback].slice(-VISUAL_FEEDBACK_LIMIT);
  ledger.updated_at = safeString(feedback.recorded_at) || nowIso();
  await writeJsonAtomic(path, ledger);
  return { path, feedback, summary: summarizeRalphProgressLedger(path, ledger) };
}

export function summarizeRalphProgressLedger(path: string, ledger: RalphProgressLedger): RalphLedgerSummary {
  const latest = ledger.entries.at(-1);
  return {
    path,
    entry_count: ledger.entries.length,
    visual_feedback_count: ledger.visual_feedback.length,
    ...(latest ? { latest_entry: latest } : {}),
  };
}

export async function readRalphProgressSummary(cwd: string, sessionId?: string): Promise<RalphLedgerSummary> {
  const path = resolveRalphProgressPath(cwd, sessionId);
  const ledger = await readRalphProgressLedger(cwd, sessionId);
  return summarizeRalphProgressLedger(path, ledger);
}

export async function resolveActiveRalphProgressPath(cwd: string): Promise<string> {
  const scope = await resolveStateScope(cwd);
  return join(getStateDir(cwd, scope.sessionId), LEDGER_FILE);
}
