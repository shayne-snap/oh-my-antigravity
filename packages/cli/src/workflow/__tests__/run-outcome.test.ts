import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRunOutcomeContract,
  compatibilityRunOutcomeFromTerminalLifecycleOutcome,
  inferRunOutcome,
  inferTerminalLifecycleOutcome,
  isTerminalRunOutcome,
  normalizeRunOutcome,
  normalizeTerminalLifecycleOutcome,
} from "../run-outcome.js";

test("run outcome normalizes legacy aliases", () => {
  assert.deepEqual(normalizeRunOutcome("completed"), {
    outcome: "finish",
    warning: 'normalized legacy run outcome "completed" -> "finish"',
  });
  assert.deepEqual(normalizeRunOutcome("blocked"), {
    outcome: "blocked_on_user",
    warning: 'normalized legacy run outcome "blocked" -> "blocked_on_user"',
  });
});

test("terminal lifecycle normalizes canonical outcomes and legacy aliases", () => {
  assert.deepEqual(normalizeTerminalLifecycleOutcome("askuserQuestion"), { outcome: "askuserQuestion" });
  assert.deepEqual(normalizeTerminalLifecycleOutcome("complete"), {
    outcome: "finished",
    warning: 'normalized legacy terminal lifecycle outcome "complete" -> "finished"',
  });
  assert.deepEqual(normalizeTerminalLifecycleOutcome("cancelled"), {
    outcome: "userinterlude",
    warning: 'normalized legacy terminal lifecycle outcome "cancelled" -> "userinterlude"',
  });
});

test("terminal lifecycle distinguishes blocked user question metadata from blocked workflow ceiling", () => {
  assert.equal(inferTerminalLifecycleOutcome({ run_outcome: "blocked_on_user" }), "blocked");
  assert.equal(inferTerminalLifecycleOutcome({
    run_outcome: "blocked_on_user",
    question_enforcement: { question_id: "q1", status: "pending" },
  }, { includeQuestionEnforcement: true }), "askuserQuestion");
});

test("run outcome infers compatibility values from canonical lifecycle", () => {
  assert.equal(inferRunOutcome({ lifecycle_outcome: "finished" }), "finish");
  assert.equal(inferRunOutcome({ lifecycle_outcome: "blocked" }), "blocked_on_user");
  assert.equal(inferRunOutcome({ lifecycle_outcome: "failed" }), "failed");
  assert.equal(inferRunOutcome({ lifecycle_outcome: "userinterlude" }), "cancelled");
  assert.equal(compatibilityRunOutcomeFromTerminalLifecycleOutcome("askuserQuestion"), "blocked_on_user");
});

test("run outcome contract stamps terminal state and rejects active terminal contradictions", () => {
  const blocked = applyRunOutcomeContract({ current_phase: "blocked_on_user" }, { nowIso: "2026-05-23T00:00:00.000Z" });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.state?.active, false);
  assert.equal(blocked.state?.lifecycle_outcome, "blocked");
  assert.equal(blocked.state?.run_outcome, "blocked_on_user");
  assert.equal(blocked.state?.completed_at, "2026-05-23T00:00:00.000Z");
  assert.equal(isTerminalRunOutcome(blocked.state?.run_outcome), true);

  const contradictory = applyRunOutcomeContract({ active: true, lifecycle_outcome: "failed" });
  assert.equal(contradictory.ok, false);
  assert.match(contradictory.error ?? "", /requires active=false/);
});
