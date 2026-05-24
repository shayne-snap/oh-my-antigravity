import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dispatchHook } from "../../hook/runtime.js";
import { buildTmuxSplitArgs, shellEscape, watchRenderLoop } from "../command.js";
import { renderHud } from "../render.js";
import { readHudContext } from "../state.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-hud-${name}-`));
}

async function writeState(cwd: string, mode: string, state: Record<string, unknown>): Promise<void> {
  await mkdir(join(cwd, ".omagy", "state"), { recursive: true });
  await writeFile(join(cwd, ".omagy", "state", `${mode}-state.json`), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function omagy(args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("renderHud sanitizes control characters and truncates to width", () => {
  const line = renderHud({
    command: "omagy hud",
    preset: "focused",
    cwd: "/tmp",
    branch: "main\u0007branch",
    run_state: null,
    modes: [],
    team: null,
    hud_state: null,
  }, { maxWidth: 24 });
  assert.equal(/\u0007/.test(line), false);
  assert.ok(line.length <= 24);
});

test("hud json is stable when no state exists", async () => {
  const cwd = await tempDir("idle");
  try {
    const result = omagy(["hud", "--json"], cwd);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const parsed = JSON.parse(result.stdout) as { command?: string; preset?: string; modes?: unknown[] };
    assert.equal(parsed.command, "omagy hud");
    assert.equal(parsed.preset, "focused");
    assert.deepEqual(parsed.modes, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("hud renders active ralph and ultrawork state", async () => {
  const cwd = await tempDir("active");
  try {
    await writeState(cwd, "ralph", { active: true, current_phase: "executing", iteration: 2, max_iterations: 5 });
    await writeState(cwd, "ultrawork", { active: true, current_phase: "verify" });
    const ctx = await readHudContext(cwd, "minimal");
    const rendered = renderHud(ctx);
    assert.match(rendered, /ralph:2\/5/);
    assert.match(rendered, /ultrawork/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PostToolUse records lightweight hud activity state", async () => {
  const cwd = await tempDir("activity");
  try {
    await dispatchHook("PostToolUse", { cwd, tool_name: "Read" });
    const raw = await readFile(join(cwd, ".omagy", "state", "hud-state.json"), "utf8");
    const parsed = JSON.parse(raw) as { last_event?: string; turn_count?: number; last_turn_at?: string };
    assert.equal(parsed.last_event, "PostToolUse");
    assert.equal(parsed.turn_count, 1);
    assert.ok(parsed.last_turn_at);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("watchRenderLoop can run one injected tick", async () => {
  const controller = new AbortController();
  let ticks = 0;
  await watchRenderLoop(async () => {
    ticks += 1;
    controller.abort();
  }, { signal: controller.signal, sleepFn: async () => undefined });
  assert.equal(ticks, 1);
});

test("tmux command arguments preserve cwd and shell-escape node entrypoint", () => {
  assert.equal(shellEscape("a'b"), "'a'\\''b'");
  const args = buildTmuxSplitArgs("/tmp/project dir", "/tmp/omagy's.js", "full");
  assert.deepEqual(args.slice(0, 6), ["split-window", "-v", "-l", "4", "-c", "/tmp/project dir"]);
  assert.match(args[6] ?? "", /hud --watch --preset=full/);
  assert.match(args[6] ?? "", /omagy'\\''s\.js/);
});
