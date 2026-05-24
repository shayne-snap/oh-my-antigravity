import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkingDirectoryForState } from "../state/paths.js";

export type MemoryOperationName =
  | "memory_read"
  | "memory_write"
  | "memory_add_note"
  | "memory_add_directive"
  | "notepad_read"
  | "notepad_write_priority"
  | "notepad_write_working"
  | "notepad_write_manual"
  | "notepad_prune"
  | "notepad_stats";

export interface MemoryEnvelope {
  ok: boolean;
  command?: string;
  exists?: boolean;
  path?: string;
  memory?: ProjectMemory;
  content?: string;
  section?: string;
  stats?: Record<string, unknown>;
  bytes?: number;
  updated_at?: string;
  code?: string;
  error?: string;
}

export interface ProjectMemory {
  techStack: string[];
  build: string[];
  conventions: string[];
  structure: string[];
  notes: Array<{ category: string; content: string; created_at: string }>;
  directives: Array<{ directive: string; priority: "normal" | "high"; context?: string; created_at: string }>;
  updated_at?: string;
  [key: string]: unknown;
}

interface MemoryArgs {
  workingDirectory?: unknown;
  memory?: unknown;
  merge?: unknown;
  category?: unknown;
  content?: unknown;
  directive?: unknown;
  priority?: unknown;
  context?: unknown;
  section?: unknown;
  daysOld?: unknown;
}

const NOTEPAD_SECTIONS = {
  priority: "## PRIORITY",
  working: "## WORKING MEMORY",
  manual: "## MANUAL",
} as const;

const EMPTY_MEMORY: ProjectMemory = {
  techStack: [],
  build: [],
  conventions: [],
  structure: [],
  notes: [],
  directives: [],
};

function errorEnvelope(code: string, error: string): MemoryEnvelope {
  return { ok: false, code, error };
}

function cwdFromArgs(args: MemoryArgs): string {
  return resolveWorkingDirectoryForState(typeof args.workingDirectory === "string" ? args.workingDirectory : undefined);
}

function memoryPath(cwd: string): string {
  return join(cwd, ".omagy", "project-memory.json");
}

function notepadPath(cwd: string): string {
  return join(cwd, ".omagy", "notepad.md");
}

function stringArg(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value.trim() || undefined;
}

function normalizeMemory(value: unknown): ProjectMemory {
  if (value == null) return { ...EMPTY_MEMORY, notes: [], directives: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("memory must be a JSON object");
  const raw = value as Record<string, unknown>;
  return {
    ...raw,
    techStack: Array.isArray(raw.techStack) ? raw.techStack.filter((item): item is string => typeof item === "string") : [],
    build: Array.isArray(raw.build) ? raw.build.filter((item): item is string => typeof item === "string") : [],
    conventions: Array.isArray(raw.conventions) ? raw.conventions.filter((item): item is string => typeof item === "string") : [],
    structure: Array.isArray(raw.structure) ? raw.structure.filter((item): item is string => typeof item === "string") : [],
    notes: Array.isArray(raw.notes) ? raw.notes.filter((item): item is ProjectMemory["notes"][number] => Boolean(item && typeof item === "object")) : [],
    directives: Array.isArray(raw.directives) ? raw.directives.filter((item): item is ProjectMemory["directives"][number] => Boolean(item && typeof item === "object")) : [],
  };
}

function mergeMemory(existing: ProjectMemory, incoming: ProjectMemory): ProjectMemory {
  return {
    ...existing,
    ...incoming,
    techStack: incoming.techStack.length ? incoming.techStack : existing.techStack,
    build: incoming.build.length ? incoming.build : existing.build,
    conventions: incoming.conventions.length ? incoming.conventions : existing.conventions,
    structure: incoming.structure.length ? incoming.structure : existing.structure,
    notes: [...existing.notes, ...incoming.notes],
    directives: [...existing.directives, ...incoming.directives],
  };
}

async function readMemoryFile(path: string): Promise<ProjectMemory | undefined> {
  if (!existsSync(path)) return undefined;
  const raw = await readFile(path, "utf8");
  try {
    return normalizeMemory(JSON.parse(raw) as unknown);
  } catch (error) {
    throw new Error(`invalid project-memory.json: ${(error as Error).message}`);
  }
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tempPath, content, "utf8");
  await rename(tempPath, path);
}

function byteLength(content: string): number {
  return new TextEncoder().encode(content).length;
}

async function writeMemoryFile(path: string, memory: ProjectMemory): Promise<MemoryEnvelope> {
  const updated = { ...memory, updated_at: new Date().toISOString() };
  await atomicWrite(path, `${JSON.stringify(updated, null, 2)}\n`);
  const info = await stat(path);
  return { ok: true, command: "omagy memory write", exists: true, path, memory: updated, bytes: byteLength(JSON.stringify(updated, null, 2)) + 1, updated_at: new Date(info.mtimeMs).toISOString() };
}

async function memoryRead(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = memoryPath(cwdFromArgs(args));
  try {
    const memory = await readMemoryFile(path);
    return { ok: true, command: "omagy memory read", exists: memory != null, path, memory: memory ?? normalizeMemory(undefined) };
  } catch (error) {
    return errorEnvelope("invalid_memory_json", (error as Error).message);
  }
}

async function memoryWrite(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = memoryPath(cwdFromArgs(args));
  const incoming = normalizeMemory(args.memory);
  let next = incoming;
  if (args.merge === true) {
    const existing = await readMemoryFile(path);
    next = mergeMemory(existing ?? normalizeMemory(undefined), incoming);
  }
  return writeMemoryFile(path, next);
}

async function memoryAddNote(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = memoryPath(cwdFromArgs(args));
  const existing = await readMemoryFile(path) ?? normalizeMemory(undefined);
  existing.notes.push({
    category: optionalString(args.category, "category") ?? "general",
    content: stringArg(args.content, "content"),
    created_at: new Date().toISOString(),
  });
  return writeMemoryFile(path, existing);
}

async function memoryAddDirective(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = memoryPath(cwdFromArgs(args));
  const priority = args.priority == null ? "normal" : stringArg(args.priority, "priority");
  if (priority !== "normal" && priority !== "high") throw new Error("priority must be normal or high");
  const existing = await readMemoryFile(path) ?? normalizeMemory(undefined);
  existing.directives.push({
    directive: stringArg(args.directive, "directive"),
    priority,
    context: optionalString(args.context, "context"),
    created_at: new Date().toISOString(),
  });
  return writeMemoryFile(path, existing);
}

function defaultNotepad(): string {
  return [
    "# Omagy Notepad",
    "",
    NOTEPAD_SECTIONS.priority,
    "",
    NOTEPAD_SECTIONS.working,
    "",
    NOTEPAD_SECTIONS.manual,
    "",
  ].join("\n");
}

function sectionBounds(content: string, header: string): { start: number; bodyStart: number; end: number } {
  const start = content.indexOf(`${header}\n`);
  if (start < 0) throw new Error(`missing notepad section: ${header}`);
  const bodyStart = start + header.length + 1;
  const next = content.slice(bodyStart).search(/\n## [^\n]+\n/);
  const end = next < 0 ? content.length : bodyStart + next + 1;
  return { start, bodyStart, end };
}

async function readNotepad(path: string): Promise<string> {
  if (!existsSync(path)) return defaultNotepad();
  return readFile(path, "utf8");
}

function replaceSection(content: string, key: keyof typeof NOTEPAD_SECTIONS, body: string): string {
  const header = NOTEPAD_SECTIONS[key];
  const bounds = sectionBounds(content, header);
  const normalized = body.trimEnd();
  return `${content.slice(0, bounds.bodyStart)}${normalized ? `\n${normalized}\n` : "\n"}${content.slice(bounds.end)}`;
}

function sectionContent(content: string, key: keyof typeof NOTEPAD_SECTIONS): string {
  const bounds = sectionBounds(content, NOTEPAD_SECTIONS[key]);
  return content.slice(bounds.bodyStart, bounds.end).trim();
}

async function notepadRead(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = notepadPath(cwdFromArgs(args));
  const content = await readNotepad(path);
  const section = optionalString(args.section, "section") ?? "all";
  if (section === "all") return { ok: true, command: "omagy memory notepad-read", exists: existsSync(path), path, section, content };
  if (section !== "priority" && section !== "working" && section !== "manual") throw new Error("section must be all, priority, working, or manual");
  return { ok: true, command: "omagy memory notepad-read", exists: existsSync(path), path, section, content: sectionContent(content, section) };
}

async function writeNotepadSection(args: MemoryArgs, key: keyof typeof NOTEPAD_SECTIONS, mode: "replace" | "append"): Promise<MemoryEnvelope> {
  const path = notepadPath(cwdFromArgs(args));
  const current = await readNotepad(path);
  const body = stringArg(args.content, "content").slice(0, 500);
  const entry = key === "working" ? `[${new Date().toISOString()}] ${body}` : body;
  const nextBody = mode === "replace"
    ? body
    : `${sectionContent(current, key)}\n${entry}`.trim();
  const next = replaceSection(current, key, nextBody);
  await atomicWrite(path, next.endsWith("\n") ? next : `${next}\n`);
  const info = await stat(path);
  return { ok: true, command: `omagy memory notepad-write-${key}`, exists: true, path, section: key, bytes: byteLength(next.endsWith("\n") ? next : `${next}\n`), updated_at: new Date(info.mtimeMs).toISOString() };
}

async function notepadStats(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = notepadPath(cwdFromArgs(args));
  const content = await readNotepad(path);
  const workingTimestamps = extractWorkingTimestamps(sectionContent(content, "working"));
  return {
    ok: true,
    command: "omagy memory notepad-stats",
    exists: existsSync(path),
    path,
    stats: {
      bytes: byteLength(content),
      lines: content.split(/\r?\n/).length,
      priority_bytes: byteLength(sectionContent(content, "priority")),
      working_entries: extractWorkingTimestamps(sectionContent(content, "working")).length,
      manual_entries: sectionContent(content, "manual").split(/\r?\n/).filter((line) => line.trim()).length,
      oldest_working_entry: workingTimestamps.sort()[0] ?? null,
    },
  };
}

function parseDaysOld(value: unknown): number {
  if (value == null) return 7;
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error("daysOld must be a non-negative integer");
  return parsed;
}

function extractTimestamp(line: string): string | null {
  return line.match(/^-\s+(\d{4}-\d{2}-\d{2}T[^\s]+)/)?.[1]
    ?? line.match(/^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]/)?.[1]
    ?? null;
}

function extractWorkingTimestamps(working: string): string[] {
  return working
    .split(/\r?\n/)
    .map(extractTimestamp)
    .filter((timestamp): timestamp is string => Boolean(timestamp));
}

async function notepadPrune(args: MemoryArgs): Promise<MemoryEnvelope> {
  const path = notepadPath(cwdFromArgs(args));
  const content = await readNotepad(path);
  const daysOld = parseDaysOld(args.daysOld);
  const cutoff = Date.now() - daysOld * 24 * 60 * 60 * 1000;
  const working = sectionContent(content, "working");
  let pruned = 0;
  const kept = working.split(/\r?\n/).filter((line) => {
    const timestamp = extractTimestamp(line.trim());
    if (!timestamp) return true;
    const entryTime = Date.parse(timestamp);
    if (!Number.isFinite(entryTime) || entryTime >= cutoff) return true;
    pruned += 1;
    return false;
  }).join("\n").trim();
  const next = replaceSection(content, "working", kept);
  await atomicWrite(path, next.endsWith("\n") ? next : `${next}\n`);
  const info = await stat(path);
  return {
    ok: true,
    command: "omagy memory notepad-prune",
    exists: true,
    path,
    section: "working",
    stats: { pruned, remaining: extractWorkingTimestamps(kept).length, daysOld },
    bytes: byteLength(next.endsWith("\n") ? next : `${next}\n`),
    updated_at: new Date(info.mtimeMs).toISOString(),
  };
}

export async function executeMemoryOperation(name: MemoryOperationName, args: MemoryArgs = {}): Promise<MemoryEnvelope> {
  try {
    if (name === "memory_read") return await memoryRead(args);
    if (name === "memory_write") return await memoryWrite(args);
    if (name === "memory_add_note") return await memoryAddNote(args);
    if (name === "memory_add_directive") return await memoryAddDirective(args);
    if (name === "notepad_read") return await notepadRead(args);
    if (name === "notepad_write_priority") return await writeNotepadSection(args, "priority", "replace");
    if (name === "notepad_write_working") return await writeNotepadSection(args, "working", "append");
    if (name === "notepad_write_manual") return await writeNotepadSection(args, "manual", "append");
    if (name === "notepad_prune") return await notepadPrune(args);
    if (name === "notepad_stats") return await notepadStats(args);
    return errorEnvelope("unknown_operation", `Unknown memory operation: ${name}`);
  } catch (error) {
    return errorEnvelope("memory_error", (error as Error).message);
  }
}
