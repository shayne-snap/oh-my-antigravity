import type { TeamReasoningEffort } from "./types.js";

const MODEL_FLAG = "--model";
const REASONING_FLAG = "--reasoning-effort";

const ROLE_REASONING_DEFAULTS: Record<string, TeamReasoningEffort> = {
  architect: "high",
  reviewer: "high",
  "code-reviewer": "high",
  "security-reviewer": "high",
  verifier: "medium",
  implementer: "medium",
  executor: "medium",
  explorer: "low",
  explore: "low",
};

export interface ParsedTeamWorkerLaunchArgs {
  passthrough: string[];
  model: string | null;
  reasoningEffort: TeamReasoningEffort | null;
}

export interface WorkerModelContract {
  model?: string;
  reasoning_effort?: TeamReasoningEffort;
  launch_args: string[];
}

export function splitWorkerLaunchArgs(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  return raw.split(/\s+/).map((part) => part.trim()).filter(Boolean);
}

function normalizeModel(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed && !trimmed.startsWith("-") ? trimmed : null;
}

function normalizeReasoning(value: string | undefined): TeamReasoningEffort | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "low" || normalized === "medium" || normalized === "high" || normalized === "xhigh") return normalized;
  return null;
}

export function parseTeamWorkerLaunchArgs(args: string[]): ParsedTeamWorkerLaunchArgs {
  const passthrough: string[] = [];
  let model: string | null = null;
  let reasoningEffort: TeamReasoningEffort | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === MODEL_FLAG) {
      model = normalizeModel(args[index + 1]) ?? model;
      if (normalizeModel(args[index + 1])) index += 1;
      continue;
    }
    if (arg.startsWith(`${MODEL_FLAG}=`)) {
      model = normalizeModel(arg.slice(`${MODEL_FLAG}=`.length)) ?? model;
      continue;
    }
    if (arg === REASONING_FLAG) {
      reasoningEffort = normalizeReasoning(args[index + 1]) ?? reasoningEffort;
      if (normalizeReasoning(args[index + 1])) index += 1;
      continue;
    }
    if (arg.startsWith(`${REASONING_FLAG}=`)) {
      reasoningEffort = normalizeReasoning(arg.slice(`${REASONING_FLAG}=`.length)) ?? reasoningEffort;
      continue;
    }
    passthrough.push(arg);
  }
  return { passthrough, model, reasoningEffort };
}

export function resolveRoleReasoningEffort(role: string): TeamReasoningEffort {
  return ROLE_REASONING_DEFAULTS[role.trim().toLowerCase()] ?? "medium";
}

export function resolveWorkerModelContract(params: {
  role: string;
  env?: NodeJS.ProcessEnv;
  inheritedArgs?: string[];
}): WorkerModelContract {
  const envArgs = splitWorkerLaunchArgs(params.env?.OMAGY_TEAM_WORKER_LAUNCH_ARGS);
  const inheritedArgs = params.inheritedArgs ?? [];
  const parsed = parseTeamWorkerLaunchArgs([...envArgs, ...inheritedArgs]);
  const reasoning = parsed.reasoningEffort ?? resolveRoleReasoningEffort(params.role);
  const requestedArgs = [
    ...parsed.passthrough,
    ...(parsed.model ? [MODEL_FLAG, parsed.model] : []),
    ...(parsed.reasoningEffort ? [REASONING_FLAG, parsed.reasoningEffort] : []),
  ];
  const allowUndocumentedAgyFlags = params.env?.OMAGY_TEAM_ALLOW_AGY_MODEL_ARGS === "1";
  if (requestedArgs.length > 0 && !allowUndocumentedAgyFlags) {
    throw new Error(
      `unsupported_agy_worker_model_args:${requestedArgs.join(" ")}:agy 1.0.x does not document --model/--reasoning-effort for worker launch; set OMAGY_TEAM_ALLOW_AGY_MODEL_ARGS=1 only after verifying agy supports them`,
    );
  }
  return {
    ...(parsed.model ? { model: parsed.model } : {}),
    reasoning_effort: reasoning,
    launch_args: allowUndocumentedAgyFlags ? requestedArgs : [],
  };
}
