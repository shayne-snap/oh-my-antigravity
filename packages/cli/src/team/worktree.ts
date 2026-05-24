import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { assertCurrentTaskBranchAvailable, upsertCurrentTaskBaseline } from "./current-task-baseline.js";

export type WorktreeMode =
  | { enabled: false }
  | { enabled: true; branchPrefix?: string };

export interface ParsedWorktreeMode {
  mode: WorktreeMode | null;
  remainingArgs: string[];
}

export interface PlannedWorkerWorktree {
  enabled: true;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  workerName: string;
}

export interface EnsureWorkerWorktreeResult extends PlannedWorkerWorktree {
  created: boolean;
  reused: boolean;
  createdBranch: boolean;
  dirty?: boolean;
}

interface GitWorktreeEntry {
  path: string;
  head: string;
  branchRef: string | null;
  detached: boolean;
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function readGit(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  if (!result.ok) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

function sanitizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "team";
}

function sanitizeBranchPrefix(value: string): string {
  return value.split("/").map(sanitizeToken).filter(Boolean).join("/") || "omagy/team";
}

export function parseWorktreeMode(args: string[]): ParsedWorktreeMode {
  const remaining: string[] = [];
  let mode: WorktreeMode | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--no-worktree") {
      mode = { enabled: false };
      continue;
    }
    if (arg === "--worktree") {
      const next = args[index + 1];
      if (next && !next.startsWith("-") && !next.includes(":")) {
        mode = { enabled: true, branchPrefix: next };
        index += 1;
      } else {
        mode = { enabled: true };
      }
      continue;
    }
    if (arg.startsWith("--worktree=")) {
      const branchPrefix = arg.slice("--worktree=".length).trim();
      mode = branchPrefix ? { enabled: true, branchPrefix } : { enabled: true };
      continue;
    }
    remaining.push(arg);
  }
  return { mode, remainingArgs: remaining };
}

export function isGitRepository(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--show-toplevel"]).ok;
}

export function repoRoot(cwd: string): string {
  return readGit(cwd, ["rev-parse", "--show-toplevel"]);
}

export function readHead(cwd: string): string {
  return readGit(cwd, ["rev-parse", "HEAD"]);
}

export function isWorkspaceDirty(cwd: string): boolean {
  const result = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (!result.ok) throw new Error(result.stderr || `git status failed: ${cwd}`);
  return result.stdout.trim() !== "";
}

export function assertCleanLeaderWorkspaceForWorktrees(cwd: string): void {
  if (!isGitRepository(cwd)) return;
  const result = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (!result.ok) throw new Error(result.stderr || "git status failed");
  const lines = result.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return;
  throw new Error(`leader_workspace_dirty_for_worktrees:${resolve(cwd)}:${lines.slice(0, 8).join(" | ")}`);
}

function validateBranchName(repo: string, branchName: string): void {
  const result = git(repo, ["check-ref-format", "--branch", branchName]);
  if (!result.ok) throw new Error(result.stderr || `invalid_worktree_branch:${branchName}`);
}

function branchExists(repo: string, branchName: string): boolean {
  return git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]).ok;
}

function listWorktrees(repo: string): GitWorktreeEntry[] {
  const raw = readGit(repo, ["worktree", "list", "--porcelain"]);
  if (!raw) return [];
  return raw.split(/\n\n+/).flatMap((chunk) => {
    const lines = chunk.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length);
    const branchRef = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length) ?? null;
    if (!worktree || !head) return [];
    return [{ path: resolve(worktree), head, branchRef, detached: lines.includes("detached") || !branchRef }];
  });
}

function findWorktree(entries: GitWorktreeEntry[], path: string): GitWorktreeEntry | null {
  const target = resolve(path);
  return entries.find((entry) => resolve(entry.path) === target) ?? null;
}

function hasBranchInOtherWorktree(entries: GitWorktreeEntry[], branchName: string, path: string): boolean {
  const branchRef = `refs/heads/${branchName}`;
  const target = resolve(path);
  return entries.some((entry) => entry.branchRef === branchRef && resolve(entry.path) !== target);
}

export function planWorkerWorktree(input: {
  cwd: string;
  teamName: string;
  workerName: string;
  branchPrefix?: string;
}): PlannedWorkerWorktree {
  const root = repoRoot(input.cwd);
  const prefix = sanitizeBranchPrefix(input.branchPrefix || `omagy/${input.teamName}`);
  const branchName = `${prefix}/${sanitizeToken(input.workerName)}`;
  validateBranchName(root, branchName);
  return {
    enabled: true,
    repoRoot: root,
    worktreePath: join(root, ".omagy", "team", sanitizeToken(input.teamName), "worktrees", sanitizeToken(input.workerName)),
    branchName,
    baseRef: readHead(root),
    workerName: input.workerName,
  };
}

export function ensureWorkerWorktree(plan: PlannedWorkerWorktree, options: { allowDirtyReuse?: boolean } = {}): EnsureWorkerWorktreeResult {
  const entries = listWorktrees(plan.repoRoot);
  const existing = findWorktree(entries, plan.worktreePath);
  const expectedBranch = `refs/heads/${plan.branchName}`;
  if (existing) {
    if (existing.branchRef !== expectedBranch) throw new Error(`worktree_target_mismatch:${plan.worktreePath}`);
    const dirty = isWorkspaceDirty(plan.worktreePath);
    if (dirty && !options.allowDirtyReuse) throw new Error(`worktree_dirty:${plan.worktreePath}`);
    upsertCurrentTaskBaseline(plan.repoRoot, {
      branch_name: plan.branchName,
      worktree_path: plan.worktreePath,
      base_ref: plan.baseRef,
      worker_name: plan.workerName,
      status: "active",
    });
    return { ...plan, created: false, reused: true, createdBranch: false, ...(dirty ? { dirty } : {}) };
  }
  if (existsSync(plan.worktreePath)) throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
  if (hasBranchInOtherWorktree(entries, plan.branchName, plan.worktreePath)) throw new Error(`branch_in_use:${plan.branchName}`);
  assertCurrentTaskBranchAvailable(plan.repoRoot, plan.branchName, plan.worktreePath);

  mkdirSync(dirname(plan.worktreePath), { recursive: true });
  const existed = branchExists(plan.repoRoot, plan.branchName);
  const args = existed
    ? ["worktree", "add", plan.worktreePath, plan.branchName]
    : ["worktree", "add", "-b", plan.branchName, plan.worktreePath, plan.baseRef];
  const result = git(plan.repoRoot, args);
  if (!result.ok) throw new Error(result.stderr || `worktree_add_failed:${args.join(" ")}`);
  upsertCurrentTaskBaseline(plan.repoRoot, {
    branch_name: plan.branchName,
    worktree_path: plan.worktreePath,
    base_ref: plan.baseRef,
    worker_name: plan.workerName,
    status: "active",
  });
  return { ...plan, created: true, reused: false, createdBranch: !existed };
}

export function removeWorkerWorktree(result: Pick<EnsureWorkerWorktreeResult, "repoRoot" | "worktreePath" | "branchName" | "createdBranch">): void {
  const remove = git(result.repoRoot, ["worktree", "remove", "--force", result.worktreePath]);
  if (!remove.ok) throw new Error(remove.stderr || `worktree_remove_failed:${result.worktreePath}`);
  upsertCurrentTaskBaseline(result.repoRoot, {
    branch_name: result.branchName,
    worktree_path: result.worktreePath,
    status: "closed",
  });
  if (result.createdBranch) {
    const del = git(result.repoRoot, ["branch", "-D", result.branchName]);
    if (!del.ok) throw new Error(del.stderr || `branch_delete_failed:${result.branchName}`);
  }
}
