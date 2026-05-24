import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-ralph-${name}-`));
}

function omagy(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("omagy ralph help documents runtime command surface", async () => {
  const cwd = await tempDir("help");
  try {
    const result = omagy(["ralph", "--help"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /omagy ralph start/);
    assert.match(result.stdout, /omagy ralph --prd/);
    assert.match(result.stdout, /omagy ralph progress/);
    assert.match(result.stdout, /omagy ralph record/);
    assert.match(result.stdout, /omagy ralph complete/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph --prd requires .omagy/prd.json", async () => {
  const cwd = await tempDir("prd-missing");
  try {
    const result = omagy(["ralph", "--prd", "Ship", "stories", "--json"], cwd);
    assert.ok(result.status !== 0);
    assert.match(result.stderr || result.stdout, /Missing required PRD\.json at \.omagy\/prd\.json/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph --prd rejects completed stories without architect approval", async () => {
  const cwd = await tempDir("prd-gate");
  try {
    await mkdir(join(cwd, ".omagy"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "prd.json"), JSON.stringify({
      title: "Team Inbox",
      userStories: [{ id: "US-1", title: "Assign work", passes: true }],
    }), "utf8");
    const result = omagy(["ralph", "--prd=Ship team inbox", "--json"], cwd);
    assert.ok(result.status !== 0);
    assert.match(result.stderr || result.stdout, /US-1 \(Assign work\).*without architect approval/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph --prd seeds state and canonical PRD artifact after architect approval", async () => {
  const cwd = await tempDir("prd-start");
  try {
    await mkdir(join(cwd, ".omagy"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "prd.json"), JSON.stringify({
      title: "Team Inbox",
      userStories: [
        { id: "US-1", title: "Assign work", status: "completed", architect_validation: { verdict: "approved" } },
        { id: "US-2", title: "Show queue", status: "todo" },
      ],
    }), "utf8");
    const result = omagy(["ralph", "--prd", "Ship", "team", "inbox", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { task?: string; prd_mode?: boolean; canonical_prd_path?: string; prd_story_count?: number; prd_completed_story_count?: number };
    assert.equal(payload.task, "Ship team inbox");
    assert.equal(payload.prd_mode, true);
    assert.equal(payload.canonical_prd_path?.startsWith(".omagy/plans/prd-"), true);
    assert.equal(payload.prd_story_count, 2);
    assert.equal(payload.prd_completed_story_count, 1);
    const prd = await readFile(join(cwd, payload.canonical_prd_path ?? ""), "utf8");
    assert.match(prd, /Canonical Ralph PRD generated from `\.omagy\/prd\.json`/);
    assert.match(prd, /Source SHA256/);
    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.prd_mode, true);
    assert.equal(state.required_prd_json_path, ".omagy/prd.json");
    assert.equal(state.canonical_prd_path, payload.canonical_prd_path);
    assert.equal(state.prd_startup_gate, "passed");
    const instructions = await readFile(join(cwd, ".omagy", "ralph", "session-instructions.md"), "utf8");
    assert.match(instructions, /Ralph PRD mode is active/);
    assert.match(instructions, /A user story cannot be considered complete unless it has current architect approval evidence/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph positional start seeds context, session files, and OMX-style state", async () => {
  const cwd = await tempDir("start");
  try {
    const result = omagy(["ralph", "Implement", "demo", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { context_path?: string; session_instructions_path?: string; changed_files_path?: string; canonical_progress_path?: string };
    assert.equal(typeof payload.context_path, "string");
    assert.equal(existsSync(join(cwd, payload.context_path ?? "")), true);
    assert.equal(payload.session_instructions_path, ".omagy/ralph/session-instructions.md");
    assert.equal(payload.changed_files_path, ".omagy/ralph/changed-files.txt");
    assert.match(payload.canonical_progress_path ?? "", /\.omagy\/state\/ralph-progress\.json$/);
    assert.equal(existsSync(payload.canonical_progress_path ?? ""), true);
    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "starting");
    assert.equal(state.iteration, 0);
    assert.equal(state.max_iterations, 50);
    assert.equal(state.deslop_enabled, true);
    assert.equal(state.deslop_scope, "changed-files-only");
    assert.equal(state.context_snapshot_path, payload.context_path);
    assert.equal(state.canonical_progress_path, payload.canonical_progress_path);
    assert.equal(state.host_objective, "Implement demo");
    assert.equal(state.host_objective_source, "prompt");
    assert.ok(Array.isArray(state.available_agent_types));
    assert.ok((state.available_agent_types as string[]).includes("implementer"));
    assert.match(String(state.staffing_summary), /implementation lane/);
    assert.match(String(state.staffing_summary), /evidence \+ regression checks/);
    assert.match(String(state.staffing_summary), /sign-off/);
    const progress = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-progress.json"), "utf8")) as { entries?: Array<{ kind?: string; summary?: string }> };
    assert.equal(progress.entries?.[0]?.kind, "start");
    assert.equal(progress.entries?.[0]?.summary, "Implement demo");
    const changedFiles = await readFile(join(cwd, ".omagy", "ralph", "changed-files.txt"), "utf8");
    assert.match(changedFiles, /\/omagy:ai-slop-cleaner cleanup bounded/);
    const instructions = await readFile(join(cwd, ".omagy", "ralph", "session-instructions.md"), "utf8");
    assert.match(instructions, /The Omagy CLI seeds state and artifacts/);
    assert.match(instructions, /omagy ralph complete/);
    assert.match(instructions, /Host objective \(prompt\): Implement demo/);
    assert.match(instructions, /## Staffing Plan/);
    assert.match(instructions, /Available agent types: .*implementer/);
    assert.match(instructions, /omagy state read --input '\{"mode":"ralph"\}' --json/);
    assert.match(instructions, /mandatory \/omagy:ai-slop-cleaner deslop cleanup pass/);
    assert.match(instructions, /Use quality-reviewer only as an optional review lane/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph without task starts from latest approved plan handoff", async () => {
  const cwd = await tempDir("handoff");
  try {
    await mkdir(join(cwd, ".omagy", "plans"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "plans", "prd-20260522T010203Z-demo.md"), "# Demo\n\nLaunch via /omagy:ralph \"Do approved demo\"\n", "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "test-spec-20260522T010203Z-demo.md"), "# Test Spec\n", "utf8");

    const result = omagy(["ralph", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { task?: string; approved_plan_path?: string; approved_test_spec_paths?: string[] };
    assert.equal(payload.task, "Do approved demo");
    assert.equal(payload.approved_plan_path, ".omagy/plans/prd-20260522T010203Z-demo.md");
    assert.deepEqual(payload.approved_test_spec_paths, [".omagy/plans/test-spec-20260522T010203Z-demo.md"]);

    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.host_objective_source, "plan_handoff");
    assert.equal(state.approved_plan_path, ".omagy/plans/prd-20260522T010203Z-demo.md");
    assert.deepEqual(state.approved_test_spec_paths, [".omagy/plans/test-spec-20260522T010203Z-demo.md"]);
    assert.equal((state.approved_plan as { task?: string } | undefined)?.task, "Do approved demo");
    assert.match(String(state.staffing_summary), /implementer x1/);

    const instructions = await readFile(join(cwd, ".omagy", "ralph", "session-instructions.md"), "utf8");
    assert.match(instructions, /## Approved Plan Handoff/);
    assert.match(instructions, /Approved PRD: `\.omagy\/plans\/prd-20260522T010203Z-demo\.md`/);
    assert.match(instructions, /Treat these artifacts as execution inputs/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph explicit task attaches matching approved handoff only", async () => {
  const cwd = await tempDir("explicit-handoff");
  try {
    await mkdir(join(cwd, ".omagy", "plans"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "plans", "prd-20260522T010203Z-demo.md"), "# Demo\n\nLaunch via /omagy:ralph \"Do matching demo\"\n", "utf8");
    await writeFile(join(cwd, ".omagy", "plans", "test-spec-20260522T010203Z-demo.md"), "# Test Spec\n", "utf8");

    const matched = omagy(["ralph", "Do", "matching", "demo", "--json"], cwd);
    assert.equal(matched.status, 0, matched.stderr || matched.stdout);
    assert.equal((JSON.parse(matched.stdout) as { approved_plan_path?: string }).approved_plan_path, ".omagy/plans/prd-20260522T010203Z-demo.md");

    const unmatched = omagy(["ralph", "Do", "other", "demo", "--json"], cwd);
    assert.equal(unmatched.status, 0, unmatched.stderr || unmatched.stdout);
    const unmatchedPayload = JSON.parse(unmatched.stdout) as { task?: string; approved_plan_path?: string };
    assert.equal(unmatchedPayload.task, "Do other demo");
    assert.equal(unmatchedPayload.approved_plan_path, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph parses visual reference flags without polluting task text", async () => {
  const cwd = await tempDir("visual-flags");
  try {
    const result = omagy(["ralph", "-i", "refs/home.png", "-i", "refs/detail.png", "--images-dir", "screenshots", "Match", "reference", "UI", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { task?: string; visual_reference_images?: string[]; visual_images_dir?: string };
    assert.equal(payload.task, "Match reference UI");
    assert.deepEqual(payload.visual_reference_images, ["refs/home.png", "refs/detail.png"]);
    assert.equal(payload.visual_images_dir, "screenshots");

    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(state.visual_reference_images, ["refs/home.png", "refs/detail.png"]);
    assert.equal(state.visual_images_dir, "screenshots");

    const instructions = await readFile(join(cwd, ".omagy", "ralph", "session-instructions.md"), "utf8");
    assert.match(instructions, /## Visual Reference Inputs/);
    assert.match(instructions, /`refs\/home\.png`/);
    assert.match(instructions, /`screenshots`/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph without task fails closed when no approved handoff exists", async () => {
  const cwd = await tempDir("handoff-missing");
  try {
    const result = omagy(["ralph", "--json"], cwd);
    assert.ok(result.status !== 0);
    assert.match(result.stderr || result.stdout, /requires task text or a resolvable latest \/omagy:ralph plan handoff/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph start accepts JSON input and --no-deslop", async () => {
  const cwd = await tempDir("input");
  try {
    const result = omagy(["ralph", "start", "--input", JSON.stringify({ task: "Ship approved work", touchpoints: ["README.md"] }), "--no-deslop", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const state = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.deslop_enabled, false);
    assert.equal(state.deslop_opt_out, true);
    assert.equal(state.native_subagents_enabled, true);
    const instructions = await readFile(join(cwd, ".omagy", "ralph", "session-instructions.md"), "utf8");
    assert.match(instructions, /Deslop is disabled/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph status, next, complete, and cancel wrap the workflow runtime", async () => {
  const cwd = await tempDir("lifecycle");
  try {
    const start = omagy(["ralph", "Lifecycle", "demo", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);
    const status = omagy(["ralph", "status", "--json"], cwd);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.equal((JSON.parse(status.stdout) as { run_state?: { current_phase?: string } }).run_state?.current_phase, "starting");
    const progress = omagy(["ralph", "progress", "--json"], cwd);
    assert.equal(progress.status, 0, progress.stderr || progress.stdout);
    assert.equal((JSON.parse(progress.stdout) as { progress?: { entry_count?: number } }).progress?.entry_count, 1);
    const record = omagy(["ralph", "record", "--input", JSON.stringify({
      kind: "verification",
      status: "pass",
      summary: "npm test passed",
      command: "npm test",
      phase: "verifying",
      iteration: 1,
    }), "--json"], cwd);
    assert.equal(record.status, 0, record.stderr || record.stdout);
    assert.equal((JSON.parse(record.stdout) as { summary?: { latest_entry?: { kind?: string } } }).summary?.latest_entry?.kind, "verification");
    const next = omagy(["ralph", "next", "--json"], cwd);
    assert.equal(next.status, 0, next.stderr || next.stdout);
    assert.match((JSON.parse(next.stdout) as { instruction?: string }).instruction ?? "", /architect verification/);
    const visual = omagy(["ralph", "record-visual", "--input", JSON.stringify({
      score: 91,
      verdict: "pass",
      category_match: true,
      differences: [],
      suggestions: ["keep spacing"],
    }), "--json"], cwd);
    assert.equal(visual.status, 0, visual.stderr || visual.stdout);
    const complete = omagy(["ralph", "complete", "--input", JSON.stringify({
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["task -> state and artifacts"],
        verification_evidence: ["ralph command test"],
      },
    }), "--json"], cwd);
    assert.equal(complete.status, 0, complete.stderr || complete.stdout);
    const completePayload = JSON.parse(complete.stdout) as { run_state?: { lifecycle_outcome?: string }; audit_readback?: { complete?: boolean; checklist_count?: number; evidence_count?: number } };
    assert.equal(completePayload.run_state?.lifecycle_outcome, "finished");
    assert.equal(completePayload.audit_readback?.complete, true);
    assert.equal(completePayload.audit_readback?.checklist_count, 1);
    assert.equal(completePayload.audit_readback?.evidence_count, 1);
    const finalProgress = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-progress.json"), "utf8")) as { entries?: Array<{ kind?: string; details?: { audit_readback?: { complete?: boolean } } }>; visual_feedback?: unknown[] };
    assert.equal(finalProgress.entries?.at(-1)?.kind, "completion_audit");
    assert.equal(finalProgress.entries?.at(-1)?.details?.audit_readback?.complete, true);
    assert.equal(finalProgress.visual_feedback?.length, 1);

    const restart = omagy(["ralph", "Restart", "demo", "--json"], cwd);
    assert.equal(restart.status, 0, restart.stderr || restart.stdout);
    const restartedState = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ralph-state.json"), "utf8")) as { completion_audit?: unknown; current_phase?: string };
    assert.equal(restartedState.current_phase, "starting");
    assert.equal(restartedState.completion_audit, undefined);
    const cancel = omagy(["ralph", "cancel", "--json"], cwd);
    assert.equal(cancel.status, 0, cancel.stderr || cancel.stdout);
    const cancelPayload = JSON.parse(cancel.stdout) as { run_state?: { lifecycle_outcome?: string }; state?: { completion_audit?: unknown; completionAudit?: unknown } };
    assert.equal(cancelPayload.run_state?.lifecycle_outcome, "userinterlude");
    assert.equal(cancelPayload.state?.completion_audit, undefined);
    assert.equal(cancelPayload.state?.completionAudit, undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph complete rejects bare audit fields outside completion_audit", async () => {
  const cwd = await tempDir("bare-audit");
  try {
    const start = omagy(["ralph", "Bare", "audit", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);
    const complete = omagy(["ralph", "complete", "--input", JSON.stringify({
      prompt_to_artifact_checklist: ["task -> evidence"],
      verification_evidence: ["npm test passed"],
    }), "--json"], cwd);
    assert.ok(complete.status !== 0);
    assert.match(complete.stderr || complete.stdout, /completion_audit_required_do_not_use_bare_fields/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph record rejects stale Codex evidence labels", async () => {
  const cwd = await tempDir("record-stale-label");
  try {
    const start = omagy(["ralph", "Check", "record", "label", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);

    const rejected = omagy(["ralph", "record", "--input", JSON.stringify({
      kind: "verification",
      status: "pass",
      summary: "used view_file package.json",
      command: "view_file package.json",
    }), "--json"], cwd);
    assert.ok(rejected.status !== 0);
    assert.match(rejected.stderr || rejected.stdout, /stale Codex evidence label "view_file"/);
    assert.match(rejected.stderr || rejected.stdout, /Read\(\.\.\.\), Bash\(\.\.\.\), or Agent\(<role>\)/);

    const accepted = omagy(["ralph", "record", "--input", JSON.stringify({
      kind: "verification",
      status: "pass",
      summary: "Read(package.json) and Bash(echo ok)",
      command: "Read(package.json); Bash(echo ok)",
    }), "--json"], cwd);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph complete rejects stale Codex evidence labels recursively", async () => {
  const cwd = await tempDir("complete-stale-label");
  try {
    const start = omagy(["ralph", "Check", "complete", "label", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);

    const rejected = omagy(["ralph", "complete", "--input", JSON.stringify({
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["Read package -> ok"],
        verification_evidence: ["view_file package.json output"],
      },
    }), "--json"], cwd);
    assert.ok(rejected.status !== 0);
    assert.match(rejected.stderr || rejected.stdout, /Ralph completion audit contains stale Codex evidence label "view_file"/);
    assert.match(rejected.stderr || rejected.stdout, /input\.completion_audit\.verification_evidence\[0\]/);

    const accepted = omagy(["ralph", "complete", "--input", JSON.stringify({
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["Read package -> ok"],
        verification_evidence: ["Read(package.json) output", "Bash(echo ok) output"],
      },
    }), "--json"], cwd);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("omagy ralph rejects passing progress and completion audits with non-zero exit evidence", async () => {
  const cwd = await tempDir("nonzero-exit");
  try {
    const start = omagy(["ralph", "Check", "nonzero", "verification", "--json"], cwd);
    assert.equal(start.status, 0, start.stderr || start.stdout);

    const rejectedRecord = omagy(["ralph", "record", "--input", JSON.stringify({
      kind: "verification",
      status: "pass",
      summary: "node command returned 7",
      command: "node -e \"process.exit(7)\"",
      evidence: ["exit code 7"],
    }), "--json"], cwd);
    assert.ok(rejectedRecord.status !== 0);
    assert.match(rejectedRecord.stderr || rejectedRecord.stdout, /cannot be marked passing with non-zero exit evidence/);

    const failedRecord = omagy(["ralph", "record", "--input", JSON.stringify({
      kind: "verification",
      status: "fail",
      summary: "node command returned 7",
      command: "node -e \"process.exit(7)\"",
      evidence: ["exit code 7"],
    }), "--json"], cwd);
    assert.equal(failedRecord.status, 0, failedRecord.stderr || failedRecord.stdout);

    const rejectedComplete = omagy(["ralph", "complete", "--input", JSON.stringify({
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["verification command -> exit status 7"],
        verification_evidence: ["Command node -e \"process.exit(7)\" returned 7"],
      },
    }), "--json"], cwd);
    assert.ok(rejectedComplete.status !== 0);
    assert.match(rejectedComplete.stderr || rejectedComplete.stdout, /Ralph completion audit cannot be marked passing with non-zero exit evidence/);

    const expectedFailureComplete = omagy(["ralph", "complete", "--input", JSON.stringify({
      completion_audit: {
        passed: true,
        expected_failure: true,
        prompt_to_artifact_checklist: ["failure-observation test -> exit status 7 observed"],
        verification_evidence: ["Command node -e \"process.exit(7)\" returned 7"],
      },
    }), "--json"], cwd);
    assert.ok(expectedFailureComplete.status !== 0);
    assert.match(expectedFailureComplete.stderr || expectedFailureComplete.stdout, /Ralph completion audit cannot be marked passing with non-zero exit evidence/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
