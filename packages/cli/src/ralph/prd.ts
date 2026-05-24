import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  comparePlanningArtifactPaths,
  planningArtifactTimestamp,
  slugifyPlanName,
} from "../plan/artifact-names.js";

type JsonObject = Record<string, unknown>;

export const REQUIRED_RALPH_PRD_JSON_PATH = ".omagy/prd.json";

const COMPLETED_RALPH_STORY_STATUSES = new Set(["passed", "complete", "completed"]);
const APPROVED_RALPH_ARCHITECT_VERDICTS = new Set(["approve", "approved"]);
const PRD_SOURCE_HASH_PATTERN = /Source SHA256:\s*`(?<hash>[a-f0-9]{64})`/i;

export interface RalphPrdGate {
  mode: "prd";
  required_prd_json_path: string;
  canonical_prd_path: string;
  source_sha256: string;
  story_count: number;
  completed_story_count: number;
  startup_gate: "passed";
}

function isRecord(value: unknown): value is JsonObject {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (value == null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const entries = Object.entries(value as JsonObject)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`);
  return `{${entries.join(",")}}`;
}

function stableJsonPretty(value: unknown): string {
  return JSON.stringify(JSON.parse(stableJson(value)), null, 2);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function prdTitle(parsed: JsonObject): string {
  const candidates = [parsed.project, parsed.title, parsed.branchName, parsed.description, parsed.task];
  for (const candidate of candidates) {
    const value = stringValue(candidate);
    if (value) return value;
  }
  return "Ralph PRD";
}

function storyMarkedPassedOrCompleted(story: JsonObject): boolean {
  if (story.passes === true) return true;
  const status = stringValue(story.status).toLowerCase();
  return COMPLETED_RALPH_STORY_STATUSES.has(status);
}

function hasApprovedArchitectValidation(story: JsonObject): boolean {
  const candidates = [story.architect_validation, story.architectValidation, story.architect_review, story.architectReview];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (candidate.approved === true) return true;
    if (APPROVED_RALPH_ARCHITECT_VERDICTS.has(stringValue(candidate.verdict).toLowerCase())) return true;
    if (APPROVED_RALPH_ARCHITECT_VERDICTS.has(stringValue(candidate.status).toLowerCase())) return true;
  }
  return false;
}

function describeStory(story: JsonObject, index: number): string {
  const id = stringValue(story.id);
  const title = stringValue(story.title);
  if (id && title) return `${id} (${title})`;
  if (id) return id;
  if (title) return title;
  return `story #${index + 1}`;
}

export function isRalphPrdMode(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--prd" || arg.startsWith("--prd="));
}

export function normalizeRalphPrdArgs(args: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--prd") {
      const next = args[index + 1];
      if (next && next !== "--" && !next.startsWith("-")) {
        normalized.push(next);
        index += 1;
      }
      continue;
    }
    if (token.startsWith("--prd=")) {
      const value = token.slice("--prd=".length).trim();
      if (value) normalized.push(value);
      continue;
    }
    normalized.push(token);
  }
  return normalized;
}

function validateRalphPrdJson(parsed: unknown): { parsed: JsonObject; storyCount: number; completedStoryCount: number } {
  if (!isRecord(parsed)) {
    throw new Error(`[ralph] Invalid PRD.json at ${REQUIRED_RALPH_PRD_JSON_PATH}: expected a JSON object.`);
  }
  if (parsed.userStories == null) return { parsed, storyCount: 0, completedStoryCount: 0 };
  if (!Array.isArray(parsed.userStories)) {
    throw new Error(`[ralph] Invalid PRD.json at ${REQUIRED_RALPH_PRD_JSON_PATH}: userStories must be an array when present.`);
  }
  let completedStoryCount = 0;
  for (const [index, story] of parsed.userStories.entries()) {
    if (!isRecord(story) || !storyMarkedPassedOrCompleted(story)) continue;
    completedStoryCount += 1;
    if (hasApprovedArchitectValidation(story)) continue;
    throw new Error(`[ralph] PRD.json ${describeStory(story, index)} is marked passed/completed without architect approval. Record architect_validation.verdict="approved" (or architect_review.verdict="approve") before running Ralph.`);
  }
  return { parsed, storyCount: parsed.userStories.length, completedStoryCount };
}

async function listCanonicalPrdFiles(cwd: string): Promise<string[]> {
  const plansDir = join(cwd, ".omagy", "plans");
  if (!existsSync(plansDir)) return [];
  const files = (await readdir(plansDir, { withFileTypes: false }).catch((): string[] => [])) as string[];
  return files
    .filter((file) => /^prd-.+\.md$/i.test(file))
    .sort(comparePlanningArtifactPaths)
    .map((file) => join(plansDir, file));
}

async function findCanonicalPrdBySourceHash(cwd: string, sourceHash: string): Promise<string | null> {
  const candidates = await listCanonicalPrdFiles(cwd);
  for (const candidate of candidates) {
    const raw = await readFile(candidate, "utf8").catch(() => "");
    const hash = raw.match(PRD_SOURCE_HASH_PATTERN)?.groups?.hash;
    if (hash === sourceHash) return candidate;
  }
  return null;
}

function canonicalPrdMarkdown(parsed: JsonObject, raw: string, sourceHash: string): string {
  const title = prdTitle(parsed);
  return [
    `# ${title}`,
    "",
    "> Canonical Ralph PRD generated from `.omagy/prd.json`.",
    "",
    "## Source",
    `- Source: \`${REQUIRED_RALPH_PRD_JSON_PATH}\``,
    `- Source SHA256: \`${sourceHash}\``,
    "- Strategy: Omagy PRD mode startup artifact",
    "",
    "## PRD Snapshot",
    "```json",
    stableJsonPretty(JSON.parse(raw) as unknown),
    "```",
    "",
  ].join("\n");
}

async function ensureCanonicalPrd(cwd: string, parsed: JsonObject, raw: string, sourceHash: string): Promise<string> {
  const existing = await findCanonicalPrdBySourceHash(cwd, sourceHash);
  if (existing) return existing;

  const plansDir = join(cwd, ".omagy", "plans");
  await mkdir(plansDir, { recursive: true });
  const slug = slugifyPlanName(prdTitle(parsed));
  const timestamp = planningArtifactTimestamp();
  let target = join(plansDir, `prd-${timestamp}-${slug}.md`);
  let counter = 1;
  while (existsSync(target)) {
    target = join(plansDir, `prd-${timestamp}-${slug}-${counter}.md`);
    counter += 1;
  }
  await writeFile(target, canonicalPrdMarkdown(parsed, raw, sourceHash), "utf8");
  return target;
}

export async function ensureRalphPrdGate(cwd: string, args: readonly string[]): Promise<RalphPrdGate | null> {
  if (!isRalphPrdMode(args)) return null;
  const path = join(cwd, REQUIRED_RALPH_PRD_JSON_PATH);
  if (!existsSync(path)) {
    throw new Error(`[ralph] Missing required PRD.json at ${REQUIRED_RALPH_PRD_JSON_PATH}. Create the file before running \`omagy ralph --prd ...\`.`);
  }
  let raw: string;
  let parsed: unknown;
  try {
    raw = await readFile(path, "utf8");
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`[ralph] Invalid PRD.json at ${REQUIRED_RALPH_PRD_JSON_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const validation = validateRalphPrdJson(parsed);
  const sourceHash = sha256(raw);
  const canonicalPrdPath = await ensureCanonicalPrd(cwd, validation.parsed, raw, sourceHash);
  return {
    mode: "prd",
    required_prd_json_path: REQUIRED_RALPH_PRD_JSON_PATH,
    canonical_prd_path: canonicalPrdPath,
    source_sha256: sourceHash,
    story_count: validation.storyCount,
    completed_story_count: validation.completedStoryCount,
    startup_gate: "passed",
  };
}

export function relativeToCwd(cwd: string, absolutePath: string): string {
  if (!absolutePath.startsWith(`${cwd}/`)) return absolutePath;
  return absolutePath.slice(cwd.length + 1);
}
