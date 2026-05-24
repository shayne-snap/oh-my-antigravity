export type ReviewScope = "unstaged" | "staged" | "all";
export type ReviewRecommendation = "APPROVE" | "COMMENT" | "REQUEST CHANGES";
export type ArchitecturalStatus = "CLEAR" | "WATCH" | "BLOCK";
export type SecurityStatus = "CLEAR" | "WATCH" | "BLOCK";
export type ReviewLaneName = "code-reviewer" | "architect" | "security-reviewer";

export interface ReviewFinding {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  file?: string;
  line?: number;
  issue: string;
  risk?: string;
  fix?: string;
}

export interface ReviewFingerprint {
  algorithm: "sha256";
  value: string;
  scope: ReviewScope;
  base?: string;
  git_head?: string;
  changed_files: string[];
}

export interface ReviewVerdict {
  recommendation: ReviewRecommendation;
  architectural_status: ArchitecturalStatus;
  security_status?: SecurityStatus;
  final_recommendation: ReviewRecommendation;
  clean: boolean;
  summary: string;
}

export interface ReviewLaneState {
  lane: ReviewLaneName;
  status: "pending" | "complete";
  prompt: string;
  updated_at: string;
  completed_at?: string;
  code_reviewer_recommendation?: ReviewRecommendation;
  architectural_status?: ArchitecturalStatus;
  security_status?: SecurityStatus;
  files_reviewed: string[];
  findings: ReviewFinding[];
  evidence: string[];
  summary?: string;
  raw_report?: string;
}

export interface ReviewState {
  version: 1;
  mode: "review";
  active: boolean;
  current_phase: "awaiting_lanes" | "complete" | "cancelled";
  updated_at: string;
  completed_at?: string;
  started_at?: string;
  task?: string;
  scope?: ReviewScope;
  base?: string;
  security_review_required?: boolean;
  descriptor?: Record<string, unknown>;
  lanes?: Partial<Record<ReviewLaneName, ReviewLaneState>>;
  review_verdict?: ReviewVerdict;
  review_fingerprint?: ReviewFingerprint;
  review_report_path?: string;
  review_report_json_path?: string;
  files_reviewed: string[];
  findings: ReviewFinding[];
  evidence: string[];
  return_to_fix_reason: string | null;
}

export interface ReviewRecordInput {
  code_reviewer_recommendation: ReviewRecommendation;
  architectural_status: ArchitecturalStatus;
  review_fingerprint?: ReviewFingerprint;
  files_reviewed?: string[];
  findings?: ReviewFinding[];
  summary?: string;
  evidence?: string[];
}

export function synthesizeReviewVerdict(input: {
  codeReviewerRecommendation: ReviewRecommendation;
  architecturalStatus: ArchitecturalStatus;
  securityStatus?: SecurityStatus;
  summary?: string;
}): ReviewVerdict {
  const finalRecommendation =
    input.securityStatus === "BLOCK"
      ? "REQUEST CHANGES"
      : input.architecturalStatus === "BLOCK"
      ? "REQUEST CHANGES"
      : input.codeReviewerRecommendation === "REQUEST CHANGES"
        ? "REQUEST CHANGES"
        : input.securityStatus === "WATCH"
          ? "COMMENT"
        : input.architecturalStatus === "WATCH"
          ? "COMMENT"
          : input.codeReviewerRecommendation;
  const clean = input.codeReviewerRecommendation === "APPROVE"
    && input.architecturalStatus === "CLEAR"
    && (input.securityStatus == null || input.securityStatus === "CLEAR");
  return {
    recommendation: input.codeReviewerRecommendation,
    architectural_status: input.architecturalStatus,
    ...(input.securityStatus ? { security_status: input.securityStatus } : {}),
    final_recommendation: finalRecommendation,
    clean,
    summary: input.summary?.trim() || (clean ? "Review clean." : "Review returned findings; use as return-to-fix input."),
  };
}

export function isNonCleanReviewVerdict(verdict: unknown): boolean {
  if (!verdict || typeof verdict !== "object") return false;
  const review = verdict as { clean?: unknown; recommendation?: unknown; architectural_status?: unknown; final_recommendation?: unknown };
  if (review.clean === false) return true;
  if (review.recommendation && review.recommendation !== "APPROVE") return true;
  if (review.final_recommendation && review.final_recommendation !== "APPROVE") return true;
  if (review.architectural_status && review.architectural_status !== "CLEAR") return true;
  return false;
}

export function isCleanReviewVerdict(verdict: unknown): verdict is ReviewVerdict {
  if (!verdict || typeof verdict !== "object") return false;
  const review = verdict as ReviewVerdict;
  return review.clean === true
    && review.recommendation === "APPROVE"
    && review.final_recommendation === "APPROVE"
    && review.architectural_status === "CLEAR";
}
