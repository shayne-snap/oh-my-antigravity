import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeArtifactOperation } from "../../../cli/src/artifact/operations.js";
import { executeMemoryOperation } from "../../../cli/src/memory/operations.js";

process.env.OMAGY_MCP_MEMORY_DISABLE_AUTO_START = "1";

const { buildMemoryServerTools, handleMemoryToolCall } = await import("../server.js");

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-mcp-memory-${name}-`));
}

function textPayload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

test("memory MCP exposes structured memory, notepad, and artifact tools", () => {
  const tools = buildMemoryServerTools();
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names.sort(), [
    "omagy_artifact_list",
    "omagy_artifact_read",
    "omagy_memory_add_directive",
    "omagy_memory_add_note",
    "omagy_memory_read",
    "omagy_memory_write",
    "omagy_notepad_read",
    "omagy_notepad_prune",
    "omagy_notepad_stats",
    "omagy_notepad_write_manual",
    "omagy_notepad_write_priority",
    "omagy_notepad_write_working",
  ].sort());
  const readOnly = tools.filter((tool) => tool.annotations);
  assert.deepEqual(readOnly.map((tool) => tool.name).sort(), [
    "omagy_artifact_list",
    "omagy_artifact_read",
    "omagy_memory_read",
    "omagy_notepad_read",
  ].sort());
});

test("memory MCP reads project memory and notepad without mutating", async () => {
  const cwd = await tempDir("memory");
  try {
    await executeMemoryOperation("memory_add_note", { workingDirectory: cwd, content: "hello" });
    await executeMemoryOperation("notepad_write_priority", { workingDirectory: cwd, content: "Priority" });

    const memory = await handleMemoryToolCall({ params: { name: "omagy_memory_read", arguments: { workingDirectory: cwd } } });
    const memoryPayload = textPayload(memory) as { ok?: boolean; memory?: { notes?: Array<{ content?: string }> } };
    assert.equal(memoryPayload.ok, true);
    assert.equal(memoryPayload.memory?.notes?.[0]?.content, "hello");

    const notepad = await handleMemoryToolCall({ params: { name: "omagy_notepad_read", arguments: { workingDirectory: cwd, section: "priority" } } });
    assert.equal((textPayload(notepad) as { content?: string }).content, "Priority");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("memory MCP writes notepad priority and returns stats", async () => {
  const cwd = await tempDir("write-notepad");
  try {
    const write = await handleMemoryToolCall({ params: { name: "omagy_notepad_write_priority", arguments: { workingDirectory: cwd, content: "Priority via MCP" } } });
    assert.equal((textPayload(write) as { ok?: boolean }).ok, true);

    const stats = await handleMemoryToolCall({ params: { name: "omagy_notepad_stats", arguments: { workingDirectory: cwd } } });
    const payload = textPayload(stats) as { stats?: { priority_bytes?: number } };
    assert.equal(payload.stats?.priority_bytes, "Priority via MCP".length);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("memory MCP lists and reads artifacts", async () => {
  const cwd = await tempDir("artifact");
  try {
    await executeArtifactOperation("artifact_write", { workingDirectory: cwd, path: ".omagy/reports/review.md", content: "clean" });
    const list = await handleMemoryToolCall({ params: { name: "omagy_artifact_list", arguments: { workingDirectory: cwd } } });
    const listPayload = textPayload(list) as { artifacts?: Array<{ path?: string }> };
    assert.equal(listPayload.artifacts?.[0]?.path, ".omagy/reports/review.md");

    const read = await handleMemoryToolCall({ params: { name: "omagy_artifact_read", arguments: { workingDirectory: cwd, path: ".omagy/reports/review.md" } } });
    assert.equal((textPayload(read) as { content?: string }).content, "clean");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("unknown memory MCP tool returns an error result", async () => {
  const result = await handleMemoryToolCall({ params: { name: "omagy_artifact_write", arguments: {} } });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /Unknown tool/);
});
