import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeMemoryOperation } from "../../memory/operations.js";
import { executeWikiOperation } from "../../wiki/command.js";
import { dispatchHook } from "../runtime.js";

async function tempStateRoot(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-hook-${name}-`));
}

async function writeModeState(root: string, mode: string, state: Record<string, unknown>): Promise<void> {
  await mkdir(join(root, ".omagy", "state"), { recursive: true });
  await writeFile(join(root, ".omagy", "state", `${mode}-state.json`), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function withStateRoot<T>(name: string, fn: (root: string) => Promise<T>): Promise<T> {
  const root = await tempStateRoot(name);
  const oldRoot = process.env.OMAGY_ROOT;
  process.env.OMAGY_ROOT = root;
  try {
    await writeFile(join(root, ".keep"), "", "utf8");
    return await fn(root);
  } finally {
    if (oldRoot == null) delete process.env.OMAGY_ROOT;
    else process.env.OMAGY_ROOT = oldRoot;
    await rm(root, { recursive: true, force: true });
  }
}

test("PreToolUse blocks direct .omagy state mutation shell commands", async () => {
  const result = await dispatchHook("PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: "echo '{}' > .omagy/state/ultrawork-state.json" },
  });
  assert.equal(result.continue, false);
  assert.equal(result.decision, "block");
  assert.equal(result.omagy?.stopReason, "direct_state_mutation_blocked");
});

test("Stop blocks active non-terminal ultrawork", async () => {
  await withStateRoot("active-ultrawork", async (root) => {
    await writeModeState(root, "ultrawork", { active: true, current_phase: "executing" });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, false);
    assert.equal(result.omagy?.stopReason, "ultrawork_active_stop_blocked");
  });
});

test("Stop allows terminal ultrawork with verification evidence", async () => {
  await withStateRoot("complete-ultrawork", async (root) => {
    await writeModeState(root, "ultrawork", { active: true, current_phase: "complete", verification_evidence: ["npm test passed"] });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, true);
  });
});

test("Stop blocks terminal Ralph without a passing completion audit", async () => {
  await withStateRoot("ralph-no-audit", async (root) => {
    await writeModeState(root, "ralph", { active: true, current_phase: "complete" });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, false);
    assert.equal(result.omagy?.stopReason, "ralph_completion_audit_blocked");
    const state = JSON.parse(await readFile(join(root, ".omagy", "state", "ralph-state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "verifying");
    assert.equal(state.completion_audit_gate, "blocked");
    assert.equal(state.completion_audit_missing_reason, "missing_completion_audit");
    assert.equal(state.stop_reason, "missing_completion_audit:missing_completion_audit");
  });
});

test("Stop allows terminal Ralph with a passing completion audit", async () => {
  await withStateRoot("ralph-audit", async (root) => {
    await writeModeState(root, "ralph", {
      active: true,
      current_phase: "complete",
      completion_audit: {
        passed: true,
        prompt_to_artifact_checklist: ["request covered"],
        verification_evidence: ["npm test"],
      },
    });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, true);
  });
});

test("Stop blocks active non-terminal team state", async () => {
  await withStateRoot("active-team", async (root) => {
    await writeModeState(root, "team", { active: true, current_phase: "team-verify", team_name: "demo" });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, false);
    assert.equal(result.omagy?.stopReason, "team_active_stop_blocked");
    assert.match(String(result.omagy?.instruction), /omagy team api read-stall-state/);
    assert.equal(result.omagy?.team_name, "demo");
  });
});

test("PostToolUse captures successful verification commands for active workflows", async () => {
  await withStateRoot("posttool-evidence", async (root) => {
    await writeModeState(root, "ultrawork", { active: true, current_phase: "executing" });
    await writeModeState(root, "ralph", { active: true, current_phase: "verifying" });
    const result = await dispatchHook("PostToolUse", {
      cwd: root,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_response: { status: 0, stdout: "24 tests passed" },
    });
    assert.equal(result.continue, true);
    assert.equal(result.omagy?.captured, true);
    const ultraworkRaw = await readFile(join(root, ".omagy", "state", "ultrawork-state.json"), "utf8");
    const ultrawork = JSON.parse(ultraworkRaw) as { recent_tool_evidence?: Array<{ command?: string; status?: string }> };
    assert.equal(ultrawork.recent_tool_evidence?.[0]?.command, "npm test");
    assert.equal(ultrawork.recent_tool_evidence?.[0]?.status, "pass");
    const ralphRaw = await readFile(join(root, ".omagy", "state", "ralph-state.json"), "utf8");
    const ralph = JSON.parse(ralphRaw) as { recent_tool_evidence?: Array<{ command?: string; status?: string }> };
    assert.equal(ralph.recent_tool_evidence?.[0]?.command, "npm test");
    assert.equal(ralph.recent_tool_evidence?.[0]?.status, "pass");
    const ledgerRaw = await readFile(join(root, ".omagy", "state", "ralph-progress.json"), "utf8");
    const ledger = JSON.parse(ledgerRaw) as { entries?: Array<{ kind?: string; command?: string; status?: string }> };
    assert.equal(ledger.entries?.[0]?.kind, "verification");
    assert.equal(ledger.entries?.[0]?.command, "npm test");
    assert.equal(ledger.entries?.[0]?.status, "pass");
  });
});

test("dispatchHook records trace log entries and metrics", async () => {
  await withStateRoot("trace-log", async (root) => {
    const result = await dispatchHook("PostToolUse", {
      cwd: root,
      thread_id: "thread-1",
      turn_id: "turn-1",
      tool_name: "Bash",
      tool_input: { command: "echo trace-smoke" },
      tool_response: { status: 0, stdout: "trace-smoke" },
    });
    assert.equal(result.continue, true);
    const logRaw = await readFile(join(root, ".omagy", "logs", `turns-${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    const entry = JSON.parse(logRaw.trim()) as { type?: string; hook_event_name?: string; thread_id?: string; input_preview?: string; output_preview?: string };
    assert.equal(entry.type, "hook");
    assert.equal(entry.hook_event_name, "PostToolUse");
    assert.equal(entry.thread_id, "thread-1");
    assert.equal(entry.input_preview, "echo trace-smoke");
    assert.equal(entry.output_preview, "trace-smoke");
    const metrics = JSON.parse(await readFile(join(root, ".omagy", "metrics.json"), "utf8")) as { total_turns?: number; session_turns?: number };
    assert.equal(metrics.total_turns, 1);
    assert.equal(metrics.session_turns, 1);
  });
});

test("PostToolUse records team leader activity without requiring evidence-shaped commands", async () => {
  await withStateRoot("posttool-team-activity", async (root) => {
    await writeModeState(root, "team", { active: true, current_phase: "executing", team_name: "demo" });
    const result = await dispatchHook("PostToolUse", {
      cwd: root,
      tool_name: "Bash",
      tool_input: { command: "echo leader-ping" },
      tool_response: { status: 0, stdout: "leader-ping" },
    });
    assert.equal(result.continue, true);
    assert.equal(result.omagy?.captured, true);
    const raw = await readFile(join(root, ".omagy", "state", "team-state.json"), "utf8");
    const state = JSON.parse(raw) as { last_leader_activity_at?: string; recent_leader_activity?: Array<{ command?: string; status?: string }> };
    assert.match(state.last_leader_activity_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(state.recent_leader_activity?.[0]?.command, "echo leader-ping");
    assert.equal(state.recent_leader_activity?.[0]?.status, "pass");
  });
});

test("PreInvocation leaves code-review subagent launch to the skill path", async () => {
  await withStateRoot("review-preinvocation-lifecycle", async (root) => {
    await writeModeState(root, "review", {
      version: 1,
      mode: "review",
      active: true,
      current_phase: "awaiting_lanes",
      updated_at: "2026-01-01T00:00:00.000Z",
      lanes: {
        "code-reviewer": { lane: "code-reviewer", status: "pending", prompt: "code-reviewer prompt", updated_at: "2026-01-01T00:00:00.000Z", files_reviewed: [], findings: [], evidence: [] },
        architect: { lane: "architect", status: "pending", prompt: "architect prompt", updated_at: "2026-01-01T00:00:00.000Z", files_reviewed: [], findings: [], evidence: [] },
      },
      files_reviewed: [],
      findings: [],
      evidence: [],
      return_to_fix_reason: null,
    });
    const result = await dispatchHook("PreInvocation", { cwd: root });
    assert.equal(result.continue, true);
    assert.equal(result.injectSteps, undefined);
    assert.equal(result.omagy?.injected, false);
    assert.equal(result.omagy?.mode, "review");
    const raw = await readFile(join(root, ".omagy", "state", "review-state.json"), "utf8");
    const parsed = JSON.parse(raw) as { current_phase?: string };
    assert.equal(parsed.current_phase, "awaiting_lanes");
  });
});

test("PreInvocation injects priority note and bounded wiki context when present", async () => {
  await withStateRoot("preinvocation-knowledge", async (root) => {
    await executeMemoryOperation("notepad_write_priority", {
      workingDirectory: root,
      content: "Prefer the durable wiki contract.",
    });
    await executeWikiOperation("wiki_ingest", {
      workingDirectory: root,
      title: "Runtime Contract",
      content: "The runtime contract is CLI-first and MCP-backed.",
      tags: ["runtime", "contract"],
      category: "architecture",
    });

    const result = await dispatchHook("PreInvocation", { cwd: root });
    assert.equal(result.continue, true);
    assert.equal(result.omagy?.injected, true);
    assert.equal(result.omagy?.knowledge_context, true);
    const message = String(result.injectSteps?.[0]?.ephemeralMessage ?? "");
    assert.match(message, /Omagy Priority Notes/);
    assert.match(message, /Prefer the durable wiki contract/);
    assert.match(message, /Omagy Wiki: 1 pages at omagy_wiki/);
    assert.match(message, /Runtime Contract/);
  });
});

test("hook CLI accepts invocation lifecycle events declared by hooks.json", async () => {
  await withStateRoot("preinvocation-cli", async (root) => {
    const result = spawnSync("node", [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), "hook", "PreInvocation"], {
      input: JSON.stringify({ cwd: root }),
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout ?? "") as { continue?: boolean; omagy?: { event?: string } };
    assert.equal(parsed.continue, true);
    assert.equal(parsed.omagy?.event, "PreInvocation");
  });
});

test("Stop blocks active incomplete review state", async () => {
  await withStateRoot("active-review", async (root) => {
    await writeModeState(root, "review", {
      version: 1,
      mode: "review",
      active: true,
      current_phase: "awaiting_lanes",
      updated_at: "2026-01-01T00:00:00.000Z",
      lanes: {
        "code-reviewer": { lane: "code-reviewer", status: "complete", prompt: "code-reviewer", updated_at: "2026-01-01T00:00:00.000Z", files_reviewed: [], findings: [], evidence: [] },
        architect: { lane: "architect", status: "pending", prompt: "architect", updated_at: "2026-01-01T00:00:00.000Z", files_reviewed: [], findings: [], evidence: [] },
      },
      files_reviewed: [],
      findings: [],
      evidence: [],
      return_to_fix_reason: null,
    });
    const result = await dispatchHook("Stop", { cwd: root });
    assert.equal(result.continue, false);
    assert.equal(result.omagy?.stopReason, "review_active_stop_blocked");
    assert.deepEqual(result.omagy?.missing_lanes, ["architect"]);
  });
});

test("omagy hook Stop fails closed on malformed JSON", () => {
  const result = spawnSync("node", [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), "hook", "Stop"], {
    input: "{not json",
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout ?? "") as { continue?: boolean; decision?: string; omagy?: { stopReason?: string } };
  assert.equal(parsed.continue, false);
  assert.equal(parsed.decision, "block");
  assert.equal(parsed.omagy?.stopReason, "malformed_stop_payload");
});
