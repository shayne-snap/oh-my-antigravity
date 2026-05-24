import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeArtifactOperation } from "../../artifact/operations.js";
import { executePlanOperation } from "../operations.js";

async function withTempRepo<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-plan-"));
  try {
    return await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function writePlanArtifact(cwd: string, path: string, content: string): Promise<void> {
  const result = await executeArtifactOperation("artifact_write", { workingDirectory: cwd, path, content });
  assert.equal(result.ok, true);
}

test("plan operations discover direct PRD and test spec artifacts", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260522T010203Z-auth-flow.md", "# PRD\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-auth-flow.md", "# Test Spec\n");

      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      assert.equal(status.ok, true);
      assert.equal(status.planning_complete, true);
      assert.equal(status.latest?.prd_path, ".omagy/plans/prd-20260522T010203Z-auth-flow.md");
      assert.deepEqual(status.latest?.test_spec_paths, [".omagy/plans/test-spec-20260522T010203Z-auth-flow.md"]);
    });
});

test("plan operations record draft artifacts and list them in status", async () => {
    await withTempRepo(async (cwd) => {
      const draft = await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        slug: "Auth Flow",
        timestamp: "20260522T010203Z",
        kind: "plan",
        content: "# Draft\n",
      });
      assert.equal(draft.ok, true);
      assert.equal(draft.path, ".omagy/drafts/plan-draft-20260522T010203Z-auth-flow.md");

      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      assert.equal(status.ok, true);
      assert.deepEqual(status.latest?.draft_paths, [".omagy/drafts/plan-draft-20260522T010203Z-auth-flow.md"]);
      assert.deepEqual(status.artifacts?.draft_paths, [".omagy/drafts/plan-draft-20260522T010203Z-auth-flow.md"]);
      assert.equal(status.planning_complete, false);
    });
});

test("standalone plan draft does not create active plan state", async () => {
    await withTempRepo(async (cwd) => {
      const draft = await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        slug: "Standalone",
        timestamp: "20260522T010203Z",
        content: "# Draft\n",
      });
      assert.equal(draft.ok, true);
      assert.equal(draft.runtime, undefined);

      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      assert.equal(status.ok, true);
      assert.equal(status.runtime, undefined);
      assert.deepEqual(status.latest?.draft_paths, [".omagy/drafts/plan-draft-20260522T010203Z-standalone.md"]);
    });
});

test("plan draft fails closed for unsupported kind and empty content", async () => {
    await withTempRepo(async (cwd) => {
      const unsupportedKind = await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        slug: "Auth Flow",
        kind: "notes",
        content: "# Draft\n",
      });
      assert.equal(unsupportedKind.ok, false);
      assert.equal(unsupportedKind.code, "plan_error");
      assert.match(unsupportedKind.error ?? "", /kind must be plan/);

      const emptyContent = await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        slug: "Auth Flow",
        kind: "plan",
        content: "",
      });
      assert.equal(emptyContent.ok, false);
      assert.equal(emptyContent.code, "plan_error");
      assert.match(emptyContent.error ?? "", /content must be a non-empty string/);
    });
});

test("plan operations report incomplete status when no plan exists", async () => {
    await withTempRepo(async (cwd) => {
      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      assert.equal(status.ok, true);
      assert.equal(status.planning_complete, false);
      assert.equal(status.latest?.prd_path, null);
    });
});

test("plan runtime starts consensus mode and records sequential reviews", async () => {
    await withTempRepo(async (cwd) => {
      const start = await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "Plan durable execution",
        deliberate: true,
        interactive: false,
      });
      assert.equal(start.ok, true);
      assert.equal(start.runtime?.active, true);
      assert.equal(start.runtime?.plan_mode, "consensus");
      assert.equal(start.runtime?.current_phase, "draft");
      assert.equal(start.runtime?.deliberate, true);
      assert.equal(start.invoke_subagent_tool?.name, "invoke_subagent");
      assert.deepEqual(start.invoke_subagent_tool?.args.Subagents.map((agent) => agent.TypeName), ["planner"]);
      assert.match(start.invoke_subagent_tool?.args.Subagents[0]?.Prompt ?? "", /OMAGY PLANNER LANE/);

      const planner = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        summary: "drafted RALPLAN-DR",
      });
      assert.equal(planner.ok, true);
      assert.equal(planner.runtime?.current_phase, "draft");
      assert.equal(planner.runtime?.review_history.length, 1);
      assert.equal(planner.next_action, "record_plan_draft");
      assert.equal(planner.invoke_subagent_tool, undefined);

      const draft = await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010203Z",
        content: "# Draft\n",
      });
      assert.equal(draft.ok, true);
      assert.equal(draft.runtime?.draft_history?.[0]?.iteration, 1);
      assert.equal(draft.runtime?.latest_draft_path, ".omagy/drafts/plan-draft-20260522T010203Z-plan-durable-execution.md");
      assert.deepEqual(draft.invoke_subagent_tool?.args.Subagents.map((agent) => agent.TypeName), ["plan-architect"]);

      const architect = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "iterate",
        summary: "needs clearer tradeoff",
      });
      assert.equal(architect.ok, true);
      assert.equal(architect.runtime?.current_phase, "architect-review");
      assert.equal(architect.runtime?.latest_architect_verdict, "iterate");
      assert.deepEqual(architect.invoke_subagent_tool?.args.Subagents.map((agent) => agent.TypeName), ["critic"]);

      const critic = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "critic",
        verdict: "approve",
        summary: "criteria are testable",
      });
      assert.equal(critic.ok, true);
      assert.equal(critic.status, "approved");
      assert.equal(critic.runtime?.current_phase, "critic-review");
      assert.equal(critic.runtime?.latest_critic_verdict, "approve");
      assert.equal(critic.runtime?.review_history.length, 3);
      assert.equal(critic.invoke_subagent_tool, undefined);
      assert.equal(critic.next_action, "record_final_plan");
    });
});

test("plan consensus blocks architect review until same-iteration draft artifact exists", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "Plan durable execution",
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        summary: "draft one",
      });

      const missingDraft = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "approve",
        summary: "looks sound",
      });
      assert.equal(missingDraft.ok, false);
      assert.equal(missingDraft.code, "plan_draft_missing");
      assert.match(missingDraft.error ?? "", /omagy plan draft/);

      await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010203Z",
        content: "# Draft\n",
      });
      const architect = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "approve",
        summary: "looks sound",
      });
      assert.equal(architect.ok, true);
      assert.deepEqual(architect.invoke_subagent_tool?.args.Subagents.map((agent) => agent.TypeName), ["critic"]);
    });
});

test("plan consensus rejects out-of-order critic and returns planner revision on iterate", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "Plan durable execution",
      });

      const outOfOrder = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "critic",
        verdict: "iterate",
        summary: "too early",
      });
      assert.equal(outOfOrder.ok, false);
      assert.equal(outOfOrder.code, "plan_sequence_violation");

      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        summary: "draft one",
      });
      await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010203Z",
        content: "# Draft\n",
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "iterate",
        summary: "needs stronger options",
      });
      const critic = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "critic",
        verdict: "iterate",
        summary: "acceptance criteria are weak",
      });

      assert.equal(critic.ok, true);
      assert.equal(critic.runtime?.iteration, 2);
      assert.equal(critic.runtime?.current_phase, "draft");
      assert.equal(critic.next_action, "invoke_planner_revision");
      assert.deepEqual(critic.invoke_subagent_tool?.args.Subagents.map((agent) => agent.TypeName), ["planner"]);
      assert.match(critic.invoke_subagent_tool?.args.Subagents[0]?.Prompt ?? "", /Revision feedback to incorporate/);
    });
});

test("plan consensus requires a new draft for each revision iteration", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "Plan revision gate",
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        summary: "draft one",
      });
      await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010203Z",
        content: "# Draft 1\n",
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "approve",
        summary: "sound",
      });
      const iterate = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "critic",
        verdict: "iterate",
        summary: "revise",
      });
      assert.equal(iterate.ok, true);
      assert.equal(iterate.runtime?.iteration, 2);

      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        iteration: 2,
        summary: "draft two",
      });
      const missingIterationTwoDraft = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "approve",
        iteration: 2,
        summary: "sound",
      });
      assert.equal(missingIterationTwoDraft.ok, false);
      assert.equal(missingIterationTwoDraft.code, "plan_draft_missing");

      await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010204Z",
        iteration: 2,
        content: "# Draft 2\n",
      });
      const architect = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "approve",
        iteration: 2,
        summary: "sound",
      });
      assert.equal(architect.ok, true);
    });
});

test("plan consensus stops after max iterations without another subagent spec", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "Plan risky change",
        max_iterations: 1,
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "planner",
        verdict: "draft",
        summary: "draft one",
      });
      await executePlanOperation("plan_draft", {
        workingDirectory: cwd,
        timestamp: "20260522T010203Z",
        content: "# Draft\n",
      });
      await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "architect",
        verdict: "iterate",
        summary: "needs options",
      });
      const critic = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "critic",
        verdict: "iterate",
        summary: "not ready",
      });

      assert.equal(critic.ok, true);
      assert.equal(critic.status, "consensus_not_reached");
      assert.equal(critic.invoke_subagent_tool, undefined);
      assert.equal(critic.next_action, "present_residual_risk");
    });
});

test("plan runtime records analyst lane", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "direct",
        task: "Plan feature",
      });
      const analyst = await executePlanOperation("plan_record_review", {
        workingDirectory: cwd,
        role: "analyst",
        verdict: "approve",
        summary: "hidden risks covered",
      });
      assert.equal(analyst.ok, true);
      assert.equal(analyst.runtime?.current_phase, "analyst-review");
      assert.equal(analyst.runtime?.latest_analyst_verdict, "approve");
      assert.equal(analyst.runtime?.latest_analyst_summary, "hidden risks covered");
    });
});

test("plan runtime complete fails closed until PRD and matching test spec exist", async () => {
    await withTempRepo(async (cwd) => {
      const start = await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "direct",
        task: "Plan feature",
      });
      assert.equal(start.ok, true);

      const missing = await executePlanOperation("plan_complete", {
        workingDirectory: cwd,
        prd_path: ".omagy/plans/prd-20260522T010203Z-feature.md",
      });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, "planning_baseline_missing");

      await writePlanArtifact(cwd, ".omagy/plans/prd-20260522T010203Z-feature.md", "# PRD\n\nLaunch via /omagy:ralph \"Do feature\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-feature.md", "# Test Spec\n");

      const complete = await executePlanOperation("plan_complete", {
        workingDirectory: cwd,
        prd_path: ".omagy/plans/prd-20260522T010203Z-feature.md",
      });
      assert.equal(complete.ok, true);
      assert.equal(complete.runtime?.active, false);
      assert.equal(complete.runtime?.current_phase, "complete");
      assert.equal(complete.runtime?.planning_complete, true);
    });
});

test("active plan complete and handoff require explicit PRD path", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "direct",
        task: "Plan feature",
      });
      await writePlanArtifact(cwd, ".omagy/plans/prd-20990101T000000Z-sentinel.md", "# Sentinel\n\nLaunch via /omagy:ralph \"Do sentinel\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20990101T000000Z-sentinel.md", "# Sentinel Test\n");
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260523T043407Z-current.md", "# Current\n\nLaunch via /omagy:ralph \"Do current\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260523T043407Z-current.md", "# Current Test\n");

      const complete = await executePlanOperation("plan_complete", { workingDirectory: cwd });
      assert.equal(complete.ok, false);
      assert.equal(complete.code, "plan_prd_path_required");

      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "ralph" });
      assert.equal(handoff.ok, false);
      assert.equal(handoff.code, "plan_prd_path_required");

      const targeted = await executePlanOperation("plan_complete", {
        workingDirectory: cwd,
        prd_path: ".omagy/plans/prd-20260523T043407Z-current.md",
      });
      assert.equal(targeted.ok, true);
      assert.equal(targeted.latest?.prd_path, ".omagy/plans/prd-20260523T043407Z-current.md");
      assert.equal(targeted.runtime?.prd_path, ".omagy/plans/prd-20260523T043407Z-current.md");
    });
});

test("plan complete can target the current PRD instead of ambient latest artifact", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "interview",
        task: "Plan simple board",
      });
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260523T114500Z-old-plan.md", "# Old\n\nLaunch via /omagy:ralph \"Do old\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260523T114500Z-old-plan.md", "# Old Test\n");
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260523T043407Z-simple-kanban.md", "# New\n\nLaunch via /omagy:ralph \"Do new\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260523T043407Z-simple-kanban.md", "# New Test\n");

      const complete = await executePlanOperation("plan_complete", {
        workingDirectory: cwd,
        prd_path: ".omagy/plans/prd-20260523T043407Z-simple-kanban.md",
      });
      assert.equal(complete.ok, true);
      assert.equal(complete.latest?.prd_path, ".omagy/plans/prd-20260523T043407Z-simple-kanban.md");
      assert.equal(complete.runtime?.prd_path, ".omagy/plans/prd-20260523T043407Z-simple-kanban.md");

      const handoff = await executePlanOperation("plan_handoff", {
        workingDirectory: cwd,
        mode: "ralph",
        prd_path: ".omagy/plans/prd-20260523T043407Z-simple-kanban.md",
      });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.hint?.task, "Do new");

      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      assert.deepEqual(status.artifacts?.prd_paths, [
        ".omagy/plans/prd-20260523T043407Z-simple-kanban.md",
        ".omagy/plans/prd-20260523T114500Z-old-plan.md",
      ]);
    });
});

test("plan start resets stale terminal runtime fields from previous inactive runs", async () => {
    await withTempRepo(async (cwd) => {
      await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "interview",
        task: "Clarify feature",
      });
      const cancel = await executePlanOperation("plan_cancel", { workingDirectory: cwd });
      assert.equal(cancel.ok, true);
      assert.equal(cancel.runtime?.current_phase, "cancelled");

      const restart = await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "direct",
        task: "Plan feature",
      });
      assert.equal(restart.ok, true);

      const status = await executePlanOperation("plan_status", { workingDirectory: cwd });
      const runtime = status.runtime as Record<string, unknown> | undefined;
      assert.equal(runtime?.active, true);
      assert.equal(runtime?.current_phase, "direct");
      assert.equal(runtime?.cancelled_at, undefined);
      assert.equal(runtime?.completed_at, undefined);
      assert.equal(runtime?.lifecycle_outcome, undefined);
      assert.equal(runtime?.run_outcome, undefined);
    });
});

test("plan start exposes hard scope constraints for singular README badge requests", async () => {
    await withTempRepo(async (cwd) => {
      const start = await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "consensus",
        task: "给 README badge 制定计划，不修改文件",
      });
      assert.equal(start.ok, true);
      assert.equal(start.runtime?.scope_constraints?.selected_cardinality, "exactly_one");
      assert.match(start.runtime?.scope_constraints?.required_scope_boundary ?? "", /exactly one README badge/);
      assert.match(start.runtime?.scope_constraints?.selected_default ?? "", /npm version badge/);
      assert.deepEqual(start.runtime?.scope_constraints?.forbidden_required_expansions.includes("license badge"), true);
      const prompt = start.invoke_subagent_tool?.args.Subagents[0]?.Prompt ?? "";
      assert.match(prompt, /SCOPE FIDELITY CONSTRAINT/);
      assert.match(prompt, /Forbidden required expansions/);
      assert.match(prompt, /Architect and Critic must iterate or reject/i);
    });
});

test("plan runtime cancel terminates active plan state", async () => {
    await withTempRepo(async (cwd) => {
      const start = await executePlanOperation("plan_start", {
        workingDirectory: cwd,
        mode: "interview",
        task: "Clarify feature",
      });
      assert.equal(start.ok, true);

      const cancel = await executePlanOperation("plan_cancel", { workingDirectory: cwd });
      assert.equal(cancel.ok, true);
      assert.equal(cancel.runtime?.active, false);
      assert.equal(cancel.runtime?.current_phase, "cancelled");
    });
});

test("plan operations fail handoff when a matching test spec is missing", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260522T010203Z-demo.md", "# Demo\n\nLaunch via /omagy:team 2:implementer \"Do demo\"\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "team" });
      assert.equal(handoff.ok, false);
      assert.equal(handoff.code, "planning_baseline_missing");
    });
});

test("plan operations resolve a visible team launch hint with matching test spec", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260522T010203Z-demo.md", "# Demo\n\nLaunch via /omagy:team 2:implementer \"Do demo\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-demo.md", "# Test Spec\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "team" });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.status, "resolved");
      assert.equal(handoff.hint?.command, "/omagy:team 2:implementer \"Do demo\"");
      assert.equal(handoff.hint?.task, "Do demo");
      assert.equal(handoff.hint?.worker_count, 2);
      assert.equal(handoff.hint?.agent_type, "implementer");
    });
});

test("plan operations resolve a visible ralph launch hint with matching test spec", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(cwd, ".omagy/plans/prd-20260522T010203Z-demo.md", "# Demo\n\nLaunch via /omagy:ralph \"Do demo\"\n");
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-demo.md", "# Test Spec\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "ralph" });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.status, "resolved");
      assert.equal(handoff.hint?.command, "/omagy:ralph \"Do demo\"");
      assert.equal(handoff.hint?.task, "Do demo");
    });
});

test("plan operations resolve a visible ultragoal launch hint with matching test spec", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(
        cwd,
        ".omagy/plans/prd-20260522T010203Z-demo.md",
        "# Demo\n\nLaunch via omagy ultragoal create-goals --brief-file .omagy/plans/prd-20260522T010203Z-demo.md\n",
      );
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-demo.md", "# Test Spec\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "ultragoal" });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.status, "resolved");
      assert.equal(handoff.hint?.command, "omagy ultragoal create-goals --brief-file .omagy/plans/prd-20260522T010203Z-demo.md");
      assert.equal(handoff.hint?.brief_path, ".omagy/plans/prd-20260522T010203Z-demo.md");
    });
});

test("plan operations reject direct ultrawork handoff mode", async () => {
    await withTempRepo(async (cwd) => {
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "ultrawork" });
      assert.equal(handoff.ok, false);
      assert.match(handoff.error ?? "", /mode must be one of: team, ralph, ultragoal/);
    });
});

test("plan operations reject ambiguous handoff hints", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(
        cwd,
        ".omagy/plans/prd-20260522T010203Z-demo.md",
        "# Demo\n\nLaunch via /omagy:team 2:implementer \"Do first\"\n\nLaunch via /omagy:team 2:implementer \"Do second\"\n",
      );
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-demo.md", "# Test Spec\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "team" });
      assert.equal(handoff.ok, false);
      assert.equal(handoff.code, "handoff_hint_ambiguous");
      assert.equal(handoff.hints?.length, 2);
    });
});

test("plan operations ignore hidden fenced and commented launch hints", async () => {
    await withTempRepo(async (cwd) => {
      await writePlanArtifact(
        cwd,
        ".omagy/plans/prd-20260522T010203Z-demo.md",
        [
          "# Demo",
          "",
          "```",
          "Launch via /omagy:team 2:implementer \"Hidden fenced\"",
          "```",
          "<!-- Launch via /omagy:team 2:implementer \"Hidden comment\" -->",
          "",
          "Launch via /omagy:team 1:reviewer \"Visible\"",
          "",
        ].join("\n"),
      );
      await writePlanArtifact(cwd, ".omagy/plans/test-spec-20260522T010203Z-demo.md", "# Test Spec\n");
      const handoff = await executePlanOperation("plan_handoff", { workingDirectory: cwd, mode: "team" });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.hint?.task, "Visible");
      assert.equal(handoff.hint?.worker_count, 1);
    });
});
