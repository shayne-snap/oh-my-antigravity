import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { synthesizeReviewVerdict } from "../types.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-review-${name}-`));
}

function run(command: string, args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function omagy(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  return run(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], cwd);
}

function git(args: string[], cwd: string): void {
  const result = run("git", args, cwd);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("review synthesis follows deterministic merge gating", () => {
  assert.deepEqual(synthesizeReviewVerdict({ codeReviewerRecommendation: "APPROVE", architecturalStatus: "CLEAR" }).clean, true);
  assert.equal(synthesizeReviewVerdict({ codeReviewerRecommendation: "APPROVE", architecturalStatus: "WATCH" }).final_recommendation, "COMMENT");
  assert.equal(synthesizeReviewVerdict({ codeReviewerRecommendation: "REQUEST CHANGES", architecturalStatus: "CLEAR" }).final_recommendation, "REQUEST CHANGES");
  assert.equal(synthesizeReviewVerdict({ codeReviewerRecommendation: "APPROVE", architecturalStatus: "BLOCK" }).final_recommendation, "REQUEST CHANGES");
  assert.equal(synthesizeReviewVerdict({ codeReviewerRecommendation: "APPROVE", architecturalStatus: "CLEAR", securityStatus: "WATCH" }).final_recommendation, "COMMENT");
  assert.equal(synthesizeReviewVerdict({ codeReviewerRecommendation: "APPROVE", architecturalStatus: "CLEAR", securityStatus: "BLOCK" }).final_recommendation, "REQUEST CHANGES");
});

test("review descriptor returns no_git without failing", async () => {
  const cwd = await tempDir("no-git");
  try {
    const result = omagy(["code-review", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const parsed = JSON.parse(result.stdout) as { status?: string; git?: { is_repo?: boolean } };
    assert.equal(parsed.status, "no_git");
    assert.equal(parsed.git?.is_repo, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("review descriptor reports staged, unstaged, and untracked files", async () => {
  const cwd = await tempDir("git");
  try {
    git(["init"], cwd);
    git(["config", "user.email", "omagy@example.test"], cwd);
    git(["config", "user.name", "Omagy"], cwd);
    await writeFile(join(cwd, "tracked.txt"), "one\n", "utf8");
    git(["add", "tracked.txt"], cwd);
    git(["commit", "-m", "initial"], cwd);
    await writeFile(join(cwd, "tracked.txt"), "two\n", "utf8");
    await writeFile(join(cwd, "staged.txt"), "staged\n", "utf8");
    await writeFile(join(cwd, "untracked.txt"), "new\n", "utf8");
    git(["add", "staged.txt"], cwd);

    const all = omagy(["code-review", "--json"], cwd);
    assert.equal(all.status, 0, all.stderr || all.stdout);
    const allPayload = JSON.parse(all.stdout) as { status?: string; changed_files?: string[]; review_fingerprint?: { value?: string; changed_files?: string[] } };
    assert.equal(allPayload.status, "ready");
    assert.deepEqual(allPayload.changed_files, ["staged.txt", "tracked.txt", "untracked.txt"]);
    assert.ok(allPayload.review_fingerprint?.value);
    assert.deepEqual(allPayload.review_fingerprint?.changed_files, ["staged.txt", "tracked.txt", "untracked.txt"]);

    const staged = omagy(["code-review", "--scope", "staged", "--json"], cwd);
    const stagedPayload = JSON.parse(staged.stdout) as { changed_files?: string[] };
    assert.deepEqual(stagedPayload.changed_files, ["staged.txt"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review status fails closed without evidence and record writes verdict state", async () => {
  const cwd = await tempDir("record");
  try {
    const missing = omagy(["code-review", "status", "--json"], cwd);
    assert.equal(missing.status, 0, missing.stderr || missing.stdout);
    const missingPayload = JSON.parse(missing.stdout) as { clean?: boolean; status?: string };
    assert.equal(missingPayload.status, "missing");
    assert.equal(missingPayload.clean, false);

    const input = JSON.stringify({
      code_reviewer_recommendation: "APPROVE",
      architectural_status: "WATCH",
      files_reviewed: ["src/a.ts"],
      findings: [{ severity: "LOW", file: "src/a.ts", line: 1, issue: "watch item" }],
      summary: "watch architecture concern",
      evidence: ["code-reviewer lane completed"],
    });
    const recorded = omagy(["code-review", "record", "--input", input, "--json"], cwd);
    assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
    const payload = JSON.parse(recorded.stdout) as { state?: { review_verdict?: { clean?: boolean; final_recommendation?: string }; return_to_fix_reason?: string | null; review_report_path?: string; review_report_json_path?: string } };
    assert.equal(payload.state?.review_verdict?.clean, false);
    assert.equal(payload.state?.review_verdict?.final_recommendation, "COMMENT");
    assert.equal(payload.state?.return_to_fix_reason, "watch architecture concern");
    assert.ok(payload.state?.review_report_path);
    assert.ok(payload.state?.review_report_json_path);
    assert.equal(existsSync(join(cwd, payload.state?.review_report_path ?? "")), true);
    assert.equal(existsSync(join(cwd, payload.state?.review_report_json_path ?? "")), true);

    const raw = await readFile(join(cwd, ".omagy", "state", "review-state.json"), "utf8");
    const state = JSON.parse(raw) as { review_verdict?: { architectural_status?: string }; review_report_path?: string };
    assert.equal(state.review_verdict?.architectural_status, "WATCH");
    const report = await readFile(join(cwd, state.review_report_path ?? ""), "utf8");
    assert.match(report, /CODE REVIEW REPORT/);
    assert.match(report, /RECOMMENDATION: COMMENT/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review start, record-lane, and synthesize produce final report", async () => {
  const cwd = await tempDir("native-lanes");
  try {
    const started = omagy(["code-review", "start", "--task", "native lane review", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const startPayload = JSON.parse(started.stdout) as {
      status?: string;
      invoke_subagent_tool?: { name?: string; args?: { Subagents?: Array<{ TypeName?: string; Role?: string; Prompt?: string }> } };
      state?: { active?: boolean; lanes?: { "code-reviewer"?: { prompt?: string }; architect?: { prompt?: string } } };
    };
    assert.equal(startPayload.status, "active");
    assert.equal(startPayload.state?.active, true);
    assert.match(startPayload.state?.lanes?.["code-reviewer"]?.prompt ?? "", /OMAGY CODE-REVIEWER LANE/);
    assert.match(startPayload.state?.lanes?.architect?.prompt ?? "", /OMAGY ARCHITECT LANE/);
    assert.equal(startPayload.invoke_subagent_tool?.name, "invoke_subagent");
    assert.deepEqual(startPayload.invoke_subagent_tool?.args?.Subagents?.map((agent) => agent.TypeName), ["code-reviewer", "architect"]);
    assert.deepEqual(startPayload.invoke_subagent_tool?.args?.Subagents?.map((agent) => agent.Role), ["code-reviewer", "architect"]);
    assert.match(startPayload.invoke_subagent_tool?.args?.Subagents?.[0]?.Prompt ?? "", /omagy code-review record-lane/);

    const reviewer = omagy(["code-review", "record-lane", "--input", JSON.stringify({
      lane: "code-reviewer",
      code_reviewer_recommendation: "COMMENT",
      files_reviewed: ["src/a.ts"],
      findings: [{ severity: "LOW", file: "src/a.ts", line: 1, issue: "minor issue", risk: "small drift", fix: "tidy it" }],
      evidence: ["reviewed diff"],
      summary: "minor finding",
    }), "--json"], cwd);
    assert.equal(reviewer.status, 0, reviewer.stderr || reviewer.stdout);

    const architect = omagy(["code-review", "record-lane", "--input", JSON.stringify({
      lane: "architect",
      architectural_status: "WATCH",
      files_reviewed: ["src/a.ts"],
      findings: [],
      evidence: ["checked boundaries"],
      summary: "watch coupling",
    }), "--json"], cwd);
    assert.equal(architect.status, 0, architect.stderr || architect.stdout);

    const synthesized = omagy(["code-review", "synthesize", "--json"], cwd);
    assert.equal(synthesized.status, 0, synthesized.stderr || synthesized.stdout);
    const payload = JSON.parse(synthesized.stdout) as { state?: { active?: boolean; review_verdict?: { final_recommendation?: string; clean?: boolean }; review_report_path?: string } };
    assert.equal(payload.state?.active, false);
    assert.equal(payload.state?.review_verdict?.final_recommendation, "COMMENT");
    assert.equal(payload.state?.review_verdict?.clean, false);
    assert.equal(existsSync(join(cwd, payload.state?.review_report_path ?? "")), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review starts security-reviewer lane for security-sensitive scope", async () => {
  const cwd = await tempDir("security-lane");
  try {
    const started = omagy(["code-review", "start", "--task", "review auth token handling", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const startPayload = JSON.parse(started.stdout) as {
      descriptor?: { security_review_required?: boolean };
      invoke_subagent_tool?: { args?: { Subagents?: Array<{ TypeName?: string; Role?: string; Prompt?: string }> } };
      state?: { security_review_required?: boolean; lanes?: { "security-reviewer"?: { prompt?: string } } };
    };
    assert.equal(startPayload.descriptor?.security_review_required, true);
    assert.equal(startPayload.state?.security_review_required, true);
    assert.deepEqual(startPayload.invoke_subagent_tool?.args?.Subagents?.map((agent) => agent.TypeName), ["code-reviewer", "architect", "security-reviewer"]);
    assert.deepEqual(startPayload.invoke_subagent_tool?.args?.Subagents?.map((agent) => agent.Role), ["code-reviewer", "architect", "security-reviewer"]);
    assert.match(startPayload.state?.lanes?.["security-reviewer"]?.prompt ?? "", /OWASP Top 10/);

    const reviewer = omagy(["code-review", "record-lane", "--input", JSON.stringify({
      lane: "code-reviewer",
      code_reviewer_recommendation: "APPROVE",
      files_reviewed: ["src/auth.ts"],
      findings: [],
      evidence: ["reviewed auth diff"],
      summary: "code path clean",
    }), "--json"], cwd);
    assert.equal(reviewer.status, 0, reviewer.stderr || reviewer.stdout);

    const architect = omagy(["code-review", "record-lane", "--input", JSON.stringify({
      lane: "architect",
      architectural_status: "CLEAR",
      files_reviewed: ["src/auth.ts"],
      findings: [],
      evidence: ["checked boundaries"],
      summary: "architecture clear",
    }), "--json"], cwd);
    assert.equal(architect.status, 0, architect.stderr || architect.stdout);

    const missingSecurity = omagy(["code-review", "synthesize", "--json"], cwd);
    assert.equal(missingSecurity.status, 1);
    assert.match(missingSecurity.stderr, /security-reviewer lane is not complete/i);

    const security = omagy(["code-review", "record-lane", "--input", JSON.stringify({
      lane: "security-reviewer",
      security_status: "WATCH",
      files_reviewed: ["src/auth.ts"],
      findings: [{ severity: "LOW", file: "src/auth.ts", line: 1, issue: "missing explicit token expiry test" }],
      evidence: ["OWASP auth/session checks completed"],
      summary: "add expiry regression evidence",
    }), "--json"], cwd);
    assert.equal(security.status, 0, security.stderr || security.stdout);

    const synthesized = omagy(["code-review", "synthesize", "--json"], cwd);
    assert.equal(synthesized.status, 0, synthesized.stderr || synthesized.stdout);
    const payload = JSON.parse(synthesized.stdout) as { state?: { review_verdict?: { final_recommendation?: string; clean?: boolean; security_status?: string }; review_report_path?: string } };
    assert.equal(payload.state?.review_verdict?.security_status, "WATCH");
    assert.equal(payload.state?.review_verdict?.final_recommendation, "COMMENT");
    assert.equal(payload.state?.review_verdict?.clean, false);
    const report = await readFile(join(cwd, payload.state?.review_report_path ?? ""), "utf8");
    assert.match(report, /Security Status: WATCH/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review synthesize fails closed until both lanes are recorded", async () => {
  const cwd = await tempDir("missing-lane");
  try {
    const started = omagy(["code-review", "start", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const synthesized = omagy(["code-review", "synthesize", "--json"], cwd);
    assert.equal(synthesized.status, 1);
    assert.match(synthesized.stderr, /code-reviewer lane is not complete/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review record rejects approve with blocking findings", async () => {
  const cwd = await tempDir("reject-approve");
  try {
    const input = JSON.stringify({
      code_reviewer_recommendation: "APPROVE",
      architectural_status: "CLEAR",
      findings: [{ severity: "HIGH", file: "src/a.ts", line: 1, issue: "bug" }],
      evidence: ["code-reviewer lane completed"],
    });
    const recorded = omagy(["code-review", "record", "--input", input, "--json"], cwd);
    assert.equal(recorded.status, 1);
    assert.match(recorded.stderr, /cannot be APPROVE/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review status reports stale when reviewed diff changes", async () => {
  const cwd = await tempDir("stale");
  try {
    git(["init"], cwd);
    git(["config", "user.email", "omagy@example.test"], cwd);
    git(["config", "user.name", "Omagy"], cwd);
    await writeFile(join(cwd, "tracked.txt"), "one\n", "utf8");
    git(["add", "tracked.txt"], cwd);
    git(["commit", "-m", "initial"], cwd);
    await writeFile(join(cwd, "tracked.txt"), "two\n", "utf8");

    const descriptor = omagy(["code-review", "--json"], cwd);
    assert.equal(descriptor.status, 0, descriptor.stderr || descriptor.stdout);
    const reviewFingerprint = (JSON.parse(descriptor.stdout) as { review_fingerprint?: unknown }).review_fingerprint;
    const input = JSON.stringify({
      code_reviewer_recommendation: "APPROVE",
      architectural_status: "CLEAR",
      review_fingerprint: reviewFingerprint,
      files_reviewed: ["tracked.txt"],
      evidence: ["code-reviewer lane completed", "architect lane completed"],
    });
    const recorded = omagy(["code-review", "record", "--input", input, "--json"], cwd);
    assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);

    await writeFile(join(cwd, "tracked.txt"), "three\n", "utf8");
    const status = omagy(["code-review", "status", "--json"], cwd);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const payload = JSON.parse(status.stdout) as { status?: string; clean?: boolean; reason?: string };
    assert.equal(payload.status, "stale");
    assert.equal(payload.clean, false);
    assert.match(payload.reason ?? "", /fingerprint/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
