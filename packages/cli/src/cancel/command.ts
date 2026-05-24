import {
  cancelWorkflow,
  clearRunState,
  readActiveWorkflowRefs,
  workflowModes,
  type WorkflowMode,
} from "../workflow/run-state.js";
import { cancelReviewState, readReviewStateRef } from "../review/state.js";

const CANCEL_HELP = `Usage:
  omagy cancel [--mode <ultrawork|ultragoal|ultraqa|ralph|team|review|autopilot|pipeline|autoresearch>|--all] [--json]
`;

type CancelMode = WorkflowMode | "review";

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function wantsJson(args: string[]): boolean {
  return args.includes("--json");
}

function parseMode(args: string[]): CancelMode | undefined {
  const index = args.indexOf("--mode");
  const value = index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--mode="))?.slice("--mode=".length);
  if (value == null) return undefined;
  if (value === "ultrawork" || value === "ultragoal" || value === "ultraqa" || value === "ralph" || value === "team" || value === "review" || value === "autopilot" || value === "pipeline" || value === "autoresearch") return value;
  throw new Error("--mode must be one of: ultrawork, ultragoal, ultraqa, ralph, team, review, autopilot, pipeline, autoresearch");
}

function isWorkflowMode(value: string): value is WorkflowMode {
  return value === "ultrawork" || value === "ultragoal" || value === "ultraqa" || value === "ralph" || value === "team" || value === "autopilot" || value === "pipeline" || value === "autoresearch";
}

export async function cancelCommand(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    process.stdout.write(CANCEL_HELP);
    return;
  }
  const json = wantsJson(args);
  const all = args.includes("--all");
  const explicitMode = parseMode(args);
  const activeWorkflows = (await readActiveWorkflowRefs(process.cwd())).filter((ref) => isWorkflowMode(ref.mode));
  const activeReview = await readReviewStateRef(process.cwd());
  const active: Array<{ mode: CancelMode }> = [
    ...activeWorkflows.map((ref) => ({ mode: ref.mode as WorkflowMode })),
    ...(activeReview?.state.active === true ? [{ mode: "review" as const }] : []),
  ];
  let modes: CancelMode[];

  if (all) {
    modes = [...workflowModes(), "review"];
  } else if (explicitMode) {
    modes = [explicitMode];
  } else if (active.length === 0) {
    const payload = { command: "omagy cancel", status: "idle", results: [] };
    if (json) printJson(payload);
    else process.stdout.write("No active Omagy workflow to cancel.\n");
    return;
  } else if (active.length === 1) {
    modes = [active[0]!.mode as WorkflowMode];
  } else {
    throw new Error(`Multiple active workflows found (${active.map((ref) => ref.mode).join(", ")}). Use --mode or --all.`);
  }

  const results = [];
  for (const mode of modes) {
    if (mode === "review") results.push({ mode, ...(await cancelReviewState(process.cwd())) });
    else results.push(await cancelWorkflow(mode, process.cwd()));
  }
  if (all) await clearRunState(process.cwd());

  const payload = { command: "omagy cancel", status: "cancelled", results };
  if (json) printJson(payload);
  else process.stdout.write(`cancelled: ${results.map((result) => result.mode).join(", ")}\n`);
}
