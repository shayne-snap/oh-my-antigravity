import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performanceGoalCommand, PERFORMANCE_GOAL_HELP } from "../command.js";

async function withCwd<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-performance-goal-"));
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

test("performance-goal help documents evaluator gate and agy artifact adapter", () => {
  assert.match(PERFORMANCE_GOAL_HELP, /evaluator-gated performance optimization/i);
  assert.match(PERFORMANCE_GOAL_HELP, /agy native goal APIs are not assumed/i);
  assert.match(PERFORMANCE_GOAL_HELP, /passing evaluator checkpoint/i);
  assert.match(PERFORMANCE_GOAL_HELP, /\.omagy\/goals\/performance/);
});

test("creates artifacts and emits truthful agy handoff", async () => {
  await withCwd(async (cwd) => {
    const created = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce CLI startup latency by 20%",
      "--evaluator-command", "npm run perf:startup",
      "--evaluator-contract", "PASS when p95 improves by 20% and regression tests pass.",
      "--slug", "startup-latency",
    ]));
    assert.equal(created.exitCode, undefined);
    assert.match(created.stdout, /performance goal created: startup-latency/);

    const handoff = await capture(() => performanceGoalCommand(["start", "--slug", "startup-latency"]));
    assert.match(handoff.stdout, /OMAGY PERFORMANCE GOAL HANDOFF/);
    assert.match(handoff.stdout, /agy native goal API is not assumed/);
    assert.match(handoff.stdout, /omagy performance-goal checkpoint/);
    assert.match(handoff.stdout, /npm run perf:startup/);

    const state = JSON.parse(await readFile(join(cwd, ".omagy/goals/performance/startup-latency/state.json"), "utf8")) as { status: string; agy_goal_adapter: string; native_goal_parity: boolean };
    assert.equal(state.status, "in_progress");
    assert.equal(state.agy_goal_adapter, "artifact");
    assert.equal(state.native_goal_parity, false);
  });
});

test("blocks completion until evaluator validation passes", async () => {
  await withCwd(async () => {
    await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Improve hot path throughput",
      "--evaluator-command", "node bench.js",
      "--evaluator-contract", "PASS when throughput is above baseline and tests pass.",
      "--slug", "throughput",
    ]));

    const premature = await capture(() => performanceGoalCommand(["complete", "--slug", "throughput"]));
    assert.equal(premature.exitCode, 1);
    assert.match(premature.stderr, /Cannot complete performance goal until evaluator validation has a passing checkpoint/);

    await capture(() => performanceGoalCommand(["checkpoint", "--slug", "throughput", "--status", "fail", "--evidence", "benchmark regressed"]));
    const stillBlocked = await capture(() => performanceGoalCommand(["complete", "--slug", "throughput"]));
    assert.equal(stillBlocked.exitCode, 1);

    await capture(() => performanceGoalCommand(["checkpoint", "--slug", "throughput", "--status", "pass", "--evidence", "benchmark and tests passed"]));
    const completed = await capture(() => performanceGoalCommand(["complete", "--slug", "throughput", "--json"]));
    assert.equal(completed.exitCode, undefined);
    const parsed = JSON.parse(completed.stdout) as { state: { status: string } };
    assert.equal(parsed.state.status, "complete");
  });
});

test("rejects empty evaluator command and contract before creating artifacts", async () => {
  await withCwd(async (cwd) => {
    const missingCommand = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce startup latency",
      "--evaluator-command=",
      "--evaluator-contract", "PASS when p95 improves.",
      "--slug", "missing-command",
    ]));
    assert.equal(missingCommand.exitCode, 1);
    assert.match(missingCommand.stderr, /evaluator command is required/);

    const missingContract = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce startup latency",
      "--evaluator-command", "npm run perf",
      "--evaluator-contract=",
      "--slug", "missing-contract",
    ]));
    assert.equal(missingContract.exitCode, 1);
    assert.match(missingContract.stderr, /evaluator contract is required/);

    assert.equal(existsSync(join(cwd, ".omagy/goals/performance/missing-command/state.json")), false);
    assert.equal(existsSync(join(cwd, ".omagy/goals/performance/missing-contract/state.json")), false);
  });
});

test("supports evaluator contract files and force recreation", async () => {
  await withCwd(async (cwd) => {
    const contractPath = join(cwd, "contract.md");
    await writeFile(contractPath, "PASS when p95 startup latency improves by 20% and regression tests pass.\n", "utf8");
    const created = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce CLI startup latency",
      "--evaluator-command", "npm run perf:startup",
      "--evaluator-contract-file", contractPath,
      "--slug", "startup",
    ]));
    assert.equal(created.exitCode, undefined);
    const evaluator = await readFile(join(cwd, ".omagy/goals/performance/startup/evaluator.md"), "utf8");
    assert.match(evaluator, /PASS when p95 startup latency improves by 20%/);
    assert.ok(!evaluator.includes(contractPath));

    const duplicate = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce CLI startup latency differently",
      "--evaluator-command", "npm run perf:new",
      "--evaluator-contract", "PASS when new benchmark passes.",
      "--slug", "startup",
    ]));
    assert.equal(duplicate.exitCode, 1);
    assert.match(duplicate.stderr, /already exists/);

    const forced = await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce CLI startup latency differently",
      "--evaluator-command", "npm run perf:new",
      "--evaluator-contract", "PASS when new benchmark passes.",
      "--slug", "startup",
      "--force",
    ]));
    assert.equal(forced.exitCode, undefined);
    const state = JSON.parse(await readFile(join(cwd, ".omagy/goals/performance/startup/state.json"), "utf8")) as { objective: string; evaluator: { command: string } };
    assert.equal(state.objective, "Reduce CLI startup latency differently");
    assert.equal(state.evaluator.command, "npm run perf:new");
  });
});

test("optional host goal snapshot must match when provided", async () => {
  await withCwd(async () => {
    await capture(() => performanceGoalCommand([
      "create",
      "--objective", "Reduce allocations",
      "--evaluator-command", "node bench.js",
      "--evaluator-contract", "PASS when allocations fall and tests pass.",
      "--slug", "allocations",
    ]));
    await capture(() => performanceGoalCommand(["checkpoint", "--slug", "allocations", "--status", "pass", "--evidence", "bench pass"]));

    const mismatch = await capture(() => performanceGoalCommand([
      "complete",
      "--slug", "allocations",
      "--host-goal-json", '{"goal":{"objective":"Different","status":"complete"}}',
    ]));
    assert.equal(mismatch.exitCode, 1);
    assert.match(mismatch.stderr, /host goal objective/);

    const complete = await capture(() => performanceGoalCommand([
      "complete",
      "--slug", "allocations",
      "--host-goal-json", '{"goal":{"objective":"Reduce allocations","status":"complete"}}',
      "--json",
    ]));
    assert.equal(complete.exitCode, undefined);
  });
});
