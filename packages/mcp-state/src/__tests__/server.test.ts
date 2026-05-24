import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTask, initTeamState } from "../../../cli/src/team/state.js";

process.env.OMAGY_MCP_STATE_DISABLE_AUTO_START = "1";

const { buildStateServerTools, handleStateToolCall } = await import("../server.js");

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-mcp-${name}-`));
}

function textPayload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

test("state MCP tools expose read-only state plus structured team API", () => {
  const tools = buildStateServerTools();
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names.sort(), [
    "omagy_code_review_status",
    "omagy_state_get_status",
    "omagy_state_list_active",
    "omagy_state_read",
    "omagy_team_api",
    "omagy_team_summary",
    "omagy_workflow_status",
  ].sort());
  assert.equal(names.includes("omagy_state_write"), false);
  assert.equal(names.includes("omagy_state_clear"), false);
  const readOnlyTools = tools.filter((tool) => tool.name !== "omagy_team_api");
  for (const tool of readOnlyTools) assert.deepEqual(tool.annotations, { readOnlyHint: true });
  assert.equal(tools.find((tool) => tool.name === "omagy_team_api")?.annotations, undefined);
});

test("state_list_active is side-effect-free without setup", async () => {
  const cwd = await tempDir("side-effect-free");
  try {
    const stateDir = join(cwd, ".omagy", "state");
    const result = await handleStateToolCall({ params: { name: "omagy_state_list_active", arguments: { workingDirectory: cwd } } });
    assert.equal(result.isError, undefined);
    assert.equal(existsSync(stateDir), false);
    assert.deepEqual(textPayload(result), { active: [] });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("state_get_status reads existing mode state", async () => {
  const cwd = await tempDir("status");
  try {
    await mkdir(join(cwd, ".omagy", "state"), { recursive: true });
    await writeFile(join(cwd, ".omagy", "state", "ultraqa-state.json"), JSON.stringify({ active: true, current_phase: "adversarial-e2e" }), "utf8");
    const result = await handleStateToolCall({ params: { name: "omagy_state_get_status", arguments: { workingDirectory: cwd, mode: "ultraqa" } } });
    const payload = textPayload(result) as { statuses?: { ultraqa?: { exists?: boolean; active?: boolean; phase?: string } } };
    assert.equal(payload.statuses?.ultraqa?.exists, true);
    assert.equal(payload.statuses?.ultraqa?.active, true);
    assert.equal(payload.statuses?.ultraqa?.phase, "adversarial-e2e");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("code-review status fails closed without creating state", async () => {
  const cwd = await tempDir("review");
  try {
    const result = await handleStateToolCall({ params: { name: "omagy_code_review_status", arguments: { workingDirectory: cwd } } });
    const payload = textPayload(result);
    assert.equal(payload.clean, false);
    assert.equal(payload.status, "missing");
    assert.equal(existsSync(join(cwd, ".omagy", "state")), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team summary returns missing team without throwing and reads existing team counts", async () => {
  const cwd = await tempDir("team");
  try {
    const missing = await handleStateToolCall({ params: { name: "omagy_team_summary", arguments: { workingDirectory: cwd, team_name: "missing" } } });
    assert.equal(textPayload(missing).exists, false);

    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    await createTask(cwd, "demo", { subject: "one", description: "first" });
    const existing = await handleStateToolCall({ params: { name: "omagy_team_summary", arguments: { workingDirectory: cwd, team_name: "demo" } } });
    const payload = textPayload(existing) as { exists?: boolean; tasks?: { total?: number; pending?: number } };
    assert.equal(payload.exists, true);
    assert.equal(payload.tasks?.total, 1);
    assert.equal(payload.tasks?.pending, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("team MCP API invokes structured team operations without shell JSON quoting", async () => {
  const cwd = await tempDir("team-api");
  try {
    await initTeamState("demo", "demo task", "implementer", 1, cwd);
    const created = await handleStateToolCall({
      params: {
        name: "omagy_team_api",
        arguments: {
          workingDirectory: cwd,
          operation: "create-task",
          input: { team_name: "demo", subject: "via mcp", description: "created through structured MCP API" },
        },
      },
    });
    const createdPayload = textPayload(created) as { ok?: boolean; command?: string; data?: { task?: { subject?: string } } };
    assert.equal(createdPayload.ok, true);
    assert.equal(createdPayload.command, "omagy team api create-task");
    assert.equal(createdPayload.data?.task?.subject, "via mcp");

    const listed = await handleStateToolCall({
      params: {
        name: "omagy_team_api",
        arguments: {
          workingDirectory: cwd,
          operation: "list-tasks",
          input: { team_name: "demo" },
        },
      },
    });
    const listedPayload = textPayload(listed) as { data?: { tasks?: unknown[] } };
    assert.equal(listedPayload.data?.tasks?.length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("unknown MCP tool returns an error result", async () => {
  const result = await handleStateToolCall({ params: { name: "omagy_state_write", arguments: {} } });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /Unknown tool/);
});
