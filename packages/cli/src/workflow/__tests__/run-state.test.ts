import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRunState, completeWorkflow, readRunState } from "../run-state.js";
import { dispatchHook } from "../../hook/runtime.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-workflow-${name}-`));
}

async function writeState(cwd: string, mode: string, state: Record<string, unknown>): Promise<void> {
  const dir = join(cwd, ".omagy", "state");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${mode}-state.json`), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function omagy(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("buildRunState normalizes legacy lifecycle values to canonical terminal outcomes", () => {
  assert.equal(buildRunState("ultrawork", { active: false, lifecycle_outcome: "complete" }).lifecycle_outcome, "finished");
  assert.equal(buildRunState("ultrawork", { active: false, lifecycle_outcome: "cancelled" }).lifecycle_outcome, "userinterlude");
  assert.equal(buildRunState("ralph", { active: false, lifecycle_outcome: "blocked_on_user" }).lifecycle_outcome, "blocked");
  assert.equal(buildRunState("ralph", {
    active: false,
    lifecycle_outcome: "blocked_on_user",
    question_enforcement: { question_id: "q1", status: "pending" },
  }).lifecycle_outcome, "askuserQuestion");
});

test("state write normalizes Ralph defaults and syncs run-state", async () => {
  const cwd = await tempDir("ralph-defaults");
  try {
    const context = omagy(["workflow", "context", "--mode", "ralph", "--input", JSON.stringify({ task: "Ship feature", desired_outcome: "Feature shipped" }), "--json"], cwd);
    assert.equal(context.status, 0, context.stderr || context.stdout);
    const payload = JSON.parse(context.stdout) as { path?: string; state?: Record<string, unknown> };
    assert.equal(existsSync(join(cwd, payload.path ?? "")), true);
    const result = omagy(["state", "write", "--input", JSON.stringify({ mode: "ralph", active: true, context_snapshot_path: payload.path }), "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const runState = await readRunState(cwd);
    assert.equal(runState?.mode, "ralph");
    assert.equal(runState?.active, true);
    assert.equal(runState?.current_phase, "starting");
    assert.equal(runState?.iteration, 0);
    assert.equal(runState?.max_iterations, 50);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("active Ralph state requires a context snapshot path", async () => {
  const cwd = await tempDir("ralph-context-required");
  try {
    const result = omagy(["state", "write", "--input", JSON.stringify({ mode: "ralph", active: true }), "--json"], cwd);
    assert.ok(result.status !== 0);
    assert.match(result.stderr || result.stdout, /context_snapshot_path is required/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow context reuses matching Ralph snapshots by default", async () => {
  const cwd = await tempDir("ralph-context-reuse");
  try {
    const first = omagy(["workflow", "context", "--mode", "ralph", "--input", JSON.stringify({ task: "Update docs", touchpoints: ["README.md"] }), "--json"], cwd);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstPayload = JSON.parse(first.stdout) as { path?: string; reused?: boolean; state?: Record<string, unknown>; run_state?: { max_iterations?: number; current_phase?: string } };
    assert.equal(firstPayload.reused, false);
    assert.equal(firstPayload.state?.context_snapshot_path, firstPayload.path);
    assert.equal(firstPayload.run_state?.current_phase, "starting");
    assert.equal(firstPayload.run_state?.max_iterations, 50);
    const content = await readFile(join(cwd, firstPayload.path ?? ""), "utf8");
    assert.match(content, /## Task Statement/);
    assert.match(content, /## Desired Outcome/);
    assert.match(content, /## Known Facts \/ Evidence/);
    assert.match(content, /## Constraints/);
    assert.match(content, /## Unknowns \/ Open Questions/);
    assert.match(content, /## Likely Codebase Touchpoints/);

    const second = omagy(["workflow", "context", "--mode", "ralph", "--input", JSON.stringify({ task: "Update docs" }), "--json"], cwd);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondPayload = JSON.parse(second.stdout) as { path?: string; reused?: boolean };
    assert.equal(secondPayload.reused, true);
    assert.equal(secondPayload.path, firstPayload.path);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("state write normalizes Ultrawork defaults and syncs run-state", async () => {
  const cwd = await tempDir("ultrawork-defaults");
  try {
    const result = omagy(["state", "write", "--input", JSON.stringify({ mode: "ultrawork", active: true }), "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const raw = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ultrawork-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(raw.active, true);
    assert.equal(raw.current_phase, "executing");
    assert.equal(raw.reinforcement_count, 1);
    assert.equal(typeof raw.started_at, "string");
    const runState = await readRunState(cwd);
    assert.equal(runState?.mode, "ultrawork");
    assert.equal(runState?.active, true);
    assert.equal(runState?.current_phase, "executing");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete rejects ultrawork without verification evidence", async () => {
  const cwd = await tempDir("ultrawork-missing-evidence");
  try {
    let failed = false;
    try {
      await completeWorkflow("ultrawork", {}, cwd);
    } catch (error) {
      failed = /verification_evidence/.test((error as Error).message);
    }
    assert.equal(failed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete rejects ultraqa without scenario matrix and cleanup evidence", async () => {
  const cwd = await tempDir("ultraqa-missing-evidence");
  try {
    let failed = false;
    try {
      await completeWorkflow("ultraqa", { qa_verdict: { clean: true, skipped: false, summary: "claimed green" } }, cwd);
    } catch (error) {
      failed = /scenario_matrix|scenario_matrix_path/.test((error as Error).message);
    }
    assert.equal(failed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete accepts ultraqa with clean adversarial evidence", async () => {
  const cwd = await tempDir("ultraqa-clean");
  try {
    const result = await completeWorkflow("ultraqa", {
      qa_verdict: { clean: true, skipped: false, summary: "adversarial QA passed" },
      scenario_matrix: [{ id: "ADV-E2E-001", status: "pass", evidence: ["exit code verified"] }],
      verification_evidence: ["npm test passed", "ADV-E2E-001 passed"],
      cleanup: { status: "clean" },
    }, cwd);
    assert.equal(result.run_state.mode, "ultraqa");
    assert.equal(result.run_state.outcome, "finish");
    assert.equal(result.run_state.lifecycle_outcome, "finished");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete accepts ultrawork verification without review gate", async () => {
  const cwd = await tempDir("ultrawork-no-review");
  try {
    const result = await completeWorkflow("ultrawork", { verification_evidence: ["npm test passed"] }, cwd);
    assert.equal(result.run_state.outcome, "finish");
    assert.equal(result.run_state.lifecycle_outcome, "finished");
    assert.equal(result.state.review_verdict, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete rejects ultrawork review-gate input", async () => {
  const cwd = await tempDir("ultrawork-review-gate-input");
  try {
    let failed = false;
    try {
      await completeWorkflow("ultrawork", { verification_evidence: ["npm test passed"], review_required: true }, cwd);
    } catch (error) {
      failed = /does not accept review_required or review_verdict/.test((error as Error).message);
    }
    assert.equal(failed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete accepts Ralph with passing completion audit and Stop allows it", async () => {
  const cwd = await tempDir("ralph-complete");
  try {
    await writeState(cwd, "ralph", {
      active: true,
      current_phase: "verifying",
      context_snapshot_path: ".omagy/context/demo.md",
      completion_audit_gate: "blocked",
      completion_audit_missing_reason: "missing_completion_audit",
      completion_audit_blocked_at: "2026-01-01T00:00:00.000Z",
      stop_reason: "missing_completion_audit:missing_completion_audit",
    });
    const result = await completeWorkflow("ralph", {
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["request mapped to files"],
        verification_evidence: ["npm test passed"],
      },
    }, cwd);
    assert.equal(result.run_state.outcome, "finish");
    assert.equal(result.run_state.lifecycle_outcome, "finished");
    assert.equal(result.run_state.active, false);
    assert.equal(result.state.completion_audit_gate, undefined);
    assert.equal(result.state.completion_audit_missing_reason, undefined);
    assert.equal(result.state.completion_audit_blocked_at, undefined);
    assert.equal(result.state.stop_reason, undefined);
    const stop = await dispatchHook("Stop", { cwd });
    assert.equal(stop.continue, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete rejects Ralph completion audit with non-clean review verdict", async () => {
  const cwd = await tempDir("ralph-non-clean-review");
  try {
    let failed = false;
    try {
      await completeWorkflow("ralph", {
        completion_audit: {
          passed: true,
          prompt_to_artifact_checklist: ["request mapped to files"],
          verification_evidence: ["npm test passed"],
          review_verdict: {
            recommendation: "APPROVE",
            architectural_status: "WATCH",
            final_recommendation: "COMMENT",
            clean: false,
            summary: "Architecture watchlist must be resolved.",
          },
        },
      }, cwd);
    } catch (error) {
      failed = /Architecture watchlist must be resolved/.test((error as Error).message);
    }
    assert.equal(failed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow complete accepts Ralph with required clean review verdict", async () => {
  const cwd = await tempDir("ralph-clean-review");
  try {
    const result = await completeWorkflow("ralph", {
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["request mapped to files"],
        verification_evidence: ["npm test passed"],
        review_required: true,
        review_verdict: {
          recommendation: "APPROVE",
          architectural_status: "CLEAR",
          final_recommendation: "APPROVE",
          clean: true,
          summary: "Review clean.",
        },
      },
    }, cwd);
    assert.equal(result.run_state.outcome, "finish");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Stop marks Ralph blocked when max iterations are reached", async () => {
  const cwd = await tempDir("ralph-max");
  try {
    await writeState(cwd, "ralph", { active: true, current_phase: "executing", iteration: 5, max_iterations: 5 });
    const stop = await dispatchHook("Stop", { cwd });
    assert.equal(stop.continue, true);
    assert.equal(stop.omagy?.lifecycle_outcome, "blocked");
    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as { active?: boolean; current_phase?: string; lifecycle_outcome?: string; run_outcome?: string };
    assert.equal(state.active, false);
    assert.equal(state.current_phase, "blocked_on_user");
    assert.equal(state.lifecycle_outcome, "blocked");
    assert.equal(state.run_outcome, "blocked_on_user");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow next returns an executable continuation instruction", async () => {
  const cwd = await tempDir("next");
  try {
    const write = omagy(["state", "write", "--input", JSON.stringify({ mode: "ultrawork", active: true, current_phase: "executing" }), "--json"], cwd);
    assert.equal(write.status, 0, write.stderr || write.stdout);
    const next = omagy(["workflow", "next", "--json"], cwd);
    assert.equal(next.status, 0, next.stderr || next.stdout);
    const payload = JSON.parse(next.stdout) as { status?: string; instruction?: string };
    assert.equal(payload.status, "active");
    assert.match(payload.instruction ?? "", /workflow complete --mode ultrawork/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workflow cancel writes terminal cancelled state", async () => {
  const cwd = await tempDir("cancel");
  try {
    const result = omagy(["workflow", "cancel", "--mode", "ultrawork", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const runState = await readRunState(cwd);
    assert.equal(runState?.mode, "ultrawork");
    assert.equal(runState?.lifecycle_outcome, "userinterlude");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("top-level cancel cancels the single active workflow by default", async () => {
  const cwd = await tempDir("cancel-alias");
  try {
    const write = omagy(["state", "write", "--input", JSON.stringify({ mode: "ultrawork", active: true, current_phase: "executing" }), "--json"], cwd);
    assert.equal(write.status, 0, write.stderr || write.stdout);
    const result = omagy(["cancel", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { command?: string; status?: string; results?: Array<{ mode?: string }> };
    assert.equal(payload.command, "omagy cancel");
    assert.equal(payload.status, "cancelled");
    assert.equal(payload.results?.[0]?.mode, "ultrawork");
    const runState = await readRunState(cwd);
    assert.equal(runState?.lifecycle_outcome, "userinterlude");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("top-level cancel cancels active review state by default", async () => {
  const cwd = await tempDir("cancel-review");
  try {
    const start = omagy(["code-review", "start", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);
    const result = omagy(["cancel", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { command?: string; status?: string; results?: Array<{ mode?: string; state?: { active?: boolean; current_phase?: string } }> };
    assert.equal(payload.command, "omagy cancel");
    assert.equal(payload.status, "cancelled");
    assert.equal(payload.results?.[0]?.mode, "review");
    assert.equal(payload.results?.[0]?.state?.active, false);
    assert.equal(payload.results?.[0]?.state?.current_phase, "cancelled");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("top-level cancel requires disambiguation for multiple active workflows", async () => {
  const cwd = await tempDir("cancel-multiple");
  try {
    await writeState(cwd, "ultrawork", { active: true, current_phase: "executing" });
    await writeState(cwd, "ralph", { active: true, current_phase: "executing" });
    const result = omagy(["cancel", "--json"], cwd);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Multiple active workflows/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
