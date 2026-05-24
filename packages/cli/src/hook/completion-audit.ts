import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export interface RalphCompletionAuditResult {
  complete: boolean;
  reason: string;
  source: "state" | "artifact" | "missing";
  checklist_count: number;
  evidence_count: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isInsideDirectory(parent: string, child: string): boolean {
  const childRelativePath = relative(parent, child);
  return childRelativePath === "" || (!childRelativePath.startsWith("..") && !isAbsolute(childRelativePath));
}

function hasSubstantiveValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value === true;
}

function substantiveCount(value: unknown): number {
  if (typeof value === "string") return value.trim().length > 0 ? 1 : 0;
  if (Array.isArray(value)) return value.filter(hasSubstantiveValue).length;
  if (isRecord(value)) return Object.keys(value).length;
  return value === true ? 1 : 0;
}

function readAuditArtifact(cwd: string, rawPath: unknown): Record<string, unknown> | null {
  const auditPath = safeString(rawPath);
  if (!auditPath || isAbsolute(auditPath)) return null;

  const root = resolve(cwd);
  const resolvedPath = resolve(root, auditPath);
  if (!isInsideDirectory(root, resolvedPath)) return null;
  if (!existsSync(resolvedPath) || !resolvedPath.endsWith(".json")) return null;

  const rootRealPath = realpathSync(root);
  const artifactRealPath = realpathSync(resolvedPath);
  if (!isInsideDirectory(rootRealPath, artifactRealPath)) return null;

  try {
    const parsed = JSON.parse(readFileSync(resolvedPath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function selectAuditCandidate(state: Record<string, unknown>, cwd: string): { audit: Record<string, unknown> | null; source: RalphCompletionAuditResult["source"] } {
  for (const key of ["completion_audit", "completionAudit", "completion_audit_evidence", "completionAuditEvidence"]) {
    const candidate = state[key];
    if (isRecord(candidate)) return { audit: candidate, source: "state" };
  }

  for (const key of ["completion_audit_path", "completionAuditPath", "completion_audit_evidence_path", "completionAuditEvidencePath"]) {
    const artifact = readAuditArtifact(cwd, state[key]);
    if (artifact) return { audit: artifact, source: "artifact" };
  }

  return { audit: null, source: "missing" };
}

export function evaluateRalphCompletionAuditEvidence(state: Record<string, unknown>, cwd: string): RalphCompletionAuditResult {
  const { audit, source } = selectAuditCandidate(state, cwd);
  if (!audit) {
    const hasBareChecklist = hasSubstantiveValue(state.prompt_to_artifact_checklist)
      || hasSubstantiveValue(state.promptToArtifactChecklist)
      || hasSubstantiveValue(state.requirements_checklist)
      || hasSubstantiveValue(state.requirementsChecklist);
    const hasBareEvidence = hasSubstantiveValue(state.verification_evidence)
      || hasSubstantiveValue(state.verificationEvidence)
      || hasSubstantiveValue(state.validation_evidence)
      || hasSubstantiveValue(state.validationEvidence);
    return {
      complete: false,
      reason: hasBareChecklist || hasBareEvidence
        ? "completion_audit_required_do_not_use_bare_fields"
        : "missing_completion_audit",
      source,
      checklist_count: 0,
      evidence_count: 0,
    };
  }
  if (audit.passed !== true) return { complete: false, reason: "completion_audit_not_passing", source, checklist_count: 0, evidence_count: 0 };

  const checklist = audit.prompt_to_artifact_checklist
    ?? audit.promptToArtifactChecklist
    ?? audit.checklist
    ?? audit.requirements_checklist
    ?? audit.requirementsChecklist;
  const checklistCount = substantiveCount(checklist);
  if (checklistCount === 0) return { complete: false, reason: "missing_completion_checklist", source, checklist_count: 0, evidence_count: 0 };

  const evidence = audit.verification_evidence
    ?? audit.verificationEvidence
    ?? audit.evidence
    ?? audit.validation_evidence
    ?? audit.validationEvidence
    ?? audit.commands
    ?? audit.tests;
  const evidenceCount = substantiveCount(evidence);
  if (evidenceCount === 0) return { complete: false, reason: "missing_verification_evidence", source, checklist_count: checklistCount, evidence_count: 0 };

  return { complete: true, reason: "completion_audit_passed", source, checklist_count: checklistCount, evidence_count: evidenceCount };
}
