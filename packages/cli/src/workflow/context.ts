import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { planningArtifactTimestamp, slugifyPlanName } from "../plan/artifact-names.js";
import { getStatePath, resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import { reconcileWorkflowTransition, syncSkillActive } from "./transition.js";
import { normalizeRalphStartState, syncRunStateFromModeState, type RunState } from "./run-state.js";

export interface RalphContextInput {
  task?: unknown;
  desired_outcome?: unknown;
  known_facts?: unknown;
  constraints?: unknown;
  unknowns?: unknown;
  touchpoints?: unknown;
  reuse?: unknown;
}

export interface RalphContextResult {
  mode: "ralph";
  path: string;
  reused: boolean;
  state_path: string;
  state: Record<string, unknown>;
  run_state: RunState;
}

const CONTEXT_DIR = ".omagy/context";
const CONTEXT_TIMESTAMP_PATTERN = /\d{8}T\d{6}Z/;

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map((item) => safeString(item)).filter(Boolean);
  const single = safeString(value);
  return single ? [single] : [];
}

function markdownList(items: string[]): string[] {
  return items.length ? items.map((item) => `- ${item}`) : ["- Not recorded yet."];
}

function renderRalphContextSnapshot(input: Required<Pick<RalphContextInput, "task">> & {
  desired_outcome: string;
  known_facts: string[];
  constraints: string[];
  unknowns: string[];
  touchpoints: string[];
  generated_at: string;
}): string {
  return [
    "# Ralph Context Snapshot",
    "",
    `Generated at: ${input.generated_at}`,
    "",
    "## Task Statement",
    "",
    safeString(input.task),
    "",
    "## Desired Outcome",
    "",
    input.desired_outcome,
    "",
    "## Known Facts / Evidence",
    "",
    ...markdownList(input.known_facts),
    "",
    "## Constraints",
    "",
    ...markdownList(input.constraints),
    "",
    "## Unknowns / Open Questions",
    "",
    ...markdownList(input.unknowns),
    "",
    "## Likely Codebase Touchpoints",
    "",
    ...markdownList(input.touchpoints),
    "",
  ].join("\n");
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
}

async function writeJsonAtomic(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function latestExistingContextPath(cwd: string, slug: string): Promise<string | null> {
  const absoluteDir = join(cwd, CONTEXT_DIR);
  if (!existsSync(absoluteDir)) return null;
  const entries = await readdir(absoluteDir, { withFileTypes: true });
  const matches: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(`${slug}-`) || !entry.name.endsWith(".md")) continue;
    if (!CONTEXT_TIMESTAMP_PATTERN.test(entry.name)) continue;
    const absolutePath = join(absoluteDir, entry.name);
    const info = await stat(absolutePath);
    matches.push({ path: `${CONTEXT_DIR}/${entry.name}`, mtimeMs: info.mtimeMs });
  }
  matches.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  return matches.at(-1)?.path ?? null;
}

export function validateRalphContextSnapshotPath(state: Record<string, unknown>, cwd = process.cwd()): string | null {
  if (state.active !== true) return null;
  const value = safeString(state.context_snapshot_path);
  if (!value) return "ralph.context_snapshot_path is required before active Ralph execution";
  if (!value.startsWith(`${CONTEXT_DIR}/`) || !value.endsWith(".md") || value.includes("..") || value.includes("\\")) {
    return "ralph.context_snapshot_path must be a repo-relative .omagy/context/*.md path";
  }
  const absolute = join(resolveWorkingDirectoryForState(cwd), value);
  if (!existsSync(absolute)) return `ralph.context_snapshot_path does not exist: ${value}`;
  return null;
}

export async function createRalphContextSnapshot(input: RalphContextInput, cwd = process.cwd()): Promise<RalphContextResult> {
  const workingDirectory = resolveWorkingDirectoryForState(cwd);
  const task = safeString(input.task);
  if (!task) throw new Error("task must be a non-empty string");
  const slug = slugifyPlanName(task);
  const shouldReuse = input.reuse !== false;
  let relativePath = shouldReuse ? await latestExistingContextPath(workingDirectory, slug) : null;
  let reused = Boolean(relativePath);
  const now = new Date();
  const nowIso = now.toISOString();

  if (!relativePath) {
    relativePath = `${CONTEXT_DIR}/${slug}-${planningArtifactTimestamp(now)}.md`;
    const content = renderRalphContextSnapshot({
      task,
      desired_outcome: safeString(input.desired_outcome) || task,
      known_facts: stringList(input.known_facts),
      constraints: stringList(input.constraints),
      unknowns: stringList(input.unknowns),
      touchpoints: stringList(input.touchpoints),
      generated_at: nowIso,
    });
    await atomicWrite(join(workingDirectory, relativePath), content);
    reused = false;
  }

  const scope = await resolveStateScope(workingDirectory);
  const statePath = getStatePath("ralph", workingDirectory, scope.sessionId);
  const existing = await readJson(statePath);
  const normalized = normalizeRalphStartState({
    ...(existing ?? {}),
    mode: "ralph",
    active: true,
    current_phase: "starting",
    context_snapshot_path: relativePath,
    updated_at: nowIso,
  }, nowIso);
  const validationError = validateRalphContextSnapshotPath(normalized, workingDirectory);
  if (validationError) throw new Error(validationError);
  const transition = await reconcileWorkflowTransition(workingDirectory, "ralph", scope.sessionId);
  await writeJsonAtomic(statePath, normalized);
  await syncSkillActive(workingDirectory, "ralph", true, scope.sessionId);
  const runState = await syncRunStateFromModeState("ralph", normalized, workingDirectory, scope.sessionId, statePath);
  if (!runState) throw new Error("failed to sync run state");
  if (transition.transitionMessage) normalized.transition = transition.transitionMessage;
  return {
    mode: "ralph",
    path: relative(workingDirectory, join(workingDirectory, relativePath)).replace(/\\/g, "/"),
    reused,
    state_path: statePath,
    state: normalized,
    run_state: runState,
  };
}
