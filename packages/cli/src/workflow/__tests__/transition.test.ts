import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { getStatePath } from "../../state/paths.js";
import { buildWorkflowTransitionError, evaluateWorkflowTransition, reconcileWorkflowTransition } from "../transition.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-${name}-`));
}

async function writeMode(cwd: string, mode: string, state: Record<string, unknown>): Promise<string> {
  const path = getStatePath(mode, cwd);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state), "utf8");
  return path;
}

test("workflow transition auto-completes deep-interview into team", async () => {
  const cwd = await tempDir("workflow-transition");
  try {
    const deepPath = await writeMode(cwd, "deep-interview", { active: true, current_phase: "questions" });
    const result = await reconcileWorkflowTransition(cwd, "team");
    assert.equal(result.transitionMessage, "mode transiting: deep-interview -> team");
    const state = JSON.parse(await readFile(deepPath, "utf8")) as { active?: boolean; current_phase?: string; transition_target_mode?: string };
    assert.equal(state.active, false);
    assert.equal(state.current_phase, "completed");
    assert.equal(state.transition_target_mode, "team");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow transition allows only approved peer overlaps", () => {
  assert.deepEqual(evaluateWorkflowTransition(["ralph"], "team").resultingModes, ["ralph", "team"]);
  assert.deepEqual(evaluateWorkflowTransition(["team"], "ralph").resultingModes, ["team", "ralph"]);
  assert.deepEqual(evaluateWorkflowTransition(["team"], "ultrawork").resultingModes, ["team", "ultrawork"]);
  assert.deepEqual(evaluateWorkflowTransition(["ultrawork"], "team").resultingModes, ["ultrawork", "team"]);
  assert.deepEqual(evaluateWorkflowTransition(["team"], "ultragoal").resultingModes, ["team", "ultragoal"]);
  assert.deepEqual(evaluateWorkflowTransition(["ultragoal"], "team").resultingModes, ["ultragoal", "team"]);

  assert.equal(evaluateWorkflowTransition(["ralph"], "ultrawork").allowed, false);
  assert.equal(evaluateWorkflowTransition(["ralph"], "ultragoal").allowed, false);
  assert.equal(evaluateWorkflowTransition(["ultrawork"], "ultragoal").allowed, false);
  assert.equal(evaluateWorkflowTransition(["review"], "ultrawork").allowed, false);
  assert.equal(evaluateWorkflowTransition(["plan"], "ultrawork").allowed, false);
  assert.equal(evaluateWorkflowTransition(["review"], "ultraqa").kind, "auto-complete");
  assert.equal(evaluateWorkflowTransition(["ultragoal"], "ultraqa").kind, "auto-complete");
  assert.equal(evaluateWorkflowTransition(["ralph"], "ultraqa").kind, "auto-complete");
  assert.equal(evaluateWorkflowTransition(["team"], "ultraqa").allowed, false);
  assert.equal(evaluateWorkflowTransition(["ultrawork"], "ultraqa").allowed, false);
  const denied = evaluateWorkflowTransition(["review"], "team");
  assert.equal(denied.allowed, false);
  assert.equal(denied.kind, "deny");
});

test("workflow transition auto-completes plan into ultragoal", async () => {
  const cwd = await tempDir("workflow-transition-ultragoal");
  try {
    const planPath = await writeMode(cwd, "plan", { active: true, current_phase: "complete" });
    const result = await reconcileWorkflowTransition(cwd, "ultragoal");
    assert.equal(result.transitionMessage, "mode transiting: plan -> ultragoal");
    const state = JSON.parse(await readFile(planPath, "utf8")) as { active?: boolean; transition_target_mode?: string };
    assert.equal(state.active, false);
    assert.equal(state.transition_target_mode, "ultragoal");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow transition preserves state on denied ultrawork overlap", async () => {
  const cwd = await tempDir("workflow-transition-deny");
  try {
    const ralphPath = await writeMode(cwd, "ralph", { active: true, current_phase: "executing", iteration: 1 });
    let failed = false;
    try {
      await reconcileWorkflowTransition(cwd, "ultrawork");
    } catch (error) {
      failed = /Unsupported workflow overlap: ralph \+ ultrawork/.test((error as Error).message);
    }
    assert.equal(failed, true);
    const state = JSON.parse(await readFile(ralphPath, "utf8")) as { active?: boolean; current_phase?: string; iteration?: number };
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "executing");
    assert.equal(state.iteration, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow transition error names CLI and MCP recovery surfaces", () => {
  const message = buildWorkflowTransitionError(["ralph"], "ultrawork");
  assert.match(message, /Cannot activate ultrawork: ralph active/);
  assert.match(message, /Unsupported workflow overlap: ralph \+ ultrawork/);
  assert.match(message, /omagy state clear --input/);
  assert.match(message, /omagy_state_clear/);
});
