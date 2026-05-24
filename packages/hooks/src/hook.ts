#!/usr/bin/env node
async function readStdin(): Promise<string> {
  return await new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const event = process.argv[2] ?? "unknown";
const raw = await readStdin();
let payload: unknown = {};
try {
  payload = raw.trim() ? JSON.parse(raw) : {};
} catch {
  payload = { raw };
}

if (event === "statusLine") {
  emit({ text: "omagy" });
} else {
  emit({ continue: true, omagy: { event, payload_seen: Boolean(payload) } });
}
