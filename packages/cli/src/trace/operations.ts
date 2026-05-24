import { existsSync } from "node:fs";
import { readFile, readdir, mkdir, writeFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getReadScopedStateDirs, resolveWorkingDirectoryForState } from "../state/paths.js";

export interface TraceEntry {
  timestamp: string;
  type: string;
  thread_id?: string;
  turn_id?: string;
  input_preview?: string;
  output_preview?: string;
  hook_event_name?: string;
  tool_name?: string;
}

export interface ModeEvent {
  timestamp: string;
  event: "mode_start" | "mode_end";
  mode: string;
  details?: Record<string, unknown>;
}

export interface TraceMetrics {
  total_turns: number;
  session_turns: number;
  last_activity: string;
  session_input_tokens?: number;
  session_output_tokens?: number;
  session_total_tokens?: number;
}

export interface TraceTimelineResult {
  command: "omagy trace timeline";
  entryCount: number;
  totalAvailable: number;
  filter: "all" | "turns" | "modes";
  timeline: Array<Record<string, unknown>>;
}

export interface TraceSummaryResult {
  command: "omagy trace summary";
  turns: {
    total: number;
    byType: Record<string, number>;
    firstAt: string | null;
    lastAt: string | null;
    durationMs: number;
    durationFormatted: string;
  };
  modes: Record<string, { starts: number; ends: number }>;
  metrics: TraceMetrics | { note: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function compareTraceTimestamp(a: { timestamp?: string }, b: { timestamp?: string }): number {
  return (a.timestamp || "").localeCompare(b.timestamp || "");
}

function keepLastEntries(entries: TraceEntry[], entry: TraceEntry, limit: number): void {
  if (limit <= 0) return;
  if (entries.length < limit) {
    entries.push(entry);
    entries.sort(compareTraceTimestamp);
    return;
  }
  if (compareTraceTimestamp(entry, entries[0]!) <= 0) return;
  entries[0] = entry;
  let i = 0;
  while (i + 1 < entries.length && compareTraceTimestamp(entries[i]!, entries[i + 1]!) > 0) {
    [entries[i], entries[i + 1]] = [entries[i + 1]!, entries[i]!];
    i++;
  }
}

async function* iterateLogEntries(logsDir: string): AsyncGenerator<TraceEntry> {
  if (!existsSync(logsDir)) return;
  const files = ((await readdir(logsDir, { withFileTypes: false })) as unknown as string[])
    .filter((file) => file.startsWith("turns-") && file.endsWith(".jsonl"))
    .sort();

  for (const file of files) {
    const raw = await readFile(join(logsDir, file), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isRecord(parsed)) {
          yield {
            timestamp: safeString(parsed.timestamp),
            type: safeString(parsed.type) || "unknown",
            ...(safeString(parsed.thread_id) ? { thread_id: safeString(parsed.thread_id) } : {}),
            ...(safeString(parsed.turn_id) ? { turn_id: safeString(parsed.turn_id) } : {}),
            ...(safeString(parsed.input_preview) ? { input_preview: safeString(parsed.input_preview) } : {}),
            ...(safeString(parsed.output_preview) ? { output_preview: safeString(parsed.output_preview) } : {}),
            ...(safeString(parsed.hook_event_name) ? { hook_event_name: safeString(parsed.hook_event_name) } : {}),
            ...(safeString(parsed.tool_name) ? { tool_name: safeString(parsed.tool_name) } : {}),
          };
        }
      } catch (error) {
        process.stderr.write(`[trace] operation failed: ${(error as Error).message}\n`);
      }
    }
  }
}

export async function readLogFiles(logsDir: string, last?: number): Promise<TraceEntry[]> {
  if (last && last > 0) {
    const entries: TraceEntry[] = [];
    for await (const entry of iterateLogEntries(logsDir)) keepLastEntries(entries, entry, last);
    return entries;
  }
  const entries: TraceEntry[] = [];
  for await (const entry of iterateLogEntries(logsDir)) entries.push(entry);
  return entries.sort(compareTraceTimestamp);
}

export async function summarizeLogFiles(logsDir: string): Promise<{
  totalTurns: number;
  turnsByType: Record<string, number>;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
}> {
  const turnsByType: Record<string, number> = {};
  let totalTurns = 0;
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;

  for await (const turn of iterateLogEntries(logsDir)) {
    totalTurns++;
    const type = turn.type || "unknown";
    turnsByType[type] = (turnsByType[type] || 0) + 1;
    const timestamp = turn.timestamp || "";
    if (!timestamp) continue;
    if (!firstTimestamp || timestamp.localeCompare(firstTimestamp) < 0) firstTimestamp = timestamp;
    if (!lastTimestamp || timestamp.localeCompare(lastTimestamp) > 0) lastTimestamp = timestamp;
  }

  return { totalTurns, turnsByType, firstTimestamp, lastTimestamp };
}

export async function readModeEvents(workingDirectory?: string): Promise<ModeEvent[]> {
  const cwd = resolveWorkingDirectoryForState(workingDirectory);
  const dirs = await getReadScopedStateDirs(cwd);
  const events: ModeEvent[] = [];

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const scope = dir.includes(`${join(".omagy", "state", "sessions")}`) ? "session" : "root";
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith("-state.json")) continue;
      const mode = entry.name.slice(0, -"-state.json".length);
      const path = join(dir, entry.name);
      try {
        const data = JSON.parse(await readFile(path, "utf8")) as unknown;
        if (!isRecord(data)) continue;
        const startedAt = safeString(data.started_at);
        if (startedAt) {
          events.push({
            timestamp: startedAt,
            event: "mode_start",
            mode,
            details: { phase: data.current_phase, active: data.active, scope, path },
          });
        }
        const completedAt = safeString(data.completed_at);
        if (completedAt) {
          events.push({
            timestamp: completedAt,
            event: "mode_end",
            mode,
            details: { phase: data.current_phase, scope, path },
          });
        }
      } catch (error) {
        process.stderr.write(`[trace] operation failed: ${(error as Error).message}\n`);
      }
    }
  }

  return events.sort(compareTraceTimestamp);
}

async function readMetrics(omagyDir: string): Promise<TraceMetrics | null> {
  const metricsPath = join(omagyDir, "metrics.json");
  if (!existsSync(metricsPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(metricsPath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed as unknown as TraceMetrics : null;
  } catch (error) {
    process.stderr.write(`[trace] operation failed: ${(error as Error).message}\n`);
    return null;
  }
}

function durationFormatted(durationMs: number): string {
  return durationMs > 0
    ? `${Math.floor(durationMs / 60000)}m ${Math.floor((durationMs % 60000) / 1000)}s`
    : "N/A";
}

export async function traceTimeline(args: { workingDirectory?: string; filter?: string; last?: number }): Promise<TraceTimelineResult> {
  const cwd = resolveWorkingDirectoryForState(args.workingDirectory);
  const filter = args.filter === "turns" || args.filter === "modes" ? args.filter : "all";
  const logsDir = join(cwd, ".omagy", "logs");
  const [turns, modeEvents] = await Promise.all([
    filter !== "modes" ? readLogFiles(logsDir, args.last) : Promise.resolve([]),
    filter !== "turns" ? readModeEvents(cwd) : Promise.resolve([]),
  ]);
  const timeline: Array<Record<string, unknown>> = [
    ...turns.map((turn) => ({
      timestamp: turn.timestamp,
      type: "turn",
      turn_type: turn.type,
      thread_id: turn.thread_id,
      turn_id: turn.turn_id,
      input_preview: turn.input_preview,
      output_preview: turn.output_preview,
      hook_event_name: turn.hook_event_name,
      tool_name: turn.tool_name,
    })),
    ...modeEvents.map((event) => ({
      timestamp: event.timestamp,
      type: event.event,
      mode: event.mode,
      ...event.details,
    })),
  ];
  timeline.sort(compareTraceTimestamp);
  const result = args.last ? timeline.slice(-args.last) : timeline;
  return {
    command: "omagy trace timeline",
    entryCount: result.length,
    totalAvailable: timeline.length,
    filter,
    timeline: result,
  };
}

export async function traceSummary(args: { workingDirectory?: string }): Promise<TraceSummaryResult> {
  const cwd = resolveWorkingDirectoryForState(args.workingDirectory);
  const omagyDir = join(cwd, ".omagy");
  const logsDir = join(omagyDir, "logs");
  const [logSummary, modeEvents, metrics] = await Promise.all([
    summarizeLogFiles(logsDir),
    readModeEvents(cwd),
    readMetrics(omagyDir),
  ]);
  const modes: Record<string, { starts: number; ends: number }> = {};
  for (const event of modeEvents) {
    modes[event.mode] ??= { starts: 0, ends: 0 };
    if (event.event === "mode_start") modes[event.mode]!.starts++;
    if (event.event === "mode_end") modes[event.mode]!.ends++;
  }
  const firstTurn = logSummary.firstTimestamp;
  const lastTurn = logSummary.lastTimestamp;
  const durationMs = firstTurn && lastTurn ? new Date(lastTurn).getTime() - new Date(firstTurn).getTime() : 0;
  return {
    command: "omagy trace summary",
    turns: {
      total: logSummary.totalTurns,
      byType: logSummary.turnsByType,
      firstAt: firstTurn,
      lastAt: lastTurn,
      durationMs,
      durationFormatted: durationFormatted(durationMs),
    },
    modes,
    metrics: metrics || { note: "No metrics file found" },
  };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function recordTraceMetrics(cwd: string, entry: TraceEntry): Promise<void> {
  const omagyDir = join(resolveWorkingDirectoryForState(cwd), ".omagy");
  const metricsPath = join(omagyDir, "metrics.json");
  const previous = await readMetrics(omagyDir);
  const total = Math.max(0, previous?.total_turns ?? 0) + 1;
  await writeJsonAtomic(metricsPath, {
    total_turns: total,
    session_turns: Math.max(0, previous?.session_turns ?? 0) + 1,
    last_activity: entry.timestamp,
    session_input_tokens: previous?.session_input_tokens ?? 0,
    session_output_tokens: previous?.session_output_tokens ?? 0,
    session_total_tokens: previous?.session_total_tokens ?? 0,
  });
}
