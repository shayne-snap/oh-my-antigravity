import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeArtifactOperation } from "../operations.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-artifact-${name}-`));
}

test("artifact write, read, and list use safe repo-relative roots", async () => {
  const cwd = await tempDir("roundtrip");
  try {
    const write = await executeArtifactOperation("artifact_write", {
      workingDirectory: cwd,
      path: ".omagy/specs/feature.md",
      content: "# Feature\n",
    });
    assert.equal(write.ok, true);
    assert.equal(write.kind, "spec");

    const read = await executeArtifactOperation("artifact_read", {
      workingDirectory: cwd,
      path: ".omagy/specs/feature.md",
    });
    assert.equal(read.ok, true);
    assert.equal(read.content, "# Feature\n");

    const list = await executeArtifactOperation("artifact_list", { workingDirectory: cwd });
    assert.equal(list.ok, true);
    assert.deepEqual(list.artifacts?.map((item) => item.path), [".omagy/specs/feature.md"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("artifact rejects traversal, absolute paths, and unknown suffixes", async () => {
  const cwd = await tempDir("reject");
  try {
    for (const path of ["../x.md", "/tmp/x.md", ".omagy/specs/file.txt", ".omagy/other/file.md"]) {
      const result = await executeArtifactOperation("artifact_write", { workingDirectory: cwd, path, content: "x" });
      assert.equal(result.ok, false);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("artifact read supports max_bytes truncation and missing envelope", async () => {
  const cwd = await tempDir("truncate");
  try {
    await executeArtifactOperation("artifact_write", {
      workingDirectory: cwd,
      path: ".omagy/context/brief.md",
      content: "abcdef",
    });
    const truncated = await executeArtifactOperation("artifact_read", {
      workingDirectory: cwd,
      path: ".omagy/context/brief.md",
      max_bytes: 3,
    });
    assert.equal(truncated.ok, true);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.content, "abc");

    const missing = await executeArtifactOperation("artifact_read", {
      workingDirectory: cwd,
      path: ".omagy/context/missing.md",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "artifact_missing");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("artifact write rejects symlink escape", async () => {
  const cwd = await tempDir("symlink");
  const outside = await tempDir("outside");
  try {
    await mkdir(join(cwd, ".omagy", "context"), { recursive: true });
    await writeFile(join(outside, "target.md"), "outside", "utf8");
    const link = spawnSync("ln", ["-s", join(outside, "target.md"), join(cwd, ".omagy", "context", "link.md")]);
    assert.equal(link.status, 0);
    const result = await executeArtifactOperation("artifact_write", {
      workingDirectory: cwd,
      path: ".omagy/context/link.md",
      content: "escape",
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /escapes/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
