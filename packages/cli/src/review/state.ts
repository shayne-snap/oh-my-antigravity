import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getReadScopedStatePaths, getStatePath, resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import type { ReviewState } from "./types.js";

export interface ReviewStateRef {
  path: string;
  state: ReviewState;
}

export async function readReviewStateRef(cwd: string): Promise<ReviewStateRef | null> {
  for (const path of await getReadScopedStatePaths("review", cwd)) {
    if (!existsSync(path)) continue;
    try {
      return { path, state: JSON.parse(await readFile(path, "utf8")) as ReviewState };
    } catch {
      return null;
    }
  }
  return null;
}

export async function readReviewState(cwd: string): Promise<ReviewState | null> {
  return (await readReviewStateRef(cwd))?.state ?? null;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function cancelReviewState(cwd = process.cwd()): Promise<ReviewStateRef> {
  const workingDirectory = resolveWorkingDirectoryForState(cwd);
  const scope = await resolveStateScope(workingDirectory);
  const existing = await readReviewStateRef(workingDirectory);
  const path = existing?.path ?? getStatePath("review", workingDirectory, scope.sessionId);
  const now = new Date().toISOString();
  const next: ReviewState = {
    ...(existing?.state ?? {
      version: 1,
      mode: "review",
      files_reviewed: [],
      findings: [],
      evidence: [],
      return_to_fix_reason: null,
    }),
    active: false,
    current_phase: "cancelled",
    completed_at: now,
    updated_at: now,
  };
  await writeJsonAtomic(path, next);
  return { path, state: next };
}
