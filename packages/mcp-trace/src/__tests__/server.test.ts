import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.OMAGY_MCP_TRACE_DISABLE_AUTO_START = "1";

const { buildTraceServerTools, handleTraceToolCall } = await import("../server.js");

async function withTraceRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "omagy-mcp-trace-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("trace MCP exposes read-only timeline and summary tools", () => {
  const tools = buildTraceServerTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["omagy_trace_timeline", "omagy_trace_summary"]);
  assert.equal(tools.every((tool) => tool.annotations?.readOnlyHint === true), true);
});

test("trace MCP summary delegates to trace operations", async () => {
  await withTraceRoot(async (root) => {
    await mkdir(join(root, ".omagy", "logs"), { recursive: true });
    await writeFile(join(root, ".omagy", "logs", "turns-2026-01-01.jsonl"), `${JSON.stringify({
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "hook",
    })}\n`, "utf8");
    const response = await handleTraceToolCall({
      params: {
        name: "omagy_trace_summary",
        arguments: { workingDirectory: root },
      },
    });
    assert.equal(response.isError, undefined);
    const parsed = JSON.parse(response.content[0]!.text) as { command?: string; turns?: { total?: number } };
    assert.equal(parsed.command, "omagy trace summary");
    assert.equal(parsed.turns?.total, 1);
  });
});
