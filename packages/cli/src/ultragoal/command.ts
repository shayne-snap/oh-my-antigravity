import { readFile } from "node:fs/promises";
import {
  addUltragoalGoal,
  checkpointUltragoal,
  createUltragoalPlan,
  formatHostGoalReconciliation,
  reconcileHostGoalSnapshot,
  readUltragoalPlan,
  recordReviewBlockers,
  startNextUltragoal,
  steerUltragoal,
  summarizeUltragoalPlan,
  ULTRAGOAL_BRIEF_PATH,
  ULTRAGOAL_GOALS_PATH,
  ULTRAGOAL_LEDGER_PATH,
  type SteeringProposal,
  type UltragoalQualityGate,
  UltragoalError,
  ULTRAGOAL_STEERING_KINDS,
} from "./artifacts.js";

const HELP = `Usage:
  omagy ultragoal create-goals [--brief <text>|--brief-file <path>|--from-stdin] [--goal <title::objective>] [--goal-mode <aggregate|per-story>] [--force] [--json]
  omagy ultragoal complete-goals [--retry-failed] [--json]
  omagy ultragoal add-goal --title <title> --objective <text> [--evidence <text>] [--json]
  omagy ultragoal status [--host-goal-json <json-or-path>] [--json]
  omagy ultragoal checkpoint --goal-id <id> --status <complete|failed|blocked> --evidence <text> [--host-goal-json <json-or-path>] [--quality-gate-json <json-or-path>] [--json]
  omagy ultragoal steer --kind <${ULTRAGOAL_STEERING_KINDS.join("|")}> --evidence <text> --rationale <text> [--source <user_prompt_submit|finding|cli>] [--target-goal-id <id>] [--target-goal-ids <id,id>] [--title <text>] [--objective <text>] [--pending-order <id,id>] [--after-json <json-or-path>] [--idempotency-key <key>] [--json]
  omagy ultragoal steer --directive-json <json-or-path> [--json]
  omagy ultragoal record-review-blockers --goal-id <id> --title <text> --objective <text> --evidence <text> [--host-goal-json <json-or-path>] [--json]

Artifacts:
  ${ULTRAGOAL_BRIEF_PATH}
  ${ULTRAGOAL_GOALS_PATH}
  ${ULTRAGOAL_LEDGER_PATH}
`;

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1];
  const prefix = `${flag}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function readRepeated(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === flag && args[i + 1]) {
      values.push(args[i + 1]!);
      i += 1;
    } else if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length));
    }
  }
  return values;
}

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

async function readJsonInput(raw: string | undefined, label: string): Promise<unknown> {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed) as unknown;
    return JSON.parse(await readFile(trimmed, "utf8")) as unknown;
  } catch (error) {
    throw new UltragoalError("json_invalid", `Invalid ${label}: ${(error as Error).message}`);
  }
}

function parseGoal(raw: string): { title?: string; objective: string } {
  const [first, ...rest] = raw.split("::");
  if (rest.length === 0) return { objective: raw.trim() };
  return { title: first?.trim(), objective: rest.join("::").trim() };
}

function parseGoalMode(raw: string | undefined): "aggregate" | "per_story" | undefined {
  if (!raw) return undefined;
  if (raw === "aggregate") return "aggregate";
  if (raw === "per-story" || raw === "per_story") return "per_story";
  throw new UltragoalError("argument_invalid", "--goal-mode must be aggregate or per-story");
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UltragoalError("json_invalid", `${label} must be a JSON object`);
  return value as Record<string, unknown>;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printStatus(plan: Awaited<ReturnType<typeof readUltragoalPlan>>): void {
  const summary = summarizeUltragoalPlan(plan);
  process.stdout.write(`ultragoal: ${summary.complete}/${summary.total} complete, ${summary.pending} pending, ${summary.in_progress} in progress, ${summary.failed} failed, ${summary.blocked} blocked, ${summary.review_blocked} review-blocked\n`);
  for (const goal of plan.goals) process.stdout.write(`${goal.id === plan.active_goal_id ? "*" : "-"} ${goal.id} [${goal.status}] ${goal.title}\n`);
}

function required(value: string | undefined, label: string): string {
  if (!value || !value.trim()) throw new UltragoalError("argument_required", `${label} is required`);
  return value.trim();
}

async function createGoals(args: string[]): Promise<void> {
  const brief = hasFlag(args, "--from-stdin")
    ? await readStdin()
    : readValue(args, "--brief-file")
      ? await readFile(readValue(args, "--brief-file")!, "utf8")
      : required(readValue(args, "--brief"), "--brief, --brief-file, or --from-stdin");
  const goals = readRepeated(args, "--goal").map(parseGoal);
  const plan = await createUltragoalPlan({ brief, goals, goalMode: parseGoalMode(readValue(args, "--goal-mode")), force: hasFlag(args, "--force") });
  const payload = { command: "omagy ultragoal create-goals", status: "created", plan, summary: summarizeUltragoalPlan(plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else {
    process.stdout.write(`created ${ULTRAGOAL_GOALS_PATH}\n`);
    printStatus(plan);
  }
}

async function addGoal(args: string[]): Promise<void> {
  const result = await addUltragoalGoal({
    title: required(readValue(args, "--title"), "--title"),
    objective: required(readValue(args, "--objective"), "--objective"),
    evidence: readValue(args, "--evidence"),
  });
  const payload = { command: "omagy ultragoal add-goal", status: "added", goal: result.goal, plan: result.plan, summary: summarizeUltragoalPlan(result.plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else printStatus(result.plan);
}

async function completeGoals(args: string[]): Promise<void> {
  const result = await startNextUltragoal(process.cwd(), hasFlag(args, "--retry-failed"));
  const payload = { command: "omagy ultragoal complete-goals", status: "handoff", goal: result.goal, handoff: result.handoff, summary: summarizeUltragoalPlan(result.plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else process.stdout.write(`${result.handoff}\n`);
}

async function status(args: string[]): Promise<void> {
  const plan = await readUltragoalPlan();
  const hostGoalSnapshot = await readJsonInput(readValue(args, "--host-goal-json"), "--host-goal-json");
  const active = plan.goals.find((goal) => goal.id === plan.active_goal_id || goal.status === "in_progress");
  const reconciliation = active
    ? reconcileHostGoalSnapshot(hostGoalSnapshot, {
      expectedObjective: plan.goal_mode === "aggregate" ? plan.aggregate_objective : active.objective,
      acceptedObjectives: plan.goal_mode === "aggregate" ? plan.aggregate_objective_aliases : undefined,
      allowedStatuses: ["active", "in_progress", "complete"],
      requireSnapshot: false,
    })
    : null;
  const payload = { command: "omagy ultragoal status", status: "ok", plan, summary: summarizeUltragoalPlan(plan), reconciliation };
  if (hasFlag(args, "--json")) printJson(payload);
  else {
    printStatus(plan);
    if (reconciliation && !reconciliation.ok) process.stdout.write(`host goal warning: ${formatHostGoalReconciliation(reconciliation)}\n`);
  }
}

async function checkpoint(args: string[]): Promise<void> {
  const statusValue = required(readValue(args, "--status"), "--status");
  if (statusValue !== "complete" && statusValue !== "failed" && statusValue !== "blocked") {
    throw new UltragoalError("status_invalid", "--status must be one of: complete, failed, blocked");
  }
  const qualityGate = await readJsonInput(readValue(args, "--quality-gate-json"), "--quality-gate-json") as UltragoalQualityGate | undefined;
  const hostGoalSnapshot = await readJsonInput(readValue(args, "--host-goal-json"), "--host-goal-json");
  const plan = await checkpointUltragoal({
    goalId: required(readValue(args, "--goal-id"), "--goal-id"),
    status: statusValue,
    evidence: required(readValue(args, "--evidence"), "--evidence"),
    hostGoalSnapshot,
    qualityGate,
  });
  const payload = { command: "omagy ultragoal checkpoint", status: "checkpointed", plan, summary: summarizeUltragoalPlan(plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else printStatus(plan);
}

async function steer(args: string[]): Promise<void> {
  const directive = await readJsonInput(readValue(args, "--directive-json"), "--directive-json");
  if (directive !== undefined) {
    const raw = asRecord(directive, "--directive-json");
    const proposal = {
      kind: String(raw.kind ?? "") as SteeringProposal["kind"],
      source: typeof raw.source === "string" ? raw.source as SteeringProposal["source"] : undefined,
      evidence: typeof raw.evidence === "string" ? raw.evidence : "",
      rationale: typeof raw.rationale === "string" ? raw.rationale : "",
      targetGoalId: typeof raw.targetGoalId === "string" ? raw.targetGoalId : typeof raw.target_goal_id === "string" ? raw.target_goal_id : undefined,
      targetGoalIds: Array.isArray(raw.targetGoalIds) ? raw.targetGoalIds.filter((item): item is string => typeof item === "string") : Array.isArray(raw.target_goal_ids) ? raw.target_goal_ids.filter((item): item is string => typeof item === "string") : undefined,
      title: typeof raw.title === "string" ? raw.title : undefined,
      objective: typeof raw.objective === "string" ? raw.objective : undefined,
      pendingOrder: Array.isArray(raw.pendingOrder) ? raw.pendingOrder.filter((item): item is string => typeof item === "string") : Array.isArray(raw.pending_order) ? raw.pending_order.filter((item): item is string => typeof item === "string") : undefined,
      after: typeof raw.after === "object" && raw.after !== null && !Array.isArray(raw.after) ? raw.after as Record<string, unknown> : undefined,
      idempotencyKey: typeof raw.idempotencyKey === "string" ? raw.idempotencyKey : typeof raw.idempotency_key === "string" ? raw.idempotency_key : undefined,
      promptSignature: typeof raw.promptSignature === "string" ? raw.promptSignature : typeof raw.prompt_signature === "string" ? raw.prompt_signature : undefined,
      directiveText: JSON.stringify(raw),
    } satisfies SteeringProposal;
    const result = await steerUltragoal(process.cwd(), proposal);
    const payload = { command: "omagy ultragoal steer", status: result.accepted ? "accepted" : "rejected", ...result, summary: summarizeUltragoalPlan(result.plan) };
    if (hasFlag(args, "--json")) printJson(payload);
    else printStatus(result.plan);
    if (!result.accepted) process.exitCode = 1;
    return;
  }
  const kind = required(readValue(args, "--kind"), "--kind") as SteeringProposal["kind"];
  const targetGoalIdsRaw = readValue(args, "--target-goal-ids");
  const after = await readJsonInput(readValue(args, "--after-json"), "--after-json");
  const proposal: SteeringProposal = {
    kind,
    source: readValue(args, "--source") as SteeringProposal["source"] | undefined,
    evidence: required(readValue(args, "--evidence"), "--evidence"),
    rationale: required(readValue(args, "--rationale"), "--rationale"),
    targetGoalId: readValue(args, "--target-goal-id"),
    targetGoalIds: targetGoalIdsRaw ? targetGoalIdsRaw.split(",").map((item) => item.trim()).filter(Boolean) : undefined,
    title: readValue(args, "--title"),
    objective: readValue(args, "--objective"),
    pendingOrder: readValue(args, "--pending-order")?.split(",").map((item) => item.trim()).filter(Boolean),
    after: after && typeof after === "object" && !Array.isArray(after) ? after as Record<string, unknown> : undefined,
    idempotencyKey: readValue(args, "--idempotency-key"),
    directiveText: args.join(" "),
  };
  const result = await steerUltragoal(process.cwd(), proposal);
  const payload = { command: "omagy ultragoal steer", status: result.accepted ? "accepted" : "rejected", ...result, summary: summarizeUltragoalPlan(result.plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else printStatus(result.plan);
  if (!result.accepted) process.exitCode = 1;
}

async function reviewBlockers(args: string[]): Promise<void> {
  const plan = await recordReviewBlockers({
    goalId: required(readValue(args, "--goal-id"), "--goal-id"),
    title: required(readValue(args, "--title"), "--title"),
    objective: required(readValue(args, "--objective"), "--objective"),
    evidence: required(readValue(args, "--evidence"), "--evidence"),
    hostGoalSnapshot: await readJsonInput(readValue(args, "--host-goal-json"), "--host-goal-json"),
  });
  const payload = { command: "omagy ultragoal record-review-blockers", status: "recorded", plan, summary: summarizeUltragoalPlan(plan) };
  if (hasFlag(args, "--json")) printJson(payload);
  else printStatus(plan);
}

export async function ultragoalCommand(args: string[]): Promise<void> {
  const [raw = "", ...rest] = args;
  const subcommand = raw.toLowerCase();
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(HELP);
    return;
  }
  try {
    if (subcommand === "create" || subcommand === "create-goals") return await createGoals(rest);
    if (subcommand === "complete" || subcommand === "next" || subcommand === "complete-goals") return await completeGoals(rest);
    if (subcommand === "add-goal") return await addGoal(rest);
    if (subcommand === "status") return await status(rest);
    if (subcommand === "checkpoint") return await checkpoint(rest);
    if (subcommand === "steer") return await steer(rest);
    if (subcommand === "record-review-blockers") return await reviewBlockers(rest);
  } catch (error) {
    if (hasFlag(rest, "--json") && error instanceof UltragoalError) {
      printJson({ ok: false, command: `omagy ultragoal ${subcommand}`, code: error.code, error: error.message });
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  throw new Error(HELP.trim());
}
