import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { writeAtomic } from "./team-ops.js";
import { teamRoot } from "./state/paths.js";

function timestampSlug(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function taskSlug(task: string): string {
  return task.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "team-task";
}

async function readIfExists(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  return readFile(path, "utf8");
}

async function scopedAgentsFiles(cwd: string): Promise<Array<{ path: string; content: string }>> {
  const resolved = resolve(cwd);
  const root = "/";
  const parts = resolved.slice(root.length).split(/[\\/]/).filter(Boolean);
  const dirs = [root];
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    dirs.push(cursor);
  }
  const files: Array<{ path: string; content: string }> = [];
  for (const dir of dirs) {
    const path = join(dir, "AGENTS.md");
    const content = await readIfExists(path);
    if (content != null) files.push({ path, content });
  }
  return files;
}

export async function createTeamContextSnapshot(options: {
  cwd: string;
  teamName: string;
  task: string;
  role: string;
  workerCount: number;
  worktreeMode: string;
  approvedPlanPath?: string;
}): Promise<string> {
  const contextDir = join(resolve(options.cwd), ".omagy", "context");
  const relativePath = join(".omagy", "context", `${taskSlug(options.task)}-${timestampSlug()}.md`);
  const absolutePath = join(resolve(options.cwd), relativePath);
  await mkdir(contextDir, { recursive: true });
  await writeAtomic(absolutePath, [
    `# Team Context Snapshot: ${options.teamName}`,
    "",
    `- Task: ${options.task}`,
    `- Team: ${options.teamName}`,
    `- Role: ${options.role}`,
    `- Worker count: ${options.workerCount}`,
    `- Worktree mode: ${options.worktreeMode}`,
    `- Leader cwd: ${resolve(options.cwd)}`,
    ...(options.approvedPlanPath ? [`- Approved PRD: ${options.approvedPlanPath}`] : []),
    `- Created at: ${new Date().toISOString()}`,
    "",
    "## Constraints",
    "",
    "- Use `omagy team api` for team state mutations.",
    "- Keep worker coordination state-first and verify through team status/mailbox/task evidence.",
    "- Do not shut down until pending, blocked, and in-progress work are terminal unless the user explicitly aborts.",
    "",
    "## Unknowns",
    "",
    "- Worker-specific discoveries must be reported through task status, mailbox, or events.",
    "",
  ].join("\n"));
  return relativePath;
}

export async function writeTeamWorkerAgentsFile(options: {
  cwd: string;
  teamName: string;
  task: string;
  role: string;
  stateRoot: string;
  contextSnapshotPath: string;
}): Promise<string> {
  const agents = await scopedAgentsFiles(options.cwd);
  const absolutePath = join(teamRoot(options.cwd, options.teamName), "worker-agents.md");
  const relativePath = join(".omagy", "state", "team", options.teamName, basename(absolutePath));
  const inherited = agents.length > 0
    ? agents.map((entry) => [`## Inherited ${entry.path}`, "", entry.content.trim(), ""].join("\n")).join("\n")
    : "No AGENTS.md files were found in the cwd ancestor chain.";
  await writeAtomic(absolutePath, [
    "# Omagy Team Worker Instructions",
    "",
    "This file is generated for a live Omagy team run. It is disposable runtime context, not project source.",
    "",
    "## Worker Runtime",
    "",
    `- Team: ${options.teamName}`,
    `- Role: ${options.role}`,
    `- Task: ${options.task}`,
    `- Team state root: ${options.stateRoot}`,
    `- Context snapshot: ${options.contextSnapshotPath}`,
    `- Leader mailbox: ${options.stateRoot}/mailbox/leader-fixed.json`,
    "",
    "## Protocol",
    "",
    "1. Read your worker inbox before task work.",
    "2. Send startup ACK to `leader-fixed` through `omagy team api send-message`.",
    "3. Claim work through `omagy team api claim-task`; do not edit task JSON directly.",
    "4. Transition task status with the claim token and include verification evidence.",
    "5. Read mailbox state and mark delivered messages through `omagy team api`.",
    "6. Report blockers upward instead of silently stalling.",
    "",
    "## Inherited AGENTS.md Guidance",
    "",
    inherited,
    "",
  ].join("\n"));
  return relativePath;
}
