import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("autoresearch rejects deprecated direct launch surface", async () => {
  const cwd = await tempDir("autoresearch-direct");
  try {
    const result = run(cwd, ["autoresearch", "research", "this", "--json"]);
    assert.ok(result.status !== 0);
    assert.match(result.stderr, /Direct autoresearch launch is unsupported/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("autoresearch mission-validator mode completes only with passing artifact", async () => {
  const cwd = await tempDir("autoresearch-script");
  try {
    await mkdir(join(cwd, ".omagy", "specs", "autoresearch-demo"), { recursive: true });
    const artifact = ".omagy/specs/autoresearch-demo/result.json";
    const input = JSON.stringify({
      task: "measure startup latency",
      validation_mode: "mission-validator-script",
      completion_artifact_path: artifact,
      mission_validator_command: "npm test",
    });
    const started = run(cwd, ["autoresearch", "start", "--input", input, "--json"]);
    assert.equal(started.status, 0, started.stderr);
    assert.equal(json<{ state: { validation_mode: string; active: boolean } }>(started.stdout).state.validation_mode, "mission-validator-script");

    const blocked = run(cwd, ["autoresearch", "complete", "--json"]);
    assert.ok(blocked.status !== 0);
    assert.match(blocked.stderr, /completion artifact is missing/);

    await writeFile(join(cwd, artifact), '{"status":"passed","passed":true,"summary":"validator passed"}\n', "utf8");
    const completed = run(cwd, ["autoresearch", "complete", "--json"]);
    assert.equal(completed.status, 0, completed.stderr);
    const payload = json<{ state: { active: boolean; current_phase: string; completion_validation: { passed: boolean } } }>(completed.stdout);
    assert.equal(payload.state.active, false);
    assert.equal(payload.state.current_phase, "complete");
    assert.equal(payload.state.completion_validation.passed, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("autoresearch prompt-architect mode requires approved review and output artifact", async () => {
  const cwd = await tempDir("autoresearch-architect");
  try {
    await mkdir(join(cwd, ".omagy", "specs", "autoresearch-architect"), { recursive: true });
    const artifact = ".omagy/specs/autoresearch-architect/result.json";
    const input = JSON.stringify({
      task: "write research report",
      validation_mode: "prompt-architect-artifact",
      completion_artifact_path: artifact,
      validator_prompt: "Review the research output against the mission.",
    });
    assert.equal(run(cwd, ["autoresearch", "start", "--input", input, "--json"]).status, 0);
    await writeFile(join(cwd, artifact), '{"architect_review":{"verdict":"approved"},"output_artifact_path":".omagy/specs/autoresearch-architect/report.md"}\n', "utf8");
    const completed = run(cwd, ["autoresearch", "complete", "--json"]);
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(json<{ state: { output_artifact_path: string } }>(completed.stdout).state.output_artifact_path, ".omagy/specs/autoresearch-architect/report.md");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
