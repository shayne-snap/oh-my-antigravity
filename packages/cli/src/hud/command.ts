import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readHudContext } from "./state.js";
import { renderHud } from "./render.js";
import type { HudPreset } from "./types.js";

const HUD_HELP = `Usage:
  omagy hud [--json]
  omagy hud --watch [--preset=minimal|focused|full]
  omagy hud --tmux [--preset=minimal|focused|full]
`;

interface HudFlags {
  json: boolean;
  watch: boolean;
  tmux: boolean;
  preset: HudPreset;
}

function parsePreset(value: string | undefined): HudPreset {
  if (value === "minimal" || value === "focused" || value === "full") return value;
  if (value == null) return "focused";
  throw new Error("--preset must be one of: minimal, focused, full");
}

function parseFlags(args: string[]): HudFlags {
  let preset: HudPreset = "focused";
  for (const arg of args) {
    if (arg.startsWith("--preset=")) preset = parsePreset(arg.slice("--preset=".length));
  }
  const presetIndex = args.indexOf("--preset");
  if (presetIndex >= 0) preset = parsePreset(args[presetIndex + 1]);
  return {
    json: args.includes("--json"),
    watch: args.includes("--watch") || args.includes("-w"),
    tmux: args.includes("--tmux"),
    preset,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renderOnce(cwd: string, flags: HudFlags): Promise<void> {
  const ctx = await readHudContext(cwd, flags.preset);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(ctx, null, 2)}\n`);
    return;
  }
  const columns = (process.stdout as { columns?: number }).columns;
  process.stdout.write(`${renderHud(ctx, { maxWidth: columns })}\n`);
}

export async function watchRenderLoop(render: () => Promise<void>, options: { intervalMs?: number; signal?: AbortSignal; sleepFn?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const intervalMs = Math.max(0, options.intervalMs ?? 1000);
  const sleepFn = options.sleepFn ?? sleep;
  while (!options.signal?.aborted) {
    const startedAt = Date.now();
    await render();
    if (options.signal?.aborted) return;
    await sleepFn(Math.max(0, intervalMs - (Date.now() - startedAt)));
  }
}

async function renderWatch(cwd: string, flags: HudFlags): Promise<void> {
  if (!process.stdout.isTTY && !process.env.CI) {
    throw new Error("HUD watch mode requires a TTY");
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  (process as unknown as { on(event: "SIGINT", handler: () => void): void }).on("SIGINT", stop);
  try {
    await watchRenderLoop(async () => {
      const ctx = await readHudContext(cwd, flags.preset);
      process.stdout.write("\x1b[H\x1b[2J");
      const columns = (process.stdout as { columns?: number }).columns;
      process.stdout.write(`${renderHud(ctx, { maxWidth: columns })}\n`);
    }, { signal: controller.signal });
  } finally {
    (process as unknown as { off(event: "SIGINT", handler: () => void): void }).off("SIGINT", stop);
  }
}

export function shellEscape(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function omagyEntrypoint(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "omagy.js");
}

export function buildTmuxSplitArgs(cwd: string, omagyBin: string, preset: HudPreset): string[] {
  const command = `exec ${shellEscape(process.execPath)} ${shellEscape(omagyBin)} hud --watch --preset=${preset}`;
  return ["split-window", "-v", "-l", "4", "-c", cwd, command];
}

function launchTmuxPane(cwd: string, flags: HudFlags): void {
  if (!process.env.TMUX) throw new Error("Not inside a tmux session. Start tmux first, then run: omagy hud --tmux");
  const result = spawnSync("tmux", buildTmuxSplitArgs(cwd, omagyEntrypoint(), flags.preset), { stdio: "inherit" });
  if (result.status !== 0) throw new Error("Failed to create tmux HUD pane. Ensure tmux is available.");
  process.stdout.write("HUD launched in tmux pane. Close it with Ctrl+C in that pane.\n");
}

export async function hudCommand(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    process.stdout.write(HUD_HELP);
    return;
  }
  const flags = parseFlags(args);
  const cwd = process.cwd();
  if (flags.tmux) return launchTmuxPane(cwd, flags);
  if (flags.watch) return renderWatch(cwd, flags);
  await renderOnce(cwd, flags);
}
