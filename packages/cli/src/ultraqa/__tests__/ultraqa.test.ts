import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-ultraqa-${name}-`));
}

function omagy(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("ultraqa start, record-scenario, status, and complete persist a QA lifecycle", async () => {
  const cwd = await tempDir("lifecycle");
  try {
    const started = omagy(["ultraqa", "start", "--goal", "hostile CLI QA", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const startPayload = JSON.parse(started.stdout) as { success?: boolean; command?: string; path?: string };
    assert.equal(startPayload.success, true);
    assert.equal(startPayload.command, "omagy ultraqa start");

    const scenario = {
      intent: "misleading success output",
      user_model: "hostile CLI user",
      scenario: "success phrase with non-zero exit",
      command: "node fake-success.js",
      expected_signal: "non-zero exit is failure",
      actual_result: "failed as expected",
      status: "pass",
      evidence: ["exit 1 was respected"],
      cleanup: "none",
    };
    const recorded = omagy(["ultraqa", "record-scenario", "--input", JSON.stringify(scenario), "--json"], cwd);
    assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
    const recordPayload = JSON.parse(recorded.stdout) as { row?: { id?: string }; success?: boolean };
    assert.equal(recordPayload.success, true);
    assert.equal(recordPayload.row?.id, "ADV-E2E-001");

    const status = omagy(["ultraqa", "status", "--json"], cwd);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const statusPayload = JSON.parse(status.stdout) as { active?: boolean; state?: { scenario_matrix?: unknown[] } };
    assert.equal(statusPayload.active, true);
    assert.equal(statusPayload.state?.scenario_matrix?.length, 1);

    const completed = omagy(["ultraqa", "complete", "--input", JSON.stringify({
      qa_verdict: { clean: true, skipped: false, summary: "baseline and adversarial scenarios passed" },
      scenario_matrix_path: ".omagy/reports/ultraqa-report.md",
      verification_evidence: ["npm test passed", "ADV-E2E-001 passed"],
      cleanup: { status: "clean" },
    }), "--json"], cwd);
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    const completePayload = JSON.parse(completed.stdout) as { run_state?: { mode?: string; active?: boolean; lifecycle_outcome?: string } };
    assert.equal(completePayload.run_state?.mode, "ultraqa");
    assert.equal(completePayload.run_state?.active, false);
    assert.equal(completePayload.run_state?.lifecycle_outcome, "finished");

    const rawState = JSON.parse(await readFile(join(cwd, ".omagy", "state", "ultraqa-state.json"), "utf8")) as { active?: boolean; qa_verdict?: { clean?: boolean } };
    assert.equal(rawState.active, false);
    assert.equal(rawState.qa_verdict?.clean, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("ultraqa completion fails closed without adversarial evidence and cleanup", async () => {
  const cwd = await tempDir("fail-closed");
  try {
    const started = omagy(["ultraqa", "start", "--goal", "fail closed", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const completed = omagy(["ultraqa", "complete", "--input", JSON.stringify({
      qa_verdict: { clean: true, skipped: false, summary: "claimed green" },
    }), "--json"], cwd);
    assert.ok(completed.status !== 0);
    assert.match(completed.stderr || completed.stdout, /scenario_matrix|scenario_matrix_path/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("ultraqa skipped completion is explicit and allowed", async () => {
  const cwd = await tempDir("skipped");
  try {
    const started = omagy(["ultraqa", "start", "--goal", "docs only", "--json"], cwd);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const completed = omagy(["ultraqa", "complete", "--input", JSON.stringify({
      qa_verdict: { clean: true, skipped: true, summary: "docs-only change; no runtime surface" },
    }), "--json"], cwd);
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
