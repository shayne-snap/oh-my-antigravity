import { basename } from "node:path";

const TIMESTAMP_PATTERN = /^\d{8}T\d{6}Z$/;

export type PlanningArtifactKind = "prd" | "test-spec" | "deep-interview" | "plan-draft";

export interface PlanningArtifactNameInfo {
  kind: PlanningArtifactKind;
  slug: string;
  timestamp?: string;
}

export function planningArtifactTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function splitTimestampPrefix(rawSlug: string): { slug: string; timestamp?: string } {
  const separator = rawSlug.indexOf("-");
  if (separator < 0) return { slug: rawSlug };
  const prefix = rawSlug.slice(0, separator);
  if (!TIMESTAMP_PATTERN.test(prefix)) return { slug: rawSlug };
  return { timestamp: prefix, slug: rawSlug.slice(separator + 1) };
}

export function parsePlanningArtifactFileName(fileNameOrPath: string): PlanningArtifactNameInfo | null {
  const fileName = basename(fileNameOrPath);
  const prd = fileName.match(/^prd-(?<slug>.+)\.md$/i);
  if (prd?.groups?.slug) return { kind: "prd", ...splitTimestampPrefix(prd.groups.slug) };
  const testSpec = fileName.match(/^test-?spec-(?<slug>.+)\.md$/i);
  if (testSpec?.groups?.slug) return { kind: "test-spec", ...splitTimestampPrefix(testSpec.groups.slug) };
  const deepInterview = fileName.match(/^deep-interview-(?<slug>.+)\.md$/i);
  if (deepInterview?.groups?.slug) return { kind: "deep-interview", ...splitTimestampPrefix(deepInterview.groups.slug) };
  const planDraft = fileName.match(/^plan-draft-(?<slug>.+)\.md$/i);
  if (planDraft?.groups?.slug) return { kind: "plan-draft", ...splitTimestampPrefix(planDraft.groups.slug) };
  return null;
}

export function planningArtifactSlug(fileNameOrPath: string, kind: PlanningArtifactKind): string | null {
  const parsed = parsePlanningArtifactFileName(fileNameOrPath);
  return parsed?.kind === kind ? parsed.slug : null;
}

export function comparePlanningArtifactPaths(left: string, right: string): number {
  const leftParsed = parsePlanningArtifactFileName(left);
  const rightParsed = parsePlanningArtifactFileName(right);
  if (leftParsed?.timestamp && rightParsed?.timestamp && leftParsed.timestamp !== rightParsed.timestamp) {
    return leftParsed.timestamp.localeCompare(rightParsed.timestamp);
  }
  if (leftParsed?.timestamp && !rightParsed?.timestamp) return 1;
  if (!leftParsed?.timestamp && rightParsed?.timestamp) return -1;
  return left.localeCompare(right);
}

export function selectLatestPlanningArtifactPath(paths: readonly string[]): string | null {
  return [...paths].sort(comparePlanningArtifactPaths).at(-1) ?? null;
}

export function matchingTestSpecFileName(prdPath: string): string | null {
  const parsed = parsePlanningArtifactFileName(prdPath);
  if (parsed?.kind !== "prd") return null;
  return parsed.timestamp
    ? `test-spec-${parsed.timestamp}-${parsed.slug}.md`
    : `test-spec-${parsed.slug}.md`;
}

export function selectMatchingTestSpecsForPrd(prdPath: string | null, testSpecPaths: readonly string[]): string[] {
  if (!prdPath) return [];
  const prd = parsePlanningArtifactFileName(prdPath);
  if (prd?.kind !== "prd") return [];
  const wanted = matchingTestSpecFileName(prdPath);
  if (prd.timestamp && wanted) {
    return testSpecPaths
      .filter((path) => basename(path) === wanted)
      .sort(comparePlanningArtifactPaths);
  }
  return testSpecPaths
    .filter((path) => basename(path) === wanted || planningArtifactSlug(path, "test-spec") === prd.slug)
    .sort(comparePlanningArtifactPaths);
}

export function slugifyPlanName(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "plan";
}
