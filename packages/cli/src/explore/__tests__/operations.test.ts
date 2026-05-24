import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeExploreOperation, resolveReadOnlyShellRoute } from "../operations.js";

async function withTempRepo<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-explore-"));
  try {
    return await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("explore local fast-path reads file metadata and content", async () => {
  await withTempRepo(async (cwd) => {
    await writeFile(join(cwd, "README.md"), "# Demo\nhello plan\n", "utf8");
    const metadata = await executeExploreOperation({ workingDirectory: cwd, prompt: "README.md" });
    assert.equal(metadata.ok, true);
    assert.equal(metadata.backend, "local-fast-path");
    assert.match(metadata.results?.join("\n") ?? "", /README\.md/);

    const content = await executeExploreOperation({ workingDirectory: cwd, prompt: "cat README.md" });
    assert.equal(content.ok, true);
    assert.match(content.results?.join("\n") ?? "", /hello plan/);
  });
});

test("explore local fast-path searches text and excludes heavy directories", async () => {
  await withTempRepo(async (cwd) => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, "node_modules"), { recursive: true });
    await writeFile(join(cwd, "src", "plan.ts"), "export const needle = true;\n", "utf8");
    await writeFile(join(cwd, "node_modules", "ignored.js"), "needle\n", "utf8");
    const result = await executeExploreOperation({ workingDirectory: cwd, prompt: "search for needle" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.results, ["src/plan.ts:1"]);
  });
});

test("explore rejects unsafe shell shapes", () => {
  assert.equal(resolveReadOnlyShellRoute("run rm -rf ."), undefined);
  assert.equal(resolveReadOnlyShellRoute("run rg foo | cat"), undefined);
  assert.equal(resolveReadOnlyShellRoute("run ls /tmp"), undefined);
  assert.equal(resolveReadOnlyShellRoute("run ls src/../secrets"), undefined);
  assert.equal(resolveReadOnlyShellRoute("git diff"), undefined);
});

test("explore allows bounded read-only shell routes", async () => {
  await withTempRepo(async (cwd) => {
    await writeFile(join(cwd, "a.txt"), "alpha\n", "utf8");
    const result = await executeExploreOperation({ workingDirectory: cwd, prompt: "run ls ." });
    assert.equal(result.ok, true);
    assert.equal(result.backend, "read-only-shell");
    assert.match(result.stdout ?? "", /a\.txt/);
  });
});

test("explore returns unsupported prompt instead of guessing", async () => {
  await withTempRepo(async (cwd) => {
    const result = await executeExploreOperation({ workingDirectory: cwd, prompt: "please understand the whole repo" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "unsupported_prompt");
  });
});
