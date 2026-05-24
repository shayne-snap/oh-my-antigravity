import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchGoalCommand, AUTORESEARCH_GOAL_HELP } from "../command.js";

async function withCwd<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-autoresearch-goal-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    return await run(cwd);
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
}

async function capture(run: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: string | number | undefined }> {
  let stdout = "";
  let stderr = "";
  const previousExitCode = process.exitCode;
  const previousStdoutWrite = process.stdout.write;
  const previousStderrWrite = process.stderr.write;
  process.exitCode = undefined;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    process.stdout.write = previousStdoutWrite;
    process.stderr.write = previousStderrWrite;
    process.exitCode = previousExitCode;
  }
}

test("autoresearch-goal help documents professor-critic gate and agy artifact adapter", () => {
  assert.match(AUTORESEARCH_GOAL_HELP, /professor-critic research workflow/i);
  assert.match(AUTORESEARCH_GOAL_HELP, /agy native goal APIs are not assumed/i);
  assert.match(AUTORESEARCH_GOAL_HELP, /passing professor-critic verdict/i);
  assert.match(AUTORESEARCH_GOAL_HELP, /\.omagy\/goals\/autoresearch/);
  assert.ok(!/codex/i.test(AUTORESEARCH_GOAL_HELP));
});

test("creates durable artifacts and emits truthful agy handoff", async () => {
  await withCwd(async (cwd) => {
    const created = await capture(() => autoresearchGoalCommand([
      "create",
      "--topic", "Map migration risk",
      "--rubric", "Professor critic must verify source citations and reject unsupported claims.",
      "--critic-command", "node scripts/critic.js",
    ]));
    assert.equal(created.exitCode, undefined);
    assert.match(created.stdout, /autoresearch goal created: map-migration-risk/);

    const started = await capture(() => autoresearchGoalCommand(["start", "--slug", "map-migration-risk"]));
    assert.match(started.stdout, /OMAGY AUTORESEARCH GOAL HANDOFF/);
    assert.match(started.stdout, /agy native goal API is not assumed/);
    assert.match(started.stdout, /does not mutate hidden agy goal state/);
    assert.match(started.stdout, /omagy autoresearch-goal verdict/);
    assert.match(started.stdout, /node scripts\/critic\.js/);

    const mission = JSON.parse(await readFile(join(cwd, ".omagy/goals/autoresearch/map-migration-risk/mission.json"), "utf8")) as {
      status: string;
      critic_command: string;
      agy_goal_adapter: string;
      native_goal_parity: boolean;
    };
    assert.equal(mission.status, "in_progress");
    assert.equal(mission.critic_command, "node scripts/critic.js");
    assert.equal(mission.agy_goal_adapter, "artifact");
    assert.equal(mission.native_goal_parity, false);
  });
});

test("rejects missing values for value-taking flags", async () => {
  await withCwd(async () => {
    const result = await capture(() => autoresearchGoalCommand([
      "create",
      "--topic", "Map risk",
      "--rubric",
      "--slug", "map-risk",
    ]));

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /Missing value for --rubric/);
  });
});

test("blocks completion until a passing professor-critic verdict is recorded", async () => {
  await withCwd(async (cwd) => {
    await capture(() => autoresearchGoalCommand([
      "create",
      "--topic", "Research flaky tests",
      "--rubric", "Professor critic requires reproduction evidence and a cited root cause.",
    ]));

    const premature = await capture(() => autoresearchGoalCommand(["complete", "--slug", "research-flaky-tests"]));
    assert.equal(premature.exitCode, 1);
    assert.match(premature.stderr, /Cannot complete autoresearch goal until professor-critic validation records verdict=pass/);

    await capture(() => autoresearchGoalCommand(["verdict", "--slug", "research-flaky-tests", "--verdict", "fail", "--evidence", "critic rejected missing reproduction logs"]));
    const stillBlocked = await capture(() => autoresearchGoalCommand(["complete", "--slug", "research-flaky-tests"]));
    assert.equal(stillBlocked.exitCode, 1);

    await capture(() => autoresearchGoalCommand([
      "verdict",
      "--slug", "research-flaky-tests",
      "--verdict", "pass",
      "--evidence", "critic approved report.md with reproduction logs and citations",
      "--artifact", ".omagy/specs/autoresearch-flaky-tests/report.md",
    ]));
    const completed = await capture(() => autoresearchGoalCommand(["complete", "--slug", "research-flaky-tests", "--evidence", "final audit passed", "--json"]));
    assert.equal(completed.exitCode, undefined);
    const parsed = JSON.parse(completed.stdout) as { mission: { status: string }; completion: { verdict: string; passed: boolean; summary: string } };
    assert.equal(parsed.mission.status, "complete");
    assert.equal(parsed.completion.verdict, "pass");
    assert.equal(parsed.completion.passed, true);
    assert.equal(parsed.completion.summary, "final audit passed");

    const mission = JSON.parse(await readFile(join(cwd, ".omagy/goals/autoresearch/research-flaky-tests/mission.json"), "utf8")) as { status: string; completed_at?: string };
    assert.equal(mission.status, "complete");
    assert.match(mission.completed_at ?? "", /^\d{4}-\d{2}-\d{2}T/);

    const lateVerdict = await capture(() => autoresearchGoalCommand(["verdict", "--slug", "research-flaky-tests", "--verdict", "fail", "--evidence", "late critic rejection"]));
    assert.equal(lateVerdict.exitCode, 1);
    assert.match(lateVerdict.stderr, /already complete/);
  });
});

test("blocked verdict behaves like fail until a pass replaces it", async () => {
  await withCwd(async () => {
    await capture(() => autoresearchGoalCommand([
      "create",
      "--topic", "Research private API limits",
      "--rubric", "Professor critic requires official evidence or an explicit blocker.",
      "--slug", "api-limits",
    ]));

    await capture(() => autoresearchGoalCommand([
      "verdict",
      "--slug", "api-limits",
      "--verdict", "blocked",
      "--evidence", "official docs are behind unavailable auth",
    ]));
    const blockedComplete = await capture(() => autoresearchGoalCommand(["complete", "--slug", "api-limits"]));
    assert.equal(blockedComplete.exitCode, 1);
    assert.match(blockedComplete.stderr, /verdict=pass/);

    await capture(() => autoresearchGoalCommand([
      "verdict",
      "--slug", "api-limits",
      "--verdict", "pass",
      "--summary", "critic approved fallback evidence path",
      "--evidence", "critic approved public docs plus explicit source gap",
    ]));
    const completed = await capture(() => autoresearchGoalCommand(["complete", "--slug", "api-limits", "--json"]));
    assert.equal(completed.exitCode, undefined);
    const parsed = JSON.parse(completed.stdout) as { completion: { summary: string; verdict: string } };
    assert.equal(parsed.completion.summary, "critic approved fallback evidence path");
    assert.equal(parsed.completion.verdict, "pass");
  });
});

test("optional host goal snapshot must match when provided", async () => {
  await withCwd(async (cwd) => {
    await capture(() => autoresearchGoalCommand([
      "create",
      "--topic", "Research host snapshots",
      "--rubric", "Professor critic requires concrete citations.",
    ]));
    await capture(() => autoresearchGoalCommand(["verdict", "--slug", "research-host-snapshots", "--verdict", "pass", "--evidence", "critic approved cited report"]));

    const mismatch = await capture(() => autoresearchGoalCommand([
      "complete",
      "--slug", "research-host-snapshots",
      "--host-goal-json", '{"goal":{"objective":"Different","status":"complete"}}',
    ]));
    assert.equal(mismatch.exitCode, 1);
    assert.match(mismatch.stderr, /host goal objective/);

    const objective = [
      "Autoresearch goal: Research host snapshots",
      "",
      "Research methodology / professor-critic rubric:",
      "Professor critic requires concrete citations.",
      "",
      'Completion gate: record a passing professor-critic verdict with omagy autoresearch-goal verdict --slug research-host-snapshots --verdict pass --evidence "<critic artifact/evidence>", then run omagy autoresearch-goal complete --slug research-host-snapshots --evidence "<final audit evidence>".',
    ].join("\n");
    const complete = await capture(() => autoresearchGoalCommand([
      "complete",
      "--slug", "research-host-snapshots",
      "--host-goal-json", JSON.stringify({ goal: { objective, status: "complete" } }),
      "--json",
    ]));
    assert.equal(complete.exitCode, undefined);
    const completion = JSON.parse(await readFile(join(cwd, ".omagy/goals/autoresearch/research-host-snapshots/completion.json"), "utf8")) as {
      host_goal_snapshot?: { goal?: { objective?: string; status?: string } };
    };
    assert.equal(completion.host_goal_snapshot?.goal?.objective, objective);
    assert.equal(completion.host_goal_snapshot?.goal?.status, "complete");
  });
});
