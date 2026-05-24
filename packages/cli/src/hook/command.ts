import { dispatchHook, type OmagyHookEventName } from "./runtime.js";

const EVENTS = new Set(["PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"]);

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

function parseEvent(raw: string | undefined): OmagyHookEventName {
  if (!raw || !EVENTS.has(raw)) throw new Error(`Usage: omagy hook <${[...EVENTS].join("|")}>`);
  return raw as OmagyHookEventName;
}

export async function hookCommand(args: string[]): Promise<void> {
  const event = parseEvent(args[0]);
  const raw = await readStdin();
  let payload: Record<string, unknown>;
  try {
    const parsed = raw.trim() ? JSON.parse(raw) as unknown : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("hook payload must be a JSON object");
    payload = parsed as Record<string, unknown>;
  } catch (error) {
    const reason = `Malformed Omagy ${event} hook payload: ${(error as Error).message}`;
    const output = event === "Stop"
      ? { continue: false, decision: "block", reason, omagy: { stopReason: "malformed_stop_payload" } }
      : { continue: true, omagy: { event, warning: reason } };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return;
  }

  const output = await dispatchHook(event, payload);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
