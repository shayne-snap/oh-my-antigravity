import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { evaluateRalphCompletionAuditEvidence } from "../hook/completion-audit.js";
import { executePlanOperation, type PlanLaunchHint } from "../plan/operations.js";
import { executeStateOperation } from "../state/operations.js";
import { resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import {
  cancelWorkflow,
  completeWorkflow,
  getRunContinuationSnapshot,
  nextInstructionFor,
  readModeStateRefs,
  readRunState,
} from "../workflow/run-state.js";
import { createRalphContextSnapshot } from "../workflow/context.js";
import {
  ensureRalphProgressLedger,
  readRalphProgressLedger,
  readRalphProgressSummary,
  recordRalphProgressEntry,
  recordRalphVisualFeedback,
  resolveRalphProgressPath,
  summarizeRalphProgressLedger,
} from "./persistence.js";
import { ensureRalphPrdGate, isRalphPrdMode, normalizeRalphPrdArgs, relativeToCwd } from "./prd.js";
import { buildRalphStaffingPlan, resolveAvailableAgentTypes, type RalphStaffingPlan } from "./staffing.js";

type JsonObject = Record<string, unknown>;

const VALUE_TAKING_FLAGS = new Set(["--model", "--provider", "--config", "-c", "-i", "--images-dir"]);
const STALE_HOST_EVIDENCE_LABEL_PATTERN = /\bview_file\b/i;
const NON_ZERO_EXIT_EVIDENCE_PATTERN = /(?:process\.exit\(([1-9]\d*)\)|(?:exit\s*(?:status|code)?|退出状态码|退出码|returned)\s*(?:is|为|:)?\s*([1-9]\d*))/i;

export const RALPH_HELP = `Usage:
  omagy ralph [task text...] [--json]
  omagy ralph --prd "<task text>" [--json]
  omagy ralph -i <image-path> [--images-dir <dir>] <task text...> [--json]
  omagy ralph [--json]     # start from latest approved /omagy:ralph plan handoff when available
  omagy ralph start [--input <json>] [--no-deslop] [--prd] [--json] [task text...]
  omagy ralph status [--json]
  omagy ralph next [--json]
  omagy ralph progress [--json]
  omagy ralph record --input <json> [--json]
  omagy ralph record-visual --input <json> [--json]
  omagy ralph complete --input <json> [--json]
  omagy ralph cancel [--json]

Examples:
  omagy ralph "Implement the approved plan"
  omagy ralph --json
  omagy ralph -i refs/home.png --images-dir screenshots "Match reference UI"
  omagy ralph --prd "Ship user stories from .omagy/prd.json" --json
  omagy ralph start --input '{"task":"Fix flaky tests","desired_outcome":"Tests pass"}' --json
  omagy ralph record --input '{"kind":"verification","status":"pass","summary":"npm test passed","command":"npm test"}' --json
  omagy ralph complete --input '{"completion_audit":{"passed":true,"prompt_to_artifact_checklist":["request -> evidence"],"verification_evidence":["npm test passed"]}}' --json
`;

function wantsJson(args: string[]): boolean {
  return args.includes("--json");
}

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function parseInput(args: string[]): JsonObject {
  const raw = findArg(args, "--input");
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as JsonObject;
}

function compactJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positionalTask(args: string[]): string {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--json" || arg === "--no-deslop") continue;
    if (arg === "--input") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--input=")) continue;
    if (arg.startsWith("--images-dir=")) continue;
    if (VALUE_TAKING_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    result.push(arg);
  }
  return result.join(" ").trim();
}

function collectVisualReferenceOptions(args: string[]): { image_paths: string[]; images_dir?: string } {
  const imagePaths: string[] = [];
  let imagesDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-i") {
      const value = args[index + 1]?.trim();
      if (value && !value.startsWith("-")) imagePaths.push(value);
      index += 1;
      continue;
    }
    if (arg === "--images-dir") {
      const value = args[index + 1]?.trim();
      if (value && !value.startsWith("-")) imagesDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--images-dir=")) {
      const value = arg.slice("--images-dir=".length).trim();
      if (value) imagesDir = value;
    }
  }
  return { image_paths: imagePaths, ...(imagesDir ? { images_dir: imagesDir } : {}) };
}

function isRecord(value: unknown): value is JsonObject {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function collectStringLeaves(value: unknown, path = "input"): Array<{ path: string; value: string }> {
  if (typeof value === "string") return [{ path, value }];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectStringLeaves(item, `${path}[${index}]`));
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => collectStringLeaves(item, `${path}.${key}`));
}

function assertNoStaleHostEvidenceLabels(input: JsonObject, surface: string): void {
  const match = collectStringLeaves(input).find((leaf) => STALE_HOST_EVIDENCE_LABEL_PATTERN.test(leaf.value));
  if (!match) return;
  throw new Error(`${surface} contains stale Codex evidence label "view_file" at ${match.path}; use Antigravity evidence labels such as Read(...), Bash(...), or Agent(<role>) instead.`);
}

function assertNoPassedNonZeroExitEvidence(input: JsonObject, surface: string): void {
  const passLike = input.status === "pass"
    || input.status === "passed"
    || (isRecord(input.completion_audit) && input.completion_audit.passed === true)
    || (isRecord(input.completionAudit) && input.completionAudit.passed === true);
  if (!passLike) return;
  const match = collectStringLeaves(input).find((leaf) => NON_ZERO_EXIT_EVIDENCE_PATTERN.test(leaf.value));
  if (!match) return;
  throw new Error(`${surface} cannot be marked passing with non-zero exit evidence at ${match.path}; record the verification as fail/blocked and do not complete Ralph with completion_audit.passed=true.`);
}

function planHintToApprovedPlan(hint: PlanLaunchHint): JsonObject {
  return {
    mode: hint.mode,
    command: hint.command,
    task: hint.task,
    source_path: hint.source_path,
    test_spec_paths: hint.test_spec_paths,
    deep_interview_spec_paths: hint.deep_interview_spec_paths,
  };
}

async function readMatchedApprovedRalphExecutionHint(cwd: string, explicitTask: string): Promise<PlanLaunchHint | null> {
  const handoff = await executePlanOperation("plan_handoff", {
    workingDirectory: cwd,
    mode: "ralph",
    ...(explicitTask ? { task: explicitTask } : {}),
  });
  if (handoff.ok !== true || handoff.status !== "resolved" || !handoff.hint) return null;
  if (!explicitTask) return handoff.hint;
  return handoff.hint.task.trim() === explicitTask.trim() ? handoff.hint : null;
}

function responseText(response: Awaited<ReturnType<typeof executeStateOperation>>): string {
  return response.content.map((item) => item.text).join("\n");
}

async function writeRalphSessionFiles(cwd: string, task: string, options: {
  noDeslop: boolean;
  hostObjective: string;
  hostObjectiveSource: string;
  prdGate?: Awaited<ReturnType<typeof ensureRalphPrdGate>>;
  approvedHint?: PlanLaunchHint | null;
  staffingPlan?: RalphStaffingPlan;
  visualReferences?: { image_paths: string[]; images_dir?: string };
}): Promise<{ instructions_path: string; changed_files_path: string }> {
  const dir = join(cwd, ".omagy", "ralph");
  await mkdir(dir, { recursive: true });
  const instructionsPath = ".omagy/ralph/session-instructions.md";
  const changedFilesPath = ".omagy/ralph/changed-files.txt";
  await writeFile(join(cwd, changedFilesPath), [
    "# Ralph Changed Files",
    "",
    "Record repo-relative paths changed during this Ralph run, one per line.",
    "Keep /omagy:ai-slop-cleaner cleanup bounded to this list unless the user explicitly expands scope.",
    "",
  ].join("\n"), "utf8");
  await writeFile(join(cwd, instructionsPath), [
    "# Ralph Session Instructions",
    "",
    `Task: ${task}`,
    `Host objective (${options.hostObjectiveSource}): ${options.hostObjective}`,
    "",
    "## Runtime Boundary",
    "",
    "- Ralph runtime state is active in `.omagy/state/ralph-state.json`.",
    "- The Omagy CLI seeds state and artifacts; it does not launch Antigravity subagents by itself.",
    "- The current Antigravity parent agent should use native subagent/long-task behavior when available.",
    ...(options.prdGate ? [
      "- Ralph PRD mode is active. Treat `.omagy/prd.json` as the machine-readable startup gate.",
      `- Canonical PRD artifact: \`${relativeToCwd(cwd, options.prdGate.canonical_prd_path)}\`.`,
      "- A user story cannot be considered complete unless it has current architect approval evidence.",
    ] : []),
    ...(options.approvedHint ? [
      "",
      "## Approved Plan Handoff",
      "",
      `- Approved PRD: \`${options.approvedHint.source_path}\`.`,
      `- Approved launch hint: \`${options.approvedHint.command}\`.`,
      ...(options.approvedHint.test_spec_paths.length > 0 ? [`- Matching test specs: ${options.approvedHint.test_spec_paths.map((path) => `\`${path}\``).join(", ")}.`] : []),
      ...(options.approvedHint.deep_interview_spec_paths.length > 0 ? [`- Deep-interview specs to carry forward: ${options.approvedHint.deep_interview_spec_paths.map((path) => `\`${path}\``).join(", ")}.`] : []),
      "- Treat these artifacts as execution inputs; do not silently replace them with ambient latest plans.",
    ] : []),
    ...(options.staffingPlan ? [
      "",
      "## Staffing Plan",
      "",
      `- Available agent types: ${options.staffingPlan.rosterSummary || "(none detected)"}.`,
      `- Recommended staffing: ${options.staffingPlan.staffingSummary}.`,
      `- Verification plan: ${options.staffingPlan.verificationPlan.summary}`,
      ...options.staffingPlan.verificationPlan.checkpoints.map((checkpoint) => `- ${checkpoint}`),
    ] : []),
    ...(options.visualReferences && (options.visualReferences.image_paths.length > 0 || options.visualReferences.images_dir) ? [
      "",
      "## Visual Reference Inputs",
      "",
      ...(options.visualReferences.image_paths.length > 0 ? [`- Image references: ${options.visualReferences.image_paths.map((path) => `\`${path}\``).join(", ")}.`] : []),
      ...(options.visualReferences.images_dir ? [`- Image directory: \`${options.visualReferences.images_dir}\`.`] : []),
      "- Add a visual verification lane before final completion and persist current-run visual evidence.",
    ] : []),
    "",
    "## Execution Contract",
    "",
    "- Run the work as a persistent Ralph loop: inspect, implement, verify, review, fix, and reverify.",
    "- Use `omagy ralph status --json` and `omagy ralph next --json` for continuation.",
    "- Finish only with `omagy ralph complete --input '<completion audit JSON>' --json` after fresh evidence exists.",
    "- After completion, read back Ralph state with `omagy state read --input '{\"mode\":\"ralph\"}' --json` and verify the completion audit before final answer.",
    "- Cancel or pause with `omagy ralph cancel --json` when blocked by user direction.",
    "",
    "## Final Cleanup",
    "",
    options.noDeslop
      ? "- Deslop is disabled for this run via `--no-deslop`; do not run `/omagy:ai-slop-cleaner` unless explicitly re-enabled."
      : `- Run the mandatory /omagy:ai-slop-cleaner deslop cleanup pass on changed files listed in \`${changedFilesPath}\`, then rerun verification. Use quality-reviewer only as an optional review lane for the cleanup result.`,
    "",
  ].join("\n"), "utf8");
  return { instructions_path: instructionsPath, changed_files_path: changedFilesPath };
}

async function scopedProgress(cwd: string): Promise<{ path: string; summary: Awaited<ReturnType<typeof readRalphProgressSummary>> }> {
  const scope = await resolveStateScope(cwd);
  const path = resolveRalphProgressPath(cwd, scope.sessionId);
  const summary = await readRalphProgressSummary(cwd, scope.sessionId);
  return { path, summary };
}

async function readRalphStatus(cwd: string): Promise<JsonObject> {
  const [runState, modes] = await Promise.all([readRunState(cwd), readModeStateRefs(cwd)]);
  const ralph = modes.find((mode) => mode.mode === "ralph") ?? null;
  const progress = await scopedProgress(cwd);
  return { command: "omagy ralph status", run_state: runState?.mode === "ralph" ? runState : null, ralph, progress: progress.summary };
}

async function startRalph(args: string[]): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const input = parseInput(args);
  const normalizedArgs = normalizeRalphPrdArgs(args);
  const prdGate = await ensureRalphPrdGate(cwd, args);
  const explicitTask = positionalTask(normalizedArgs) || stringValue(input.task);
  const approvedHint = isRecord(input.approved_plan)
    ? null
    : await readMatchedApprovedRalphExecutionHint(cwd, explicitTask);
  const approvedPlan = isRecord(input.approved_plan) ? input.approved_plan : (approvedHint ? planHintToApprovedPlan(approvedHint) : null);
  const task = explicitTask || stringValue(approvedPlan?.task);
  if (!task) throw new Error("omagy ralph requires task text or a resolvable latest /omagy:ralph plan handoff.");
  const noDeslop = args.includes("--no-deslop") || input.no_deslop === true || input.deslop_opt_out === true;
  const visualReferences = collectVisualReferenceOptions(args);
  const availableAgentTypes = await resolveAvailableAgentTypes(cwd);
  const staffingPlan = buildRalphStaffingPlan(task, availableAgentTypes);
  const hostObjective = stringValue(input.host_objective)
    || stringValue(input.hostObjective)
    || stringValue(approvedPlan?.task)
    || stringValue(input.desired_outcome)
    || stringValue(input.desiredOutcome)
    || task;
  const hostObjectiveSource = stringValue(input.host_objective_source)
    || stringValue(input.hostObjectiveSource)
    || (approvedPlan ? "plan_handoff" : "prompt");
  const hostTaskId = stringValue(input.host_task_id) || stringValue(input.hostTaskId);
  const sessionFiles = await writeRalphSessionFiles(cwd, task, { noDeslop, hostObjective, hostObjectiveSource, prdGate, approvedHint, staffingPlan, visualReferences });
  const progress = await ensureRalphProgressLedger(cwd, scope.sessionId);
  const context = await createRalphContextSnapshot({
    task,
    desired_outcome: input.desired_outcome ?? input.desiredOutcome ?? task,
    known_facts: input.known_facts ?? input.knownFacts,
    constraints: input.constraints,
    unknowns: input.unknowns,
    touchpoints: input.touchpoints,
    reuse: input.reuse,
  }, cwd);
  const stateClear = await executeStateOperation("state_clear", {
    workingDirectory: cwd,
    mode: "ralph",
    session_id: scope.sessionId,
  });
  if (stateClear.isError) throw new Error(responseText(stateClear));
  const stateWrite = await executeStateOperation("state_write", {
    workingDirectory: cwd,
    mode: "ralph",
    session_id: scope.sessionId,
    active: true,
    current_phase: "starting",
    context_snapshot_path: context.path,
    canonical_progress_path: progress.path,
    ralph_session_instructions_path: sessionFiles.instructions_path,
    native_subagents_enabled: true,
    native_subagent_tracking_path: ".omagy/state/subagent-tracking.json",
    native_subagent_policy: "Use Antigravity native subagents or long-task behavior when available; Ralph completion waits for all active lanes to finish.",
    host_launch_policy: "Omagy seeds Ralph runtime state and artifacts; Antigravity execution remains in the current parent-agent session.",
    available_agent_types: availableAgentTypes,
    staffing_summary: staffingPlan.staffingSummary,
    staffing_allocations: staffingPlan.allocations,
    staffing_recommended_headcount: staffingPlan.recommendedHeadcount,
    staffing_launch_hints: staffingPlan.launchHints,
    staffing_verification_plan: staffingPlan.verificationPlan,
    visual_reference_images: visualReferences.image_paths,
    visual_images_dir: visualReferences.images_dir,
    prd_mode: prdGate != null,
    ...(prdGate ? {
      required_prd_json_path: prdGate.required_prd_json_path,
      canonical_prd_path: relativeToCwd(cwd, prdGate.canonical_prd_path),
      prd_source_sha256: prdGate.source_sha256,
      prd_story_count: prdGate.story_count,
      prd_completed_story_count: prdGate.completed_story_count,
      prd_startup_gate: prdGate.startup_gate,
    } : {}),
    deslop_enabled: !noDeslop,
    deslop_opt_out: noDeslop,
    deslop_changed_files_path: sessionFiles.changed_files_path,
    deslop_scope: "changed-files-only",
    host_objective: hostObjective,
    host_objective_source: hostObjectiveSource,
    ...(hostTaskId ? { host_task_id: hostTaskId } : {}),
    approved_plan_path: input.approved_plan_path ?? input.approvedPlanPath ?? approvedHint?.source_path,
    approved_plan: approvedPlan ?? undefined,
    approved_test_spec_paths: input.approved_test_spec_paths ?? input.approvedTestSpecPaths ?? approvedHint?.test_spec_paths ?? [],
    approved_deep_interview_spec_paths: input.approved_deep_interview_spec_paths ?? input.approvedDeepInterviewSpecPaths ?? approvedHint?.deep_interview_spec_paths ?? [],
  });
  if (stateWrite.isError) throw new Error(responseText(stateWrite));
  const startEntry = await recordRalphProgressEntry(cwd, {
    kind: "start",
    status: "info",
    summary: task,
    phase: "starting",
    iteration: 0,
    evidence: [
      context.path,
      sessionFiles.instructions_path,
      ...(prdGate ? [relativeToCwd(cwd, prdGate.canonical_prd_path), prdGate.required_prd_json_path] : []),
    ],
    details: {
      desired_outcome: input.desired_outcome ?? input.desiredOutcome ?? task,
      host_objective: hostObjective,
      host_objective_source: hostObjectiveSource,
      approved_plan_path: input.approved_plan_path ?? input.approvedPlanPath ?? approvedHint?.source_path,
      staffing_summary: staffingPlan.staffingSummary,
      staffing_allocations: staffingPlan.allocations,
      visual_reference_images: visualReferences.image_paths,
      visual_images_dir: visualReferences.images_dir,
      prd_mode: prdGate != null,
      ...(prdGate ? {
        canonical_prd_path: relativeToCwd(cwd, prdGate.canonical_prd_path),
        prd_story_count: prdGate.story_count,
        prd_completed_story_count: prdGate.completed_story_count,
      } : {}),
      deslop_enabled: !noDeslop,
      context_snapshot_path: context.path,
    },
  }, scope.sessionId);
  return {
    command: "omagy ralph start",
    status: "active",
    task,
    context_path: context.path,
    session_instructions_path: sessionFiles.instructions_path,
    changed_files_path: sessionFiles.changed_files_path,
    available_agent_types: availableAgentTypes,
    staffing_summary: staffingPlan.staffingSummary,
    staffing_allocations: staffingPlan.allocations,
    visual_reference_images: visualReferences.image_paths,
    visual_images_dir: visualReferences.images_dir,
    approved_plan_path: input.approved_plan_path ?? input.approvedPlanPath ?? approvedHint?.source_path,
    approved_test_spec_paths: input.approved_test_spec_paths ?? input.approvedTestSpecPaths ?? approvedHint?.test_spec_paths ?? [],
    approved_deep_interview_spec_paths: input.approved_deep_interview_spec_paths ?? input.approvedDeepInterviewSpecPaths ?? approvedHint?.deep_interview_spec_paths ?? [],
    prd_mode: prdGate != null,
    ...(prdGate ? {
      required_prd_json_path: prdGate.required_prd_json_path,
      canonical_prd_path: relativeToCwd(cwd, prdGate.canonical_prd_path),
      prd_story_count: prdGate.story_count,
      prd_completed_story_count: prdGate.completed_story_count,
    } : {}),
    canonical_progress_path: progress.path,
    progress: startEntry.summary,
    state_write: JSON.parse(responseText(stateWrite)) as unknown,
    next_instruction: "Continue in the current Antigravity session using /omagy:ralph, then close with omagy ralph complete after fresh verification.",
  };
}

async function readCompletionAuditBack(path: string, cwd: string): Promise<JsonObject> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (!isRecord(parsed)) throw new Error("Ralph read-back state is not a JSON object");
  const audit = evaluateRalphCompletionAuditEvidence(parsed, cwd);
  if (!audit.complete) throw new Error(`Ralph completion audit read-back failed: ${audit.reason}`);
  return {
    complete: audit.complete,
    reason: audit.reason,
    source: audit.source,
    checklist_count: audit.checklist_count,
    evidence_count: audit.evidence_count,
  };
}

async function progressPayload(cwd: string): Promise<JsonObject> {
  const scope = await resolveStateScope(cwd);
  const path = resolveRalphProgressPath(cwd, scope.sessionId);
  const ledger = await readRalphProgressLedger(cwd, scope.sessionId);
  return {
    command: "omagy ralph progress",
    progress: summarizeRalphProgressLedger(path, ledger),
    ledger,
  };
}

async function recordProgress(args: string[]): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const input = parseInput(args);
  assertNoStaleHostEvidenceLabels(input, "Ralph progress record");
  assertNoPassedNonZeroExitEvidence(input, "Ralph progress record");
  const result = await recordRalphProgressEntry(cwd, input, scope.sessionId);
  if (input.current_phase != null || input.phase != null || input.iteration != null) {
    const stateWrite = await executeStateOperation("state_write", {
      workingDirectory: cwd,
      mode: "ralph",
      active: true,
      ...(input.current_phase != null ? { current_phase: input.current_phase } : {}),
      ...(input.phase != null && input.current_phase == null ? { current_phase: input.phase } : {}),
      ...(input.iteration != null ? { iteration: input.iteration } : {}),
      canonical_progress_path: result.path,
    });
    if (stateWrite.isError) throw new Error(responseText(stateWrite));
  }
  return { command: "omagy ralph record", ...result };
}

async function recordVisual(args: string[]): Promise<JsonObject> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const input = parseInput(args);
  const result = await recordRalphVisualFeedback(cwd, input, scope.sessionId);
  return { command: "omagy ralph record-visual", ...result };
}

function progressInstruction(latest: unknown): string | undefined {
  if (!latest || typeof latest !== "object" || Array.isArray(latest)) return undefined;
  const entry = latest as { kind?: unknown; status?: unknown; summary?: unknown; next_actions?: unknown };
  const kind = stringValue(entry.kind);
  const status = stringValue(entry.status);
  const summary = stringValue(entry.summary);
  if (status === "blocked" || status === "fail") {
    return `Latest Ralph progress is ${status}${kind ? ` (${kind})` : ""}: ${summary}. Address this before completion.`;
  }
  if (kind === "verification" && status === "pass") {
    return "Latest Ralph verification passed. Continue with architect verification, cleanup/deslop, post-cleanup re-verification, then complete with `omagy ralph complete --input '<completion audit JSON>' --json`.";
  }
  return undefined;
}

export async function ralphCommand(args: string[]): Promise<void> {
  const [subcommandRaw = "", ...rest] = args;
  const subcommand = subcommandRaw.toLowerCase();
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(RALPH_HELP);
    return;
  }

  if (subcommand === "start") {
    const payload = await startRalph(rest);
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else process.stdout.write(`ralph active: context=${payload.context_path} instructions=${payload.session_instructions_path}\n`);
    return;
  }

  if (subcommand === "status") {
    const payload = await readRalphStatus(process.cwd());
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else {
      const runState = payload.run_state as { active?: boolean; current_phase?: string; iteration?: number; max_iterations?: number } | null;
      process.stdout.write(runState ? `ralph active=${runState.active} phase=${runState.current_phase} iteration=${runState.iteration ?? "?"}/${runState.max_iterations ?? "?"}\n` : "No Ralph run-state found.\n");
    }
    return;
  }

  if (subcommand === "progress") {
    const payload = await progressPayload(process.cwd());
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else {
      const progress = payload.progress as { path?: string; entry_count?: number; latest_entry?: { summary?: string } };
      process.stdout.write(`ralph progress: path=${progress.path} entries=${progress.entry_count ?? 0} latest=${progress.latest_entry?.summary ?? "none"}\n`);
    }
    return;
  }

  if (subcommand === "record") {
    const payload = await recordProgress(rest);
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else process.stdout.write(`ralph progress recorded: ${(payload.entry as { summary?: string }).summary ?? "ok"}\n`);
    return;
  }

  if (subcommand === "record-visual") {
    const payload = await recordVisual(rest);
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else process.stdout.write(`ralph visual feedback recorded: ${(payload.feedback as { verdict?: string }).verdict ?? "ok"}\n`);
    return;
  }

  if (subcommand === "next") {
    const status = await readRalphStatus(process.cwd());
    const ref = status.ralph as Parameters<typeof getRunContinuationSnapshot>[0];
    const snapshot = getRunContinuationSnapshot(ref ?? status.run_state as Parameters<typeof getRunContinuationSnapshot>[0]);
    const progress = status.progress as { latest_entry?: unknown } | undefined;
    const ledgerInstruction = progressInstruction(progress?.latest_entry);
    const payload = snapshot
      ? { command: "omagy ralph next", status: "active", snapshot, progress: status.progress, instruction: ledgerInstruction ?? nextInstructionFor(snapshot) }
      : { command: "omagy ralph next", status: "idle", instruction: "No active Ralph workflow is currently blocking completion." };
    if (wantsJson(rest)) process.stdout.write(compactJson(payload));
    else process.stdout.write(`${payload.instruction}\n`);
    return;
  }

  if (subcommand === "complete") {
    const cwd = resolveWorkingDirectoryForState(process.cwd());
    const input = parseInput(rest);
    assertNoStaleHostEvidenceLabels(input, "Ralph completion audit");
    assertNoPassedNonZeroExitEvidence(input, "Ralph completion audit");
    const result = await completeWorkflow("ralph", input, cwd);
    const auditReadback = await readCompletionAuditBack(result.path, cwd);
    const scope = await resolveStateScope(cwd);
    const progress = await recordRalphProgressEntry(cwd, {
      kind: "completion_audit",
      status: "pass",
      summary: "Ralph completion audit passed",
      phase: "complete",
      evidence: [result.run_state],
      details: { audit_readback: auditReadback },
    }, scope.sessionId);
    if (wantsJson(rest)) process.stdout.write(compactJson({ command: "omagy ralph complete", ...result, audit_readback: auditReadback, progress: progress.summary }));
    else process.stdout.write(`ralph complete: phase=${result.run_state.current_phase}\n`);
    return;
  }

  if (subcommand === "cancel") {
    const result = await cancelWorkflow("ralph", process.cwd());
    if (wantsJson(rest)) process.stdout.write(compactJson({ command: "omagy ralph cancel", ...result }));
    else process.stdout.write("ralph cancelled\n");
    return;
  }

  if (isRalphPrdMode(args)) {
    const payload = await startRalph(args);
    if (wantsJson(args)) process.stdout.write(compactJson(payload));
    else process.stdout.write(`ralph active: context=${payload.context_path} instructions=${payload.session_instructions_path}\n`);
    return;
  }

  const payload = await startRalph(args);
  if (wantsJson(args)) process.stdout.write(compactJson(payload));
  else process.stdout.write(`ralph active: context=${payload.context_path} instructions=${payload.session_instructions_path}\n`);
}
