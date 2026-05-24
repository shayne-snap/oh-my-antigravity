import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeTeamApiOperation, TEAM_API_OPERATIONS } from "../api.js";
import { initTeamState, createTask, claimTask, listDispatchRequests, listTasks, manifestPath, monitorSnapshotPath, readIdleState, readMailbox, readStallState, readTask, readTeamConfig, sendMessage, transitionTaskStatus, updateTask, updateWorkerHeartbeat, writeWorkerStatus } from "../team-ops.js";
import { assertNoDuplicateHudWatchPanes, buildAgyWorkerPrompt, listHudWatchPanes } from "../tmux.js";
import { buildRebalanceDecisions } from "../rebalance-policy.js";
import { ensureWorkerWorktree, planWorkerWorktree } from "../worktree.js";
import { appendTeamCommitHygieneEntries, buildTeamCommitHygieneContext, readTeamCommitHygieneLedger } from "../commit-hygiene.js";
import { buildInitialInbox, monitorTeam, scaleTeamRuntime, startTeam } from "../runtime.js";
import { buildTeamFromPlanBlockedEnvelope, isAntigravityScratchPath, parseTeamWorkingDirectoryArgs, resolveTeamCommandCwd, resolveTeamStartFromPlan } from "../command.js";
import { parseTeamWorkerLaunchArgs, resolveWorkerModelContract } from "../model-contract.js";
import { buildRepoAwareTeamExecutionPlan } from "../repo-aware-decomposition.js";
import { parseTeamDagHandoff, readTeamDagHandoffForPlan } from "../dag-schema.js";
import { readCurrentTaskBaseline, upsertCurrentTaskBaseline } from "../current-task-baseline.js";
import { DEFAULT_NUDGE_CONFIG, NudgeTracker, isPaneIdleCapture, paneHasActiveTask } from "../idle-nudge.js";
import { resolveLeaderNudgeIntent } from "../reminder-intents.js";
import { approvedTeamExecutionBindingPath, readPersistedApprovedTeamExecutionBinding, renderLeaderOwnedApprovedExecutionSection } from "../approved-execution.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-${name}-`));
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
}

function assertThrows(fn: () => unknown, pattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error);
  assert.match((thrown as Error).message, pattern);
}

async function assertRejects(fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  let thrown: unknown;
  try {
    await fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error);
  assert.match((thrown as Error).message, pattern);
}

async function tempGitRepo(name: string): Promise<string> {
  const cwd = await tempDir(name);
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test User"]);
  await writeFile(join(cwd, "README.md"), "hello\n", "utf8");
  git(cwd, ["add", "README.md"]);
  git(cwd, ["commit", "-m", "init"]);
  return cwd;
}

test("team api list-tasks returns an ok envelope for an empty missing team", async () => {
  const cwd = await tempDir("team-api-empty");
  try {
    const result = await executeTeamApiOperation("list-tasks", { team_name: "missing" }, cwd);
    assert.equal(result.ok, true);
    assert.equal(result.schema_version, 1);
    assert.equal(result.command, "omagy team api list-tasks");
    assert.match(result.timestamp, /^\d{4}-\d{2}-\d{2}T/);
    if (result.ok) assert.deepEqual(result.data.tasks, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("task claim and terminal transition are claim-token gated", async () => {
  const cwd = await tempDir("team-claim");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    const task = await createTask(cwd, "demo", { subject: "s", description: "d", owner: "worker-1" });
    const claimed = await claimTask(cwd, "demo", task.id, "worker-1");
    assert.equal(claimed.ok, true);
    if (!claimed.ok) throw new Error(claimed.error);

    const rejected = await transitionTaskStatus(cwd, "demo", task.id, "in_progress", "completed", "wrong", { result: "PASS" });
    assert.equal(rejected.ok, false);

    const accepted = await transitionTaskStatus(cwd, "demo", task.id, "in_progress", "completed", claimed.claimToken, { result: "PASS: verified" });
    assert.equal(accepted.ok, true);
    const reread = await readTask(cwd, "demo", task.id);
    assert.equal(reread?.status, "completed");
    assert.equal(reread?.result, "PASS: verified");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team api claim-task exposes conflicts as JSON errors", async () => {
  const cwd = await tempDir("team-api-claim");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    const result = await executeTeamApiOperation("claim-task", { team_name: "demo", task_id: "999", worker: "worker-1" }, cwd);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "task_not_found");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team api exposes the OMX-aligned durable runtime operation surface", () => {
  for (const operation of [
    "send-message",
    "broadcast",
    "mailbox-list",
    "mailbox-mark-delivered",
    "mailbox-mark-notified",
    "create-task",
    "read-task",
    "list-tasks",
    "update-task",
    "claim-task",
    "transition-task-status",
    "release-task-claim",
    "read-config",
    "read-manifest",
    "read-worker-status",
    "read-worker-heartbeat",
    "update-worker-heartbeat",
    "write-worker-identity",
    "write-worker-inbox",
    "append-event",
    "read-events",
    "await-event",
    "read-dispatch-request",
    "read-delivery-log",
    "read-idle-state",
    "read-stall-state",
    "inspect-pane-status",
    "diagnose-team",
    "scale-team",
    "get-summary",
    "cleanup",
    "orphan-cleanup",
    "write-shutdown-request",
    "write-shutdown-ack",
    "read-shutdown-ack",
    "read-monitor-snapshot",
    "write-monitor-snapshot",
    "read-task-approval",
    "write-task-approval",
    "read-current-task-baseline",
    "read-progress-evidence",
    "read-approved-execution",
  ]) {
    assert.ok(TEAM_API_OPERATIONS.includes(operation as never), operation);
  }
});

test("team command working-directory parsing binds slash runs to explicit project roots", async () => {
  const cwd = await tempDir("team-working-directory");
  try {
    const parsed = parseTeamWorkingDirectoryArgs(["--working-directory", cwd, "2:implementer", "--no-worktree", "demo task"], {});
    assert.equal(parsed.workingDirectory, cwd);
    assert.equal(parsed.explicitWorkingDirectory, true);
    assert.deepEqual(parsed.remainingArgs, ["2:implementer", "--no-worktree", "demo task"]);
    assert.equal(resolveTeamCommandCwd(parsed), cwd);

    const envParsed = parseTeamWorkingDirectoryArgs(["status", "demo"], { OMAGY_WORKING_DIRECTORY: cwd });
    assert.equal(envParsed.workingDirectory, cwd);
    assert.equal(envParsed.explicitWorkingDirectory, true);
    assert.deepEqual(envParsed.remainingArgs, ["status", "demo"]);
    assert.equal(resolveTeamCommandCwd(envParsed), cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team command fails closed for implicit Antigravity scratch cwd", () => {
  const scratch = join(homedir(), ".gemini", "antigravity-cli", "scratch", "slash-team");
  assert.equal(isAntigravityScratchPath(scratch), true);
  assertThrows(
    () => resolveTeamCommandCwd({ workingDirectory: scratch, explicitWorkingDirectory: false, remainingArgs: ["2:implementer", "demo"] }),
    /team_requires_project_working_directory/,
  );
  assert.equal(resolveTeamCommandCwd({ workingDirectory: scratch, explicitWorkingDirectory: true, remainingArgs: ["2:implementer", "demo"] }), scratch);
});

test("team state uses OMX-style manifest and monitor paths", async () => {
  const cwd = await tempDir("team-layout");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    assert.equal(manifestPath(cwd, "demo").endsWith("/manifest.v2.json"), true);
    assert.equal(existsSync(manifestPath(cwd, "demo")), true);
    assert.equal(monitorSnapshotPath(cwd, "demo").endsWith("/monitor/snapshot.json"), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team api update-task, worker identity, shutdown request, idle state, stall state, and approvals are structured", async () => {
  const cwd = await tempDir("team-api-contract");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    const created = await createTask(cwd, "demo", { subject: "s", description: "d", owner: "worker-1" });
    const updated = await executeTeamApiOperation("update-task", {
      team_name: "demo",
      task_id: created.id,
      patch: { subject: "updated", requires_code_change: false },
    }, cwd);
    assert.equal(updated.ok, true);
    if (updated.ok) assert.equal((updated.data.task as { subject: string }).subject, "updated");

    const identity = await executeTeamApiOperation("write-worker-identity", {
      team_name: "demo",
      worker: "worker-1",
      identity: { role: "reviewer", working_dir: "/tmp/worker-1" },
    }, cwd);
    assert.equal(identity.ok, true);
    if (identity.ok) {
      assert.equal((identity.data.identity as { role: string }).role, "reviewer");
      assert.equal((identity.data.identity as { worker_cli: string }).worker_cli, "agy");
    }
    const config = await readTeamConfig(cwd, "demo");
    assert.equal(config?.workers[0]?.role, "reviewer");

    const approval = await executeTeamApiOperation("write-task-approval", { team_name: "demo", task_id: created.id, approved: true, approved_by: "leader-fixed" }, cwd);
    assert.equal(approval.ok, true);
    const rereadApproval = await executeTeamApiOperation("read-task-approval", { team_name: "demo", task_id: created.id }, cwd);
    assert.equal(rereadApproval.ok, true);
    if (rereadApproval.ok) assert.equal((rereadApproval.data.approval as { approved: boolean }).approved, true);

    const shutdown = await executeTeamApiOperation("write-shutdown-request", { team_name: "demo", requested_by: "leader-fixed", force: false, reason: "test" }, cwd);
    assert.equal(shutdown.ok, true);
    const ack = await executeTeamApiOperation("write-shutdown-ack", { team_name: "demo", worker: "worker-1", reason: "done" }, cwd);
    assert.equal(ack.ok, true);
    const rereadShutdown = await executeTeamApiOperation("read-shutdown-ack", { team_name: "demo" }, cwd);
    assert.equal(rereadShutdown.ok, true);
    if (rereadShutdown.ok) assert.equal((rereadShutdown.data.request as { reason: string }).reason, "test");
    const rereadAck = await executeTeamApiOperation("read-shutdown-ack", { team_name: "demo", worker: "worker-1" }, cwd);
    assert.equal(rereadAck.ok, true);
    if (rereadAck.ok) assert.equal((rereadAck.data.ack as { status: string }).status, "acknowledged");

    const idle = await executeTeamApiOperation("read-idle-state", { team_name: "demo" }, cwd);
    assert.equal(idle.ok, true);
    const stall = await executeTeamApiOperation("read-stall-state", { team_name: "demo" }, cwd);
    assert.equal(stall.ok, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("agy worker prompt includes required team API protocol", () => {
  const prompt = buildAgyWorkerPrompt({
    teamName: "demo",
    workerName: "worker-1",
    role: "implementer",
    stateRoot: "/tmp/state/team/demo",
    leaderCwd: "/tmp/repo",
  });
  assert.match(prompt, /ACK worker-1 ready/);
  assert.match(prompt, /Context snapshot:/);
  assert.match(prompt, /Worker instructions:/);
  assert.match(prompt, /omagy team api claim-task/);
  assert.match(prompt, /omagy team api transition-task-status/);
  assert.match(prompt, /Do not directly edit \.omagy state JSON/);
});

test("team tmux preflight detects duplicate hud watch panes before splitting workers", async () => {
  const cwd = await tempDir("team-hud-preflight");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  list-panes) printf '%s\\tomagy hud --watch\\tomagy\\n%s\\tomagy hud --watch\\tomagy\\n%s\\tagy\\tagy\\n' '%1' '%2' '%3'; exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    const env = { ...process.env, TMUX_BINARY: fakeTmux };
    assert.deepEqual(listHudWatchPanes(env), ["%1", "%2"]);
    assertThrows(() => assertNoDuplicateHudWatchPanes(env), /team_hud_preflight_duplicate_watch_panes:%1,%2/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("from-plan maps resolved handoff to team start parameters", () => {
  const start = resolveTeamStartFromPlan({
    ok: true,
    status: "resolved",
    hint: {
      mode: "team",
      command: "/omagy:team 2:reviewer \"Execute approved plan\"",
      task: "Execute approved plan",
      source_path: ".omagy/plans/prd-20260522T010203Z-demo.md",
      test_spec_paths: [".omagy/plans/test-spec-20260522T010203Z-demo.md"],
      deep_interview_spec_paths: [".omagy/specs/deep-interview-20260522T010203Z-demo.md"],
      worker_count: 2,
      agent_type: "reviewer",
    },
  });
  assert.equal(start.task, "Execute approved plan");
  assert.equal(start.workerCount, 2);
  assert.equal(start.role, "reviewer");
  assert.deepEqual(start.approvedPlan, {
    source_path: ".omagy/plans/prd-20260522T010203Z-demo.md",
    test_spec_paths: [".omagy/plans/test-spec-20260522T010203Z-demo.md"],
    deep_interview_spec_paths: [".omagy/specs/deep-interview-20260522T010203Z-demo.md"],
    command: "/omagy:team 2:reviewer \"Execute approved plan\"",
    task: "Execute approved plan",
  });
});

test("from-plan fails closed for unresolved handoffs", () => {
  assertThrows(
    () => resolveTeamStartFromPlan({ ok: false, status: "absent", code: "planning_baseline_missing", error: "No PRD artifact found." }),
    /team_from_plan_planning_baseline_missing:No PRD artifact found\./,
  );
  assertThrows(
    () => resolveTeamStartFromPlan({ ok: false, status: "ambiguous", code: "handoff_hint_ambiguous", error: "Multiple visible team launch hints found." }),
    /team_from_plan_handoff_hint_ambiguous:Multiple visible team launch hints found\./,
  );
});

test("from-plan json failure uses structured envelope instead of stack trace", () => {
  const handoff = { ok: false, status: "absent", code: "handoff_hint_missing", error: "No visible team launch hint found." } as const;
  const envelope = buildTeamFromPlanBlockedEnvelope(
    new Error("team_from_plan_handoff_hint_missing:No visible team launch hint found."),
    handoff,
  );
  assert.deepEqual(envelope, {
    command: "omagy team from-plan",
    ok: false,
    status: "blocked",
    code: "team_from_plan_handoff_hint_missing",
    error: "No visible team launch hint found.",
    handoff,
  });
});

test("approved plan context is rendered into worker inbox", () => {
  const inbox = buildInitialInbox("demo", "worker-1", "Execute approved plan", "/tmp/state", {
    source_path: ".omagy/plans/prd-20260522T010203Z-demo.md",
    test_spec_paths: [".omagy/plans/test-spec-20260522T010203Z-demo.md"],
    deep_interview_spec_paths: [],
    command: "/omagy:team 2:implementer \"Execute approved plan\"",
    task: "Execute approved plan",
  });
  assert.match(inbox, /Approved Plan Context/);
  assert.match(inbox, /\.omagy\/plans\/prd-20260522T010203Z-demo\.md/);
  assert.match(inbox, /\.omagy\/plans\/test-spec-20260522T010203Z-demo\.md/);
  assert.match(inbox, /omagy artifact read/);
  assert.match(inbox, /Leader-owned approved execution context/);
  assert.match(inbox, /worker_boundary: workers provide task\/evidence updates only/);
});

test("approved execution binding renders leader-owned plan completion guidance", () => {
  const section = renderLeaderOwnedApprovedExecutionSection({
    prd_path: ".omagy/plans/prd.md",
    task: "Execute approved plan",
    command: "/omagy:team 2:implementer \"Execute approved plan\"",
    test_spec_paths: [".omagy/plans/test-spec.md"],
    deep_interview_spec_paths: [],
    checkpoint_policy: "leader_owned_plan_completion",
  });
  assert.match(section ?? "", /Leader-owned approved execution context/);
  assert.match(section ?? "", /leader owns final plan completion/);
  assert.equal(/worker-owned/i.test(section ?? ""), false);
});

test("startTeam stores approved plan context in config", async () => {
  const cwd = await tempDir("team-approved-config");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  display-message) case \"$*\" in *pane_pid*) echo 12345 ;; *) echo 'sess:0 %1' ;; esac; exit 0 ;;",
      "  split-window) echo '%2'; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n%s\\t0\\n' '%1' '%2'; exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    const approvedPlan = {
      source_path: ".omagy/plans/prd-20260522T010203Z-demo.md",
      test_spec_paths: [".omagy/plans/test-spec-20260522T010203Z-demo.md"],
      deep_interview_spec_paths: [],
      command: "/omagy:team 1:implementer \"Execute approved plan\"",
      task: "Execute approved plan",
    };
    const runtime = await startTeam("Execute approved plan", {
      cwd,
      workerCount: 1,
      env: { ...process.env, TMUX_BINARY: fakeTmux, TMUX_PANE: "%1", OMAGY_LEADER_PANE_ID: "%1" },
      approvedPlan,
      worktree: { enabled: false },
    });
    assert.deepEqual(runtime.config.approved_plan, approvedPlan);
    assert.match(runtime.config.context_snapshot_path ?? "", /^\.omagy\/context\/.+\.md$/);
    assert.match(runtime.config.worker_agents_path ?? "", /^\.omagy\/state\/team\/.+\/worker-agents\.md$/);
    const config = await readTeamConfig(cwd, runtime.teamName);
    assert.deepEqual(config?.approved_plan, approvedPlan);
    assert.equal(existsSync(approvedTeamExecutionBindingPath(cwd, runtime.teamName)), true);
    const binding = await readPersistedApprovedTeamExecutionBinding(cwd, runtime.teamName);
    assert.deepEqual(binding, {
      prd_path: ".omagy/plans/prd-20260522T010203Z-demo.md",
      task: "Execute approved plan",
      command: "/omagy:team 1:implementer \"Execute approved plan\"",
      test_spec_paths: [".omagy/plans/test-spec-20260522T010203Z-demo.md"],
      deep_interview_spec_paths: [],
      checkpoint_policy: "leader_owned_plan_completion",
    });
    const apiBinding = await executeTeamApiOperation("read-approved-execution", { team_name: runtime.teamName }, cwd);
    assert.equal(apiBinding.ok, true);
    if (apiBinding.ok) assert.equal((apiBinding.data.binding as { checkpoint_policy: string }).checkpoint_policy, "leader_owned_plan_completion");
    assert.equal(Boolean(config?.context_snapshot_path), true);
    assert.equal(Boolean(config?.worker_agents_path), true);
    const snapshot = await readFile(join(cwd, config?.context_snapshot_path ?? ""), "utf8");
    assert.match(snapshot, /Team Context Snapshot/);
    assert.match(snapshot, /Execute approved plan/);
    const workerAgents = await readFile(join(cwd, config?.worker_agents_path ?? ""), "utf8");
    assert.match(workerAgents, /Omagy Team Worker Instructions/);
    assert.match(workerAgents, /Context snapshot:/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("monitor dispatches mailbox messages state-first without duplicating mailbox", async () => {
  const cwd = await tempDir("team-monitor-dispatch");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n' '%2'; exit 0 ;;",
      "  send-keys) exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    await initTeamState("demo", "demo task", "implementer", 1, cwd, { workerPanes: [{ worker: "worker-1", paneId: "%2", pid: 12345 }] });
    const message = await sendMessage(cwd, "demo", "leader-fixed", "worker-1", "please continue");

    await monitorTeam("demo", cwd, { ...process.env, TMUX_BINARY: fakeTmux });
    await monitorTeam("demo", cwd, { ...process.env, TMUX_BINARY: fakeTmux });

    const mailbox = await readMailbox(cwd, "demo", "worker-1");
    assert.equal(mailbox.messages.length, 1);
    assert.equal(mailbox.messages[0]?.message_id, message.message_id);
    assert.match(mailbox.messages[0]?.notified_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
    const dispatches = await listDispatchRequests(cwd, "demo");
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]?.message_id, message.message_id);
    assert.equal(dispatches[0]?.status, "notified");
    const delivery = await executeTeamApiOperation("read-delivery-log", { team_name: "demo" }, cwd);
    assert.equal(delivery.ok, true);
    if (delivery.ok) assert.equal((delivery.data.entries as unknown[]).length >= 2, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team api exposes inspect and diagnose operations", async () => {
  const cwd = await tempDir("team-scale-inspect");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    const inspect = await executeTeamApiOperation("inspect-pane-status", { team_name: "demo" }, cwd);
    assert.equal(inspect.ok, true);
    if (inspect.ok) {
      const payload = inspect.data.inspect as { worker_paths: unknown[]; delivery_log: string };
      assert.equal(payload.worker_paths.length, 1);
      assert.match(payload.delivery_log, /delivery-log\.jsonl$/);
    }
    const diagnosis = await executeTeamApiOperation("diagnose-team", { team_name: "demo" }, cwd);
    assert.equal(diagnosis.ok, true);
    if (diagnosis.ok) assert.equal((diagnosis.data.diagnosis as { team_name: string }).team_name, "demo");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team worker model contract normalizes agy launch args and role reasoning", () => {
  assert.deepEqual(parseTeamWorkerLaunchArgs(["--model", "gemini-3-pro", "--reasoning-effort=high", "--foo"]), {
    passthrough: ["--foo"],
    model: "gemini-3-pro",
    reasoningEffort: "high",
  });
  const verifier = resolveWorkerModelContract({
    role: "verifier",
    env: {},
  });
  assert.equal(verifier.reasoning_effort, "medium");
  assert.deepEqual(verifier.launch_args, []);
  assertThrows(
    () => resolveWorkerModelContract({ role: "verifier", env: { OMAGY_TEAM_WORKER_LAUNCH_ARGS: "--model gemini-3-flash" } }),
    /unsupported_agy_worker_model_args:--model gemini-3-flash/,
  );
  assert.deepEqual(resolveWorkerModelContract({
    role: "verifier",
    env: { OMAGY_TEAM_WORKER_LAUNCH_ARGS: "--model gemini-3-flash --reasoning-effort high", OMAGY_TEAM_ALLOW_AGY_MODEL_ARGS: "1" },
  }).launch_args, ["--model", "gemini-3-flash", "--reasoning-effort", "high"]);
});

test("repo-aware team decomposition reserves verification lane and records path hints", async () => {
  const cwd = await tempDir("team-decomposition");
  try {
    await writeFile(join(cwd, "README.md"), "hello\n", "utf8");
    const plan = buildRepoAwareTeamExecutionPlan({
      task: "Update README.md and package.json",
      workerCount: 3,
      role: "implementer",
      cwd,
    });
    assert.equal(plan.workerCount, 3);
    assert.equal(plan.tasks.length, 3);
    assert.equal(plan.tasks[2]?.role, "verifier");
    assert.equal(plan.tasks[0]?.file_paths?.includes("README.md"), true);
    assert.equal(plan.metadata.ready_lane_count, 2);
    assert.equal(plan.metadata.useful_lane_count, 3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team DAG handoff parses sidecar, preserves dependencies, and drives allocation", async () => {
  const cwd = await tempDir("team-dag-sidecar");
  try {
    await writeFile(join(cwd, ".keep"), "x\n", "utf8");
    await mkdir(join(cwd, ".omagy", "plans"), { recursive: true });
    const prdPath = join(cwd, ".omagy", "plans", "prd-20260523T010203Z-team-demo.md");
    const testSpecPath = join(cwd, ".omagy", "plans", "test-spec-20260523T010203Z-team-demo.md");
    await writeFile(prdPath, "# Team Demo\n", "utf8");
    await writeFile(testSpecPath, "# Test Spec\n", "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "team-dag-20260523T010203Z-team-demo.json"), JSON.stringify({
      schema_version: 1,
      plan_slug: "20260523T010203Z-team-demo",
      source_prd: "prd-20260523T010203Z-team-demo.md",
      worker_policy: { requested_count: 2, count_source: "plan-suggested", max_count: 4 },
      nodes: [
        {
          id: "impl",
          subject: "Implement team board model",
          description: "Add packages/cli/src/team/board.ts",
          role: "implementer",
          lane: "implementation",
          filePaths: ["packages/cli/src/team/board.ts"],
          domains: ["team"],
          requires_code_change: true,
          acceptance: ["board state can be listed"],
        },
        {
          id: "verify",
          subject: "Verify team board model",
          description: "Write and run team board tests",
          depends_on: ["impl"],
          requires_code_change: false,
        },
      ],
    }), "utf8");

    const resolution = readTeamDagHandoffForPlan(cwd, ".omagy/plans/prd-20260523T010203Z-team-demo.md");
    assert.equal(resolution.source, "sidecar");
    assert.equal(resolution.dag?.nodes.length, 2);

    const plan = buildRepoAwareTeamExecutionPlan({
      cwd,
      task: "Execute approved team demo plan",
      workerCount: 3,
      explicitWorkerCount: false,
      role: "implementer",
      approvedPlanPath: ".omagy/plans/prd-20260523T010203Z-team-demo.md",
    });
    assert.equal(plan.workerCount, 2);
    assert.equal(plan.metadata.decomposition_source, "dag_sidecar");
    assert.equal(plan.metadata.worker_count_source, "plan-suggested");
    assert.equal(plan.tasks.length, 2);
    assert.equal(plan.tasks[1]?.symbolic_depends_on?.[0], "impl");
    assert.equal(plan.tasks[1]?.requires_code_change, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team DAG handoff parses markdown and fails closed for invalid graph", async () => {
  const cwd = await tempDir("team-dag-markdown");
  try {
    await mkdir(join(cwd, ".omagy", "plans"), { recursive: true });
    const prd = ".omagy/plans/prd-20260523T010203Z-team-demo.md";
    await writeFile(join(cwd, prd), [
      "# Team Demo",
      "",
      "## Team DAG Handoff",
      "```json",
      JSON.stringify({
        schema_version: 1,
        plan_slug: "20260523T010203Z-team-demo",
        nodes: [{ id: "docs", subject: "Update README", description: "Update README.md" }],
      }),
      "```",
      "",
    ].join("\n"), "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "test-spec-20260523T010203Z-team-demo.md"), "# Test Spec\n", "utf8");
    const markdown = readTeamDagHandoffForPlan(cwd, prd);
    assert.equal(markdown.source, "markdown");
    assert.equal(markdown.dag?.nodes[0]?.id, "docs");

    assertThrows(() => parseTeamDagHandoff({
      schema_version: 1,
      nodes: [
        { id: "a", subject: "A", description: "A", depends_on: ["b"] },
        { id: "b", subject: "B", description: "B", depends_on: ["a"] },
      ],
    }), /cycle detected/);
    assertThrows(() => parseTeamDagHandoff({
      schema_version: 1,
      nodes: [{ id: "a", subject: "A", description: "A", depends_on: ["missing"] }],
    }), /depends on unknown node/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("startTeam creates DAG-dependent tasks and maps node ids to task ids", async () => {
  const cwd = await tempDir("team-dag-runtime");
  try {
    await mkdir(join(cwd, ".omagy", "plans"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "plans", "prd-20260523T010203Z-team-demo.md"), "# Team Demo\n", "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "test-spec-20260523T010203Z-team-demo.md"), "# Test Spec\n", "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "team-dag-20260523T010203Z-team-demo.json"), JSON.stringify({
      schema_version: 1,
      plan_slug: "20260523T010203Z-team-demo",
      worker_policy: { requested_count: 2, count_source: "plan-suggested" },
      nodes: [
        { id: "impl", subject: "Implement thing", description: "Implement thing", role: "implementer" },
        { id: "verify", subject: "Verify thing", description: "Verify thing", depends_on: ["impl"], requires_code_change: false },
      ],
    }), "utf8");
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  display-message) case \"$*\" in *pane_pid*) echo 12345 ;; *) echo 'sess:0 %1' ;; esac; exit 0 ;;",
      "  split-window) case \"$*\" in *worker-1*) echo '%2' ;; *) echo '%3' ;; esac; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n%s\\t0\\n%s\\t0\\n' '%1' '%2' '%3'; exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    const runtime = await startTeam("Execute approved plan", {
      cwd,
      workerCount: 3,
      explicitWorkerCount: false,
      env: { ...process.env, TMUX_BINARY: fakeTmux, TMUX_PANE: "%1", OMAGY_LEADER_PANE_ID: "%1" },
      approvedPlan: {
        source_path: ".omagy/plans/prd-20260523T010203Z-team-demo.md",
        test_spec_paths: [".omagy/plans/test-spec-20260523T010203Z-team-demo.md"],
        deep_interview_spec_paths: [],
        command: "/omagy:team from-plan",
        task: "Execute approved plan",
      },
      worktree: { enabled: false },
    });
    const tasks = await listTasks(cwd, runtime.teamName);
    assert.equal(runtime.config.worker_count, 2);
    assert.equal(tasks.length, 2);
    assert.equal(tasks[1]?.status, "blocked");
    assert.deepEqual(tasks[1]?.depends_on, [tasks[0]?.id]);
    assert.equal(runtime.config.decomposition?.node_id_to_task_id?.impl, tasks[0]?.id);
    assert.equal(runtime.config.decomposition?.task_hints?.[tasks[1]!.id]?.depends_on?.[0], tasks[0]?.id);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team runtime scale launches added workers and records task ownership", async () => {
  const cwd = await tempDir("team-runtime-scale");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  display-message) case \"$*\" in *pane_pid*) echo 12345 ;; *) echo 'sess:0 %1' ;; esac; exit 0 ;;",
      "  split-window) echo '%3'; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n%s\\t0\\n' '%1' '%3'; exit 0 ;;",
      "  capture-pane) echo '>'; exit 0 ;;",
      "  kill-pane|send-keys) exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    await initTeamState("demo", "demo task", "implementer", 1, cwd, { leaderPaneId: "%1" });
    const result = await scaleTeamRuntime("demo", 2, cwd, { ...process.env, TMUX_BINARY: fakeTmux, TMUX_PANE: "%1", OMAGY_LEADER_PANE_ID: "%1", OMAGY_TEAM_SKIP_READY_WAIT: "1" });
    assert.deepEqual(result.added_workers, ["worker-2"]);
    assert.equal(result.config.worker_count, 2);
    assert.equal(result.config.workers[1]?.pane_id, "%3");
    assert.equal(result.config.workers[1]?.assigned_tasks.length, 1);
    assert.equal(result.config.workers[1]?.reasoning_effort, "medium");
    assert.deepEqual(result.config.workers[1]?.worker_launch_args, []);
    const inbox = await readFile(join(cwd, ".omagy", "state", "team", "demo", "workers", "worker-2", "inbox.md"), "utf8");
    assert.match(inbox, /Worker instructions:/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team runtime scale-down blocks in-progress work unless forced and reassigns pending work", async () => {
  const cwd = await tempDir("team-runtime-scale-down");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n%s\\t0\\n' '%2' '%3'; exit 0 ;;",
      "  kill-pane) exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    await initTeamState("demo", "demo task", "implementer", 2, cwd, {
      leaderPaneId: "%1",
      workerPanes: [
        { worker: "worker-1", paneId: "%2", pid: 1001 },
        { worker: "worker-2", paneId: "%3", pid: 1002 },
      ],
    });
    const active = await createTask(cwd, "demo", { subject: "active", description: "d", owner: "worker-2" });
    await updateTask(cwd, "demo", active.id, { status: "in_progress" });
    await assertRejects(
      () => scaleTeamRuntime("demo", 1, cwd, { ...process.env, TMUX_BINARY: fakeTmux }),
      /scale_down_blocked:in_progress=/,
    );
    const forced = await scaleTeamRuntime("demo", 1, cwd, { ...process.env, TMUX_BINARY: fakeTmux }, { force: true });
    assert.equal(forced.config.worker_count, 1);
    assert.deepEqual(forced.removed_workers, ["worker-2"]);
    assert.deepEqual(forced.reassigned_tasks, [{ task_id: active.id, from_worker: "worker-2", to_worker: "worker-1" }]);
    assert.equal((await readTask(cwd, "demo", active.id))?.owner, "worker-1");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("monitor writes OMX-style idle and stall state", async () => {
  const cwd = await tempDir("team-monitor-state");
  try {
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  -V) echo 'tmux 3.4'; exit 0 ;;",
      "  list-panes) printf '%s\\t0\\n%s\\t0\\n' '%2' '%3'; exit 0 ;;",
      "  send-keys) exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    await initTeamState("demo", "demo task", "implementer", 2, cwd, {
      workerPanes: [
        { worker: "worker-1", paneId: "%2", pid: 1001 },
        { worker: "worker-2", paneId: "%3", pid: 1002 },
      ],
    });
    const task = await createTask(cwd, "demo", { subject: "stale work", description: "d", owner: "worker-1" });
    await writeWorkerStatus(cwd, "demo", "worker-1", { state: "working", current_task_id: task.id, updated_at: new Date().toISOString() });
    await writeWorkerStatus(cwd, "demo", "worker-2", { state: "idle", updated_at: new Date().toISOString() });
    await updateWorkerHeartbeat(cwd, "demo", "worker-1", {
      pid: 1001,
      turn_count: 1,
      alive: true,
      last_turn_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    await updateWorkerHeartbeat(cwd, "demo", "worker-2", {
      pid: 1002,
      turn_count: 3,
      alive: true,
      last_turn_at: new Date().toISOString(),
    });

    await monitorTeam("demo", cwd, { ...process.env, TMUX_BINARY: fakeTmux });

    const idle = await readIdleState(cwd, "demo");
    assert.equal(idle.idle_worker_count, 1);
    assert.deepEqual(idle.idle_workers, ["worker-2"]);
    assert.deepEqual(idle.non_idle_workers, ["worker-1"]);
    assert.equal(idle.all_workers_idle, false);
    assert.equal(idle.tasks.non_terminal.includes(task.id), true);

    const stall = await readStallState(cwd, "demo");
    assert.equal(stall.team_stalled, true);
    assert.equal(stall.leader_stale, true);
    assert.equal(stall.reminder_intent, "stalled-unblock");
    assert.deepEqual(stall.stalled_workers, ["worker-1"]);
    assert.equal(stall.attention_reasons.includes("stale_workers_with_non_terminal_tasks"), true);
    assert.equal(stall.pending_messages, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team progress evidence API includes current-task baseline updates", async () => {
  const cwd = await tempDir("team-progress-evidence");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    upsertCurrentTaskBaseline(cwd, {
      branch_name: "omagy/demo/worker-1",
      worktree_path: join(cwd, ".omagy", "team", "demo", "worktrees", "worker-1"),
      team_name: "demo",
      worker_name: "worker-1",
      status: "active",
    });
    const baseline = await executeTeamApiOperation("read-current-task-baseline", { team_name: "demo" }, cwd);
    assert.equal(baseline.ok, true);
    if (baseline.ok) assert.equal((baseline.data.baseline as { tasks: unknown[] }).tasks.length, 1);
    const progress = await executeTeamApiOperation("read-progress-evidence", { team_name: "demo" }, cwd);
    assert.equal(progress.ok, true);
    if (progress.ok) {
      assert.equal(typeof progress.data.latest_progress_ms, "number");
      assert.match(String(progress.data.latest_progress_at), /^\d{4}-\d{2}-\d{2}T/);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("worker worktree lifecycle records current-task baseline", async () => {
  const cwd = await tempGitRepo("team-worktree-baseline");
  try {
    const plan = planWorkerWorktree({ cwd, teamName: "demo", workerName: "worker-1" });
    const created = ensureWorkerWorktree(plan);
    const baseline = readCurrentTaskBaseline(cwd);
    assert.equal(baseline.tasks.length, 1);
    assert.equal(baseline.tasks[0]?.branch_name, created.branchName);
    assert.equal(baseline.tasks[0]?.status, "active");
    assert.equal(baseline.tasks[0]?.worker_name, "worker-1");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team reminder intents and idle pane detection match OMX semantics", () => {
  assert.equal(resolveLeaderNudgeIntent("new_mailbox_message"), "pending-mailbox-review");
  assert.equal(resolveLeaderNudgeIntent("all_workers_idle"), "followup-relaunch");
  assert.equal(resolveLeaderNudgeIntent("all_workers_idle", { leaderActionState: "done_waiting_on_leader" }), "done-review-or-shutdown");
  assert.equal(resolveLeaderNudgeIntent("stale_workers_with_non_terminal_tasks"), "stalled-unblock");
  assert.equal(DEFAULT_NUDGE_CONFIG.message.includes("read your inbox/mailbox"), true);
  assert.equal(isPaneIdleCapture(">\n? for shortcuts"), true);
  assert.equal(paneHasActiveTask("● Bash(npm test)\nRunning..."), true);
  assert.equal(isPaneIdleCapture("● Bash(npm test)\nRunning...\n>"), false);
});

test("idle nudge tracker never nudges leader and nudges idle worker panes once ready", async () => {
  const cwd = await tempDir("team-idle-nudge");
  try {
    const log = join(cwd, "tmux.log");
    const fakeTmux = join(cwd, "tmux");
    await writeFile(fakeTmux, [
      "#!/bin/sh",
      `LOG=${JSON.stringify(log)}`,
      "case \"$1\" in",
      "  capture-pane) echo '>'; exit 0 ;;",
      "  send-keys) echo \"$*\" >> \"$LOG\"; exit 0 ;;",
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"));
    const chmodResult = spawnSync("chmod", ["755", fakeTmux], { encoding: "utf8" });
    assert.equal(chmodResult.status, 0);
    const tracker = new NudgeTracker({ delayMs: 0, maxCount: 1, scanIntervalMs: 0, message: "nudge" });
    assert.deepEqual(tracker.checkAndNudge(["%1"], "%1", { ...process.env, TMUX_BINARY: fakeTmux }), []);
    assert.deepEqual(tracker.checkAndNudge(["%2"], "%1", { ...process.env, TMUX_BINARY: fakeTmux }), ["%2"]);
    assert.deepEqual(tracker.checkAndNudge(["%2"], "%1", { ...process.env, TMUX_BINARY: fakeTmux }), []);
    const sent = await readFile(log, "utf8");
    assert.match(sent, /%2/);
    assert.equal(tracker.totalNudges, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team runtime imports the team-ops facade instead of private state", async () => {
  const cwd = await tempDir("team-import-boundary");
  try {
    const files = ["runtime.ts", "api.ts", "command.ts", "commit-hygiene.ts"];
    for (const file of files) {
      const source = await readFile(join(process.cwd(), "packages", "cli", "src", "team", file), "utf8");
      assert.equal(source.includes('from "./state.js"'), false, file);
      assert.equal(source.includes('from "./team-ops.js"'), true, file);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("worker worktree planning creates per-worker branch worktree and rejects dirty reuse", async () => {
  const cwd = await tempGitRepo("team-worktree");
  try {
    const plan = planWorkerWorktree({ cwd, teamName: "demo", workerName: "worker-1" });
    assert.equal(plan.branchName, "omagy/demo/worker-1");
    assert.match(plan.worktreePath, /\.omagy\/team\/demo\/worktrees\/worker-1$/);

    const created = ensureWorkerWorktree(plan);
    assert.equal(created.created, true);
    assert.equal(existsSync(created.worktreePath), true);

    const reused = ensureWorkerWorktree(plan);
    assert.equal(reused.reused, true);

    await writeFile(join(created.worktreePath, "DIRTY.txt"), "dirty\n", "utf8");
    let failed = false;
    try {
      ensureWorkerWorktree(plan);
    } catch (error) {
      failed = /worktree_dirty/.test((error as Error).message);
    }
    assert.equal(failed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("rebalance assigns reclaimed dependency-ready work to live idle worker", () => {
  const decisions = buildRebalanceDecisions({
    reclaimedTaskIds: ["2"],
    tasks: [
      { id: "1", subject: "base", description: "done", status: "completed", created_at: "2026-01-01T00:00:00.000Z", version: 1 },
      { id: "2", subject: "tests", description: "run tests", status: "pending", depends_on: ["1"], role: "verifier", created_at: "2026-01-01T00:00:01.000Z", version: 1 },
    ],
    workers: [
      { name: "worker-1", alive: false, status: { state: "unknown", updated_at: "2026-01-01T00:00:00.000Z" } },
      { name: "worker-2", role: "verifier", alive: true, status: { state: "idle", updated_at: "2026-01-01T00:00:00.000Z" } },
    ],
  });
  assert.deepEqual(decisions, [{ type: "assign", taskId: "2", workerName: "worker-2", reason: "reclaimed work is ready; matches worker role verifier" }]);
});

test("commit hygiene ledger dedupes operational entries and builds leader context", async () => {
  const cwd = await tempDir("commit-hygiene");
  try {
    const entry = {
      recorded_at: "2026-01-01T00:00:00.000Z",
      operation: "auto_checkpoint" as const,
      worker_name: "worker-1",
      status: "applied" as const,
      operational_commit: "abc123",
    };
    await appendTeamCommitHygieneEntries("demo", [entry, entry], cwd);
    const ledger = await readTeamCommitHygieneLedger("demo", cwd);
    assert.equal(ledger.entries.length, 1);
    const context = buildTeamCommitHygieneContext("demo", [], ledger);
    assert.equal(context.runtime_commits_are_scaffolding, true);
    assert.match(context.leader_finalization_prompt, /scaffolding/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
