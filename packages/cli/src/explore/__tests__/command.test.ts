import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exploreCommand } from "../command.js";

async function withTempRepo<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-explore-command-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    return await fn(cwd);
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
}

test("explore command prints json envelope", async () => {
  await withTempRepo(async (cwd) => {
    await writeFile(join(cwd, "package.json"), "{\"name\":\"demo\"}\n", "utf8");
    let stdout = "";
    await exploreCommand(["--prompt", "package.json", "--json"], {
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    });
    const parsed = JSON.parse(stdout) as { ok?: boolean; command?: string; backend?: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, "omagy explore");
    assert.equal(parsed.backend, "local-fast-path");
  });
});

test("explore command reports missing prompt", async () => {
  let stderr = "";
  let exitCode = 0;
  await exploreCommand(["--json"], {
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    setExitCode: (code) => { exitCode = code; },
  });
  assert.equal(exitCode, 1);
  assert.match(stderr, /Missing prompt/);
});

test("explore skill binds slash usage to the executable CLI contract", () => {
  const root = process.cwd();
  const skill = readFileSync(join(root, "skills", "explore", "SKILL.md"), "utf8");
  assert.match(skill, /omagy explore --prompt "<prompt>" --json/);
  assert.match(skill, /read-only/i);
  assert.match(skill, /unsupported_prompt/);
  assert.match(skill, /explorer` subagent/);
});
