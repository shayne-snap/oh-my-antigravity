import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addUltragoalGoal,
  checkpointUltragoal,
  createUltragoalPlan,
  reconcileHostGoalSnapshot,
  readUltragoalPlan,
  recordReviewBlockers,
  startNextUltragoal,
  steerUltragoal,
  summarizeUltragoalPlan,
  ULTRAGOAL_GOALS_PATH,
  UltragoalError,
} from "../artifacts.js";
import { ultragoalCommand } from "../command.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-ultragoal-${name}-`));
}

async function withCwd<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const old = process.cwd();
  process.chdir(cwd);
  try {
    return await fn();
  } finally {
    process.chdir(old);
  }
}

type ErrorClass = new (...args: any[]) => Error;

async function expectRejects(promise: Promise<unknown>, pattern: RegExp | ErrorClass): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (pattern instanceof RegExp) assert.match((error as Error).message, pattern);
    else assert.ok(error instanceof pattern);
    return;
  }
  throw new Error("expected promise to reject");
}

test("creates artifact-backed plan and starts next agy handoff", async () => {
  const cwd = await tempDir("create");
  try {
    const plan = await createUltragoalPlan({
      cwd,
      brief: "Ship the feature",
      goals: [
        { title: "Implement", objective: "Implement the feature." },
        { title: "Verify", objective: "Verify the feature." },
      ],
    });
    assert.equal(plan.native_goal_parity, false);
    assert.equal(plan.agy_goal_adapter, "artifact");
    assert.equal(plan.goal_mode, "aggregate");
    assert.equal(plan.goals.length, 2);
    assert.equal((await readFile(join(cwd, ULTRAGOAL_GOALS_PATH), "utf8")).includes('"G001-implement"'), true);

    const next = await startNextUltragoal(cwd);
    assert.equal(next.goal.id, "G001-implement");
    assert.equal(next.goal.attempt, 1);
    assert.match(next.handoff, /agy native goal API is not assumed/);
    assert.match(next.handoff, /Goal mode: aggregate/);
    assert.match(next.handoff, /\.omagy\/ultragoal\/goals\.json/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("final completion requires clean quality gate", async () => {
  const cwd = await tempDir("quality");
  try {
    await createUltragoalPlan({ cwd, brief: "One final goal" });
    const started = await startNextUltragoal(cwd);
    await expectRejects(
      checkpointUltragoal({ cwd, goalId: started.goal.id, status: "complete", evidence: "tests passed" }),
      /quality-gate/,
    );
    const plan = await checkpointUltragoal({
      cwd,
      goalId: started.goal.id,
      status: "complete",
      evidence: "tests passed and review clean",
      qualityGate: {
        cleanup: { status: "noop", evidence: "no edits" },
        verification: { status: "passed", commands: ["npm test"], evidence: "green" },
        codeReview: { recommendation: "APPROVE", architectStatus: "CLEAR", evidence: "clean" },
      },
    });
    assert.equal(plan.aggregate_completion?.status, "complete");
    assert.equal(summarizeUltragoalPlan(plan).aggregate_complete, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("steering is explicit and evidence backed", async () => {
    const cwd = await tempDir("steer");
  try {
    await createUltragoalPlan({ cwd, brief: "Base goal" });
    const rejected = await steerUltragoal(cwd, { kind: "add_subgoal", evidence: "", rationale: "needed", objective: "Investigate blocker" });
    assert.equal(rejected.accepted, false);
    assert.deepEqual(rejected.rejectedReasons, ["steering requires non-empty evidence"]);
    const result = await steerUltragoal(cwd, {
      kind: "add_subgoal",
      source: "finding",
      evidence: "new failing test",
      rationale: "blocker changes execution order",
      title: "Investigate blocker",
      objective: "Investigate and resolve the blocker.",
      after: { test: "red" },
      idempotencyKey: "steer-1",
      directiveText: JSON.stringify({ kind: "add_subgoal" }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.plan.goals.at(-1)?.id, "G002-investigate-blocker");
    assert.equal(result.plan.goals.at(-1)?.steering?.[0]?.source, "finding");
    const deduped = await steerUltragoal(cwd, {
      kind: "add_subgoal",
      evidence: "new failing test",
      rationale: "same directive",
      title: "Duplicate",
      objective: "Should not be added.",
      idempotencyKey: "steer-1",
    });
    assert.equal(deduped.deduped, true);
    assert.equal(deduped.plan.goals.length, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("review blockers append blocker-resolution goal instead of completing", async () => {
  const cwd = await tempDir("review-blockers");
  try {
    await createUltragoalPlan({ cwd, brief: "Base goal" });
    const started = await startNextUltragoal(cwd);
    const plan = await recordReviewBlockers({
      cwd,
      goalId: started.goal.id,
      title: "Resolve review blockers",
      objective: "Fix the requested changes and rerun review.",
      evidence: "code-review REQUEST CHANGES",
    });
    assert.equal(plan.goals[0]?.status, "review_blocked");
    assert.equal(plan.goals[1]?.status, "pending");
    assert.equal(plan.goals[1]?.id, "G002-resolve-review-blockers");
    assert.equal(plan.goals[1]?.supersedes?.[0], "G001-base-goal");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("CLI create-goals writes plan in current working directory", async () => {
  const cwd = await tempDir("cli");
  try {
    await withCwd(cwd, async () => {
      await ultragoalCommand(["create-goals", "--brief", "CLI brief", "--json"]);
      const plan = await readUltragoalPlan(cwd);
      assert.equal(plan.goals[0]?.id, "G001-cli-brief");
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("per-story mode, add-goal, metadata, and retries are durable", async () => {
  const cwd = await tempDir("metadata");
  try {
    const created = await createUltragoalPlan({
      cwd,
      brief: "Per story brief",
      goalMode: "per_story",
      goals: [{ title: "First story", objective: "Ship first story.", tokenBudget: 1200 }],
    });
    assert.equal(created.goal_mode, "per_story");
    assert.equal(created.goals[0]?.id, "G001-first-story");
    assert.equal(created.goals[0]?.token_budget, 1200);
    assert.equal(created.goals[0]?.attempt, 0);

    const added = await addUltragoalGoal({ cwd, title: "Second story", objective: "Ship second story.", tokenBudget: 800, evidence: "scope expanded" });
    assert.equal(added.goal.id, "G002-second-story");
    assert.equal(added.goal.token_budget, 800);

    const started = await startNextUltragoal(cwd);
    assert.equal(started.goal.id, "G001-first-story");
    assert.equal(started.goal.attempt, 1);
    const resumed = await startNextUltragoal(cwd);
    assert.equal(resumed.goal.attempt, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("host goal reconciliation rejects mismatched snapshots", async () => {
  const cwd = await tempDir("host-reconcile");
  try {
    const plan = await createUltragoalPlan({ cwd, brief: "Host reconciled goal" });
    const started = await startNextUltragoal(cwd);
    const ok = reconcileHostGoalSnapshot(
      { objective: plan.aggregate_objective, status: "active" },
      { expectedObjective: plan.aggregate_objective, allowedStatuses: ["active"] },
    );
    assert.equal(ok.ok, true);
    await expectRejects(
      checkpointUltragoal({
        cwd,
        goalId: started.goal.id,
        status: "blocked",
        evidence: "blocked waiting on dependency",
        hostGoalSnapshot: { objective: "different objective", status: "active" },
      }),
      /host goal objective/,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("repeated external authorization blockers require user decision", async () => {
  const cwd = await tempDir("external-blocker");
  try {
    await createUltragoalPlan({ cwd, brief: "Pull private image" });
    let started = await startNextUltragoal(cwd);
    await checkpointUltragoal({
      cwd,
      goalId: started.goal.id,
      status: "failed",
      evidence: "GHCR pull failed with 403; missing read packages credential is required",
    });
    started = await startNextUltragoal(cwd, true);
    const plan = await checkpointUltragoal({
      cwd,
      goalId: started.goal.id,
      status: "failed",
      evidence: "GHCR pull failed with 403; missing read packages credential is required",
    });
    assert.equal(plan.goals[0]?.status, "needs_user_decision");
    assert.equal(plan.goals[0]?.non_retriable, true);
    assert.match(plan.goals[0]?.required_external_decision ?? "", /read:packages/);
    await expectRejects(startNextUltragoal(cwd, true), /read:packages/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("needs_user_decision cannot be bypassed by completing an unrelated alternative goal", async () => {
  const cwd = await tempDir("blocked-alternative");
  try {
    await createUltragoalPlan({
      cwd,
      brief: "Resolve deployment",
      goals: [{ title: "Pull image", objective: "Pull the private GHCR image." }],
    });
    let started = await startNextUltragoal(cwd);
    await checkpointUltragoal({
      cwd,
      goalId: started.goal.id,
      status: "failed",
      evidence: "GHCR pull failed with 403; missing read packages credential is required",
    });
    started = await startNextUltragoal(cwd, true);
    await checkpointUltragoal({
      cwd,
      goalId: started.goal.id,
      status: "failed",
      evidence: "GHCR pull failed with 403; missing read packages credential is required",
    });

    const alternative = await addUltragoalGoal({
      cwd,
      title: "Use public image",
      objective: "Switch deployment to a public image.",
      evidence: "user chose public image alternative",
    });
    const deployGoal = await addUltragoalGoal({
      cwd,
      title: "Deploy",
      objective: "Deploy after image access is resolved.",
      evidence: "deployment remains in scope",
    });
    await checkpointUltragoal({
      cwd,
      goalId: alternative.goal.id,
      status: "complete",
      evidence: "public image path verified",
    });
    const deploy = await startNextUltragoal(cwd);
    assert.equal(deploy.goal.id, deployGoal.goal.id);
    await expectRejects(
      checkpointUltragoal({
        cwd,
        goalId: deploy.goal.id,
        status: "complete",
        evidence: "deployment smoke passed",
        qualityGate: {
          cleanup: { status: "noop", evidence: "no cleanup needed" },
          verification: { status: "passed", commands: ["deploy smoke"], evidence: "green" },
          codeReview: { recommendation: "APPROVE", architectStatus: "CLEAR", evidence: "clean" },
        },
      }),
      /needs_user_decision|user decision|external/,
    );

    const steered = await steerUltragoal(cwd, {
      kind: "mark_blocked_superseded",
      source: "user_prompt_submit",
      evidence: "user chose the public image alternative",
      rationale: "private GHCR access is no longer on the chosen path",
      targetGoalId: "G001-pull-image",
      idempotencyKey: "resolve-private-image-blocker",
    });
    assert.equal(steered.plan.goals[0]?.status, "superseded");
    const plan = await checkpointUltragoal({
      cwd,
      goalId: deploy.goal.id,
      status: "complete",
      evidence: "deployment smoke passed after blocker superseded",
      qualityGate: {
        cleanup: { status: "noop", evidence: "no cleanup needed" },
        verification: { status: "passed", commands: ["deploy smoke"], evidence: "green" },
        codeReview: { recommendation: "APPROVE", architectStatus: "CLEAR", evidence: "clean" },
      },
    });
    assert.equal(plan.aggregate_completion?.status, "complete");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("concurrent mutations keep unique goal ids and valid ledger json", async () => {
  const cwd = await tempDir("concurrent");
  try {
    await createUltragoalPlan({ cwd, brief: "Concurrent mutation brief" });
    const results = await Promise.all([
      addUltragoalGoal({ cwd, title: "Concurrent A", objective: "A.", evidence: "parallel A" }),
      addUltragoalGoal({ cwd, title: "Concurrent B", objective: "B.", evidence: "parallel B" }),
      steerUltragoal(cwd, {
        kind: "add_subgoal",
        evidence: "parallel steering",
        rationale: "exercise mutation lock",
        title: "Concurrent C",
        objective: "C.",
        idempotencyKey: "parallel-c",
      }),
    ]);
    const finalPlan = await readUltragoalPlan(cwd);
    const ids = finalPlan.goals.map((goal) => goal.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(finalPlan.goals.length, 4);
    assert.ok(results.length === 3);

    const ledger = await readFile(join(cwd, ".omagy", "ultragoal", "ledger.jsonl"), "utf8");
    const lines = ledger.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 4);
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("invalid plan shape fails closed", async () => {
  const cwd = await tempDir("invalid");
  try {
    await mkdir(join(cwd, ".omagy", "ultragoal"), { recursive: true });
    await writeFile(join(cwd, ULTRAGOAL_GOALS_PATH), "{}\n", "utf8");
    await expectRejects(readUltragoalPlan(cwd), UltragoalError);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
