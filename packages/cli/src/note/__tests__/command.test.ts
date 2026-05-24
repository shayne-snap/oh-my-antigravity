import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { noteCommand } from "../command.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-note-${name}-`));
}

test("note command writes and reads priority notepad content", async () => {
  const cwd = await tempDir("priority");
  const stdout: string[] = [];
  try {
    await noteCommand(["write-priority", "--input", JSON.stringify({ workingDirectory: cwd, content: "Current context" }), "--json"], {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
    });
    await noteCommand(["read", "--input", JSON.stringify({ workingDirectory: cwd, section: "priority" }), "--json"], {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
    });
    const payload = JSON.parse(stdout.at(-1) ?? "{}") as { content?: string };
    assert.equal(payload.content, "Current context");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
