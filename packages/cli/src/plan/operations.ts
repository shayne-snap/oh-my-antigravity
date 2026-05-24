import { basename } from "node:path";
import { executeArtifactOperation, type ArtifactEntry } from "../artifact/operations.js";
import { executeStateOperation } from "../state/operations.js";
import {
  comparePlanningArtifactPaths,
  parsePlanningArtifactFileName,
  planningArtifactTimestamp,
  selectLatestPlanningArtifactPath,
  selectMatchingTestSpecsForPrd,
  slugifyPlanName,
} from "./artifact-names.js";
import { collectMarkdownVisibleMatches } from "./markdown.js";

export type PlanOperationName =
  | "plan_status"
  | "plan_start"
  | "plan_draft"
  | "plan_record_review"
  | "plan_complete"
  | "plan_cancel"
  | "plan_handoff";
export type PlanHandoffMode = "team" | "ralph" | "ultragoal";
export type PlanRuntimeMode = "interview" | "direct" | "consensus" | "review";
export type PlanReviewRole = "analyst" | "planner" | "architect" | "critic";
export type PlanReviewVerdict = "draft" | "approve" | "iterate" | "reject";

export interface PlanEnvelope {
  ok: boolean;
  command?: string;
  code?: string;
  error?: string;
  status?: string;
  planning_complete?: boolean;
  latest?: {
    prd_path: string | null;
    test_spec_paths: string[];
    draft_paths: string[];
    deep_interview_spec_paths: string[];
    context_paths: string[];
  };
  artifacts?: {
    prd_paths: string[];
    test_spec_paths: string[];
    draft_paths: string[];
    deep_interview_spec_paths: string[];
    context_paths: string[];
  };
  path?: string;
  runtime?: PlanRuntimeState;
  hint?: PlanLaunchHint;
  hints?: PlanLaunchHint[];
  invoke_subagent_tool?: PlanInvokeSubagentTool;
  instruction?: string;
  next_action?: string;
}

export interface PlanLaunchHint {
  mode: PlanHandoffMode;
  command: string;
  task: string;
  source_path: string;
  test_spec_paths: string[];
  deep_interview_spec_paths: string[];
  worker_count?: number;
  agent_type?: string;
  brief_path?: string;
}

interface PlanArgs {
  workingDirectory?: unknown;
  slug?: unknown;
  title?: unknown;
  task?: unknown;
  content?: unknown;
  kind?: unknown;
  timestamp?: unknown;
  mode?: unknown;
  prd_path?: unknown;
  command?: unknown;
  review?: unknown;
  role?: unknown;
  verdict?: unknown;
  summary?: unknown;
  iteration?: unknown;
  max_iterations?: unknown;
  deliberate?: unknown;
  interactive?: unknown;
}

export interface PlanReviewEntry {
  role: PlanReviewRole;
  verdict: PlanReviewVerdict;
  summary: string;
  iteration: number;
  recorded_at: string;
}

export interface PlanDraftEntry {
  path: string;
  slug: string;
  iteration: number;
  recorded_at: string;
}

export interface PlanInvokeSubagentTool {
  name: "invoke_subagent";
  args: {
    Subagents: Array<{
      TypeName: string;
      Role: string;
      Prompt: string;
    }>;
  };
}

export interface PlanRuntimeState {
  mode: "plan";
  active: boolean;
  current_phase: "interview" | "direct" | "draft" | "analyst-review" | "architect-review" | "critic-review" | "review" | "recorded" | "complete" | "cancelled" | "failed";
  plan_mode: PlanRuntimeMode;
  task: string;
  iteration: number;
  max_iterations: number;
  planning_complete: boolean;
  deliberate: boolean;
  interactive: boolean;
  scope_constraints?: PlanScopeConstraints;
  review_history: PlanReviewEntry[];
  draft_history?: PlanDraftEntry[];
  latest_draft_path?: string;
  prd_path?: string;
  test_spec_paths?: string[];
  latest_analyst_verdict?: PlanReviewVerdict;
  latest_analyst_summary?: string;
  latest_planner_summary?: string;
  latest_architect_verdict?: PlanReviewVerdict;
  latest_architect_summary?: string;
  latest_critic_verdict?: PlanReviewVerdict;
  latest_critic_summary?: string;
  completed_at?: string;
  cancelled_at?: string;
  error?: string;
}

export interface PlanScopeConstraints {
  original_scope: string;
  required_scope_boundary: string;
  selected_cardinality?: "exactly_one";
  selected_default?: string;
  forbidden_required_expansions: string[];
  instructions: string[];
}

interface PlanningArtifactIndex {
  prdPaths: string[];
  testSpecPaths: string[];
  draftPaths: string[];
  deepInterviewSpecPaths: string[];
  contextPaths: string[];
}

const TIMESTAMP_PATTERN = /^\d{8}T\d{6}Z$/;
const PRD_PATTERN = /^\.omagy\/plans\/prd-.+\.md$/i;
const TEST_SPEC_PATTERN = /^\.omagy\/plans\/test-?spec-.+\.md$/i;
const PLAN_DRAFT_PATTERN = /^\.omagy\/drafts\/plan-draft-.+\.md$/i;
const DEEP_INTERVIEW_SPEC_PATTERN = /^\.omagy\/specs\/deep-interview-.+\.md$/i;
const CONTEXT_PATTERN = /^\.omagy\/context\/.+\.(?:md|json)$/i;
const MAX_PRD_READ_BYTES = 200_000;

const TEAM_LAUNCH_HINT_PATTERN_SOURCE =
  String.raw`(?<command>(?:omagy\s+team|/omagy:team)\s+(?<count>\d+)(?::(?<role>[a-z][a-z0-9-]*))?\s+(?<task>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))`;
const RALPH_LAUNCH_HINT_PATTERN_SOURCE =
  String.raw`(?<command>(?:omagy\s+ralph|/omagy:ralph)\s+(?<task>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))`;
const ULTRAGOAL_LAUNCH_HINT_PATTERN_SOURCE =
  "(?<command>(?:omagy\\s+ultragoal\\s+create-goals|/omagy:ultragoal)\\s+(?:(?:--brief-file\\s+(?<brief>\\.omagy/[^\\s\"']+))|(?<task>\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*')))";

function errorEnvelope(code: string, error: string, extra: Partial<PlanEnvelope> = {}): PlanEnvelope {
  return { ok: false, code, error, ...extra };
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error("value must be a string");
  const trimmed = value.trim();
  return trimmed || undefined;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function requiredContent(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function parseHandoffMode(value: unknown): PlanHandoffMode {
  const mode = requiredString(value, "mode");
  if (mode !== "team" && mode !== "ralph" && mode !== "ultragoal") {
    throw new Error("mode must be one of: team, ralph, ultragoal");
  }
  return mode;
}

function parseRuntimeMode(value: unknown): PlanRuntimeMode {
  const mode = optionalString(value) ?? "direct";
  if (mode === "interview" || mode === "direct" || mode === "consensus" || mode === "review") return mode;
  throw new Error("mode must be one of: interview, direct, consensus, review");
}

function parseReviewRole(value: unknown): PlanReviewRole {
  const role = requiredString(value, "role");
  if (role === "analyst" || role === "planner" || role === "architect" || role === "critic") return role;
  throw new Error("role must be one of: analyst, planner, architect, critic");
}

function parseReviewVerdict(value: unknown): PlanReviewVerdict {
  const verdict = optionalString(value) ?? "draft";
  if (verdict === "draft" || verdict === "approve" || verdict === "iterate" || verdict === "reject") return verdict;
  throw new Error("verdict must be one of: draft, approve, iterate, reject");
}

function optionalBoolean(value: unknown, fallback = false): boolean {
  if (value == null) return fallback;
  if (typeof value !== "boolean") throw new Error("boolean field must be true or false");
  return value;
}

function optionalPositiveInteger(value: unknown, fallback: number, name: string): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function phaseForRuntimeMode(mode: PlanRuntimeMode): PlanRuntimeState["current_phase"] {
  if (mode === "interview") return "interview";
  if (mode === "consensus") return "draft";
  return mode;
}

function phaseForReviewRole(role: PlanReviewRole): PlanRuntimeState["current_phase"] {
  if (role === "analyst") return "analyst-review";
  if (role === "architect") return "architect-review";
  if (role === "critic") return "critic-review";
  return "draft";
}

function roleLabel(role: PlanReviewRole): string {
  return role === "architect" ? "plan-architect" : role;
}

function inferPlanScopeConstraints(task: string): PlanScopeConstraints | undefined {
  const normalized = task.toLowerCase();
  const mentionsReadmeBadge = /\breadme\b/.test(normalized) && /\bbadge\b/.test(normalized);
  if (!mentionsReadmeBadge) return undefined;

  const explicitlyPlural =
    /\bbadges\b/.test(normalized) ||
    /多个|多种|一组|若干/.test(task) ||
    /\b(downloads?|license|node|runtime|build|ci|coverage|status)\b/.test(normalized);
  if (explicitlyPlural) return undefined;

  return {
    original_scope: task,
    required_scope_boundary:
      "Treat this as a singular/generic README badge request: the selected required plan must contain exactly one README badge.",
    selected_cardinality: "exactly_one",
    selected_default: "For an npm package, choose one npm version badge when package metadata is available.",
    forbidden_required_expansions: [
      "npm downloads badge",
      "license badge",
      "Node.js/runtime badge",
      "build badge",
      "CI badge",
      "coverage badge",
      "status badge",
    ],
    instructions: [
      "Do not satisfy requests for specificity by adding extra same-kind badges.",
      "Put any additional badge ideas in Follow-ups, or ask the user before making them requirements.",
      "Architect and Critic must iterate or reject any draft that requires more than one README badge for this task.",
      "The final PRD and test spec must state that the required scope is exactly one badge.",
    ],
  };
}

function scopeConstraintText(runtime: PlanRuntimeState): string {
  const constraints = runtime.scope_constraints;
  if (!constraints) return "";
  return [
    "SCOPE FIDELITY CONSTRAINT",
    constraints.required_scope_boundary,
    constraints.selected_default ? `Selected default: ${constraints.selected_default}` : "",
    `Forbidden required expansions: ${constraints.forbidden_required_expansions.join(", ")}.`,
    ...constraints.instructions,
  ].filter(Boolean).join("\n");
}

function planSubagentPrompt(role: PlanReviewRole, runtime: PlanRuntimeState, feedback = ""): string {
  const context = JSON.stringify({
    task: runtime.task,
    plan_mode: runtime.plan_mode,
    iteration: runtime.iteration,
    max_iterations: runtime.max_iterations,
    deliberate: runtime.deliberate,
    interactive: runtime.interactive,
    scope_constraints: runtime.scope_constraints,
    latest_analyst_summary: runtime.latest_analyst_summary,
    latest_planner_summary: runtime.latest_planner_summary,
    latest_architect_verdict: runtime.latest_architect_verdict,
    latest_architect_summary: runtime.latest_architect_summary,
    latest_critic_verdict: runtime.latest_critic_verdict,
    latest_critic_summary: runtime.latest_critic_summary,
    review_history: runtime.review_history,
  }, null, 2);
  const scopeText = scopeConstraintText(runtime);
  if (role === "analyst") {
    return [
      "OMAGY PLAN ANALYST LANE",
      "",
      "Analyze hidden requirements, constraints, edge cases, risks, and acceptance blind spots before the plan is finalized.",
      scopeText,
      "Stay read-only. Do not implement source changes.",
      "Return verdict: approve, iterate, or reject, plus concise findings that the leader can record with omagy plan record-review.",
      "",
      "Plan runtime context:",
      context,
    ].join("\n");
  }
  if (role === "planner") {
    return [
      "OMAGY PLANNER LANE",
      "",
      "Produce or revise the PRD and matching test-spec draft. Include grounded requirements, acceptance criteria, implementation steps, risks, verification, RALPLAN-DR when consensus mode is active, and execution handoff guidance.",
      scopeText,
      "Stay read-only. Do not implement source changes.",
      "Return verdict: draft, plus a concise summary that the leader can record with omagy plan record-review.",
      feedback ? `\nRevision feedback to incorporate:\n${feedback}` : "",
      "",
      "Plan runtime context:",
      context,
    ].filter(Boolean).join("\n");
  }
  if (role === "architect") {
    return [
      "OMAGY PLAN-ARCHITECT LANE",
      "",
      "Review the planner draft for architectural soundness, ownership boundaries, strongest counterargument, tradeoff tension, synthesis path, and RALPLAN-DR principle violations.",
      scopeText,
      "Stay read-only. Do not implement source changes.",
      "Return verdict: approve, iterate, or reject, plus concrete concerns or improvement suggestions that the leader can record with omagy plan record-review.",
      "",
      "Plan runtime context:",
      context,
    ].join("\n");
  }
  return [
    "OMAGY CRITIC LANE",
    "",
    "Evaluate the plan for requirements clarity, principle-option consistency, fair alternatives, risk mitigation, testable acceptance criteria, verification, and handoff quality.",
    scopeText,
    "Stay read-only. Do not implement source changes.",
    "Return verdict: approve, iterate, or reject. Reject shallow alternatives, vague risks, weak verification, or missing deliberate-mode pre-mortem/test coverage.",
    "",
    "Plan runtime context:",
    context,
  ].join("\n");
}

function invokeSubagentTool(role: PlanReviewRole, runtime: PlanRuntimeState, feedback = ""): PlanInvokeSubagentTool {
  const typeName = roleLabel(role);
  return {
    name: "invoke_subagent",
    args: {
      Subagents: [
        {
          TypeName: typeName,
          Role: typeName,
          Prompt: `${planSubagentPrompt(role, runtime, feedback)}\n\nWhen finished, report your lane output to the leader. The leader must persist it with omagy plan record-review --input '<json>' --json.`,
        },
      ],
    },
  };
}

function hasReviewEntry(runtime: PlanRuntimeState, role: PlanReviewRole, iteration = runtime.iteration): boolean {
  return runtime.review_history.some((entry) => entry.role === role && entry.iteration === iteration);
}

function hasDraftEntry(runtime: PlanRuntimeState, iteration = runtime.iteration): boolean {
  return (runtime.draft_history ?? []).some((entry) => entry.iteration === iteration);
}

function nextInstruction(role: PlanReviewRole): string {
  const typeName = roleLabel(role);
  return `Invoke native agy subagent ${typeName} using invoke_subagent_tool, then persist the lane result with omagy plan record-review --input '<json>' --json.`;
}

function draftInstruction(): string {
  return "Record the full planner draft with omagy plan draft --input '{\"slug\":\"<slug>\",\"kind\":\"plan\",\"content\":\"<markdown draft>\"}' --json before invoking Architect review. If runtime.scope_constraints is present, the draft must include those scope boundaries and must not include forbidden expansions as required scope.";
}

function finalPlanInstruction(): string {
  return "Consensus review is approved. Merge accepted improvements into matching .omagy/plans/prd-<timestamp>-<slug>.md and .omagy/plans/test-spec-<timestamp>-<slug>.md files. If runtime.scope_constraints is present, the final PRD/test spec must preserve those scope boundaries and must not include forbidden expansions as required scope. Then run omagy plan complete --input '{\"prd_path\":\".omagy/plans/prd-<timestamp>-<slug>.md\"}' --json.";
}

function consensusNotReachedInstruction(): string {
  return "Consensus did not reach approval within max_iterations. Present the best current plan with residual risk; only record it if the user explicitly accepts the risk.";
}

function parseTimestamp(value: unknown): string {
  const raw = optionalString(value);
  if (!raw) return planningArtifactTimestamp();
  if (!TIMESTAMP_PATTERN.test(raw)) throw new Error("timestamp must match YYYYMMDDTHHMMSSZ");
  return raw;
}

function responseJson(response: Awaited<ReturnType<typeof executeArtifactOperation>>): unknown {
  return response;
}

async function listPlanningArtifacts(args: PlanArgs): Promise<PlanningArtifactIndex> {
  const list = await executeArtifactOperation("artifact_list", {
    workingDirectory: optionalString(args.workingDirectory),
  });
  if (!list.ok || !Array.isArray(list.artifacts)) {
    throw new Error(list.error ?? "artifact list failed");
  }
  const paths = (list.artifacts as ArtifactEntry[]).map((artifact) => artifact.path);
  return {
    prdPaths: paths.filter((path) => PRD_PATTERN.test(path)).sort(comparePlanningArtifactPaths),
    testSpecPaths: paths.filter((path) => TEST_SPEC_PATTERN.test(path)).sort(comparePlanningArtifactPaths),
    draftPaths: paths
      .filter((path) => PLAN_DRAFT_PATTERN.test(path) && parsePlanningArtifactFileName(path)?.kind === "plan-draft")
      .sort(comparePlanningArtifactPaths),
    deepInterviewSpecPaths: paths
      .filter((path) => DEEP_INTERVIEW_SPEC_PATTERN.test(path) && parsePlanningArtifactFileName(path)?.kind === "deep-interview")
      .sort(comparePlanningArtifactPaths),
    contextPaths: paths.filter((path) => CONTEXT_PATTERN.test(path)).sort(),
  };
}

function selectDeepInterviewSpecPathsForPrd(prdPath: string | null, deepInterviewSpecPaths: readonly string[]): string[] {
  if (!prdPath) return [];
  const prd = parsePlanningArtifactFileName(prdPath);
  if (prd?.kind !== "prd") return [];
  return deepInterviewSpecPaths
    .filter((path) => parsePlanningArtifactFileName(path)?.slug === prd.slug)
    .sort(comparePlanningArtifactPaths);
}

function statusEnvelope(index: PlanningArtifactIndex, prdPath?: string): PlanEnvelope {
  const selectedPrd = prdPath ?? selectLatestPlanningArtifactPath(index.prdPaths);
  const testSpecPaths = selectMatchingTestSpecsForPrd(selectedPrd, index.testSpecPaths);
  const deepInterviewSpecPaths = selectDeepInterviewSpecPathsForPrd(selectedPrd, index.deepInterviewSpecPaths);
  return {
    ok: true,
    command: "omagy plan status",
    planning_complete: Boolean(selectedPrd && testSpecPaths.length > 0),
    latest: {
      prd_path: selectedPrd,
      test_spec_paths: testSpecPaths,
      draft_paths: index.draftPaths,
      deep_interview_spec_paths: deepInterviewSpecPaths,
      context_paths: index.contextPaths,
    },
    artifacts: {
      prd_paths: index.prdPaths,
      test_spec_paths: index.testSpecPaths,
      draft_paths: index.draftPaths,
      deep_interview_spec_paths: index.deepInterviewSpecPaths,
      context_paths: index.contextPaths,
    },
  };
}

async function planStatus(args: PlanArgs): Promise<PlanEnvelope> {
  const status = statusEnvelope(await listPlanningArtifacts(args), optionalString(args.prd_path));
  const runtime = await readPlanRuntimeState(args);
  return { ...status, ...(runtime ? { runtime } : {}) };
}

function parseStateResponseText(response: Awaited<ReturnType<typeof executeStateOperation>>): unknown {
  const text = response.content[0]?.text ?? "";
  return JSON.parse(text) as unknown;
}

async function readPlanRuntimeState(args: Pick<PlanArgs, "workingDirectory">): Promise<PlanRuntimeState | undefined> {
  const response = await executeStateOperation("state_read", {
    workingDirectory: optionalString(args.workingDirectory),
    mode: "plan",
  });
  const parsed = parseStateResponseText(response) as { exists?: unknown; state?: unknown };
  if (parsed.exists !== true || !parsed.state || typeof parsed.state !== "object" || Array.isArray(parsed.state)) return undefined;
  return parsed.state as PlanRuntimeState;
}

async function writePlanRuntimeState(args: Pick<PlanArgs, "workingDirectory">, state: Partial<PlanRuntimeState> & { active: boolean; current_phase: string }): Promise<void> {
  const response = await executeStateOperation("state_write", {
    workingDirectory: optionalString(args.workingDirectory),
    mode: "plan",
    state,
  });
  if (response.isError) throw new Error(response.content[0]?.text ?? "state write failed");
}

async function clearPlanRuntimeState(args: Pick<PlanArgs, "workingDirectory">): Promise<void> {
  const response = await executeStateOperation("state_clear", {
    workingDirectory: optionalString(args.workingDirectory),
    mode: "plan",
  });
  if (response.isError) throw new Error(response.content[0]?.text ?? "state clear failed");
}

async function planStart(args: PlanArgs): Promise<PlanEnvelope> {
  const existing = await readPlanRuntimeState(args);
  if (existing?.active === true) {
    return errorEnvelope("plan_active_mode_exists", "An active plan workflow already exists.", { runtime: existing });
  }
  if (existing) await clearPlanRuntimeState(args);
  const planMode = parseRuntimeMode(args.mode);
  const task = requiredString(args.task ?? args.title ?? args.slug, "task");
  const maxIterations = optionalPositiveInteger(args.max_iterations, 5, "max_iterations");
  const now = new Date().toISOString();
  const runtime: PlanRuntimeState = {
    mode: "plan",
    active: true,
    current_phase: phaseForRuntimeMode(planMode),
    plan_mode: planMode,
    task,
    iteration: 1,
    max_iterations: maxIterations,
    planning_complete: false,
    deliberate: optionalBoolean(args.deliberate),
    interactive: optionalBoolean(args.interactive),
    scope_constraints: inferPlanScopeConstraints(task),
    review_history: [],
  };
  await writePlanRuntimeState(args, { ...runtime, started_at: now } as Partial<PlanRuntimeState> & { active: boolean; current_phase: string });
  if (planMode === "consensus") {
    return {
      ok: true,
      command: "omagy plan start",
      status: "active",
      runtime,
      invoke_subagent_tool: invokeSubagentTool("planner", runtime),
      next_action: "invoke_planner",
      instruction: nextInstruction("planner"),
    };
  }
  return { ok: true, command: "omagy plan start", status: "active", runtime };
}

async function writeArtifact(path: string, content: string, workingDirectory?: string): Promise<void> {
  const result = await executeArtifactOperation("artifact_write", { path, content, workingDirectory });
  if (!result.ok) throw new Error(result.error ?? `failed to write ${path}`);
}

async function planDraft(args: PlanArgs): Promise<PlanEnvelope> {
  const kind = optionalString(args.kind) ?? "plan";
  if (kind !== "plan") throw new Error("kind must be plan");
  const existing = await readPlanRuntimeState(args);
  const seed = optionalString(args.slug) ?? optionalString(args.title) ?? optionalString(args.task) ?? (existing?.active ? existing.task : undefined);
  if (!seed) throw new Error("slug, title, or task is required");
  const slug = slugifyPlanName(seed);
  const iteration = optionalPositiveInteger(args.iteration, existing?.active ? existing.iteration : 1, "iteration");
  const timestamp = parseTimestamp(args.timestamp);
  const workingDirectory = optionalString(args.workingDirectory);
  const content = requiredContent(args.content, "content");
  const draftPath = `.omagy/drafts/plan-draft-${timestamp}-${slug}.md`;
  await writeArtifact(draftPath, content, workingDirectory);
  if (existing?.active === true) {
    const draftEntry: PlanDraftEntry = {
      path: draftPath,
      slug,
      iteration,
      recorded_at: new Date().toISOString(),
    };
    await writePlanRuntimeState(args, {
      active: true,
      current_phase: existing.current_phase,
      draft_history: [...(existing.draft_history ?? []), draftEntry],
      latest_draft_path: draftPath,
    });
    const runtime = await readPlanRuntimeState(args);
    return {
      ok: true,
      command: "omagy plan draft",
      status: "recorded",
      path: draftPath,
      ...(runtime?.plan_mode === "consensus" && hasReviewEntry(runtime, "planner", iteration)
        ? {
            invoke_subagent_tool: invokeSubagentTool("architect", runtime),
            next_action: "invoke_architect",
            instruction: nextInstruction("architect"),
          }
        : {}),
      ...(runtime ? { runtime } : {}),
    };
  }
  return {
    ok: true,
    command: "omagy plan draft",
    status: "recorded",
    path: draftPath,
  };
}

async function planRecordReview(args: PlanArgs): Promise<PlanEnvelope> {
  const existing = await readPlanRuntimeState(args);
  if (!existing?.active) return errorEnvelope("plan_inactive", "No active plan workflow exists.");
  const role = parseReviewRole(args.role);
  const verdict = parseReviewVerdict(args.verdict);
  const summary = requiredString(args.summary, "summary");
  const iteration = optionalPositiveInteger(args.iteration, existing.iteration || 1, "iteration");
  if (existing.plan_mode === "consensus") {
    if (role === "architect" && !hasReviewEntry(existing, "planner", iteration)) {
      return errorEnvelope("plan_sequence_violation", "Consensus architect review requires a planner draft for the same iteration.", { runtime: existing });
    }
    if (role === "architect" && !hasDraftEntry(existing, iteration)) {
      return errorEnvelope(
        "plan_draft_missing",
        "Consensus architect review requires a full draft artifact for the same iteration. Run omagy plan draft --input '{\"slug\":\"<slug>\",\"kind\":\"plan\",\"content\":\"<markdown draft>\"}' --json before recording architect review.",
        { runtime: existing },
      );
    }
    if (role === "critic" && !hasReviewEntry(existing, "architect", iteration)) {
      return errorEnvelope("plan_sequence_violation", "Consensus critic review requires an architect review for the same iteration.", { runtime: existing });
    }
  }
  const entry: PlanReviewEntry = { role, verdict, summary, iteration, recorded_at: new Date().toISOString() };
  const reviewHistory = [...(Array.isArray(existing.review_history) ? existing.review_history : []), entry];
  const criticNeedsRevision = role === "critic" && (verdict === "iterate" || verdict === "reject");
  const maxIterations = existing.max_iterations || 5;
  const nextIteration = criticNeedsRevision && iteration < maxIterations ? iteration + 1 : iteration;
  const updates: Partial<PlanRuntimeState> & { active: boolean; current_phase: string } = {
    active: true,
    current_phase: criticNeedsRevision && iteration < maxIterations ? "draft" : phaseForReviewRole(role),
    iteration: nextIteration,
    review_history: reviewHistory,
    ...(role === "analyst" ? { latest_analyst_verdict: verdict, latest_analyst_summary: summary } : {}),
    ...(role === "planner" ? { latest_planner_summary: summary } : {}),
    ...(role === "architect" ? { latest_architect_verdict: verdict, latest_architect_summary: summary } : {}),
    ...(role === "critic" ? { latest_critic_verdict: verdict, latest_critic_summary: summary } : {}),
  };
  await writePlanRuntimeState(args, updates);
  const runtime = await readPlanRuntimeState(args);
  if (!runtime) return { ok: true, command: "omagy plan record-review", status: "recorded" };
  if (runtime.plan_mode === "consensus") {
    if (role === "planner") {
      if (!hasDraftEntry(runtime, iteration)) {
        return {
          ok: true,
          command: "omagy plan record-review",
          status: "recorded",
          runtime,
          next_action: "record_plan_draft",
          instruction: draftInstruction(),
        };
      }
      return {
        ok: true,
        command: "omagy plan record-review",
        status: "recorded",
        runtime,
        invoke_subagent_tool: invokeSubagentTool("architect", runtime),
        next_action: "invoke_architect",
        instruction: nextInstruction("architect"),
      };
    }
    if (role === "architect") {
      return {
        ok: true,
        command: "omagy plan record-review",
        status: "recorded",
        runtime,
        invoke_subagent_tool: invokeSubagentTool("critic", runtime),
        next_action: "invoke_critic",
        instruction: nextInstruction("critic"),
      };
    }
    if (criticNeedsRevision) {
      if (iteration >= maxIterations) {
        return {
          ok: true,
          command: "omagy plan record-review",
          status: "consensus_not_reached",
          runtime,
          next_action: "present_residual_risk",
          instruction: consensusNotReachedInstruction(),
        };
      }
      const feedback = [
        runtime.latest_architect_summary ? `Architect feedback: ${runtime.latest_architect_summary}` : "",
        `Critic feedback: ${summary}`,
      ].filter(Boolean).join("\n\n");
      return {
        ok: true,
        command: "omagy plan record-review",
        status: "recorded",
        runtime,
        invoke_subagent_tool: invokeSubagentTool("planner", runtime, feedback),
        next_action: "invoke_planner_revision",
        instruction: nextInstruction("planner"),
      };
    }
    if (role === "critic" && verdict === "approve") {
      return {
        ok: true,
        command: "omagy plan record-review",
        status: "approved",
        runtime,
        next_action: "record_final_plan",
        instruction: finalPlanInstruction(),
      };
    }
  }
  return { ok: true, command: "omagy plan record-review", status: "recorded", runtime };
}

async function planComplete(args: PlanArgs): Promise<PlanEnvelope> {
  const explicitPrdPath = optionalString(args.prd_path);
  const existing = await readPlanRuntimeState(args);
  if (existing?.active === true && !explicitPrdPath) {
    return errorEnvelope(
      "plan_prd_path_required",
      "Active plan completion requires prd_path so the runtime records the PRD written by this run instead of an ambient latest artifact.",
      { runtime: existing },
    );
  }
  const status = statusEnvelope(await listPlanningArtifacts(args), explicitPrdPath);
  const selectedPrd = status.latest?.prd_path ?? null;
  const testSpecPaths = status.latest?.test_spec_paths ?? [];
  if (!selectedPrd || testSpecPaths.length === 0) {
    return errorEnvelope("planning_baseline_missing", "Plan cannot complete without a PRD and matching test spec.", { latest: status.latest });
  }
  await writePlanRuntimeState(args, {
    active: false,
    current_phase: "complete",
    planning_complete: true,
    prd_path: selectedPrd,
    test_spec_paths: testSpecPaths,
    completed_at: new Date().toISOString(),
  });
  const runtime = await readPlanRuntimeState(args);
  return { ok: true, command: "omagy plan complete", status: "complete", planning_complete: true, latest: status.latest, runtime };
}

async function planCancel(args: PlanArgs): Promise<PlanEnvelope> {
  const existing = await readPlanRuntimeState(args);
  if (!existing?.active) return errorEnvelope("plan_inactive", "No active plan workflow exists.");
  await writePlanRuntimeState(args, {
    active: false,
    current_phase: "cancelled",
    planning_complete: false,
    cancelled_at: new Date().toISOString(),
  });
  const runtime = await readPlanRuntimeState(args);
  return { ok: true, command: "omagy plan cancel", status: "cancelled", runtime };
}

function decodeQuotedValue(raw: string): string | null {
  const normalized = raw.trim();
  if (!normalized) return null;
  if (normalized.startsWith("\"") && normalized.endsWith("\"")) return normalized.slice(1, -1).replace(/\\"/g, "\"");
  if (normalized.startsWith("'") && normalized.endsWith("'")) return normalized.slice(1, -1).replace(/\\'/g, "'");
  return null;
}

function launchHintPattern(mode: PlanHandoffMode): RegExp {
  if (mode === "team") return new RegExp(TEAM_LAUNCH_HINT_PATTERN_SOURCE, "gi");
  if (mode === "ultragoal") return new RegExp(ULTRAGOAL_LAUNCH_HINT_PATTERN_SOURCE, "gi");
  return new RegExp(RALPH_LAUNCH_HINT_PATTERN_SOURCE, "gi");
}

function normalizeLaunchHintCommand(mode: PlanHandoffMode, match: RegExpMatchArray): string | null {
  const groups = match.groups;
  const taskToken = groups?.task?.trim();
  if (!groups) return null;
  if (mode === "ultragoal") {
    if (groups.brief?.trim()) return `omagy ultragoal create-goals --brief-file ${groups.brief.trim()}`;
    if (!taskToken) return null;
    const prefix = /^\/omagy:ultragoal\b/i.test(groups.command ?? "") ? "/omagy:ultragoal" : "omagy ultragoal create-goals";
    return `${prefix} ${taskToken}`;
  }
  if (!taskToken) return null;
  if (mode === "team") {
    const countToken = groups.count?.trim();
    if (!countToken) return null;
    const countWithRole = groups.role?.trim() ? `${countToken}:${groups.role.trim()}` : countToken;
    const prefix = /^\/omagy:team\b/i.test(groups.command ?? "") ? "/omagy:team" : "omagy team";
    return `${prefix} ${countWithRole} ${taskToken}`;
  }
  const slashPrefix = "/omagy:ralph";
  const cliPrefix = "omagy ralph";
  const prefix = /^\/omagy:ralph\b/i.test(groups.command ?? "") ? slashPrefix : cliPrefix;
  return `${prefix} ${taskToken}`;
}

function matchToHint(
  mode: PlanHandoffMode,
  match: RegExpMatchArray,
  sourcePath: string,
  testSpecPaths: string[],
  deepInterviewSpecPaths: string[],
): PlanLaunchHint | null {
  const briefPath = match.groups?.brief?.trim();
  const task = briefPath ? `Create durable Ultragoal goals from ${briefPath}` : (match.groups?.task ? decodeQuotedValue(match.groups.task) : null);
  const command = normalizeLaunchHintCommand(mode, match);
  if (!task || !command) return null;
  return {
    mode,
    command,
    task,
    source_path: sourcePath,
    test_spec_paths: testSpecPaths,
    deep_interview_spec_paths: deepInterviewSpecPaths,
    ...(mode === "team" && match.groups?.count ? { worker_count: Number.parseInt(match.groups.count, 10) } : {}),
    ...(mode === "team" && match.groups?.role ? { agent_type: match.groups.role } : {}),
    ...(mode === "ultragoal" && briefPath ? { brief_path: briefPath } : {}),
  };
}

function commandMatches(hint: PlanLaunchHint, command?: string): boolean {
  if (!command) return true;
  return hint.command === command.trim();
}

function taskMatches(hint: PlanLaunchHint, task?: string): boolean {
  if (!task) return true;
  return hint.task === task.trim();
}

async function readArtifactContent(path: string, workingDirectory?: string): Promise<string | null> {
  const read = await executeArtifactOperation("artifact_read", { path, max_bytes: MAX_PRD_READ_BYTES, workingDirectory });
  const parsed = responseJson(read) as { ok?: boolean; content?: unknown };
  return parsed.ok === true && typeof parsed.content === "string" ? parsed.content : null;
}

async function planHandoff(args: PlanArgs): Promise<PlanEnvelope> {
  const mode = parseHandoffMode(args.mode);
  const workingDirectory = optionalString(args.workingDirectory);
  const explicitPrdPath = optionalString(args.prd_path);
  const existing = await readPlanRuntimeState(args);
  if (existing?.active === true && !explicitPrdPath) {
    return errorEnvelope(
      "plan_prd_path_required",
      "Active plan handoff requires prd_path so the handoff resolves the PRD written by this run instead of an ambient latest artifact.",
      { runtime: existing },
    );
  }
  const index = await listPlanningArtifacts(args);
  const status = statusEnvelope(index, explicitPrdPath);
  const selectedPrd = status.latest?.prd_path ?? null;
  const testSpecPaths = status.latest?.test_spec_paths ?? [];
  const deepInterviewSpecPaths = status.latest?.deep_interview_spec_paths ?? [];
  if (!selectedPrd) {
    return errorEnvelope("planning_baseline_missing", "No PRD artifact found.", { status: "absent", latest: status.latest });
  }
  if (testSpecPaths.length === 0) {
    return errorEnvelope("planning_baseline_missing", `No matching test spec found for ${basename(selectedPrd)}.`, {
      status: "absent",
      latest: status.latest,
    });
  }

  const content = await readArtifactContent(selectedPrd, workingDirectory);
  if (content == null) {
    return errorEnvelope("planning_baseline_missing", `Cannot read ${selectedPrd}.`, { status: "absent", latest: status.latest });
  }

  const allHints = collectMarkdownVisibleMatches(content, launchHintPattern(mode))
    .map((match) => matchToHint(mode, match, selectedPrd, testSpecPaths, deepInterviewSpecPaths))
    .filter((hint): hint is PlanLaunchHint => Boolean(hint));
  const task = optionalString(args.task);
  const command = optionalString(args.command);
  const hints = allHints.filter((hint) => taskMatches(hint, task) && commandMatches(hint, command));
  if (hints.length === 0) {
    return errorEnvelope("handoff_hint_missing", `No visible ${mode} launch hint found in ${selectedPrd}.`, {
      status: "absent",
      latest: status.latest,
    });
  }
  if (hints.length > 1) {
    return errorEnvelope("handoff_hint_ambiguous", `Multiple visible ${mode} launch hints found in ${selectedPrd}.`, {
      status: "ambiguous",
      latest: status.latest,
      hints,
    });
  }

  return {
    ok: true,
    command: "omagy plan handoff",
    status: "resolved",
    latest: status.latest,
    hint: hints[0],
  };
}

export async function executePlanOperation(name: PlanOperationName, args: PlanArgs = {}): Promise<PlanEnvelope> {
  try {
    if (name === "plan_status") return await planStatus(args);
    if (name === "plan_start") return await planStart(args);
    if (name === "plan_draft") return await planDraft(args);
    if (name === "plan_record_review") return await planRecordReview(args);
    if (name === "plan_complete") return await planComplete(args);
    if (name === "plan_cancel") return await planCancel(args);
    if (name === "plan_handoff") return await planHandoff(args);
    return errorEnvelope("unknown_operation", `Unknown plan operation: ${name}`);
  } catch (error) {
    return errorEnvelope("plan_error", (error as Error).message);
  }
}
