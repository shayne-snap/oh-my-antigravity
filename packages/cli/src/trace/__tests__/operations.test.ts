import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { traceSummary, traceTimeline } from "../operations.js";

async function withTraceRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "omagy-trace-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("trace timeline merges hook logs and mode lifecycle events", async () => {
  await withTraceRoot(async (root) => {
    await mkdir(join(root, ".omagy", "logs"), { recursive: true });
    await mkdir(join(root, ".omagy", "state"), { recursive: true });
    await writeFile(join(root, ".omagy", "logs", "turns-2026-01-01.jsonl"), [
      JSON.stringify({ timestamp: "2026-01-01T00:01:00.000Z", type: "hook", hook_event_name: "PostToolUse", tool_name: "Bash", input_preview: "npm test" }),
      JSON.stringify({ timestamp: "2026-01-01T00:03:00.000Z", type: "hook", hook_event_name: "Stop" }),
      "",
    ].join("\n"), "utf8");
    await writeFile(join(root, ".omagy", "state", "ralph-state.json"), `${JSON.stringify({
      active: false,
      current_phase: "complete",
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T00:04:00.000Z",
    })}\n`, "utf8");

    const result = await traceTimeline({ workingDirectory: root, filter: "all" });
    assert.equal(result.command, "omagy trace timeline");
    assert.equal(result.entryCount, 4);
    assert.deepEqual(result.timeline.map((entry) => entry.type), ["mode_start", "turn", "turn", "mode_end"]);
  });
});

test("trace summary counts turn types and mode starts/ends", async () => {
  await withTraceRoot(async (root) => {
    await mkdir(join(root, ".omagy", "logs"), { recursive: true });
    await mkdir(join(root, ".omagy", "state"), { recursive: true });
    await writeFile(join(root, ".omagy", "logs", "turns-2026-01-01.jsonl"), [
      JSON.stringify({ timestamp: "2026-01-01T00:01:00.000Z", type: "hook" }),
      JSON.stringify({ timestamp: "2026-01-01T00:02:00.000Z", type: "hook" }),
      "",
    ].join("\n"), "utf8");
    await writeFile(join(root, ".omagy", "state", "team-state.json"), `${JSON.stringify({
      active: true,
      current_phase: "executing",
      started_at: "2026-01-01T00:00:00.000Z",
    })}\n`, "utf8");

    const result = await traceSummary({ workingDirectory: root });
    assert.equal(result.turns.total, 2);
    assert.equal(result.turns.byType.hook, 2);
    assert.equal(result.modes.team.starts, 1);
    assert.equal(result.modes.team.ends, 0);
  });
});
