import assert from "node:assert/strict";
import test from "node:test";
import { planCommand } from "../command.js";

function deps() {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  return {
    stdout: { write: (data: string) => { stdout += data; return true; } },
    stderr: { write: (data: string) => { stderr += data; return true; } },
    setExitCode: (code: number) => { exitCode = code; },
    output: () => ({ stdout, stderr, exitCode }),
  };
}

test("plan command help omits removed record action", async () => {
  const d = deps();
  await planCommand(["--help"], d);
  assert.match(d.output().stdout, /Usage: omagy plan/);
  assert.equal(/plan record --input/.test(d.output().stdout), false);
  assert.match(d.output().stdout, /record-review/);
  assert.equal(/plan complete --json/.test(d.output().stdout), false);
  assert.match(d.output().stdout, /plan complete --input '\{"prd_path":/);
  assert.match(d.output().stdout, /plan handoff --mode team --input '\{"prd_path":/);
});

test("plan command rejects removed record action", async () => {
  const d = deps();
  await planCommand(["record", "--input", "{}"], d);
  assert.equal(d.output().exitCode, 1);
  assert.match(d.output().stderr, /Usage: omagy plan/);
  assert.equal(/plan record --input/.test(d.output().stderr), false);
});
