import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

export interface TmuxResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function tmuxBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.TMUX_BINARY?.trim() || "tmux";
}

export function runTmux(args: string[], env: NodeJS.ProcessEnv = process.env): TmuxResult {
  const result = spawnSync(tmuxBinary(env), args, { encoding: "utf8" });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

export function isTmuxAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return runTmux(["-V"], env).ok;
}

export function currentLeaderPane(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicitLeader = env.OMAGY_LEADER_PANE_ID?.trim();
  if (explicitLeader && /^%\d+$/.test(explicitLeader)) return explicitLeader;
  const explicit = env.TMUX_PANE?.trim();
  if (explicit && /^%\d+$/.test(explicit)) return explicit;
  const result = runTmux(["display-message", "-p", "#{pane_id}"], env);
  return result.ok && /^%\d+$/.test(result.stdout) ? result.stdout : null;
}

export function hasCurrentTmuxClientContext(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.OMAGY_LEADER_PANE_ID?.trim() || env.TMUX_PANE?.trim();
  const result = explicit && /^%\d+$/.test(explicit)
    ? runTmux(["display-message", "-p", "-t", explicit, "#S:#I #{pane_id}"], env)
    : runTmux(["display-message", "-p", "#S:#I #{pane_id}"], env);
  return result.ok && /.+:\d+\s+%\d+/.test(result.stdout);
}

export function listPaneIds(target: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const result = runTmux(["list-panes", "-t", target, "-F", "#{pane_id}"], env);
  if (!result.ok) return [];
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^%\d+$/.test(line));
}

export function listHudWatchPanes(env: NodeJS.ProcessEnv = process.env): string[] {
  const result = runTmux(["list-panes", "-F", "#{pane_id}\t#{pane_start_command}\t#{pane_current_command}"], env);
  if (!result.ok) return [];
  return result.stdout.split(/\r?\n/).flatMap((line) => {
    const [paneId = "", startCommand = "", currentCommand = ""] = line.split("\t");
    const command = `${startCommand} ${currentCommand}`;
    return /^%\d+$/.test(paneId.trim()) && /\bomagy\b.*\bhud\b.*--watch\b|\bhud\b.*--watch\b/i.test(command) ? [paneId.trim()] : [];
  });
}

export function assertNoDuplicateHudWatchPanes(env: NodeJS.ProcessEnv = process.env): void {
  const panes = listHudWatchPanes(env);
  if (panes.length > 1) {
    throw new Error(`team_hud_preflight_duplicate_watch_panes:${panes.join(",")}:remove_extra_hud_watch_panes_before_start`);
  }
}

export function isPaneAlive(paneId: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!paneId || !/^%\d+$/.test(paneId)) return false;
  const result = runTmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_dead}"], env);
  if (!result.ok) return false;
  return result.stdout.split(/\r?\n/).some((line) => {
    const [id = "", dead = ""] = line.split("\t");
    return id === paneId && dead !== "1";
  });
}

export function capturePane(paneId: string | undefined, lineCount = 80, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!paneId || !/^%\d+$/.test(paneId)) return null;
  const result = runTmux(["capture-pane", "-p", "-t", paneId, "-S", `-${Math.max(1, lineCount)}`], env);
  return result.ok ? result.stdout : null;
}

export function paneLooksReady(capture: string): boolean {
  return /(?:\?|for shortcuts|>|\u203a|Type your message|What can I help|prompt)/i.test(capture);
}

export function waitForWorkerReady(paneId: string | undefined, env: NodeJS.ProcessEnv = process.env): { ready: boolean; reason: string } {
  if (env.OMAGY_TEAM_SKIP_READY_WAIT === "1") return { ready: true, reason: "skip_ready_wait" };
  const timeoutMs = Number.parseInt(env.OMAGY_TEAM_READY_TIMEOUT_MS ?? "3000", 10);
  const deadline = Date.now() + Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 3000);
  let lastReason = "not_ready";
  while (Date.now() <= deadline) {
    if (!isPaneAlive(paneId, env)) return { ready: false, reason: "pane_not_alive" };
    const capture = capturePane(paneId, 80, env);
    if (capture == null) return { ready: false, reason: "capture_unavailable" };
    if (paneLooksReady(capture)) return { ready: true, reason: "ready_prompt" };
    lastReason = "prompt_not_visible";
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  return { ready: false, reason: lastReason };
}

export function panePid(paneId: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const result = runTmux(["display-message", "-p", "-t", paneId, "#{pane_pid}"], env);
  if (!result.ok) return undefined;
  const parsed = Number.parseInt(result.stdout, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildAgyWorkerPrompt(options: {
  teamName: string;
  workerName: string;
  role: string;
  stateRoot: string;
  leaderCwd: string;
  workerCwd?: string;
  contextSnapshotPath?: string;
  workerAgentsPath?: string;
}): string {
  return [
    `You are ${options.workerName}, an agy worker for Omagy team ${options.teamName}.`,
    `Role: ${options.role}.`,
    `Leader cwd: ${options.leaderCwd}.`,
    `Worker cwd: ${options.workerCwd ?? options.leaderCwd}.`,
    `Team state root: ${options.stateRoot}.`,
    `Context snapshot: ${options.contextSnapshotPath ?? "<not recorded>"}.`,
    `Worker instructions: ${options.workerAgentsPath ?? "<not recorded>"}.`,
    "",
    "Protocol:",
    "1. Read the context snapshot, worker instructions, and your inbox before task work.",
    "2. ACK startup to the leader before work:",
    `   omagy team api send-message --input '{"team_name":"${options.teamName}","from_worker":"${options.workerName}","to_worker":"leader-fixed","body":"ACK ${options.workerName} ready"}' --json`,
    `3. Read your inbox: ${options.stateRoot}/workers/${options.workerName}/inbox.md`,
    "4. Claim exactly one ready task before editing:",
    `   omagy team api claim-task --input '{"team_name":"${options.teamName}","task_id":"<id>","worker":"${options.workerName}"}' --json`,
    "5. Keep status and heartbeat fresh with omagy team api update-worker-heartbeat / read-worker-status.",
    "6. Complete or fail through omagy team api transition-task-status with the claim token.",
    "7. Send messages to leader-fixed through omagy team api send-message.",
    "Do not directly edit .omagy state JSON except through omagy team api.",
  ].join("\n");
}

export function launchAgyWorkerPane(options: {
  target?: string;
  cwd: string;
  workerCwd?: string;
  teamName: string;
  workerName: string;
  role: string;
  stateRoot: string;
  contextSnapshotPath?: string;
  workerAgentsPath?: string;
  env?: NodeJS.ProcessEnv;
  workerLaunchArgs?: string[];
}): { paneId: string; pid?: number } {
  const env = options.env ?? process.env;
  const prompt = buildAgyWorkerPrompt({
    teamName: options.teamName,
    workerName: options.workerName,
    role: options.role,
    stateRoot: options.stateRoot,
    leaderCwd: resolve(options.cwd),
    workerCwd: resolve(options.workerCwd ?? options.cwd),
    contextSnapshotPath: options.contextSnapshotPath,
    workerAgentsPath: options.workerAgentsPath,
  });
  const cwd = resolve(options.workerCwd ?? options.cwd);
  const launchArgs = (options.workerLaunchArgs ?? []).map(shellQuote).join(" ");
  const agyCommand = ["agy", launchArgs, "--prompt-interactive", shellQuote(prompt)].filter(Boolean).join(" ");
  const shellCommand = [
    `export OMAGY_TEAM_NAME=${shellQuote(options.teamName)}`,
    `export OMAGY_TEAM_WORKER=${shellQuote(options.workerName)}`,
    `export OMAGY_TEAM_STATE_ROOT=${shellQuote(options.stateRoot)}`,
    "export OMAGY_TEAM_WORKER_CLI=agy",
    `cd ${shellQuote(cwd)}`,
    agyCommand,
  ].join("; ");
  const args = [
    "split-window",
    "-v",
    ...(options.target ? ["-t", options.target] : []),
    "-P",
    "-F",
    "#{pane_id}",
    "-c",
    cwd,
    shellCommand,
  ];
  const result = runTmux(args, env);
  if (!result.ok) throw new Error(result.stderr || result.stdout || "tmux split-window failed");
  const paneId = result.stdout.match(/%\d+/)?.[0];
  if (!paneId) throw new Error(`tmux did not return pane id: ${result.stdout}`);
  return { paneId, pid: panePid(paneId, env) };
}

export function sendKeysToPane(paneId: string | undefined, text: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!paneId || !/^%\d+$/.test(paneId)) return false;
  const first = runTmux(["send-keys", "-t", paneId, text], env);
  if (!first.ok) return false;
  const enter = runTmux(["send-keys", "-t", paneId, "Enter"], env);
  return enter.ok;
}

export function killPane(paneId: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!paneId || !/^%\d+$/.test(paneId)) return false;
  const result = runTmux(["kill-pane", "-t", paneId], env);
  return result.ok;
}
