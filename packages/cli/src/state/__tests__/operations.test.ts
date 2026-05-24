import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { executeStateOperation } from "../operations.js";

type JsonObject = Record<string, unknown>;

function tempWorkdir(name: string): string {
  return join(process.cwd(), ".tmp", "state-tests", `${name}-${randomUUID()}`);
}

async function resetEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  try {
    delete process.env.OMAGY_ROOT;
    delete process.env.OMAGY_STATE_ROOT;
    delete process.env.OMAGY_SESSION_ID;
    delete process.env.OMAGY_MCP_WORKDIR_ROOTS;
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    delete process.env.TMUX_BINARY;
    return await fn();
  } finally {
    process.env = saved;
  }
}

async function withWorkdir<T>(name: string, fn: (dir: string) => Promise<T>): Promise<T> {
  return resetEnv(async () => {
    const dir = tempWorkdir(name);
    await mkdir(dir, { recursive: true });
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

function responseJson(response: Awaited<ReturnType<typeof executeStateOperation>>): JsonObject {
  assert.equal(response.isError, undefined, response.content[0]?.text);
  return JSON.parse(response.content[0]!.text) as JsonObject;
}

async function writeState(dir: string, mode: string, state: JsonObject, extra: JsonObject = {}): Promise<JsonObject> {
  return responseJson(await executeStateOperation("state_write", {
    workingDirectory: dir,
    mode,
    state,
    ...extra,
  }));
}

test("missing reads, list-active, and get-status do not create state directories", async () => {
  await withWorkdir("missing", async (dir) => {
    const read = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "deep-interview" }));
    assert.equal(read.exists, false);

    const active = responseJson(await executeStateOperation("state_list_active", { workingDirectory: dir }));
    assert.deepEqual(active.active, []);

    const status = responseJson(await executeStateOperation("state_get_status", { workingDirectory: dir }));
    assert.equal(existsSync(join(dir, ".omagy")), false);
    assert.ok((status.statuses as JsonObject)["deep-interview"]);
    assert.ok((status.statuses as JsonObject).ultraqa);
  });
});

test("write/read uses per-mode state files under .omagy/state", async () => {
  await withWorkdir("write-read", async (dir) => {
    const write = await writeState(dir, "deep-interview", { active: true, current_phase: "questions", answer_count: 2 });
    assert.equal(write.mode, "deep-interview");
    assert.equal(write.path, join(dir, ".omagy", "state", "deep-interview-state.json"));

    const read = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "deep-interview" }));
    assert.equal(read.exists, true);
    const state = read.state as JsonObject;
    assert.equal(state.mode, "deep-interview");
    assert.equal(state.active, true);
    assert.equal(state.current_phase, "questions");
    assert.equal(state.answer_count, 2);
  });
});

test("write normalizes terminal workflow lifecycle values", async () => {
  await withWorkdir("terminal-lifecycle", async (dir) => {
    await writeState(dir, "ralph", { active: false, current_phase: "complete", lifecycle_outcome: "complete" });

    const read = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "ralph" }));
    const state = read.state as JsonObject;
    assert.equal(state.lifecycle_outcome, "finished");
    assert.equal(state.run_outcome, "finish");
    assert.equal(state.active, false);
  });
});

test("explicit session writes are isolated and root fallback is read-only", async () => {
  await withWorkdir("session", async (dir) => {
    await writeState(dir, "review", { active: true, current_phase: "root" });
    await writeState(dir, "review", { active: true, current_phase: "session" }, { session_id: "s1" });

    const sessionRead = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "review", session_id: "s1" }));
    assert.equal((sessionRead.state as JsonObject).current_phase, "session");

    const missingSessionRead = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "review", session_id: "s2" }));
    assert.equal((missingSessionRead.state as JsonObject).current_phase, "root");

    const active = responseJson(await executeStateOperation("state_list_active", { workingDirectory: dir, session_id: "s2" }));
    assert.deepEqual(active.active, []);
  });
});

test("concurrent writes to the same mode preserve fields", async () => {
  await withWorkdir("concurrent", async (dir) => {
    await Promise.all(Array.from({ length: 16 }, (_, index) => {
      return executeStateOperation("state_write", {
        workingDirectory: dir,
        mode: "team",
        state: { [`k${index}`]: index, active: true },
      });
    }));

    const read = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "team" }));
    const state = read.state as JsonObject;
    for (let index = 0; index < 16; index++) {
      assert.equal(state[`k${index}`], index);
    }
  });
});

test("clear supports session shadowing and all_sessions removal", async () => {
  await withWorkdir("clear", async (dir) => {
    await writeState(dir, "review", { active: true, current_phase: "root" });
    const clearedSession = responseJson(await executeStateOperation("state_clear", {
      workingDirectory: dir,
      mode: "review",
      session_id: "s1",
    }));
    assert.equal(clearedSession.shadowedRoot, true);

    const sessionRead = responseJson(await executeStateOperation("state_read", { workingDirectory: dir, mode: "review", session_id: "s1" }));
    assert.equal((sessionRead.state as JsonObject).active, false);
    assert.equal((sessionRead.state as JsonObject).current_phase, "cleared");

    await writeState(dir, "review", { active: true, current_phase: "session2" }, { session_id: "s2" });
    const clearedAll = responseJson(await executeStateOperation("state_clear", {
      workingDirectory: dir,
      mode: "review",
      all_sessions: true,
    }));
    assert.equal(clearedAll.all_sessions, true);
    assert.equal(existsSync(join(dir, ".omagy", "state", "review-state.json")), false);
    assert.equal(existsSync(join(dir, ".omagy", "state", "sessions", "s1", "review-state.json")), false);
    assert.equal(existsSync(join(dir, ".omagy", "state", "sessions", "s2", "review-state.json")), false);
  });
});

test("writes capture tmux pane and window context when available", async () => {
  await withWorkdir("tmux", async (dir) => {
    const fakeTmux = join(dir, "fake-tmux");
    await writeFile(fakeTmux, "#!/bin/sh\necho @9\n", { encoding: "utf8", mode: 0o755 });
    process.env.TMUX = "/tmp/tmux";
    process.env.TMUX_PANE = "%777";
    process.env.TMUX_BINARY = fakeTmux;

    await writeState(dir, "ultrawork", { active: true });
    const raw = await readFile(join(dir, ".omagy", "state", "ultrawork-state.json"), "utf8");
    const state = JSON.parse(raw) as JsonObject;
    assert.equal(state.tmux_pane_id, "%777");
    assert.equal(state.tmux_window_id, "@9");
  });
});

test("rejects traversal-shaped mode and session identifiers", async () => {
  await withWorkdir("traversal", async (dir) => {
    const badMode = await executeStateOperation("state_write", { workingDirectory: dir, mode: "../x", state: {} });
    assert.equal(badMode.isError, true);
    assert.match(badMode.content[0]!.text, /path separators|"\.\."/);

    const badSession = await executeStateOperation("state_write", { workingDirectory: dir, mode: "review", session_id: "../s", state: {} });
    assert.equal(badSession.isError, true);
    assert.match(badSession.content[0]!.text, /session_id/);
  });
});
