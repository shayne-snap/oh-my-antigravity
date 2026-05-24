import { existsSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkingDirectoryForState } from "../state/paths.js";

export const ULTRAGOAL_DIR = ".omagy/ultragoal";
export const ULTRAGOAL_BRIEF_PATH = ".omagy/ultragoal/brief.md";
export const ULTRAGOAL_GOALS_PATH = ".omagy/ultragoal/goals.json";
export const ULTRAGOAL_LEDGER_PATH = ".omagy/ultragoal/ledger.jsonl";
const ULTRAGOAL_MUTATION_LOCK_PATH = ".omagy/ultragoal/.mutation.lock";

export const ULTRAGOAL_STEERING_KINDS = [
  "add_subgoal",
  "split_subgoal",
  "reorder_pending",
  "revise_pending_wording",
  "annotate_ledger",
  "mark_blocked_superseded",
] as const;

export type UltragoalSteeringKind = (typeof ULTRAGOAL_STEERING_KINDS)[number];
export type UltragoalGoalMode = "aggregate" | "per_story";
export type UltragoalSteeringSource = "user_prompt_submit" | "finding" | "cli";
export type UltragoalStatus =
  | "pending"
  | "in_progress"
  | "complete"
  | "failed"
  | "blocked"
  | "review_blocked"
  | "needs_user_decision"
  | "superseded";

export interface UltragoalItem {
  id: string;
  title: string;
  objective: string;
  status: UltragoalStatus;
  token_budget?: number;
  attempt: number;
  evidence?: string;
  created_at: string;
  updated_at: string;
  started_at?: string;
  completed_at?: string;
  failed_at?: string;
  blocked_at?: string;
  review_blocked_at?: string;
  superseded_by?: string[];
  supersedes?: string[];
  steering_status?: "superseded" | "blocked";
  steering?: Array<Record<string, unknown>>;
  blocker_signature?: string;
  blocker_occurrence_count?: number;
  blocked_reason?: string;
  non_retriable?: boolean;
  required_external_decision?: string;
}

export interface UltragoalAggregateCompletion {
  status: "complete";
  completed_at: string;
  evidence: string;
  host_goal_snapshot?: unknown;
}

export interface UltragoalPlan {
  version: 1;
  source: "omagy";
  agy_goal_adapter: "artifact";
  aggregate_objective: string;
  aggregate_objective_aliases?: string[];
  goal_mode: UltragoalGoalMode;
  aggregate_completion?: UltragoalAggregateCompletion;
  native_goal_parity: false;
  brief_path: typeof ULTRAGOAL_BRIEF_PATH;
  goals_path: typeof ULTRAGOAL_GOALS_PATH;
  ledger_path: typeof ULTRAGOAL_LEDGER_PATH;
  active_goal_id: string | null;
  original_constraints: string[];
  quality_gate_required: true;
  created_at: string;
  updated_at: string;
  goals: UltragoalItem[];
}

export interface UltragoalSummary {
  total: number;
  pending: number;
  in_progress: number;
  complete: number;
  failed: number;
  blocked: number;
  review_blocked: number;
  needs_user_decision: number;
  superseded: number;
  aggregate_complete: boolean;
}

export interface UltragoalQualityGate {
  cleanup?: { status?: unknown; evidence?: unknown };
  aiSlopCleaner?: { status?: unknown; evidence?: unknown };
  verification?: { status?: unknown; commands?: unknown; evidence?: unknown };
  codeReview?: { recommendation?: unknown; architectStatus?: unknown; evidence?: unknown };
  code_review?: { recommendation?: unknown; architect_status?: unknown; evidence?: unknown };
}

export interface CreateUltragoalOptions {
  cwd?: string;
  brief: string;
  goals?: Array<{ title?: string; objective: string; tokenBudget?: number; token_budget?: number }>;
  goalMode?: UltragoalGoalMode;
  force?: boolean;
  constraints?: string[];
}

export interface CheckpointUltragoalOptions {
  cwd?: string;
  goalId: string;
  status: Extract<UltragoalStatus, "complete" | "failed" | "blocked">;
  evidence: string;
  hostGoalSnapshot?: unknown;
  qualityGate?: UltragoalQualityGate;
}

export interface SteeringProposal {
  kind: UltragoalSteeringKind;
  source?: UltragoalSteeringSource;
  evidence: string;
  rationale: string;
  targetGoalId?: string;
  targetGoalIds?: string[];
  title?: string;
  objective?: string;
  after?: Record<string, unknown>;
  pendingOrder?: string[];
  idempotencyKey?: string;
  directiveText?: string;
  promptSignature?: string;
}

export interface SteeringResult {
  plan: UltragoalPlan;
  accepted: boolean;
  rejectedReasons: string[];
  deduped: boolean;
  audit: Record<string, unknown>;
}

export interface HostGoalReconciliation {
  ok: boolean;
  warnings: string[];
  expected_objective?: string;
  actual_objective?: string;
  actual_status?: string;
}

export class UltragoalError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "UltragoalError";
    this.code = code;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function slashPath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function resolveCwd(cwd?: string): string {
  return resolveWorkingDirectoryForState(cwd);
}

function ultragoalPath(cwd: string, relativePath: string): string {
  const normalized = slashPath(relativePath);
  if (isAbsolute(normalized) || normalized.includes("\0") || normalized.split("/").some((part) => part === ".." || part === "")) {
    throw new UltragoalError("invalid_path", `Invalid Ultragoal path: ${relativePath}`);
  }
  if (!normalized.startsWith(`${ULTRAGOAL_DIR}/`)) {
    throw new UltragoalError("invalid_path", `Ultragoal path must live under ${ULTRAGOAL_DIR}`);
  }
  return join(cwd, normalized);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function ensureWithinCwd(cwd: string, path: string): Promise<void> {
  const realCwd = realpathSync(cwd);
  let existingTarget = path;
  const suffixes: string[] = [];
  while (!existsSync(existingTarget)) {
    const parent = dirname(existingTarget);
    if (parent === existingTarget) break;
    suffixes.unshift(basename(existingTarget));
    existingTarget = parent;
  }
  const realExisting = existsSync(existingTarget) ? realpathSync(existingTarget) : resolve(existingTarget);
  const realTarget = suffixes.reduce((acc, part) => resolve(acc, part), realExisting);
  if (!isInside(realCwd, realTarget)) throw new UltragoalError("path_escape", "Ultragoal path escapes the working directory");
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function appendLedger(cwd: string, event: Record<string, unknown>): Promise<void> {
  const path = ultragoalPath(cwd, ULTRAGOAL_LEDGER_PATH);
  await ensureWithinCwd(cwd, path);
  await mkdir(dirname(path), { recursive: true });
  const existing = existsSync(path) ? await readFile(path, "utf8") : "";
  await writeAtomic(path, `${existing}${JSON.stringify({ ts: nowIso(), ...event })}\n`);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
}

function goalId(title: string, index: number): string {
  const slug = slugify(title);
  return `G${String(index + 1).padStart(3, "0")}${slug ? `-${slug}` : ""}`;
}

function defaultTitle(objective: string, index: number): string {
  const first = objective.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? `Goal ${index + 1}`;
  return first.length > 80 ? `${first.slice(0, 77)}...` : first;
}

function terminalForScheduling(status: UltragoalStatus): boolean {
  return status === "complete" || status === "superseded" || status === "needs_user_decision";
}

function resolvedForAggregate(goal: UltragoalItem): boolean {
  return goal.status === "complete" || goal.status === "review_blocked" || goal.status === "superseded" || goal.status === "needs_user_decision";
}

function isCleanStatus(value: unknown): boolean {
  return typeof value === "string" && ["passed", "pass", "clean", "noop", "no-op"].includes(value.toLowerCase());
}

function qualityGateError(gate: UltragoalQualityGate | undefined): string | null {
  if (!gate || !isRecord(gate)) return "final Ultragoal completion requires --quality-gate-json";
  const cleanup = gate.cleanup ?? gate.aiSlopCleaner;
  const review = gate.codeReview ?? gate.code_review;
  if (!isRecord(cleanup) || !isCleanStatus(cleanup.status)) return "quality gate cleanup/aiSlopCleaner status must be passed or noop";
  if (!isRecord(gate.verification) || !isCleanStatus(gate.verification.status)) return "quality gate verification status must be passed";
  if (!isRecord(review)) return "quality gate codeReview is required";
  const recommendation = String(review.recommendation ?? "").toUpperCase();
  const architectStatus = String(review.architectStatus ?? review.architect_status ?? "").toUpperCase();
  if (recommendation !== "APPROVE" || architectStatus !== "CLEAR") return "quality gate codeReview must be APPROVE + CLEAR";
  return null;
}

function normalizeText(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function extractSnapshotRecord(snapshot: unknown): Record<string, unknown> | null {
  if (!isRecord(snapshot)) return null;
  if (isRecord(snapshot.goal)) return snapshot.goal;
  return snapshot;
}

function snapshotObjective(snapshot: unknown): string | undefined {
  const record = extractSnapshotRecord(snapshot);
  const value = record?.objective ?? record?.goal ?? record?.task ?? record?.description;
  return typeof value === "string" ? normalizeText(value) : undefined;
}

function snapshotStatus(snapshot: unknown): string | undefined {
  const record = extractSnapshotRecord(snapshot);
  const value = record?.status ?? record?.state;
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

export function reconcileHostGoalSnapshot(
  snapshot: unknown,
  options: { expectedObjective: string; acceptedObjectives?: string[]; allowedStatuses?: string[]; requireSnapshot?: boolean },
): HostGoalReconciliation {
  if (snapshot === undefined || snapshot === null) {
    return options.requireSnapshot ? { ok: false, warnings: ["host goal snapshot is required"], expected_objective: options.expectedObjective } : { ok: true, warnings: [] };
  }
  const expected = normalizeText(options.expectedObjective);
  const accepted = new Set([expected, ...(options.acceptedObjectives ?? []).map(normalizeText)].filter(Boolean));
  const actualObjective = snapshotObjective(snapshot);
  const actualStatus = snapshotStatus(snapshot);
  const warnings: string[] = [];
  if (!actualObjective) warnings.push("host goal snapshot is missing objective");
  else if (!accepted.has(normalizeText(actualObjective))) warnings.push("host goal objective does not match expected Ultragoal objective");
  if (options.allowedStatuses?.length && (!actualStatus || !options.allowedStatuses.includes(actualStatus))) {
    warnings.push(`host goal status must be one of: ${options.allowedStatuses.join(", ")}`);
  }
  return { ok: warnings.length === 0, warnings, expected_objective: expected, actual_objective: actualObjective, actual_status: actualStatus };
}

export function formatHostGoalReconciliation(reconciliation: HostGoalReconciliation): string {
  return reconciliation.ok ? "host goal snapshot matches" : reconciliation.warnings.join("; ");
}

function normalizeBlockerEvidence(value: string | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[`"'()[\]{}:,;]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyExternalAuthorizationBlocker(evidence: string | undefined): { signature: string; requiredDecision: string } | null {
  const normalized = normalizeBlockerEvidence(evidence);
  if (!normalized) return null;
  const mentionsAuthorization = /\b(auth|authorization|credential|credentials|token|permission|permissions|scope|scopes|access|unauthorized|forbidden|401|403)\b/.test(normalized);
  const mentionsMissingAuthority = /\b(unset|missing|required|requires|without|omit|omits|not set|not available|no read packages)\b/.test(normalized);
  if (!mentionsAuthorization || !mentionsMissingAuthority) return null;
  if (/\b(ghcr|github container registry|read packages|imagepullsecret|container image)\b/.test(normalized)) {
    const status = [/\b(401|unauthorized|anonymous pull|authentication required)\b/.test(normalized) ? "HTTP_401_ANONYMOUS" : null, /\b(403|forbidden|read packages)\b/.test(normalized) ? "HTTP_403_NO_READ_PACKAGES" : null]
      .filter(Boolean)
      .join("+") || "AUTHORIZATION_REQUIRED";
    return {
      signature: `GHCR_PULL_ACCESS:${status}:GHCR_VISIBILITY_OR_CREDENTIAL_REQUIRED`,
      requiredDecision: "make the GHCR package public, or provide/authorize a least-privilege read:packages credential and imagePullSecret/SOPS path",
    };
  }
  return {
    signature: "EXTERNAL_AUTHORIZATION_REQUIRED",
    requiredDecision: "provide the missing external authorization/credential, or explicitly choose a different unblock path",
  };
}

async function readLedger(cwd: string): Promise<Array<Record<string, unknown>>> {
  const path = ultragoalPath(cwd, ULTRAGOAL_LEDGER_PATH);
  if (!existsSync(path)) return [];
  return (await readFile(path, "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

function blockerOccurrences(entries: Array<Record<string, unknown>>, goalIdValue: string, signature: string): number {
  return entries.filter((entry) => entry.goal_id === goalIdValue && entry.blocker_signature === signature).length;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function withMutationLock<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = ultragoalPath(cwd, ULTRAGOAL_MUTATION_LOCK_PATH);
  await ensureWithinCwd(cwd, lockPath);
  await mkdir(dirname(lockPath), { recursive: true });
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      handle = await open(lockPath, "wx");
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, created_at: nowIso() }), "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await sleep(Math.min(25 + attempt * 5, 250));
    }
  }
  if (!handle) throw new UltragoalError("mutation_lock_timeout", `Timed out waiting for ${ULTRAGOAL_MUTATION_LOCK_PATH}`);
  try {
    return await operation();
  } finally {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

function assertPlanShape(value: unknown): UltragoalPlan {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.goals)) {
    throw new UltragoalError("plan_invalid", `${ULTRAGOAL_GOALS_PATH} is not a valid Ultragoal plan`);
  }
  return value as unknown as UltragoalPlan;
}

export async function readUltragoalPlan(cwd = process.cwd()): Promise<UltragoalPlan> {
  const root = resolveCwd(cwd);
  const path = ultragoalPath(root, ULTRAGOAL_GOALS_PATH);
  if (!existsSync(path)) throw new UltragoalError("plan_missing", `No Ultragoal plan found at ${ULTRAGOAL_GOALS_PATH}`);
  await ensureWithinCwd(root, path);
  return assertPlanShape(JSON.parse(await readFile(path, "utf8")) as unknown);
}

export async function createUltragoalPlan(options: CreateUltragoalOptions): Promise<UltragoalPlan> {
  const cwd = resolveCwd(options.cwd);
  return withMutationLock(cwd, async () => {
    const brief = options.brief.trim();
    if (!brief) throw new UltragoalError("brief_required", "Ultragoal brief must be non-empty");
    const goalsPath = ultragoalPath(cwd, ULTRAGOAL_GOALS_PATH);
    const briefPath = ultragoalPath(cwd, ULTRAGOAL_BRIEF_PATH);
    const ledgerPath = ultragoalPath(cwd, ULTRAGOAL_LEDGER_PATH);
    await ensureWithinCwd(cwd, goalsPath);
    if (existsSync(goalsPath) && !options.force) {
      throw new UltragoalError("plan_exists", `Ultragoal plan already exists at ${ULTRAGOAL_GOALS_PATH}; pass --force to replace it`);
    }
    const created = nowIso();
    const specs = options.goals && options.goals.length > 0 ? options.goals : [{ title: defaultTitle(brief, 0), objective: brief }];
    const goals: UltragoalItem[] = specs.map((item, index) => {
      const objective = item.objective.trim();
      if (!objective) throw new UltragoalError("goal_objective_required", "Every Ultragoal goal requires a non-empty objective");
      const title = item.title?.trim() || defaultTitle(objective, index);
      return {
        id: goalId(title, index),
        title,
        objective,
        status: "pending",
        token_budget: item.token_budget ?? item.tokenBudget,
        attempt: 0,
        created_at: created,
        updated_at: created,
      };
    });
    const aggregateObjective = `Complete the durable Omagy Ultragoal plan in ${ULTRAGOAL_GOALS_PATH}, including later accepted/appended stories, under the original brief constraints; use ${ULTRAGOAL_LEDGER_PATH} as the audit trail.`;
    const plan: UltragoalPlan = {
      version: 1,
      source: "omagy",
      agy_goal_adapter: "artifact",
      aggregate_objective: aggregateObjective,
      goal_mode: options.goalMode ?? "aggregate",
      native_goal_parity: false,
      brief_path: ULTRAGOAL_BRIEF_PATH,
      goals_path: ULTRAGOAL_GOALS_PATH,
      ledger_path: ULTRAGOAL_LEDGER_PATH,
      active_goal_id: null,
      original_constraints: options.constraints ?? [
        "Use .omagy/ultragoal as the durable goal SSOT unless agy exposes a stable native goal API.",
        "Do not silently mutate goals from ordinary prose; use structured steering with evidence.",
        "Do not let Team workers checkpoint Ultragoal state; leader checkpointing is required.",
      ],
      quality_gate_required: true,
      created_at: created,
      updated_at: created,
      goals,
    };
    await writeAtomic(briefPath, `${brief}\n`);
    await writeJson(goalsPath, plan);
    await writeAtomic(ledgerPath, "");
    await appendLedger(cwd, { type: "plan_created", goal_ids: goals.map((goal) => goal.id), aggregate_objective: plan.aggregate_objective, goal_mode: plan.goal_mode });
    return plan;
  });
}

export function summarizeUltragoalPlan(plan: UltragoalPlan): UltragoalSummary {
  const counts: UltragoalSummary = {
    total: plan.goals.length,
    pending: 0,
    in_progress: 0,
    complete: 0,
    failed: 0,
    blocked: 0,
    review_blocked: 0,
    needs_user_decision: 0,
    superseded: 0,
    aggregate_complete: false,
  };
  for (const goal of plan.goals) counts[goal.status] += 1;
  counts.aggregate_complete = plan.aggregate_completion?.status === "complete" || (plan.goals.length > 0 && plan.goals.every((goal) => goal.status === "complete" || goal.status === "superseded"));
  return counts;
}

export function buildAgyGoalHandoff(plan: UltragoalPlan, goal: UltragoalItem): string {
  return [
    "OMAGY ULTRAGOAL HANDOFF",
    `Adapter: artifact-backed agy execution; agy native goal API is not assumed.`,
    `Goal mode: ${plan.goal_mode}.`,
    `Aggregate objective: ${plan.aggregate_objective}`,
    `Current goal: ${goal.id} - ${goal.title}`,
    `Objective: ${goal.objective}`,
    "",
    "Execution rules:",
    `- Treat ${ULTRAGOAL_GOALS_PATH} and ${ULTRAGOAL_LEDGER_PATH} as the durable goal SSOT.`,
    "- Execute only the current goal unless structured steering adds or changes pending goals.",
    "- Use /omagy:team only as an explicit execution engine when parallel work is useful; workers do not checkpoint Ultragoal.",
    "- On success, run targeted verification and checkpoint with omagy ultragoal checkpoint.",
    "- On the final goal, include --quality-gate-json with cleanup, verification, and APPROVE + CLEAR code-review evidence.",
  ].join("\n");
}

export async function startNextUltragoal(cwd = process.cwd(), retryFailed = false): Promise<{ plan: UltragoalPlan; goal: UltragoalItem; handoff: string }> {
  const root = resolveCwd(cwd);
  return withMutationLock(root, async () => {
    const plan = await readUltragoalPlan(root);
    const active = plan.goals.find((goal) => goal.status === "in_progress");
    const next = active ?? plan.goals.find((goal) => goal.status === "pending") ?? (retryFailed ? plan.goals.find((goal) => goal.status === "failed" && !goal.non_retriable) : undefined);
    if (!next) {
      const nonRetriable = plan.goals.find((goal) => goal.status === "needs_user_decision" && goal.non_retriable);
      if (nonRetriable) throw new UltragoalError("needs_user_decision", nonRetriable.required_external_decision ?? "Ultragoal is blocked on an external user decision.");
      const summary = summarizeUltragoalPlan(plan);
      if (summary.aggregate_complete) throw new UltragoalError("plan_complete", "All Ultragoal goals are terminal.");
      throw new UltragoalError("goal_missing", "No pending Ultragoal goal found; pass --retry-failed to retry failed goals.");
    }
    const now = nowIso();
    const resumed = next.status === "in_progress";
    next.status = "in_progress";
    next.attempt = (next.attempt ?? 0) + (resumed ? 0 : 1);
    next.started_at = next.started_at ?? now;
    next.updated_at = now;
    plan.active_goal_id = next.id;
    plan.updated_at = now;
    await writeJson(ultragoalPath(root, ULTRAGOAL_GOALS_PATH), plan);
    await appendLedger(root, { type: resumed ? "goal_resumed" : "goal_started", goal_id: next.id, retry_failed: retryFailed, attempt: next.attempt });
    return { plan, goal: next, handoff: buildAgyGoalHandoff(plan, next) };
  });
}

export async function checkpointUltragoal(options: CheckpointUltragoalOptions): Promise<UltragoalPlan> {
  const cwd = resolveCwd(options.cwd);
  return withMutationLock(cwd, async () => {
    const plan = await readUltragoalPlan(cwd);
    const goal = plan.goals.find((item) => item.id === options.goalId);
    if (!goal) throw new UltragoalError("goal_missing", `Unknown Ultragoal goal: ${options.goalId}`);
    if (goal.status === "complete" || goal.status === "superseded") {
      throw new UltragoalError("goal_terminal", `${goal.id} is already ${goal.status}`);
    }
    const evidence = options.evidence.trim();
    if (!evidence) throw new UltragoalError("evidence_required", "checkpoint requires non-empty evidence");
    const completingFinalGoal = options.status === "complete" && plan.goals.every((item) => item.id === goal.id || terminalForScheduling(item.status) || resolvedForAggregate(item));
    const reconciliation = reconcileHostGoalSnapshot(options.hostGoalSnapshot, {
      expectedObjective: plan.goal_mode === "aggregate" ? plan.aggregate_objective : goal.objective,
      acceptedObjectives: plan.goal_mode === "aggregate" ? plan.aggregate_objective_aliases : undefined,
      allowedStatuses: completingFinalGoal ? ["complete"] : ["active", "in_progress", "complete"],
      requireSnapshot: false,
    });
    if (options.hostGoalSnapshot !== undefined && !reconciliation.ok) throw new UltragoalError("host_goal_mismatch", formatHostGoalReconciliation(reconciliation));
    if (completingFinalGoal) {
      const unresolvedUserDecision = plan.goals.find((item) => item.id !== goal.id && item.status === "needs_user_decision");
      if (unresolvedUserDecision) {
        throw new UltragoalError(
          "aggregate_blocked",
          `${unresolvedUserDecision.id} still needs_user_decision; supersede it with explicit steering after the user chooses an external unblock path.`,
        );
      }
      const gateError = qualityGateError(options.qualityGate);
      if (gateError) throw new UltragoalError("quality_gate_required", gateError);
    }
    const now = nowIso();
    const externalBlocker = options.status === "failed" ? classifyExternalAuthorizationBlocker(evidence) : null;
    if (externalBlocker) {
      const occurrenceCount = blockerOccurrences(await readLedger(cwd), goal.id, externalBlocker.signature) + 1;
      goal.blocker_signature = externalBlocker.signature;
      goal.blocker_occurrence_count = occurrenceCount;
      goal.required_external_decision = externalBlocker.requiredDecision;
      goal.status = occurrenceCount >= 2 ? "needs_user_decision" : "failed";
      goal.non_retriable = occurrenceCount >= 2;
    } else {
      goal.status = options.status;
    }
    goal.evidence = evidence;
    goal.updated_at = now;
    if (goal.status === "complete") goal.completed_at = now;
    if (goal.status === "failed") goal.failed_at = now;
    if (goal.status === "blocked" || goal.status === "needs_user_decision") goal.blocked_at = now;
    if (plan.active_goal_id === goal.id) plan.active_goal_id = null;
    if (completingFinalGoal && goal.status === "complete") plan.aggregate_completion = { status: "complete", completed_at: now, evidence, host_goal_snapshot: options.hostGoalSnapshot };
    plan.updated_at = now;
    await writeJson(ultragoalPath(cwd, ULTRAGOAL_GOALS_PATH), plan);
    await appendLedger(cwd, {
      type: goal.status === "needs_user_decision" ? "goal_needs_user_decision" : "goal_checkpoint",
      goal_id: goal.id,
      status: goal.status,
      evidence,
      host_goal_reconciliation: options.hostGoalSnapshot === undefined ? undefined : reconciliation,
      final_quality_gate: completingFinalGoal ? options.qualityGate : undefined,
      blocker_signature: goal.blocker_signature,
      blocker_occurrence_count: goal.blocker_occurrence_count,
      required_external_decision: goal.required_external_decision,
    });
    return plan;
  });
}

export async function addUltragoalGoal(options: { cwd?: string; title: string; objective: string; evidence?: string; tokenBudget?: number }): Promise<{ plan: UltragoalPlan; goal: UltragoalItem }> {
  const cwd = resolveCwd(options.cwd);
  return withMutationLock(cwd, async () => {
    const plan = await readUltragoalPlan(cwd);
    const objective = options.objective.trim();
    if (!objective) throw new UltragoalError("goal_objective_required", "add-goal requires a non-empty objective");
    const now = nowIso();
    const title = options.title.trim() || defaultTitle(objective, plan.goals.length);
    const goal: UltragoalItem = {
      id: goalId(title, plan.goals.length),
      title,
      objective,
      status: "pending",
      token_budget: options.tokenBudget,
      attempt: 0,
      created_at: now,
      updated_at: now,
    };
    plan.goals.push(goal);
    plan.updated_at = now;
    await writeJson(ultragoalPath(cwd, ULTRAGOAL_GOALS_PATH), plan);
    await appendLedger(cwd, { type: "goal_added", goal_id: goal.id, evidence: options.evidence });
    return { plan, goal };
  });
}

export async function recordReviewBlockers(options: { cwd?: string; goalId: string; title: string; objective: string; evidence: string; hostGoalSnapshot?: unknown }): Promise<UltragoalPlan> {
  const cwd = resolveCwd(options.cwd);
  return withMutationLock(cwd, async () => {
    const plan = await readUltragoalPlan(cwd);
    const goal = plan.goals.find((item) => item.id === options.goalId);
    if (!goal) throw new UltragoalError("goal_missing", `Unknown Ultragoal goal: ${options.goalId}`);
    const evidence = options.evidence.trim();
    const objective = options.objective.trim();
    if (!evidence || !objective) throw new UltragoalError("review_blocker_invalid", "review blocker evidence and objective are required");
    const reconciliation = reconcileHostGoalSnapshot(options.hostGoalSnapshot, {
      expectedObjective: plan.goal_mode === "aggregate" ? plan.aggregate_objective : goal.objective,
      acceptedObjectives: plan.aggregate_objective_aliases,
      allowedStatuses: ["active", "in_progress"],
      requireSnapshot: false,
    });
    if (options.hostGoalSnapshot !== undefined && !reconciliation.ok) throw new UltragoalError("host_goal_mismatch", formatHostGoalReconciliation(reconciliation));
    const now = nowIso();
    const title = options.title.trim() || "Resolve final code-review blockers";
    const blockerId = goalId(title, plan.goals.length);
    goal.status = "review_blocked";
    goal.evidence = evidence;
    goal.updated_at = now;
    goal.blocked_at = now;
    goal.review_blocked_at = now;
    plan.goals.push({
      id: blockerId,
      title,
      objective,
      status: "pending",
      attempt: 0,
      created_at: now,
      updated_at: now,
      supersedes: [goal.id],
    });
    plan.active_goal_id = null;
    plan.updated_at = now;
    await writeJson(ultragoalPath(cwd, ULTRAGOAL_GOALS_PATH), plan);
    await appendLedger(cwd, { type: "review_blockers_recorded", goal_id: goal.id, blocker_goal_id: blockerId, evidence, host_goal_reconciliation: options.hostGoalSnapshot === undefined ? undefined : reconciliation });
    return plan;
  });
}

function steeringAudit(proposal: SteeringProposal, accepted: boolean, rejectedReasons: string[], deduped = false): Record<string, unknown> {
  return {
    kind: proposal.kind,
    source: proposal.source ?? "cli",
    target_goal_id: proposal.targetGoalId,
    target_goal_ids: proposal.targetGoalIds,
    evidence: proposal.evidence,
    rationale: proposal.rationale,
    idempotency_key: proposal.idempotencyKey ?? proposal.promptSignature,
    directive_text: proposal.directiveText,
    prompt_signature: proposal.promptSignature,
    accepted,
    rejected_reasons: rejectedReasons,
    deduped,
  };
}

export async function steerUltragoal(cwdInput: string | undefined, proposal: SteeringProposal): Promise<SteeringResult> {
  const cwd = resolveCwd(cwdInput);
  return withMutationLock(cwd, async () => {
    const plan = await readUltragoalPlan(cwd);
    if (!ULTRAGOAL_STEERING_KINDS.includes(proposal.kind)) {
      throw new UltragoalError("steering_kind_invalid", `Invalid steering kind: ${proposal.kind}`);
    }
    const rejectedReasons: string[] = [];
    if (!proposal.evidence.trim()) rejectedReasons.push("steering requires non-empty evidence");
    if (!proposal.rationale.trim()) rejectedReasons.push("steering requires non-empty rationale");
    if (rejectedReasons.length > 0) {
      const audit = steeringAudit(proposal, false, rejectedReasons);
      await appendLedger(cwd, { type: "steering_rejected", steering: audit });
      return { plan, accepted: false, rejectedReasons, deduped: false, audit };
    }
    const idempotencyKey = proposal.idempotencyKey ?? proposal.promptSignature;
    if (idempotencyKey) {
      const entries = await readLedger(cwd);
      if (entries.some((entry) => isRecord(entry.steering) && entry.steering.idempotency_key === idempotencyKey)) {
        const audit = steeringAudit(proposal, true, [], true);
        await appendLedger(cwd, { type: "steering_accepted", steering: audit, idempotency_key: idempotencyKey });
        return { plan, accepted: true, rejectedReasons: [], deduped: true, audit };
      }
    }
    const now = nowIso();
    const auditBase = { kind: proposal.kind, source: proposal.source ?? "cli", evidence: proposal.evidence, rationale: proposal.rationale, idempotency_key: idempotencyKey, directive_text: proposal.directiveText, prompt_signature: proposal.promptSignature };

    if (proposal.kind === "annotate_ledger") {
      const audit = steeringAudit(proposal, true, []);
      await appendLedger(cwd, { type: "steering_accepted", steering: audit });
      return { plan, accepted: true, rejectedReasons: [], deduped: false, audit };
    }

    if (proposal.kind === "add_subgoal") {
      if (!proposal.objective?.trim()) throw new UltragoalError("steering_objective_required", "add_subgoal requires --objective");
      const title = proposal.title?.trim() || defaultTitle(proposal.objective, plan.goals.length);
      const id = goalId(title, plan.goals.length);
      plan.goals.push({
        id,
        title,
        objective: proposal.objective.trim(),
        status: "pending",
        attempt: 0,
        created_at: now,
        updated_at: now,
        steering: [auditBase],
      });
    } else if (proposal.kind === "split_subgoal") {
      if (!proposal.targetGoalId || !proposal.objective?.trim()) throw new UltragoalError("steering_target_required", "split_subgoal requires --target-goal-id and --objective");
      const target = plan.goals.find((goal) => goal.id === proposal.targetGoalId);
      if (!target) throw new UltragoalError("goal_missing", `Unknown Ultragoal goal: ${proposal.targetGoalId}`);
      const title = proposal.title?.trim() || `${target.title} follow-up`;
      const id = goalId(title, plan.goals.length);
      target.status = "superseded";
      target.steering_status = "superseded";
      target.superseded_by = [...(target.superseded_by ?? []), id];
      target.updated_at = now;
      target.steering = [...(target.steering ?? []), auditBase];
      plan.goals.push({
        id,
        title,
        objective: proposal.objective.trim(),
        status: "pending",
        attempt: 0,
        created_at: now,
        updated_at: now,
        supersedes: [target.id],
        steering: [auditBase],
      });
      if (plan.active_goal_id === target.id) plan.active_goal_id = null;
    } else if (proposal.kind === "reorder_pending") {
      const order = proposal.pendingOrder ?? [];
      if (order.length === 0) throw new UltragoalError("steering_order_required", "reorder_pending requires --pending-order");
      const byId = new Map(plan.goals.map((goal) => [goal.id, goal]));
      for (const id of order) {
        const goal = byId.get(id);
        if (!goal || goal.status !== "pending") throw new UltragoalError("steering_order_invalid", `Cannot reorder non-pending or missing goal: ${id}`);
      }
      const orderSet = new Set(order);
      plan.goals = [
        ...plan.goals.filter((goal) => goal.status !== "pending"),
        ...order.map((id) => byId.get(id)!),
        ...plan.goals.filter((goal) => goal.status === "pending" && !orderSet.has(goal.id)),
      ];
    } else if (proposal.kind === "revise_pending_wording") {
      if (!proposal.targetGoalId || !proposal.objective?.trim()) throw new UltragoalError("steering_target_required", "revise_pending_wording requires --target-goal-id and --objective");
      const target = plan.goals.find((goal) => goal.id === proposal.targetGoalId);
      if (!target || target.status !== "pending") throw new UltragoalError("steering_target_invalid", "Only pending goals can be revised");
      target.title = proposal.title?.trim() || target.title;
      target.objective = proposal.objective.trim();
      target.updated_at = now;
      target.steering = [...(target.steering ?? []), auditBase];
    } else if (proposal.kind === "mark_blocked_superseded") {
      const ids = proposal.targetGoalIds ?? (proposal.targetGoalId ? [proposal.targetGoalId] : []);
      if (ids.length === 0) throw new UltragoalError("steering_target_required", "mark_blocked_superseded requires target goal ids");
      for (const id of ids) {
        const target = plan.goals.find((goal) => goal.id === id);
        if (!target || (target.status !== "blocked" && target.status !== "needs_user_decision")) throw new UltragoalError("steering_target_invalid", `Only blocked or needs_user_decision goals can be superseded: ${id}`);
        target.status = "superseded";
        target.steering_status = "superseded";
        target.updated_at = now;
        target.steering = [...(target.steering ?? []), auditBase];
        if (plan.active_goal_id === target.id) plan.active_goal_id = null;
      }
    }

    plan.updated_at = now;
    await writeJson(ultragoalPath(cwd, ULTRAGOAL_GOALS_PATH), plan);
    const audit = steeringAudit(proposal, true, []);
    await appendLedger(cwd, { type: "steering_accepted", steering: { ...audit, after: proposal.after } });
    return { plan, accepted: true, rejectedReasons: [], deduped: false, audit };
  });
}
