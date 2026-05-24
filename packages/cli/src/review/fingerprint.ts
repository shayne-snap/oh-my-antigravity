import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import type { ReviewFingerprint, ReviewScope, ReviewState } from "./types.js";

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

function gitLines(cwd: string, args: string[]): string[] {
  const result = runGit(cwd, args);
  if (!result.ok) return [];
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export function isGitRepo(cwd: string): boolean {
  const result = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return result.ok && result.stdout.trim() === "true";
}

export function gitRoot(cwd: string): string | null {
  const result = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return result.ok ? result.stdout.trim() || null : null;
}

export function gitBranch(cwd: string): string | null {
  const result = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return result.ok ? result.stdout.trim() || null : null;
}

export function gitHead(cwd: string): string | undefined {
  const result = runGit(cwd, ["rev-parse", "HEAD"]);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

export function changedFiles(cwd: string, scope: ReviewScope, base?: string): string[] {
  if (base) return uniqueSorted(gitLines(cwd, ["diff", "--name-only", `${base}...HEAD`]));
  const staged = scope === "unstaged" ? [] : gitLines(cwd, ["diff", "--name-only", "--cached"]);
  const unstaged = scope === "staged" ? [] : gitLines(cwd, ["diff", "--name-only"]);
  const untracked = scope === "staged" ? [] : gitLines(cwd, ["ls-files", "--others", "--exclude-standard"]);
  return uniqueSorted([...staged, ...unstaged, ...untracked]);
}

function diffText(cwd: string, scope: ReviewScope, base?: string): string {
  if (base) return runGit(cwd, ["diff", `${base}...HEAD`]).stdout;
  const parts: string[] = [];
  if (scope !== "staged") parts.push(runGit(cwd, ["diff"]).stdout);
  if (scope !== "unstaged") parts.push(runGit(cwd, ["diff", "--cached"]).stdout);
  return parts.join("\n");
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && rel !== ".." && !isAbsolute(rel));
}

async function untrackedPayload(cwd: string, files: string[], scope: ReviewScope): Promise<string> {
  if (scope === "staged") return "";
  const root = gitRoot(cwd) ?? cwd;
  const untracked = gitLines(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const selected = uniqueSorted(untracked.filter((file) => files.includes(file)));
  const chunks: string[] = [];
  for (const file of selected) {
    const absolute = join(root, file);
    if (!isInside(root, absolute) || !existsSync(absolute)) continue;
    const raw = await readFile(absolute, "utf8").catch(() => "<unreadable>");
    chunks.push(`--- untracked:${file}\n${raw}`);
  }
  return chunks.join("\n");
}

export async function buildReviewFingerprint(cwd: string, scope: ReviewScope = "all", base?: string): Promise<ReviewFingerprint | null> {
  if (!isGitRepo(cwd)) return null;
  const files = changedFiles(cwd, scope, base);
  const payload = [
    `scope:${scope}`,
    `base:${base ?? ""}`,
    `head:${gitHead(cwd) ?? ""}`,
    `files:${files.join("\n")}`,
    diffText(cwd, scope, base),
    await untrackedPayload(cwd, files, scope),
  ].join("\n\0\n");
  return {
    algorithm: "sha256",
    value: createHash("sha256").update(payload).digest("hex"),
    scope,
    ...(base ? { base } : {}),
    ...(gitHead(cwd) ? { git_head: gitHead(cwd) } : {}),
    changed_files: files,
  };
}

export async function evaluateReviewFreshness(state: ReviewState, cwd: string): Promise<{ stale: boolean; reason?: string; current?: ReviewFingerprint | null }> {
  if (!state.review_fingerprint) return { stale: false };
  const current = await buildReviewFingerprint(cwd, state.review_fingerprint.scope, state.review_fingerprint.base);
  if (!current) return { stale: false, current };
  if (current.value === state.review_fingerprint.value) return { stale: false, current };
  return {
    stale: true,
    current,
    reason: "Review evidence is stale because the reviewed diff fingerprint no longer matches the current working tree.",
  };
}
