import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeMemoryOperation } from "../operations.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-memory-${name}-`));
}

test("memory read returns empty shape when missing", async () => {
  const cwd = await tempDir("missing");
  try {
    const result = await executeMemoryOperation("memory_read", { workingDirectory: cwd });
    assert.equal(result.ok, true);
    assert.equal(result.exists, false);
    assert.deepEqual(result.memory?.techStack, []);
    assert.deepEqual(result.memory?.directives, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("memory write merge, add-note, and add-directive preserve project facts", async () => {
  const cwd = await tempDir("write");
  try {
    await executeMemoryOperation("memory_write", {
      workingDirectory: cwd,
      memory: { techStack: ["TypeScript"], build: ["npm test"] },
    });
    await executeMemoryOperation("memory_write", {
      workingDirectory: cwd,
      merge: true,
      memory: { conventions: ["CLI-first writes"] },
    });
    await executeMemoryOperation("memory_add_note", {
      workingDirectory: cwd,
      category: "build",
      content: "tests pass",
    });
    await executeMemoryOperation("memory_add_directive", {
      workingDirectory: cwd,
      directive: "Keep MCP read-only",
      priority: "high",
    });

    const result = await executeMemoryOperation("memory_read", { workingDirectory: cwd });
    assert.equal(result.memory?.techStack[0], "TypeScript");
    assert.equal(result.memory?.conventions[0], "CLI-first writes");
    assert.equal(result.memory?.notes[0]?.content, "tests pass");
    assert.equal(result.memory?.directives[0]?.priority, "high");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("memory read reports invalid JSON without overwriting it", async () => {
  const cwd = await tempDir("invalid");
  try {
    await mkdir(join(cwd, ".omagy"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "project-memory.json"), "{bad", "utf8");
    const result = await executeMemoryOperation("memory_read", { workingDirectory: cwd });
    assert.equal(result.ok, false);
    assert.equal(result.code, "invalid_memory_json");
    assert.equal(await readFile(join(cwd, ".omagy", "project-memory.json"), "utf8"), "{bad");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("notepad sections support priority replacement, appends, read, and stats", async () => {
  const cwd = await tempDir("notepad");
  try {
    await executeMemoryOperation("notepad_write_priority", { workingDirectory: cwd, content: "Ship memory MCP" });
    await executeMemoryOperation("notepad_write_working", { workingDirectory: cwd, content: "Current task" });
    await executeMemoryOperation("notepad_write_manual", { workingDirectory: cwd, content: "Manual note" });
    await writeFile(join(cwd, ".omagy", "notepad.md"), (await readFile(join(cwd, ".omagy", "notepad.md"), "utf8")).replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] Current task/, "[2000-01-01T00:00:00.000Z] Current task"), "utf8");

    const priority = await executeMemoryOperation("notepad_read", { workingDirectory: cwd, section: "priority" });
    assert.equal(priority.content, "Ship memory MCP");

    const working = await executeMemoryOperation("notepad_read", { workingDirectory: cwd, section: "working" });
    assert.match(working.content ?? "", /Current task/);
    assert.match(working.content ?? "", /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] Current task/);

    const stats = await executeMemoryOperation("notepad_stats", { workingDirectory: cwd });
    assert.equal(stats.ok, true);
    assert.equal((stats.stats as { working_entries?: number }).working_entries, 1);
    assert.equal((stats.stats as { manual_entries?: number }).manual_entries, 1);

    const pruned = await executeMemoryOperation("notepad_prune", { workingDirectory: cwd, daysOld: 7 });
    assert.equal((pruned.stats as { pruned?: number }).pruned, 1);
    const afterPrune = await executeMemoryOperation("notepad_read", { workingDirectory: cwd, section: "working" });
    assert.equal(afterPrune.content, "");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
