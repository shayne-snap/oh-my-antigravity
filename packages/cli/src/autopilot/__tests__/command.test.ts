import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cancelAutopilot,
  completeAutopilot,
  nextAutopilot,
  recordAutopilotPhase,
  recordAutopilotQa,
  recordAutopilotReview,
  startAutopilot,
  statusAutopilot,
} from "../command.js";
import { getBaseStateDir, getStatePath } from "../../state/paths.js";
import { evaluateWorkflowTransition } from "../../workflow/transition.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-autopilot-${name}-`));
}

async function withTempRepo<T>(name: string, fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await tempDir(name);
  try {
    return await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const cleanVerdict = {
  recommendation: "APPROVE",
  architectural_status: "CLEAR",
  final_recommendation: "APPROVE",
  clean: true,
  summary: "Review clean.",
};

const nonCleanVerdict = {
  recommendation: "REQUEST CHANGES",
  architectural_status: "WATCH",
  final_recommendation: "REQUEST CHANGES",
  clean: false,
  summary: "Fix missing edge-case coverage.",
};

const cleanQaVerdict = {
  clean: true,
  skipped: false,
  summary: "UltraQA clean.",
};

const nonCleanQaVerdict = {
  clean: false,
  status: "failed",
  summary: "Adversarial CLI scenario still fails.",
};

async function readSkillActive(cwd: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(getBaseStateDir(cwd), "skill-active-state.json"), "utf8")) as Record<string, unknown>;
}

test("autopilot start seeds full OMX-style pipeline state and context snapshot", async () => {
  await withTempRepo("start", async (cwd) => {
    const payload = await startAutopilot({
      workingDirectory: cwd,
      task: "Ship inbox feature",
      desired_outcome: "Reviewed implementation",
      known_facts: ["team runtime exists"],
      constraints: ["no compatibility shim"],
    });

    assert.equal(payload.status, "active");
    assert.match(String(payload.context_snapshot_path), /^\.omagy\/context\/ship-inbox-feature-\d{8}T\d{6}Z\.md$/);

    const state = JSON.parse(await readFile(getStatePath("autopilot", cwd), "utf8")) as Record<string, unknown>;
    assert.equal(state.mode, "autopilot");
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "deep-interview");
    assert.equal(state.iteration, 1);
    assert.equal(state.review_cycle, 0);
    assert.equal(state.qa_cycle, 0);
    assert.deepEqual(state.phase_cycle, ["deep-interview", "ralplan", "ultragoal", "team", "code-review", "ultraqa"]);
    assert.equal((state.handoff_artifacts as { context_snapshot_path?: string }).context_snapshot_path, payload.context_snapshot_path);

    const context = await readFile(join(cwd, payload.context_snapshot_path as string), "utf8");
    assert.match(context, /# Autopilot Context Snapshot/);
    assert.match(context, /Task: Ship inbox feature/);
    assert.match(context, /team runtime exists/);
    assert.match(context, /no compatibility shim/);

    const skillActive = await readSkillActive(cwd);
    assert.equal(skillActive.active, true);
    const activeSkills = skillActive.active_skills as Array<Record<string, unknown>>;
    assert.equal(activeSkills.length, 1);
    assert.equal(activeSkills[0]?.skill, "autopilot");
    assert.equal(activeSkills[0]?.active, true);
  });
});

test("autopilot advances deep-interview to ralplan to ultragoal to code-review with handoff artifacts", async () => {
  await withTempRepo("advance", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature" });

    const interview = await recordAutopilotPhase({
      workingDirectory: cwd,
      phase: "deep-interview",
      artifacts: { spec_path: ".omagy/specs/deep-interview-inbox.md", ambiguity_score: 0.18 },
    });
    assert.equal((interview.state as { current_phase?: string }).current_phase, "ralplan");

    const ralplan = await recordAutopilotPhase({
      workingDirectory: cwd,
      phase: "ralplan",
      artifacts: { prd_path: ".omagy/plans/prd-demo.md", test_spec_paths: [".omagy/plans/test-demo.md"] },
    });
    assert.equal((ralplan.state as { current_phase?: string }).current_phase, "ultragoal");

    const ultragoal = await recordAutopilotPhase({
      workingDirectory: cwd,
      phase: "ultragoal",
      artifacts: { goals_path: ".omagy/ultragoal/goals.json", changed_files: ["src/demo.ts"], verification_evidence: ["npm test passed"] },
    });
    assert.equal((ultragoal.state as { current_phase?: string }).current_phase, "code-review");

    const status = await statusAutopilot({ workingDirectory: cwd });
    const state = status.state as { handoff_artifacts: { deep_interview?: unknown; ralplan?: unknown; ultragoal?: unknown } };
    assert.deepEqual(state.handoff_artifacts.deep_interview, { spec_path: ".omagy/specs/deep-interview-inbox.md", ambiguity_score: 0.18 });
    assert.deepEqual(state.handoff_artifacts.ralplan, { prd_path: ".omagy/plans/prd-demo.md", test_spec_paths: [".omagy/plans/test-demo.md"] });
    assert.deepEqual(state.handoff_artifacts.ultragoal, { goals_path: ".omagy/ultragoal/goals.json", changed_files: ["src/demo.ts"], verification_evidence: ["npm test passed"] });
    assert.match(String(status.instruction), /Run \/omagy:code-review/);
  });
});

test("autopilot inserts team when ralplan or ultragoal marks team_required", async () => {
  await withTempRepo("team", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { prd_path: "prd.md", team_required: true } });
    const ultragoal = await recordAutopilotPhase({ workingDirectory: cwd, phase: "ultragoal", artifacts: { goals_path: ".omagy/ultragoal/goals.json" } });
    assert.equal((ultragoal.state as { current_phase?: string; team_required?: boolean }).current_phase, "team");
    assert.equal((ultragoal.state as { current_phase?: string; team_required?: boolean }).team_required, true);

    const team = await recordAutopilotPhase({ workingDirectory: cwd, phase: "team", artifacts: { team_name: "omagy-demo", task_count: 3 } });
    assert.equal((team.state as { current_phase?: string }).current_phase, "code-review");
  });
});

test("autopilot returns non-clean review to ralplan and preserves review artifacts", async () => {
  await withTempRepo("return", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { prd_path: "prd.md" } });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ultragoal", artifacts: { changed_files: ["src/demo.ts"] } });

    const result = await recordAutopilotReview({
      workingDirectory: cwd,
      review_verdict: nonCleanVerdict,
      review_report_path: ".omagy/reports/review.md",
    });

    assert.equal(result.status, "return_to_ralplan");
    const state = result.state as {
      active?: boolean;
      current_phase?: string;
      iteration?: number;
      review_cycle?: number;
      return_to_ralplan_reason?: string;
      handoff_artifacts?: { code_review?: unknown };
    };
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "ralplan");
    assert.equal(state.iteration, 2);
    assert.equal(state.review_cycle, 1);
    assert.equal(state.return_to_ralplan_reason, "Fix missing edge-case coverage.");
    assert.deepEqual(state.handoff_artifacts?.code_review, {
      review_verdict: nonCleanVerdict,
      review_report_path: ".omagy/reports/review.md",
    });
    assert.match(String(result.instruction), /Review return reason: Fix missing edge-case coverage/);
  });
});

test("autopilot blocks after repeated identical review failures", async () => {
  await withTempRepo("blocked", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true, max_repeated_review_failures: 2 });
    for (let index = 0; index < 2; index += 1) {
      await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { cycle: index, prd_path: "prd.md" } });
      await recordAutopilotPhase({ workingDirectory: cwd, phase: "ultragoal", artifacts: { cycle: index, changed_files: ["src/demo.ts"] } });
      const result = await recordAutopilotReview({ workingDirectory: cwd, review_verdict: nonCleanVerdict });
      if (index === 0) assert.equal(result.status, "return_to_ralplan");
      else {
        assert.equal(result.status, "blocked");
        const state = result.state as { active?: boolean; current_phase?: string; lifecycle_outcome?: string; run_outcome?: string; blocked_reason?: string };
        assert.equal(state.active, false);
        assert.equal(state.current_phase, "blocked");
        assert.equal(state.lifecycle_outcome, "blocked");
        assert.equal(state.run_outcome, "blocked_on_user");
        assert.match(state.blocked_reason ?? "", /same review failure/);
      }
    }
  });
});

test("autopilot completes only after clean code-review and UltraQA", async () => {
  await withTempRepo("complete", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true });

    let rejected = false;
    try {
      await completeAutopilot({ workingDirectory: cwd });
    } catch (error) {
      rejected = /cannot complete without a clean code-review verdict/.test((error as Error).message);
    }
    assert.equal(rejected, true);

    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { prd_path: "prd.md" } });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ultragoal", artifacts: { changed_files: ["src/demo.ts"] } });
    const review = await recordAutopilotReview({ workingDirectory: cwd, review_verdict: cleanVerdict, review_report_path: ".omagy/reports/review.md" });
    assert.equal(review.status, "qa_required");
    assert.equal((review.state as { current_phase?: string; active?: boolean }).current_phase, "ultraqa");
    assert.equal((review.state as { current_phase?: string; active?: boolean }).active, true);

    rejected = false;
    try {
      await completeAutopilot({ workingDirectory: cwd });
    } catch (error) {
      rejected = /cannot complete without a clean or explicitly skipped UltraQA verdict/.test((error as Error).message);
    }
    assert.equal(rejected, true);

    const qa = await recordAutopilotQa({
      workingDirectory: cwd,
      qa_verdict: cleanQaVerdict,
      scenario_matrix_path: ".omagy/reports/ultraqa-report.md",
      evidence: ["adversarial scenarios passed"],
    });
    assert.equal(qa.status, "complete");

    const complete = await completeAutopilot({ workingDirectory: cwd });
    const state = complete.state as { active?: boolean; current_phase?: string; lifecycle_outcome?: string; run_outcome?: string };
    assert.equal(state.active, false);
    assert.equal(state.current_phase, "complete");
    assert.equal(state.lifecycle_outcome, "finished");
    assert.equal(state.run_outcome, "finish");

    const skillActive = await readSkillActive(cwd);
    assert.equal(skillActive.active, false);
    assert.deepEqual(skillActive.active_skills, []);
  });
});

test("autopilot returns non-clean UltraQA to ultragoal and preserves QA artifacts", async () => {
  await withTempRepo("qa-return", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { prd_path: "prd.md" } });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ultragoal", artifacts: { changed_files: ["src/demo.ts"] } });
    await recordAutopilotReview({ workingDirectory: cwd, review_verdict: cleanVerdict });

    const result = await recordAutopilotQa({
      workingDirectory: cwd,
      qa_verdict: nonCleanQaVerdict,
      scenario_matrix_path: ".omagy/reports/ultraqa-report.md",
    });
    assert.equal(result.status, "return_to_ultragoal");
    const state = result.state as {
      active?: boolean;
      current_phase?: string;
      iteration?: number;
      qa_cycle?: number;
      return_to_ultragoal_reason?: string;
      handoff_artifacts?: { ultraqa?: unknown };
    };
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "ultragoal");
    assert.equal(state.iteration, 2);
    assert.equal(state.qa_cycle, 1);
    assert.equal(state.return_to_ultragoal_reason, "Adversarial CLI scenario still fails.");
    assert.deepEqual(state.handoff_artifacts?.ultraqa, {
      qa_verdict: nonCleanQaVerdict,
      scenario_matrix_path: ".omagy/reports/ultraqa-report.md",
    });
  });
});

test("autopilot cancel preserves handoff artifacts", async () => {
  await withTempRepo("cancel", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature", skip_deep_interview: true });
    await recordAutopilotPhase({ workingDirectory: cwd, phase: "ralplan", artifacts: { prd_path: "prd.md" } });

    const result = await cancelAutopilot({ workingDirectory: cwd });
    const state = result.state as { active?: boolean; current_phase?: string; handoff_artifacts?: { ralplan?: unknown }; lifecycle_outcome?: string; run_outcome?: string };
    assert.equal(result.status, "cancelled");
    assert.equal(state.active, false);
    assert.equal(state.current_phase, "cancelled");
    assert.deepEqual(state.handoff_artifacts?.ralplan, { prd_path: "prd.md" });
    assert.equal(state.lifecycle_outcome, "userinterlude");
    assert.equal(state.run_outcome, "cancelled");

    const status = await statusAutopilot({ workingDirectory: cwd });
    assert.equal(status.status, "cancelled");
    assert.equal(status.active, false);
  });
});

test("autopilot workflow mode can overlap with all child pipeline phases", async () => {
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "deep-interview").resultingModes, ["autopilot", "deep-interview"]);
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "plan").resultingModes, ["autopilot", "plan"]);
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "ultragoal").resultingModes, ["autopilot", "ultragoal"]);
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "team").resultingModes, ["autopilot", "team"]);
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "review").resultingModes, ["autopilot", "review"]);
  assert.deepEqual(evaluateWorkflowTransition(["autopilot"], "ultraqa").resultingModes, ["autopilot", "ultraqa"]);
  assert.equal(evaluateWorkflowTransition(["plan"], "autopilot").kind, "auto-complete");
});

test("autopilot next returns current instruction", async () => {
  await withTempRepo("next", async (cwd) => {
    await startAutopilot({ workingDirectory: cwd, task: "Ship inbox feature" });
    const payload = await nextAutopilot({ workingDirectory: cwd });
    assert.equal(payload.status, "active");
    assert.match(String(payload.instruction), /Run \/omagy:deep-interview/);
  });
});
