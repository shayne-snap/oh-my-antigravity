export interface RoleRouterResult {
  role: string;
  confidence: "high" | "medium" | "low";
  reason: string;
}

type LaneIntent = "implementation" | "verification" | "review" | "debug" | "design" | "docs" | "build-fix" | "cleanup" | "unknown";

const ROLE_KEYWORDS: ReadonlyArray<{ role: string; keywords: readonly string[] }> = [
  { role: "test-engineer", keywords: ["test", "spec", "coverage", "tdd", "jest", "vitest", "mocha", "pytest", "unit test", "integration test", "e2e", "测试", "覆盖率"] },
  { role: "designer", keywords: ["ui", "component", "layout", "css", "design", "responsive", "tailwind", "react", "frontend", "styling", "ux", "设计", "布局", "组件"] },
  { role: "debugger", keywords: ["build", "compile", "tsc", "type error", "typescript error", "build error", "compilation", "构建", "编译", "类型错误"] },
  { role: "debugger", keywords: ["debug", "investigate", "root cause", "regression", "stack trace", "bisect", "diagnose", "调试", "调查", "根因"] },
  { role: "writer", keywords: ["doc", "readme", "migration guide", "changelog", "comment", "documentation", "api doc", "文档", "指南", "变更日志"] },
  { role: "quality-reviewer", keywords: ["review", "audit", "quality", "lint", "anti-pattern", "code review", "检查", "评审", "审查"] },
  { role: "code-reviewer", keywords: ["security", "owasp", "xss", "injection", "cve", "vulnerability", "安全", "漏洞"] },
  { role: "code-simplifier", keywords: ["refactor", "simplify", "clean up", "reduce complexity", "consolidate", "重构", "简化"] },
];

const IMPLEMENTATION_INTENT = /\b(?:add|build|create|fix|implement|make|migrate|repair|ship|support|update|wire)\b|(?:实现|添加|修复|更新|支持)/i;
const REVIEW_INTENT = /\b(?:audit|check|inspect|review|validate|verify)\b|(?:检查|评审|审查|验证)/i;
const PRIMARY_TEST_INTENT = /^(?:add|create|expand|improve|increase|write)\b.*\b(?:tests?|specs?|coverage)\b|^(?:添加|编写|增加).*(?:测试|覆盖率)/i;
const DOCS_INTENT = /\b(?:docs?|documentation|readme|guide|changelog)\b|(?:文档|指南|变更日志)/i;
const PRIMARY_DOCS_INTENT = /^(?:document|draft|write|update)\b.*\b(?:docs?|documentation|readme|guide|changelog)\b|^(?:更新|编写|撰写).*(?:文档|README|指南)/i;
const DEBUG_INTENT = /\b(?:debug|diagnose|investigate|root cause|trace|bisect)\b|(?:调试|诊断|调查|根因)/i;
const DESIGN_INTENT = /\b(?:design|layout|style)\b|\b(?:build|create)\b.*\b(?:ui|component|frontend)\b|(?:设计|布局|样式|组件)/i;
const BUILD_FIX_INTENT = /\b(?:build|compile|tsc|type error|compilation)\b|(?:构建|编译|类型错误)/i;
const CLEANUP_INTENT = /\b(?:clean up|consolidate|reduce complexity|refactor|simplify)\b|(?:清理|简化|重构)/i;
const SECURITY_DOMAIN = /\b(?:auth|authentication|authorization|cve|injection|owasp|security|vulnerability|xss)\b|(?:安全|认证|鉴权|漏洞)/i;

function inferLaneIntent(text: string): LaneIntent {
  if (BUILD_FIX_INTENT.test(text) && /\b(?:fix|resolve|repair)\b|(?:修复|解决)/i.test(text)) return "build-fix";
  if (DEBUG_INTENT.test(text)) return "debug";
  if (REVIEW_INTENT.test(text)) return "review";
  if (PRIMARY_TEST_INTENT.test(text)) return "verification";
  if (PRIMARY_DOCS_INTENT.test(text) || DOCS_INTENT.test(text)) return "docs";
  if (DESIGN_INTENT.test(text)) return "design";
  if (CLEANUP_INTENT.test(text)) return "cleanup";
  if (IMPLEMENTATION_INTENT.test(text)) return "implementation";
  return "unknown";
}

export function routeTaskToRole(taskSubject: string, taskDescription: string, fallbackRole: string): RoleRouterResult {
  const text = `${taskSubject} ${taskDescription}`.toLowerCase();
  const intent = inferLaneIntent(text);
  if (intent === "build-fix" || intent === "debug") return { role: "debugger", confidence: "high", reason: `primary intent is ${intent}` };
  if (intent === "docs") return { role: "writer", confidence: "high", reason: "primary intent is documentation deliverable" };
  if (intent === "design") return { role: "designer", confidence: "high", reason: "primary intent is UI/design implementation" };
  if (intent === "cleanup") return { role: "code-simplifier", confidence: "high", reason: "primary intent is simplification/refactor work" };
  if (intent === "review") return { role: SECURITY_DOMAIN.test(text) ? "code-reviewer" : "quality-reviewer", confidence: "high", reason: "primary intent is review/verification" };
  if (intent === "verification") return { role: "test-engineer", confidence: "high", reason: "primary intent is test/verification output" };
  if (intent === "implementation" && SECURITY_DOMAIN.test(text)) return { role: fallbackRole, confidence: "medium", reason: "security/auth implementation stays on implementation lane" };

  let bestRole = "";
  let bestCount = 0;
  let bestKeyword = "";
  for (const { role, keywords } of ROLE_KEYWORDS) {
    let count = 0;
    let matchedKeyword = "";
    for (const keyword of keywords) {
      if (text.includes(keyword)) {
        count += 1;
        if (!matchedKeyword) matchedKeyword = keyword;
      }
    }
    if (count > bestCount) {
      bestCount = count;
      bestRole = role;
      bestKeyword = matchedKeyword;
    }
  }
  if (bestCount >= 2) return { role: bestRole, confidence: "high", reason: `matched ${bestCount} keywords in ${bestRole} category` };
  if (bestCount === 1) return { role: bestRole, confidence: "medium", reason: `matched keyword "${bestKeyword}" for ${bestRole}` };
  return { role: fallbackRole, confidence: "low", reason: "no keyword match; using fallback role" };
}
