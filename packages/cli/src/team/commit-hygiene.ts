import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { listTasks, readTeamConfig } from "./team-ops.js";
import type { TeamConfig, TeamTask } from "./types.js";

export type TeamOperationalCommitKind =
  | "auto_checkpoint"
  | "integration_merge"
  | "integration_cherry_pick"
  | "shutdown_checkpoint"
  | "shutdown_merge";

export type TeamOperationalCommitStatus = "applied" | "noop" | "conflict" | "skipped";

export interface TeamOperationalCommitEntry {
  recorded_at: string;
  operation: TeamOperationalCommitKind;
  worker_name: string;
  task_id?: string;
  status: TeamOperationalCommitStatus;
  operational_commit?: string | null;
  source_commit?: string | null;
  leader_head_before?: string | null;
  leader_head_after?: string | null;
  worker_head_before?: string | null;
  worker_head_after?: string | null;
  worktree_path?: string;
  detail?: string;
}

export interface TeamCommitHygieneLedger {
  version: 1;
  team_name: string;
  updated_at: string;
  runtime_commits_are_scaffolding: true;
  entries: TeamOperationalCommitEntry[];
}

export interface TeamCommitHygieneContext {
  version: 1;
  team_name: string;
  generated_at: string;
  runtime_commits_are_scaffolding: true;
  tasks: Array<{ id: string; subject: string; owner?: string; status: string; result_excerpt?: string; error_excerpt?: string }>;
  operational_entries: TeamOperationalCommitEntry[];
  leader_finalization_prompt: string;
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function head(cwd: string): string | null {
  const result = git(cwd, ["rev-parse", "--short", "HEAD"]);
  return result.ok ? result.stdout : null;
}

function dirty(cwd: string): boolean {
  const result = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (!result.ok) throw new Error(result.stderr || `git status failed: ${cwd}`);
  return result.stdout.trim() !== "";
}

function reportsDir(cwd: string): string {
  return join(resolve(cwd), ".omagy", "reports", "team-commit-hygiene");
}

function ledgerPath(teamName: string, cwd: string): string {
  return join(reportsDir(cwd), `${teamName}.ledger.json`);
}

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  const { writeFile, rename } = await import("node:fs/promises");
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function readTeamCommitHygieneLedger(teamName: string, cwd: string): Promise<TeamCommitHygieneLedger> {
  const path = ledgerPath(teamName, cwd);
  if (!existsSync(path)) return { version: 1, team_name: teamName, updated_at: new Date(0).toISOString(), runtime_commits_are_scaffolding: true, entries: [] };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<TeamCommitHygieneLedger>;
    return {
      version: 1,
      team_name: typeof parsed.team_name === "string" ? parsed.team_name : teamName,
      updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : new Date(0).toISOString(),
      runtime_commits_are_scaffolding: true,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    };
  } catch {
    return { version: 1, team_name: teamName, updated_at: new Date(0).toISOString(), runtime_commits_are_scaffolding: true, entries: [] };
  }
}

function fingerprint(entry: TeamOperationalCommitEntry): string {
  return [entry.operation, entry.worker_name, entry.task_id ?? "", entry.status, entry.operational_commit ?? "", entry.source_commit ?? "", entry.detail ?? ""].join("|");
}

export async function appendTeamCommitHygieneEntries(teamName: string, entries: TeamOperationalCommitEntry[], cwd: string): Promise<TeamCommitHygieneLedger> {
  const ledger = await readTeamCommitHygieneLedger(teamName, cwd);
  const seen = new Set(ledger.entries.map(fingerprint));
  const next = entries.filter((entry) => {
    const key = fingerprint(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (next.length === 0) return ledger;
  const updated = { ...ledger, updated_at: new Date().toISOString(), entries: [...ledger.entries, ...next] };
  await writeAtomicJson(ledgerPath(teamName, cwd), updated);
  return updated;
}

function excerpt(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  return value.length > 240 ? `${value.slice(0, 239)}...` : value;
}

export function buildTeamCommitHygieneContext(teamName: string, tasks: TeamTask[], ledger: TeamCommitHygieneLedger): TeamCommitHygieneContext {
  return {
    version: 1,
    team_name: teamName,
    generated_at: new Date().toISOString(),
    runtime_commits_are_scaffolding: true,
    tasks: tasks.map((task) => ({ id: task.id, subject: task.subject, owner: task.owner, status: task.status, result_excerpt: excerpt(task.result), error_excerpt: excerpt(task.error) })),
    operational_entries: ledger.entries,
    leader_finalization_prompt: `Team "${teamName}" is ready for finalization. Treat runtime checkpoint/integration commits as scaffolding; squash or rewrite into clean semantic commits based on task results and diffs.`,
  };
}

export function renderTeamCommitHygieneMarkdown(context: TeamCommitHygieneContext): string {
  return [
    "# Team Commit Hygiene Finalization Guide",
    "",
    `- team: ${context.team_name}`,
    `- generated_at: ${context.generated_at}`,
    "- runtime_commits_are_scaffolding: true",
    "",
    "## Suggested Leader Finalization Prompt",
    "",
    "```text",
    context.leader_finalization_prompt,
    "```",
    "",
    "## Task Summary",
    "",
    ...(context.tasks.length ? context.tasks.map((task) => `- task-${task.id} | status=${task.status} | owner=${task.owner ?? "unassigned"} | subject=${task.subject}`) : ["- No task metadata available."]),
    "",
    "## Runtime Operational Ledger",
    "",
    ...(context.operational_entries.length ? context.operational_entries.map((entry) => `- [${entry.recorded_at}] ${entry.operation} | worker=${entry.worker_name} | status=${entry.status} | commit=${entry.operational_commit ?? "none"} | detail=${entry.detail ?? ""}`) : ["- No runtime-originated commit activity recorded."]),
    "",
  ].join("\n");
}

export async function writeTeamCommitHygieneContext(teamName: string, cwd: string): Promise<{ jsonPath: string; markdownPath: string; context: TeamCommitHygieneContext }> {
  const tasks = await listTasks(cwd, teamName);
  const ledger = await readTeamCommitHygieneLedger(teamName, cwd);
  const context = buildTeamCommitHygieneContext(teamName, tasks, ledger);
  const dir = reportsDir(cwd);
  await mkdir(dir, { recursive: true });
  const jsonPath = join(dir, `${teamName}.context.json`);
  const markdownPath = join(dir, `${teamName}.md`);
  await writeAtomicJson(jsonPath, context);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(markdownPath, renderTeamCommitHygieneMarkdown(context), "utf8");
  return { jsonPath, markdownPath, context };
}

function resolveWorkers(config: TeamConfig, workerName?: string): TeamConfig["workers"] {
  return config.workers.filter((worker) => !workerName || worker.name === workerName);
}

export async function checkpointTeamWorkers(teamName: string, cwd: string, workerName?: string): Promise<TeamOperationalCommitEntry[]> {
  const config = await readTeamConfig(cwd, teamName);
  if (!config) throw new Error(`team not found: ${teamName}`);
  const entries: TeamOperationalCommitEntry[] = [];
  for (const worker of resolveWorkers(config, workerName)) {
    if (!worker.worktree_path) {
      entries.push({ recorded_at: new Date().toISOString(), operation: "auto_checkpoint", worker_name: worker.name, status: "skipped", detail: "worker has no worktree" });
      continue;
    }
    if (!dirty(worker.worktree_path)) {
      entries.push({ recorded_at: new Date().toISOString(), operation: "auto_checkpoint", worker_name: worker.name, status: "noop", worktree_path: worker.worktree_path, worker_head_before: head(worker.worktree_path), detail: "worktree clean" });
      continue;
    }
    const before = head(worker.worktree_path);
    const add = git(worker.worktree_path, ["add", "-A"]);
    if (!add.ok) throw new Error(add.stderr || `git add failed for ${worker.name}`);
    const commit = git(worker.worktree_path, ["commit", "-m", `omagy(team): checkpoint ${teamName}/${worker.name}`]);
    if (!commit.ok) throw new Error(commit.stderr || `git commit failed for ${worker.name}`);
    entries.push({ recorded_at: new Date().toISOString(), operation: "auto_checkpoint", worker_name: worker.name, status: "applied", operational_commit: head(worker.worktree_path), worker_head_before: before, worker_head_after: head(worker.worktree_path), worktree_path: worker.worktree_path });
  }
  await appendTeamCommitHygieneEntries(teamName, entries, cwd);
  return entries;
}

export async function integrateTeamWorkers(teamName: string, cwd: string, options: { workerName?: string; strategy?: "merge" | "cherry-pick" } = {}): Promise<TeamOperationalCommitEntry[]> {
  const config = await readTeamConfig(cwd, teamName);
  if (!config) throw new Error(`team not found: ${teamName}`);
  if (dirty(cwd)) throw new Error(`leader_workspace_dirty_for_integration:${resolve(cwd)}`);
  const strategy = options.strategy ?? "merge";
  const entries: TeamOperationalCommitEntry[] = [];
  for (const worker of resolveWorkers(config, options.workerName)) {
    if (!worker.worktree_path || !worker.worktree_branch_name) {
      entries.push({ recorded_at: new Date().toISOString(), operation: strategy === "merge" ? "integration_merge" : "integration_cherry_pick", worker_name: worker.name, status: "skipped", detail: "worker has no branch worktree" });
      continue;
    }
    if (dirty(worker.worktree_path)) throw new Error(`worker_worktree_dirty:${worker.name}:${worker.worktree_path}`);
    const leaderBefore = head(cwd);
    const workerHead = head(worker.worktree_path);
    const result = strategy === "merge"
      ? git(cwd, ["merge", "--no-ff", "--no-edit", worker.worktree_branch_name])
      : git(cwd, ["cherry-pick", workerHead ?? worker.worktree_branch_name]);
    const applied = result.ok;
    entries.push({
      recorded_at: new Date().toISOString(),
      operation: strategy === "merge" ? "integration_merge" : "integration_cherry_pick",
      worker_name: worker.name,
      status: applied ? "applied" : "conflict",
      source_commit: workerHead,
      leader_head_before: leaderBefore,
      leader_head_after: applied ? head(cwd) : leaderBefore,
      worktree_path: worker.worktree_path,
      detail: applied ? undefined : result.stderr || result.stdout,
    });
    if (!applied) break;
  }
  await appendTeamCommitHygieneEntries(teamName, entries, cwd);
  return entries;
}
