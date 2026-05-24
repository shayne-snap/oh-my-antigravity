import { traceSummary, traceTimeline } from "./operations.js";

export interface TraceCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy trace <timeline|summary> [--input <json>] [--json]

Examples:
  omagy trace timeline --json
  omagy trace timeline --input '{"last":20,"filter":"all"}' --json
  omagy trace summary --json
`;

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): Record<string, unknown> {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as Record<string, unknown>;
}

function stringInput(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberInput(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

function prettyTimeline(value: Awaited<ReturnType<typeof traceTimeline>>): string {
  const lines = [
    "OMAGY TRACE TIMELINE",
    `entries: ${value.entryCount}/${value.totalAvailable}`,
    `filter: ${value.filter}`,
    "",
  ];
  for (const entry of value.timeline) {
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
    const type = typeof entry.type === "string" ? entry.type : "unknown";
    const mode = typeof entry.mode === "string" ? ` ${entry.mode}` : "";
    const turnType = typeof entry.turn_type === "string" ? ` ${entry.turn_type}` : "";
    const tool = typeof entry.tool_name === "string" ? ` ${entry.tool_name}` : "";
    const preview = typeof entry.input_preview === "string" && entry.input_preview ? ` - ${entry.input_preview}` : "";
    lines.push(`${timestamp} ${type}${mode}${turnType}${tool}${preview}`.trim());
  }
  if (value.timeline.length === 0) lines.push("(no trace entries)");
  return `${lines.join("\n")}\n`;
}

function prettySummary(value: Awaited<ReturnType<typeof traceSummary>>): string {
  const modeLines = Object.entries(value.modes).map(([mode, counts]) => `  ${mode}: starts=${counts.starts} ends=${counts.ends}`);
  const typeLines = Object.entries(value.turns.byType).map(([type, count]) => `  ${type}: ${count}`);
  return [
    "OMAGY TRACE SUMMARY",
    `turns: ${value.turns.total}`,
    `first: ${value.turns.firstAt ?? "N/A"}`,
    `last: ${value.turns.lastAt ?? "N/A"}`,
    `duration: ${value.turns.durationFormatted}`,
    "",
    "turn types:",
    ...(typeLines.length ? typeLines : ["  (none)"]),
    "",
    "modes:",
    ...(modeLines.length ? modeLines : ["  (none)"]),
    "",
  ].join("\n");
}

export async function traceCommand(args: string[], deps: TraceCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });
  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    stdout.write(USAGE);
    return;
  }
  if (action !== "timeline" && action !== "summary") {
    stderr.write(`${USAGE}\n`);
    setExitCode(1);
    return;
  }

  try {
    const input = parseInput(findArg(args, "--input"));
    if (action === "timeline") {
      const output = await traceTimeline({
        workingDirectory: stringInput(input, "workingDirectory"),
        filter: stringInput(input, "filter"),
        last: numberInput(input, "last"),
      });
      stdout.write(shouldJson(args) ? `${compactJson(output)}\n` : prettyTimeline(output));
      return;
    }
    const output = await traceSummary({ workingDirectory: stringInput(input, "workingDirectory") });
    stdout.write(shouldJson(args) ? `${compactJson(output)}\n` : prettySummary(output));
  } catch (error) {
    stderr.write(`omagy trace: ${(error as Error).message}\n`);
    setExitCode(1);
  }
}
