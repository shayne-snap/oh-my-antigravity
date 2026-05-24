import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRalphPhase, validateAndNormalizeRalphState } from "../contract.js";

test("Ralph contract applies OMX-style active defaults", () => {
  const result = validateAndNormalizeRalphState({ active: true }, { nowIso: "2026-05-23T00:00:00.000Z" });
  assert.equal(result.ok, true);
  assert.equal(result.state?.iteration, 0);
  assert.equal(result.state?.max_iterations, 50);
  assert.equal(result.state?.current_phase, "starting");
  assert.equal(result.state?.started_at, "2026-05-23T00:00:00.000Z");
});

test("Ralph contract normalizes phase aliases", () => {
  assert.equal(normalizeRalphPhase("verify").phase, "verifying");
  assert.equal(normalizeRalphPhase("blocked").phase, "blocked_on_user");
  const result = validateAndNormalizeRalphState({ active: false, current_phase: "completed" }, { nowIso: "2026-05-23T00:00:00.000Z" });
  assert.equal(result.ok, true);
  assert.equal(result.state?.current_phase, "complete");
  assert.equal(result.state?.ralph_phase_normalized_from, "completed");
  assert.equal(result.state?.completed_at, "2026-05-23T00:00:00.000Z");
});

test("Ralph contract rejects invalid phase, iteration, max, timestamps, and active terminal phases", () => {
  assert.match(validateAndNormalizeRalphState({ active: true, current_phase: "unknown" }).error ?? "", /must be one of/);
  assert.match(validateAndNormalizeRalphState({ active: true, iteration: -1 }).error ?? "", /integer >= 0/);
  assert.match(validateAndNormalizeRalphState({ active: true, max_iterations: 0 }).error ?? "", /integer > 0/);
  assert.match(validateAndNormalizeRalphState({ active: true, current_phase: "complete" }).error ?? "", /active=false/);
  assert.match(validateAndNormalizeRalphState({ active: false, current_phase: "complete", completed_at: "not-time" }).error ?? "", /completed_at/);
});
