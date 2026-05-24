import { spawn } from "node:child_process";

export type JsonObject = Record<string, unknown>;

async function runTmux(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const binary = env.TMUX_BINARY?.trim() || "tmux";
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"], env });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      if (code !== 0) return resolve(undefined);
      const value = stdout.trim();
      resolve(value || undefined);
    });
  });
}

async function captureTmuxWindowForPane(paneId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (!env.TMUX) return undefined;
  return runTmux(["display-message", "-p", "-t", paneId, "#{window_id}"], env);
}

export async function withModeRuntimeContext(
  existing: JsonObject | undefined,
  next: JsonObject,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JsonObject> {
  const paneId = typeof env.TMUX_PANE === "string" && env.TMUX_PANE.trim() ? env.TMUX_PANE.trim() : undefined;
  if (!paneId) return next;

  const previousWindowId = typeof existing?.tmux_window_id === "string" ? existing.tmux_window_id : undefined;
  const windowId = await captureTmuxWindowForPane(paneId, env);
  return {
    ...next,
    tmux_pane_id: paneId,
    tmux_window_id: windowId ?? previousWindowId,
  };
}
