import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

function cliPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "omagy.js");
}

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-${name}-`));
}

function run(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cliPath(), ...args], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function json<T>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

test("pipeline starts with OMX default stages and emits next stage instruction", async () => {
  const cwd = await tempDir("pipeline-start");
  try {
    const started = run(cwd, ["pipeline", "start", "ship feature", "--json"]);
    assert.equal(started.status, 0, started.stderr);
    const payload = json<{ state: { pipeline_stages: string[]; current_phase: string }; next_instruction: string }>(started.stdout);
    assert.deepEqual(payload.state.pipeline_stages, ["deep-interview", "ralplan", "ultragoal", "code-review", "ultraqa"]);
    assert.equal(payload.state.current_phase, "stage:deep-interview");
    assert.match(payload.next_instruction, /\/omagy:deep-interview/);

    const next = run(cwd, ["pipeline", "next", "--json"]);
    assert.equal(next.status, 0, next.stderr);
    assert.match(json<{ instruction: string }>(next.stdout).instruction, /record-stage/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("pipeline inserts conditional team stage from ultragoal artifacts and completes after gates", async () => {
  const cwd = await tempDir("pipeline-team");
  try {
    assert.equal(run(cwd, ["pipeline", "start", "team-worthy work", "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"deep-interview","status":"completed","artifacts":{"spec_path":".omagy/specs/spec.md"}}', "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"ralplan","status":"completed","artifacts":{"prd_path":".omagy/plans/prd.md","test_spec_path":".omagy/plans/test.md"}}', "--json"]).status, 0);
    const ultragoal = run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"ultragoal","status":"completed","artifacts":{"team_required":true}}', "--json"]);
    assert.equal(ultragoal.status, 0, ultragoal.stderr);
    assert.equal(json<{ current_stage: string }>(ultragoal.stdout).current_stage, "team");

    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"team","status":"completed","artifacts":{"team_report_path":".omagy/team/report.md"}}', "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"code-review","status":"completed","artifacts":{"review_verdict":{"final_recommendation":"APPROVE","architecture_status":"CLEAR"}}}', "--json"]).status, 0);
    const done = run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"ultraqa","status":"completed","artifacts":{"qa_verdict":{"clean":true}}}', "--json"]);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(json<{ state: { active: boolean; current_phase: string } }>(done.stdout).state.active, false);
    assert.equal(json<{ state: { active: boolean; current_phase: string } }>(done.stdout).state.current_phase, "complete");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("pipeline returns non-clean review to ralplan", async () => {
  const cwd = await tempDir("pipeline-review");
  try {
    assert.equal(run(cwd, ["pipeline", "start", "review loop", "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"deep-interview","status":"completed","artifacts":{}}', "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"ralplan","status":"completed","artifacts":{}}', "--json"]).status, 0);
    assert.equal(run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"ultragoal","status":"completed","artifacts":{}}', "--json"]).status, 0);
    const reviewed = run(cwd, ["pipeline", "record-stage", "--input", '{"stage":"code-review","status":"completed","artifacts":{"review_verdict":{"final_recommendation":"REQUEST CHANGES","architecture_status":"WATCH"}}}', "--json"]);
    assert.equal(reviewed.status, 0, reviewed.stderr);
    const payload = json<{ state: { current_phase: string; review_cycle: number; return_to_ralplan_reason: string }; current_stage: string }>(reviewed.stdout);
    assert.equal(payload.current_stage, "ralplan");
    assert.equal(payload.state.current_phase, "stage:ralplan");
    assert.equal(payload.state.review_cycle, 1);
    assert.match(payload.state.return_to_ralplan_reason, /code-review/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
