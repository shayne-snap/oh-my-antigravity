import { mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { executeArtifactOperation } from "../artifact/operations.js";
import { getStatePath, resolveStateScope, resolveWorkingDirectoryForState } from "../state/paths.js";
import { readModeStateRefs, readRunState } from "../workflow/run-state.js";
import { readReviewState } from "./state.js";
import { buildReviewFingerprint, changedFiles, evaluateReviewFreshness, gitBranch, gitRoot, isGitRepo } from "./fingerprint.js";
import {
  synthesizeReviewVerdict,
  type ArchitecturalStatus,
  type ReviewFinding,
  type ReviewLaneName,
  type ReviewRecordInput,
  type ReviewRecommendation,
  type ReviewScope,
  type SecurityStatus,
  type ReviewState,
} from "./types.js";

const CODE_REVIEW_HELP = `Usage:
  omagy code-review [--scope unstaged|staged|all] [--base <ref>] [--task <text>] [--json]
  omagy code-review start [--scope unstaged|staged|all] [--base <ref>] [--task <text>] [--json]
  omagy code-review record-lane --input <json> [--json]
  omagy code-review synthesize [--json]
  omagy code-review record --input <json> [--json]
  omagy code-review status [--json]
`;

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function wantsJson(args: string[]): boolean {
  return args.includes("--json");
}

function readArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function parseScope(args: string[]): ReviewScope {
  const value = readArg(args, "--scope") ?? "all";
  if (value === "unstaged" || value === "staged" || value === "all") return value;
  throw new Error("--scope must be one of: unstaged, staged, all");
}

function parseInput(args: string[]): Record<string, unknown> {
  const raw = readArg(args, "--input");
  if (!raw) throw new Error("code-review record requires --input <json>");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as Record<string, unknown>;
}

function evidenceFromState(state: Record<string, unknown>): unknown[] {
  const values = [state.recent_tool_evidence, state.verification_evidence, state.verificationEvidence, state.validation_evidence, state.evidence, state.tests];
  return values.flatMap((value) => Array.isArray(value) ? value : value == null ? [] : [value]).slice(-10);
}

const SECURITY_SENSITIVE_PATTERN = /\b(auth|authentication|authorization|permission|secret|token|credential|password|jwt|session|cookie|csrf|xss|sql|query|injection|sanitize|upload|path traversal|traversal|filesystem|file system|subprocess|process|exec|spawn|shell|command|sandbox|mcp|plugin|hook|webhook|network|http|https|tls|cors|crypto|encrypt|decrypt|pii|compliance|dependency|package-lock|pnpm-lock|yarn.lock|npm audit)\b/i;
const SECURITY_FILE_PATTERN = /(^|[/_-])(auth|security|session|permission|credential|secret|token|password|jwt|upload|mcp|plugin|hook|webhook|sandbox|crypto|dependency)([/_.-]|$)|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|go\.sum|requirements.*\.txt|Pipfile\.lock)$/i;

function securityReviewRequired(descriptor: Record<string, unknown>): boolean {
  const task = typeof descriptor.task === "string" ? descriptor.task : "";
  const files = Array.isArray(descriptor.changed_files)
    ? descriptor.changed_files.filter((file): file is string => typeof file === "string")
    : [];
  return SECURITY_SENSITIVE_PATTERN.test(task) || files.some((file) => SECURITY_FILE_PATTERN.test(file) || SECURITY_SENSITIVE_PATTERN.test(file));
}

async function buildDescriptor(args: string[]): Promise<Record<string, unknown>> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = parseScope(args);
  const base = readArg(args, "--base");
  const task = readArg(args, "--task") ?? "";
  const [runState, modes, artifacts] = await Promise.all([
    readRunState(cwd),
    readModeStateRefs(cwd),
    executeArtifactOperation("artifact_list", { workingDirectory: cwd }),
  ]);
  if (!isGitRepo(cwd)) {
    const descriptor = {
      command: "omagy code-review",
      status: "no_git",
      scope,
      ...(base ? { base } : {}),
      cwd,
      task,
      changed_files: [],
      git: { is_repo: false },
      review_fingerprint: null,
      artifacts: artifacts.ok ? artifacts.artifacts : [],
      workflow_context: { run_state: runState, modes },
      recent_verification_evidence: modes.flatMap((ref) => evidenceFromState(ref.state)),
      instruction: "Run /omagy:code-review using code-reviewer and architect lanes against the explicit files or artifacts provided by the user.",
    };
    return { ...descriptor, security_review_required: securityReviewRequired(descriptor) };
  }
  const files = changedFiles(cwd, scope, base);
  const fingerprint = await buildReviewFingerprint(cwd, scope, base);
  const descriptor = {
    command: "omagy code-review",
    status: files.length > 0 ? "ready" : "no_changes",
    scope,
    ...(base ? { base } : {}),
    cwd,
    task,
    changed_files: files,
    review_fingerprint: fingerprint,
    artifacts: artifacts.ok ? artifacts.artifacts : [],
    git: {
      is_repo: true,
      root: gitRoot(cwd),
      branch: gitBranch(cwd),
      diff_command: base ? `git diff ${base}...HEAD` : scope === "staged" ? "git diff --cached" : scope === "unstaged" ? "git diff" : "git diff && git diff --cached && git ls-files --others --exclude-standard",
    },
    workflow_context: { run_state: runState, modes },
    recent_verification_evidence: modes.flatMap((ref) => evidenceFromState(ref.state)),
    instruction: "Run /omagy:code-review using native invoke_subagent with code-reviewer and architect lanes, then persist the synthesis with `omagy code-review record --input '<json>' --json`.",
  };
  return { ...descriptor, security_review_required: securityReviewRequired(descriptor) };
}

function lanePrompt(lane: ReviewLaneName, descriptor: Record<string, unknown>): string {
  const scope = JSON.stringify({
    task: descriptor.task,
    cwd: descriptor.cwd,
    scope: descriptor.scope,
    base: descriptor.base,
    changed_files: descriptor.changed_files,
    git: descriptor.git,
    review_fingerprint: descriptor.review_fingerprint,
    recent_verification_evidence: descriptor.recent_verification_evidence,
  }, null, 2);
  if (lane === "code-reviewer") {
    return [
      "OMAGY CODE-REVIEWER LANE",
      "",
      "Review the scoped changes for bugs, regressions, spec compliance, security, performance, maintainability, and missing verification.",
      "Stay read-only. Do not implement fixes. Do not absorb architectural ownership.",
      "Return a concise lane report with files reviewed, findings grouped by CRITICAL/HIGH/MEDIUM/LOW, evidence, and code_reviewer_recommendation: APPROVE / COMMENT / REQUEST CHANGES.",
      "",
      "Review descriptor:",
      scope,
    ].join("\n");
  }
  if (lane === "security-reviewer") {
    return [
      "OMAGY SECURITY-REVIEWER LANE",
      "",
      "Review the scoped changes for security risks only. Stay read-only. Do not implement fixes.",
      "Apply OWASP Top 10 as the default baseline. Run a secrets-pattern scan and dependency-risk check when applicable to the scoped files.",
      "Focus on authn/authz, secrets, injection, path traversal, command execution, unsafe parsing, sandbox, plugin, MCP, subprocess, network, dependency, supply-chain, PII, and compliance risks.",
      "Return a concise lane report with files reviewed, findings grouped by CRITICAL/HIGH/MEDIUM/LOW, evidence, remediation guidance, and security_status: CLEAR / WATCH / BLOCK.",
      "Use BLOCK for concrete exploitable or merge-blocking security risk, WATCH for non-blocking security concern or missing hardening evidence, and CLEAR only when applicable checks are covered.",
      "",
      "Review descriptor:",
      scope,
    ].join("\n");
  }
  return [
    "OMAGY ARCHITECT LANE",
    "",
    "Review the same scoped changes from the architecture and devil's-advocate perspective.",
    "Stay read-only. Do not implement fixes. Focus on boundaries, coupling, lifecycle/state contracts, long-term tradeoffs, and merge-readiness.",
    "Return a concise lane report with architecture concerns, file:line evidence when available, and Architectural Status: CLEAR / WATCH / BLOCK.",
    "",
    "Review descriptor:",
    scope,
  ].join("\n");
}

async function reviewStatePath(cwd: string): Promise<string> {
  const scope = await resolveStateScope(cwd);
  return getStatePath("review", cwd, scope.sessionId);
}

async function startReview(args: string[]): Promise<Record<string, unknown>> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const descriptor = await buildDescriptor(args);
  const now = new Date().toISOString();
  const includeSecurityLane = descriptor.security_review_required === true;
  const lanes = {
    "code-reviewer": {
      lane: "code-reviewer" as const,
      status: "pending" as const,
      prompt: lanePrompt("code-reviewer", descriptor),
      updated_at: now,
      files_reviewed: [],
      findings: [],
      evidence: [],
    },
    architect: {
      lane: "architect" as const,
      status: "pending" as const,
      prompt: lanePrompt("architect", descriptor),
      updated_at: now,
      files_reviewed: [],
      findings: [],
      evidence: [],
    },
    ...(includeSecurityLane ? {
      "security-reviewer": {
        lane: "security-reviewer" as const,
        status: "pending" as const,
        prompt: lanePrompt("security-reviewer", descriptor),
        updated_at: now,
        files_reviewed: [],
        findings: [],
        evidence: [],
      },
    } : {}),
  };
  const state: ReviewState = {
    version: 1,
    mode: "review",
    active: true,
    current_phase: "awaiting_lanes",
    started_at: now,
    updated_at: now,
    task: typeof descriptor.task === "string" ? descriptor.task : undefined,
    scope: parseScope(args),
    base: readArg(args, "--base"),
    security_review_required: includeSecurityLane,
    descriptor,
    ...(descriptor.review_fingerprint ? { review_fingerprint: descriptor.review_fingerprint as never } : {}),
    lanes,
    files_reviewed: [],
    findings: [],
    evidence: [],
    return_to_fix_reason: null,
  };
  const path = await reviewStatePath(cwd);
  await writeJsonAtomic(path, state);
  const invokeSubagentArgs = {
    Subagents: [
      {
        TypeName: "code-reviewer",
        Role: "code-reviewer",
        Prompt: `${lanes["code-reviewer"].prompt}\n\nWhen finished, report your lane output to the leader. The leader must persist it with omagy code-review record-lane.`,
      },
      {
        TypeName: "architect",
        Role: "architect",
        Prompt: `${lanes.architect.prompt}\n\nWhen finished, report your lane output to the leader. The leader must persist it with omagy code-review record-lane.`,
      },
      ...(includeSecurityLane ? [{
        TypeName: "security-reviewer",
        Role: "security-reviewer",
        Prompt: `${lanes["security-reviewer"]!.prompt}\n\nWhen finished, report your lane output to the leader. The leader must persist it with omagy code-review record-lane.`,
      }] : []),
    ],
  };
  return {
    command: "omagy code-review start",
    status: "active",
    path,
    descriptor,
    review_fingerprint: state.review_fingerprint ?? null,
    lanes: state.lanes,
    invoke_subagent_tool: {
      name: "invoke_subagent",
      args: invokeSubagentArgs,
    },
    instruction: includeSecurityLane
      ? "Omagy code-review is active with a security-sensitive scope. Invoke native agy subagents for code-reviewer, architect, and security-reviewer using the returned lane prompts; record lane outputs with `omagy code-review record-lane --input '<json>' --json`, then run `omagy code-review synthesize --json`."
      : "Omagy code-review is active. Invoke native agy subagents for code-reviewer and architect using the returned lane prompts; record lane outputs with `omagy code-review record-lane --input '<json>' --json`, then run `omagy code-review synthesize --json`.",
    state,
  };
}

function parseRecommendation(value: unknown): ReviewRecommendation {
  if (value === "APPROVE" || value === "COMMENT" || value === "REQUEST CHANGES") return value;
  throw new Error("code_reviewer_recommendation must be APPROVE, COMMENT, or REQUEST CHANGES");
}

function parseArchitecturalStatus(value: unknown): ArchitecturalStatus {
  if (value === "CLEAR" || value === "WATCH" || value === "BLOCK") return value;
  throw new Error("architectural_status must be CLEAR, WATCH, or BLOCK");
}

function parseSecurityStatus(value: unknown): SecurityStatus {
  if (value === "CLEAR" || value === "WATCH" || value === "BLOCK") return value;
  throw new Error("security_status must be CLEAR, WATCH, or BLOCK");
}

function parseLane(value: unknown): ReviewLaneName {
  if (value === "code-reviewer" || value === "architect" || value === "security-reviewer") return value;
  throw new Error("lane must be code-reviewer, architect, or security-reviewer");
}

function stringArray(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("expected an array of strings");
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") throw new Error("array entries must be non-empty strings");
    return entry.trim();
  });
}

function findingsArray(value: unknown): ReviewFinding[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("findings must be an array");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`findings[${index}] must be an object`);
    const finding = entry as Record<string, unknown>;
    const severity = finding.severity;
    if (severity !== "CRITICAL" && severity !== "HIGH" && severity !== "MEDIUM" && severity !== "LOW") {
      throw new Error(`findings[${index}].severity must be CRITICAL, HIGH, MEDIUM, or LOW`);
    }
    if (typeof finding.issue !== "string" || finding.issue.trim() === "") throw new Error(`findings[${index}].issue must be a non-empty string`);
    const normalized: ReviewFinding = { severity, issue: finding.issue.trim() };
    if (typeof finding.file === "string" && finding.file.trim()) normalized.file = finding.file.trim();
    if (typeof finding.line === "number" && Number.isInteger(finding.line) && finding.line > 0) normalized.line = finding.line;
    if (finding.line != null && normalized.line == null) throw new Error(`findings[${index}].line must be a positive integer`);
    if (typeof finding.risk === "string" && finding.risk.trim()) normalized.risk = finding.risk.trim();
    if (typeof finding.fix === "string" && finding.fix.trim()) normalized.fix = finding.fix.trim();
    return normalized;
  });
}

function slugPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "review";
}

function timestampForPath(now: string): string {
  return now.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function renderFindings(findings: ReviewFinding[], severity: ReviewFinding["severity"]): string {
  const selected = findings.filter((finding) => finding.severity === severity);
  if (selected.length === 0) return "(none)";
  return selected.map((finding, index) => {
    const location = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : "(no file)";
    return [
      `${index + 1}. ${location}`,
      `   Issue: ${finding.issue}`,
      ...(finding.risk ? [`   Risk: ${finding.risk}`] : []),
      ...(finding.fix ? [`   Fix: ${finding.fix}`] : []),
    ].join("\n");
  }).join("\n\n");
}

function renderReviewReport(report: Record<string, unknown>): string {
  const verdict = report.review_verdict as { architectural_status?: string; security_status?: string; recommendation?: string; final_recommendation?: string };
  const findings = report.findings as ReviewFinding[];
  return [
    "CODE REVIEW REPORT",
    "==================",
    "",
    `Files Reviewed: ${(report.files_reviewed as string[]).length}`,
    `Total Issues: ${findings.length}`,
    `Architectural Status: ${verdict.architectural_status ?? "UNKNOWN"}`,
    ...(verdict.security_status ? [`Security Status: ${verdict.security_status}`] : []),
    "",
    "CRITICAL",
    "--------",
    renderFindings(findings, "CRITICAL"),
    "",
    "HIGH",
    "----",
    renderFindings(findings, "HIGH"),
    "",
    "MEDIUM",
    "------",
    renderFindings(findings, "MEDIUM"),
    "",
    "LOW",
    "---",
    renderFindings(findings, "LOW"),
    "",
    "SYNTHESIS",
    "---------",
    `- code-reviewer recommendation: ${verdict.recommendation ?? "UNKNOWN"}`,
    `- architect status: ${verdict.architectural_status ?? "UNKNOWN"}`,
    ...(verdict.security_status ? [`- security status: ${verdict.security_status}`] : []),
    `- final recommendation: ${verdict.final_recommendation ?? "UNKNOWN"}`,
    `- summary: ${String(report.summary ?? "")}`,
    "",
    `RECOMMENDATION: ${verdict.final_recommendation ?? "UNKNOWN"}`,
    "",
    "EVIDENCE",
    "--------",
    ...((report.evidence as string[]).length > 0 ? (report.evidence as string[]).map((entry) => `- ${entry}`) : ["(none)"]),
    "",
    "FINGERPRINT",
    "-----------",
    report.review_fingerprint ? `- ${(report.review_fingerprint as { algorithm: string; value: string }).algorithm}:${(report.review_fingerprint as { value: string }).value}` : "(none)",
    "",
  ].join("\n");
}

async function writeReviewReports(cwd: string, input: Record<string, unknown>, report: Record<string, unknown>, now: string): Promise<{ markdownPath: string; jsonPath: string }> {
  const seed = typeof input.task === "string" && input.task.trim()
    ? input.task
    : typeof input.slug === "string" && input.slug.trim()
      ? input.slug
      : (report.files_reviewed as string[])[0] ?? "review";
  const base = `.omagy/reports/review-${timestampForPath(now)}-${slugPart(seed)}`;
  const jsonPath = `${base}.json`;
  const markdownPath = `${base}.md`;
  const jsonWrite = await executeArtifactOperation("artifact_write", { workingDirectory: cwd, path: jsonPath, json: report });
  if (!jsonWrite.ok) throw new Error(jsonWrite.error ?? "failed to write review JSON report");
  const markdownWrite = await executeArtifactOperation("artifact_write", { workingDirectory: cwd, path: markdownPath, content: renderReviewReport(report) });
  if (!markdownWrite.ok) throw new Error(markdownWrite.error ?? "failed to write review Markdown report");
  return { markdownPath, jsonPath };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function readActiveReviewState(cwd: string): Promise<{ path: string; state: ReviewState }> {
  const path = await reviewStatePath(cwd);
  const raw = await readReviewState(cwd);
  if (!raw || raw.active !== true || raw.current_phase !== "awaiting_lanes") {
    throw new Error("no active review; run `omagy code-review start --json` first");
  }
  return { path, state: raw };
}

async function recordLane(args: string[]): Promise<Record<string, unknown>> {
  const input = parseInput(args);
  const lane = parseLane(input.lane);
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const { path, state } = await readActiveReviewState(cwd);
  const now = new Date().toISOString();
  const filesReviewed = stringArray(input.files_reviewed);
  const findings = findingsArray(input.findings);
  const evidence = stringArray(input.evidence);
  const currentLane = state.lanes?.[lane];
  if (!currentLane) throw new Error(`active review is missing ${lane} lane`);
  const nextLane = {
    ...currentLane,
    status: "complete" as const,
    updated_at: now,
    completed_at: now,
    files_reviewed: filesReviewed,
    findings,
    evidence,
    ...(typeof input.summary === "string" && input.summary.trim() ? { summary: input.summary.trim() } : {}),
    ...(typeof input.raw_report === "string" && input.raw_report.trim() ? { raw_report: input.raw_report.trim() } : {}),
    ...(lane === "code-reviewer" ? { code_reviewer_recommendation: parseRecommendation(input.code_reviewer_recommendation) } : {}),
    ...(lane === "architect" ? { architectural_status: parseArchitecturalStatus(input.architectural_status) } : {}),
    ...(lane === "security-reviewer" ? { security_status: parseSecurityStatus(input.security_status) } : {}),
  };
  const next: ReviewState = {
    ...state,
    updated_at: now,
    lanes: {
      "code-reviewer": lane === "code-reviewer" ? nextLane : state.lanes!["code-reviewer"],
      architect: lane === "architect" ? nextLane : state.lanes!.architect,
      ...(state.lanes?.["security-reviewer"] ? { "security-reviewer": lane === "security-reviewer" ? nextLane : state.lanes["security-reviewer"] } : {}),
    },
  };
  await writeJsonAtomic(path, next);
  return { command: "omagy code-review record-lane", status: "recorded", lane, path, state: next };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

async function synthesizeActiveReview(): Promise<Record<string, unknown>> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const { path, state } = await readActiveReviewState(cwd);
  const codeReviewer = state.lanes?.["code-reviewer"];
  const architect = state.lanes?.architect;
  const securityReviewer = state.lanes?.["security-reviewer"];
  if (!codeReviewer || codeReviewer.status !== "complete") throw new Error("code-reviewer lane is not complete");
  if (!architect || architect.status !== "complete") throw new Error("architect lane is not complete");
  if (securityReviewer && securityReviewer.status !== "complete") throw new Error("security-reviewer lane is not complete");
  if (!codeReviewer.code_reviewer_recommendation) throw new Error("code-reviewer lane is missing code_reviewer_recommendation");
  if (!architect.architectural_status) throw new Error("architect lane is missing architectural_status");
  if (securityReviewer && !securityReviewer.security_status) throw new Error("security-reviewer lane is missing security_status");
  const findings = [...codeReviewer.findings, ...architect.findings, ...(securityReviewer?.findings ?? [])];
  if (codeReviewer.code_reviewer_recommendation === "APPROVE" && findings.some((finding) => finding.severity === "CRITICAL" || finding.severity === "HIGH")) {
    throw new Error("code_reviewer_recommendation cannot be APPROVE when CRITICAL or HIGH findings are present");
  }
  const summary = [
    codeReviewer.summary ? `Code-reviewer: ${codeReviewer.summary}` : "",
    architect.summary ? `Architect: ${architect.summary}` : "",
    securityReviewer?.summary ? `Security-reviewer: ${securityReviewer.summary}` : "",
  ].filter(Boolean).join(" ");
  const verdict = synthesizeReviewVerdict({
    codeReviewerRecommendation: codeReviewer.code_reviewer_recommendation,
    architecturalStatus: architect.architectural_status,
    securityStatus: securityReviewer?.security_status,
    summary: summary || undefined,
  });
  const now = new Date().toISOString();
  const filesReviewed = uniqueStrings([...codeReviewer.files_reviewed, ...architect.files_reviewed, ...(securityReviewer?.files_reviewed ?? [])]);
  const evidence = [
    ...codeReviewer.evidence.map((entry) => `code-reviewer: ${entry}`),
    ...architect.evidence.map((entry) => `architect: ${entry}`),
    ...(securityReviewer?.evidence.map((entry) => `security-reviewer: ${entry}`) ?? []),
  ];
  const report = {
    version: 1,
    mode: "review",
    created_at: now,
    review_verdict: verdict,
    review_fingerprint: state.review_fingerprint ?? null,
    files_reviewed: filesReviewed,
    findings,
    evidence,
    summary: verdict.summary,
    lanes: state.lanes,
    return_to_fix_reason: verdict.clean ? null : verdict.summary,
  };
  const reports = await writeReviewReports(cwd, { task: state.task ?? "review" }, report, now);
  const next: ReviewState = {
    ...state,
    active: false,
    current_phase: "complete",
    updated_at: now,
    completed_at: now,
    review_verdict: verdict,
    review_report_path: reports.markdownPath,
    review_report_json_path: reports.jsonPath,
    files_reviewed: filesReviewed,
    findings,
    evidence,
    return_to_fix_reason: verdict.clean ? null : verdict.summary,
  };
  await writeJsonAtomic(path, next);
  return { command: "omagy code-review synthesize", status: "recorded", path, state: next };
}

async function recordReview(args: string[]): Promise<Record<string, unknown>> {
  const input = parseInput(args) as ReviewRecordInput & Record<string, unknown>;
  const codeReviewerRecommendation = parseRecommendation(input.code_reviewer_recommendation);
  const architecturalStatus = parseArchitecturalStatus(input.architectural_status);
  const securityStatus = input.security_status == null ? undefined : parseSecurityStatus(input.security_status);
  const filesReviewed = stringArray(input.files_reviewed);
  const findings = findingsArray(input.findings);
  const evidence = stringArray(input.evidence);
  if (codeReviewerRecommendation === "APPROVE" && findings.some((finding) => finding.severity === "CRITICAL" || finding.severity === "HIGH")) {
    throw new Error("code_reviewer_recommendation cannot be APPROVE when CRITICAL or HIGH findings are present");
  }
  const verdict = synthesizeReviewVerdict({
    codeReviewerRecommendation,
    architecturalStatus,
    securityStatus,
    summary: typeof input.summary === "string" ? input.summary : undefined,
  });
  const now = new Date().toISOString();
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const scope = await resolveStateScope(cwd);
  const path = getStatePath("review", cwd, scope.sessionId);
  const recordScope = typeof input.scope === "string" && (input.scope === "unstaged" || input.scope === "staged" || input.scope === "all") ? input.scope : "all";
  const recordBase = typeof input.base === "string" && input.base.trim() ? input.base.trim() : undefined;
  const reviewFingerprint = input.review_fingerprint ?? await buildReviewFingerprint(cwd, recordScope, recordBase) ?? undefined;
  const report = {
    version: 1,
    mode: "review",
    created_at: now,
    review_verdict: verdict,
    review_fingerprint: reviewFingerprint ?? null,
    files_reviewed: filesReviewed,
    findings,
    evidence,
    summary: verdict.summary,
    return_to_fix_reason: verdict.clean ? null : verdict.summary,
  };
  const reports = await writeReviewReports(cwd, input, report, now);
  const state: ReviewState = {
    version: 1,
    mode: "review",
    active: false,
    current_phase: "complete",
    updated_at: now,
    completed_at: now,
    review_verdict: verdict,
    ...(reviewFingerprint ? { review_fingerprint: reviewFingerprint } : {}),
    review_report_path: reports.markdownPath,
    review_report_json_path: reports.jsonPath,
    files_reviewed: filesReviewed,
    findings,
    evidence,
    return_to_fix_reason: verdict.clean ? null : verdict.summary,
  };
  await writeJsonAtomic(path, state);
  return { command: "omagy code-review record", status: "recorded", path, state };
}

async function reviewStatus(): Promise<Record<string, unknown>> {
  const cwd = resolveWorkingDirectoryForState(process.cwd());
  const state = await readReviewState(cwd);
  if (!state) {
    return {
      command: "omagy code-review status",
      status: "missing",
      clean: false,
      reason: "Code-review evidence missing; fail closed.",
    };
  }
  if (state.active === true) {
    return {
      command: "omagy code-review status",
      status: "active",
      clean: false,
      phase: state.current_phase,
      lanes: state.lanes,
      review_fingerprint: state.review_fingerprint ?? null,
      state,
    };
  }
  const freshness = await evaluateReviewFreshness(state, cwd);
  if (freshness.stale) {
    return {
      command: "omagy code-review status",
      status: "stale",
      clean: false,
      reason: freshness.reason,
      recorded_fingerprint: state.review_fingerprint,
      current_fingerprint: freshness.current,
      review_verdict: state.review_verdict,
      state,
    };
  }
  return {
    command: "omagy code-review status",
    status: "ok",
    clean: state.review_verdict?.clean === true,
    review_verdict: state.review_verdict,
    return_to_fix_reason: state.return_to_fix_reason,
    state,
  };
}

export async function codeReviewCommand(args: string[]): Promise<void> {
  const [subcommand = "", ...rest] = args;
  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    process.stdout.write(CODE_REVIEW_HELP);
    return;
  }
  if (subcommand === "record") {
    const result = await recordReview(rest);
    if (wantsJson(rest)) printJson(result);
    else process.stdout.write(`code-review recorded: clean=${((result.state as ReviewState).review_verdict?.clean === true).toString()}\n`);
    return;
  }
  if (subcommand === "start") {
    const result = await startReview(rest);
    if (wantsJson(rest)) printJson(result);
    else process.stdout.write(`code-review started: lanes=code-reviewer,architect\n`);
    return;
  }
  if (subcommand === "record-lane") {
    const result = await recordLane(rest);
    if (wantsJson(rest)) printJson(result);
    else process.stdout.write(`code-review lane recorded: ${String(result.lane)}\n`);
    return;
  }
  if (subcommand === "synthesize") {
    const result = await synthesizeActiveReview();
    if (wantsJson(rest)) printJson(result);
    else process.stdout.write(`code-review synthesized: clean=${((result.state as ReviewState).review_verdict?.clean === true).toString()}\n`);
    return;
  }
  if (subcommand === "status") {
    const result = await reviewStatus();
    if (wantsJson(rest)) printJson(result);
    else process.stdout.write(result.status === "missing" ? `${String(result.reason)}\n` : `review clean=${String(result.clean)}\n`);
    return;
  }
  const result = await buildDescriptor(args);
  if (wantsJson(args)) printJson(result);
  else {
    const files = result.changed_files as string[];
    process.stdout.write(`review descriptor: status=${String(result.status)} files=${files.length}\n`);
    for (const file of files) process.stdout.write(`- ${file}\n`);
  }
}
