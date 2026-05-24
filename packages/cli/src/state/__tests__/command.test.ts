import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { stateCommand } from "../command.js";

function tempWorkdir(name: string): string {
  return join(process.cwd(), ".tmp", "state-command-tests", `${name}-${randomUUID()}`);
}

async function withWorkdir<T>(name: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const savedEnv = { ...process.env };
  const dir = tempWorkdir(name);
  await mkdir(dir, { recursive: true });
  try {
    delete process.env.OMAGY_ROOT;
    delete process.env.OMAGY_STATE_ROOT;
    delete process.env.OMAGY_SESSION_ID;
    delete process.env.OMAGY_MCP_WORKDIR_ROOTS;
    return await fn(dir);
  } finally {
    process.env = savedEnv;
    await rm(dir, { recursive: true, force: true });
  }
}

function captureDeps(): {
  stdout: { write(data: string): void };
  stderr: { write(data: string): void };
  setExitCode(code: number): void;
  output(): { stdout: string; stderr: string; exitCode: number | undefined };
} {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  return {
    stdout: { write: (data: string) => { stdout += data; } },
    stderr: { write: (data: string) => { stderr += data; } },
    setExitCode: (code: number) => { exitCode = code; },
    output: () => ({ stdout, stderr, exitCode }),
  };
}

test("state command prints help", async () => {
  const deps = captureDeps();
  await stateCommand(["--help"], deps);
  const out = deps.output();
  assert.match(out.stdout, /Usage: omagy state/);
  assert.equal(out.exitCode, undefined);
});

test("state command writes and reads compact json", async () => {
  await withWorkdir("json", async (dir) => {
    const writeDeps = captureDeps();
    await stateCommand([
      "write",
      "--json",
      "--input",
      JSON.stringify({ workingDirectory: dir, mode: "deep-interview", state: { current_phase: "questions" } }),
    ], writeDeps);
    assert.equal(writeDeps.output().exitCode, undefined);
    assert.doesNotThrow(() => JSON.parse(writeDeps.output().stdout));
    assert.equal(writeDeps.output().stdout.includes("\n  "), false);

    const readDeps = captureDeps();
    await stateCommand([
      "read",
      "--json",
      "--input",
      JSON.stringify({ workingDirectory: dir, mode: "deep-interview" }),
    ], readDeps);
    const payload = JSON.parse(readDeps.output().stdout) as { exists: boolean; state: { current_phase: string } };
    assert.equal(payload.exists, true);
    assert.equal(payload.state.current_phase, "questions");
  });
});

test("state command reports invalid json and unknown actions on stderr", async () => {
  const badJson = captureDeps();
  await stateCommand(["read", "--input", "not-json"], badJson);
  assert.equal(badJson.output().exitCode, 1);
  assert.match(badJson.output().stderr, /omagy state/);

  const badAction = captureDeps();
  await stateCommand(["unknown"], badAction);
  assert.equal(badAction.output().exitCode, 1);
  assert.match(badAction.output().stderr, /Usage: omagy state/);
});
