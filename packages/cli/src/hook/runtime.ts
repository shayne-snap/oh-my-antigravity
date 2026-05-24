import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { TrackedWorkflowMode } from "../workflow/transition.js";
import { evaluateRalphCompletionAuditEvidence } from "./completion-audit.js";
import {
  getRunContinuationSnapshot,
  hasVerificationEvidence,
  isTerminalWorkflowState,
  markRalphBlockedOnMaxIterations,
  markRalphCompletionAuditBlocked,
  nextInstructionFor,
  phaseOf,
  readActiveWorkflowRefs,
  readRunState,
  shouldRalphBlockOnMaxIterations,
  syncRunStateFromModeState,
} from "../workflow/run-state.js";
import { recordHudActivity } from "../hud/state.js";
import { recordRalphProgressEntry } from "../ralph/persistence.js";
import { readReviewStateRef } from "../review/state.js";
import { readStallState } from "../team/team-ops.js";
import { recordTraceMetrics, type TraceEntry } from "../trace/operations.js";
import { onSessionStart as buildWikiInvocationContext } from "../wiki/lifecycle.js";

export type OmagyHookEventName = "PreToolUse" | "PostToolUse" | "PreInvocation" | "PostInvocation" | "Stop";

export interface HookRuntimeResult {
  continue: boolean;
  decision?: "block";
  reason?: string;
  injectSteps?: Array<Record<string, unknown>>;
  terminationBehavior?: "force_continue" | "terminate" | "";
  omagy?: Record<string, unknown>;
}

interface ModeStateRef {
  mode: TrackedWorkflowMode;
  path: string;
  state: Record<string, unknown>;
}

const EVIDENCE_COMMAND_PATTERN = /\b(npm|pnpm|yarn|bun|node|deno|pytest|cargo|go|make|mvn|gradle|tsc|vitest|jest)\b.*\b(test|check|build|lint|verify|typecheck|run|--test)\b|\b(test|check|build|lint|verify|typecheck)\b/i;
const STATE_PATH_PATTERN = /(?:\.omagy\/state|\.omagy[\\/]state)/i;
const STATE_MUTATION_OPERATOR_PATTERN = /(?:^|[\s;&|()])(?:rm|mv|cp)\b|>|--in-place|-i\b|unlink|rename|writeFile|writeFileSync|rmSync/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hookCwd(payload: Record<string, unknown>): string {
  for (const key of ["cwd", "working_directory", "workingDirectory", "project_dir", "projectDir"]) {
    const value = safeString(payload[key]);
    if (value) return resolve(value);
  }
  if (Array.isArray(payload.workspacePaths)) {
    const first = payload.workspacePaths.find((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
    if (first) return resolve(first);
  }
  return resolve(process.cwd());
}

function toolName(payload: Record<string, unknown>): string {
  return safeString(payload.tool_name) || safeString(payload.toolName) || safeString(payload.tool);
}

function toolInput(payload: Record<string, unknown>): Record<string, unknown> {
  return isRecord(payload.tool_input) ? payload.tool_input : isRecord(payload.toolInput) ? payload.toolInput : {};
}

function commandText(payload: Record<string, unknown>): string {
  const input = toolInput(payload);
  return safeString(input.command) || safeString(input.cmd) || safeString(payload.command);
}

function traceId(payload: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = safeString(payload[key]);
    if (value) return value;
  }
  return undefined;
}

function inputPreview(event: OmagyHookEventName, payload: Record<string, unknown>): string {
  const command = commandText(payload);
  if (command) return command.replace(/\s+/g, " ").trim().slice(0, 240);
  return safeString(payload.prompt)
    || safeString(payload.input)
    || safeString(payload.message)
    || event;
}

function toolSucceeded(payload: Record<string, unknown>): boolean {
  const response = isRecord(payload.tool_response) ? payload.tool_response : isRecord(payload.toolResponse) ? payload.toolResponse : {};
  const status = payload.status ?? response.status ?? response.exit_code ?? response.exitCode;
  if (status === 0 || status === "0" || status === "success" || status === "ok") return true;
  if (status != null) return false;
  if (payload.is_error === true || payload.isError === true || response.is_error === true || response.isError === true) return false;
  return true;
}

function outputSummary(payload: Record<string, unknown>, maxLength = 240): string {
  const response = isRecord(payload.tool_response) ? payload.tool_response : isRecord(payload.toolResponse) ? payload.toolResponse : {};
  const raw = safeString(response.stdout)
    || safeString(response.output)
    || safeString(response.stderr)
    || safeString(payload.stdout)
    || safeString(payload.stderr);
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

async function recordTraceHookEvent(event: OmagyHookEventName, payload: Record<string, unknown>, result: HookRuntimeResult): Promise<void> {
  const cwd = hookCwd(payload);
  const timestamp = new Date().toISOString();
  const entry: TraceEntry = {
    timestamp,
    type: "hook",
    hook_event_name: event,
    ...(traceId(payload, ["thread_id", "threadId", "conversation_id", "conversationId"]) ? { thread_id: traceId(payload, ["thread_id", "threadId", "conversation_id", "conversationId"]) } : {}),
    ...(traceId(payload, ["turn_id", "turnId", "message_id", "messageId"]) ? { turn_id: traceId(payload, ["turn_id", "turnId", "message_id", "messageId"]) } : {}),
    ...(toolName(payload) ? { tool_name: toolName(payload) } : {}),
    input_preview: inputPreview(event, payload),
    output_preview: outputSummary(payload) || safeString(result.reason) || safeString(result.omagy?.stopReason),
  };
  const logsDir = join(cwd, ".omagy", "logs");
  await mkdir(logsDir, { recursive: true });
  const date = timestamp.slice(0, 10);
  await appendFile(join(logsDir, `turns-${date}.jsonl`), `${JSON.stringify(entry)}\n`, "utf8");
  await recordTraceMetrics(cwd, entry);
}

function extractNotepadSection(content: string, header: string): string {
  const idx = content.indexOf(`${header}\n`);
  if (idx < 0) return "";
  const start = idx + header.length + 1;
  const next = content.slice(start).search(/\n## [^\n]+\n/);
  const raw = next < 0 ? content.slice(start) : content.slice(start, start + next + 1);
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 500);
}

async function buildPreInvocationKnowledgeContext(cwd: string): Promise<string | null> {
  const sections: string[] = [];
  try {
    const notepadPath = join(cwd, ".omagy", "notepad.md");
    if (existsSync(notepadPath)) {
      const priority = extractNotepadSection(await readFile(notepadPath, "utf8"), "## PRIORITY");
      if (priority) sections.push(`[Omagy Priority Notes]\n- ${priority}`);
    }
  } catch {
    // Best-effort context only.
  }

  const wikiContext = buildWikiInvocationContext({ cwd }).additionalContext;
  if (wikiContext) sections.push(wikiContext);

  return sections.length > 0 ? sections.join("\n\n") : null;
}

async function teamStopInstruction(cwd: string, state: Record<string, unknown>): Promise<{ instruction: string; details?: Record<string, unknown> }> {
  const teamName = safeString(state.team_name) || safeString(state.teamName);
  if (!teamName) return { instruction: "Run `omagy team status <team-name>` and continue until all tasks are terminal." };
  try {
    const stall = await readStallState(cwd, teamName);
    const base = `Run \`omagy team api read-stall-state --input '{"team_name":"${teamName}"}' --json\``;
    if (stall.reminder_intent === "pending-mailbox-review") return { instruction: `${base}, then inspect pending mailbox messages before stopping.`, details: { team_name: teamName, stall } };
    if (stall.reminder_intent === "stalled-unblock") return { instruction: `${base}, then unblock/reassign stalled worker task(s): ${stall.stalled_workers.join(", ") || "unknown"}.`, details: { team_name: teamName, stall } };
    if (stall.reminder_intent === "done-review-or-shutdown") return { instruction: `${base}, then review terminal evidence and run checkpoint/integrate/shutdown as applicable.`, details: { team_name: teamName, stall } };
    if (stall.reminder_intent === "followup-relaunch") return { instruction: `${base}, then relaunch only after confirming no active work remains.`, details: { team_name: teamName, stall } };
    return { instruction: `${base}, then resume the existing team instead of stopping blind.`, details: { team_name: teamName, stall } };
  } catch {
    return { instruction: `Run \`omagy team status ${teamName}\` or \`omagy team diagnose ${teamName}\` before stopping.` };
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

function block(reason: string, stopReason: string, extra: Record<string, unknown> = {}): HookRuntimeResult {
  return { continue: false, decision: "block", reason, omagy: { stopReason, ...extra } };
}

function allow(extra: Record<string, unknown> = {}): HookRuntimeResult {
  return { continue: true, ...(Object.keys(extra).length ? { omagy: extra } : {}) };
}

export async function handlePreToolUse(payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  const command = commandText(payload);
  if (/^(bash|shell)$/i.test(toolName(payload)) && STATE_PATH_PATTERN.test(command) && STATE_MUTATION_OPERATOR_PATTERN.test(command)) {
    return block(
      "Direct mutation of .omagy/state JSON is blocked. Use `omagy state ...` or `omagy team api ...` so runtime locks, scope, and transition guards stay authoritative.",
      "direct_state_mutation_blocked",
    );
  }
  return allow({ event: "PreToolUse" });
}

export async function handlePostToolUse(payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  if (!/^(bash|shell)$/i.test(toolName(payload))) return allow({ event: "PostToolUse", captured: false });
  const command = commandText(payload);
  if (!command) return allow({ event: "PostToolUse", captured: false });

  const cwd = hookCwd(payload);
  const activeRefs = await readActiveWorkflowRefs(cwd);
  const teamRefs = activeRefs.filter((ref) => ref.mode === "team");
  const now = new Date().toISOString();
  for (const ref of teamRefs) {
    const recent = Array.isArray(ref.state.recent_leader_activity) ? ref.state.recent_leader_activity.slice(-9) : [];
    const entry = {
      command,
      status: toolSucceeded(payload) ? "pass" : "fail",
      captured_at: now,
      summary: outputSummary(payload),
    };
    const next = {
      ...ref.state,
      recent_leader_activity: [...recent, entry],
      last_leader_activity_at: now,
      updated_at: now,
    };
    await writeJsonAtomic(ref.path, next);
    await syncRunStateFromModeState(ref.mode, next, cwd, undefined, ref.path);
  }
  if (!EVIDENCE_COMMAND_PATTERN.test(command)) return allow({ event: "PostToolUse", captured: teamRefs.length > 0, modes: teamRefs.map((ref) => ref.mode) });

  const refs = activeRefs.filter((ref) => ref.mode === "ultrawork" || ref.mode === "ralph");
  for (const ref of refs) {
    const recent = Array.isArray(ref.state.recent_tool_evidence) ? ref.state.recent_tool_evidence.slice(-9) : [];
    const entry = {
      command,
      status: toolSucceeded(payload) ? "pass" : "fail",
      captured_at: now,
      summary: outputSummary(payload),
    };
    const next = {
      ...ref.state,
      recent_tool_evidence: [...recent, entry],
      updated_at: now,
      ...(entry.status === "fail" ? { last_tool_failure: entry } : {}),
    };
    await writeJsonAtomic(ref.path, next);
    if (ref.mode === "ralph") {
      await recordRalphProgressEntry(cwd, {
        kind: "verification",
        status: entry.status,
        summary: `${command}: ${entry.status}`,
        command,
        phase: phaseOf(ref.state),
        evidence: entry.summary ? [entry.summary] : [],
      });
    }
    await syncRunStateFromModeState(ref.mode, next, cwd, undefined, ref.path);
  }

  return allow({ event: "PostToolUse", captured: refs.length > 0, modes: refs.map((ref) => ref.mode) });
}

function completedLaneNames(state: Record<string, unknown>): string[] {
  const lanes = isRecord(state.lanes) ? state.lanes : {};
  return ["code-reviewer", "architect"].filter((lane) => isRecord(lanes[lane]) && lanes[lane].status === "complete");
}

function missingLaneNames(state: Record<string, unknown>): string[] {
  const completed = new Set(completedLaneNames(state));
  return ["code-reviewer", "architect"].filter((lane) => !completed.has(lane));
}

export async function handlePreInvocation(payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  const cwd = hookCwd(payload);
  const ref = await readReviewStateRef(cwd);
  const knowledgeContext = await buildPreInvocationKnowledgeContext(cwd);
  return {
    continue: true,
    ...(knowledgeContext ? { injectSteps: [{ ephemeralMessage: knowledgeContext }] } : {}),
    omagy: {
      event: "PreInvocation",
      mode: ref?.state.active === true ? "review" : undefined,
      statePath: ref?.state.active === true ? ref.path : undefined,
      injected: Boolean(knowledgeContext),
      reason: "code-review uses direct skill-level invoke_subagent; PreInvocation is lifecycle-only",
      ...(knowledgeContext ? { knowledge_context: true } : {}),
    },
  };
}

export async function handlePostInvocation(payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  const cwd = hookCwd(payload);
  const ref = await readReviewStateRef(cwd);
  if (!ref || ref.state.active !== true || ref.state.current_phase !== "awaiting_lanes") return allow({ event: "PostInvocation", injected: false });
  const missing = missingLaneNames(ref.state as unknown as Record<string, unknown>);
  const message = missing.length === 0
    ? "Omagy code-review lanes are recorded. Run `omagy code-review synthesize --json` now."
    : `Omagy code-review is waiting for lane report(s): ${missing.join(", ")}. Persist each with \`omagy code-review record-lane --input '<json>' --json\`, then run \`omagy code-review synthesize --json\`.`;
  return {
    continue: true,
    injectSteps: [{ ephemeralMessage: message }],
    terminationBehavior: "force_continue",
    omagy: { event: "PostInvocation", mode: "review", missing_lanes: missing },
  };
}

export async function handleStop(payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  const cwd = hookCwd(payload);
  const runState = await readRunState(cwd);
  const runSnapshot = getRunContinuationSnapshot(runState);
  if (runSnapshot && !runSnapshot.terminal) {
    const instruction = nextInstructionFor(runSnapshot);
    return block(
      `Omagy ${runSnapshot.mode} is still active (phase: ${runSnapshot.phase}); ${instruction}`,
      `${runSnapshot.mode}_active_stop_blocked`,
      { mode: runSnapshot.mode, phase: runSnapshot.phase, statePath: runSnapshot.statePath, instruction },
    );
  }

  const reviewRef = await readReviewStateRef(cwd);
  if (reviewRef?.state.active === true && reviewRef.state.current_phase === "awaiting_lanes") {
    const missing = missingLaneNames(reviewRef.state as unknown as Record<string, unknown>);
    const instruction = missing.length === 0
      ? "Run `omagy code-review synthesize --json` before stopping."
      : `Record missing code-review lane(s) first: ${missing.join(", ")}. Use \`omagy code-review record-lane --input '<json>' --json\`.`;
    return block(
      `Omagy review is still active (phase: ${reviewRef.state.current_phase}); ${instruction}`,
      "review_active_stop_blocked",
      { mode: "review", phase: reviewRef.state.current_phase, statePath: reviewRef.path, missing_lanes: missing, instruction },
    );
  }

  const refs = await readActiveWorkflowRefs(cwd);

  for (const ref of refs) {
    const phase = phaseOf(ref.state) || "active";
    if (ref.mode === "review" && ref.state.active === true) {
      const missing = missingLaneNames(ref.state);
      const instruction = missing.length === 0
        ? "Run `omagy code-review synthesize --json` before stopping."
        : `Record missing code-review lane(s) first: ${missing.join(", ")}. Use \`omagy code-review record-lane --input '<json>' --json\`.`;
      return block(
        `Omagy review is still active (phase: ${phase}); ${instruction}`,
        "review_active_stop_blocked",
        { mode: ref.mode, phase, statePath: ref.path, missing_lanes: missing, instruction },
      );
    }
    if (ref.mode === "ralph" && shouldRalphBlockOnMaxIterations(ref.state)) {
      const next = await markRalphBlockedOnMaxIterations(ref, cwd);
      return allow({ event: "Stop", mode: ref.mode, phase: phaseOf(next), lifecycle_outcome: "blocked", stopReason: "ralph_max_iterations_exceeded" });
    }

    if (ref.mode === "ralph" && isTerminalWorkflowState(ref.state)) {
      const audit = evaluateRalphCompletionAuditEvidence(ref.state, cwd);
      if (!audit.complete) {
        const next = await markRalphCompletionAuditBlocked(ref, cwd, audit.reason);
        return block(
          `Omagy Ralph reached terminal phase ${phase} but completion audit is not passing (${audit.reason}). Add completion_audit or a repo-relative completion_audit_path with passed=true, prompt_to_artifact_checklist, and verification_evidence.`,
          "ralph_completion_audit_blocked",
          { mode: ref.mode, phase: phaseOf(next), statePath: ref.path, audit },
        );
      }
      continue;
    }

    if (ref.mode === "ultrawork" && isTerminalWorkflowState(ref.state)) {
      if (hasVerificationEvidence(ref.state)) continue;
      return block(
        `Omagy ultrawork reached terminal phase ${phase} but has no verification evidence. Record verification_evidence or recent_tool_evidence before stopping.`,
        "ultrawork_missing_verification_evidence",
        { mode: ref.mode, phase, statePath: ref.path },
      );
    }

    if (ref.mode === "team" && isTerminalWorkflowState(ref.state)) continue;
    if (isTerminalWorkflowState(ref.state)) continue;

    const snapshot = getRunContinuationSnapshot(ref);
    const teamInstruction = ref.mode === "team" ? await teamStopInstruction(cwd, ref.state) : null;
    const instruction = teamInstruction?.instruction ?? (snapshot ? nextInstructionFor(snapshot) : "Continue the active workflow.");
    return block(
      `Omagy ${ref.mode} is still active (phase: ${phase}); ${instruction}`,
      `${ref.mode}_active_stop_blocked`,
      { mode: ref.mode, phase, statePath: ref.path, instruction, ...(teamInstruction?.details ?? {}) },
    );
  }

  return allow({ event: "Stop" });
}

export async function dispatchHook(event: OmagyHookEventName, payload: Record<string, unknown>): Promise<HookRuntimeResult> {
  const result = event === "PreToolUse"
    ? await handlePreToolUse(payload)
    : event === "PostToolUse"
      ? await handlePostToolUse(payload)
      : event === "PreInvocation"
        ? await handlePreInvocation(payload)
        : event === "PostInvocation"
          ? await handlePostInvocation(payload)
      : await handleStop(payload);
  const mode = typeof result.omagy?.mode === "string" ? result.omagy.mode : undefined;
  const hudEvent = event === "PreInvocation" || event === "PostInvocation" ? "PostToolUse" : event;
  await recordHudActivity(hudEvent, payload, { mode }).catch(() => undefined);
  await recordTraceHookEvent(event, payload, result).catch(() => undefined);
  return result;
}
