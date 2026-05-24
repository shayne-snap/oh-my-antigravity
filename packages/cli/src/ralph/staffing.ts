import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface RalphStaffingAllocation {
  role: string;
  count: number;
  reason: string;
}

export interface RalphLaunchHints {
  shellCommand: string;
  skillCommand: string;
  rationale: string;
}

export interface RalphVerificationPlan {
  summary: string;
  checkpoints: string[];
}

export interface RalphStaffingPlan {
  mode: "ralph";
  availableAgentTypes: string[];
  recommendedHeadcount: number;
  allocations: RalphStaffingAllocation[];
  rosterSummary: string;
  staffingSummary: string;
  launchHints: RalphLaunchHints;
  verificationPlan: RalphVerificationPlan;
}

const SAFE_ROLE_PATTERN = /^[a-z][a-z0-9-]*$/;
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function packageRoot(): string {
  let current = resolve(__dirname);
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(join(current, "package.json")) && existsSync(join(current, "plugin", "agents"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(__dirname, "../../..");
}

async function listAvailableRoles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3))
      .filter((role) => SAFE_ROLE_PATTERN.test(role))
      .sort();
  } catch {
    return [];
  }
}

export async function resolveAvailableAgentTypes(cwd: string, options: { agentDirs?: string[] } = {}): Promise<string[]> {
  const dirs = options.agentDirs ?? [
    join(cwd, ".omagy", "agents"),
    join(cwd, "plugin", "agents"),
    join(packageRoot(), "plugin", "agents"),
  ];
  const roles = new Set<string>();
  for (const dir of dirs) {
    for (const role of await listAvailableRoles(dir)) roles.add(role);
  }
  return [...roles].sort();
}

function chooseAvailableRole(availableRoles: readonly string[], preferredRoles: readonly string[], fallbackRole: string): string {
  for (const role of preferredRoles) {
    if (availableRoles.includes(role)) return role;
  }
  if (availableRoles.includes(fallbackRole)) return fallbackRole;
  return availableRoles[0] ?? fallbackRole;
}

function chooseDistinctAvailableRole(
  availableRoles: readonly string[],
  preferredRoles: readonly string[],
  fallbackRole: string,
  disallowedRoles: readonly string[],
): string {
  for (const role of preferredRoles) {
    if (!disallowedRoles.includes(role) && availableRoles.includes(role)) return role;
  }
  if (!disallowedRoles.includes(fallbackRole) && availableRoles.includes(fallbackRole)) return fallbackRole;
  return availableRoles.find((role) => !disallowedRoles.includes(role)) ?? fallbackRole;
}

function mergeAllocation(allocations: RalphStaffingAllocation[], role: string, count: number, reason: string): void {
  if (count <= 0) return;
  const existing = allocations.find((item) => item.role === role && item.reason === reason);
  if (existing) {
    existing.count += count;
    return;
  }
  allocations.push({ role, count, reason });
}

function summarizeAllocations(allocations: readonly RalphStaffingAllocation[]): string {
  return allocations.map((allocation) => `${allocation.role} x${allocation.count} (${allocation.reason})`).join("; ");
}

function toQuotedCliArg(value: string): string {
  return JSON.stringify(value);
}

function buildLaunchHints(task: string): RalphLaunchHints {
  return {
    shellCommand: `omagy ralph ${toQuotedCliArg(task)}`,
    skillCommand: `/omagy:ralph ${toQuotedCliArg(task)}`,
    rationale: "Launch Ralph when one persistent implementation plus verification loop is sufficient without durable tmux team coordination.",
  };
}

function buildVerificationPlan(allocations: readonly RalphStaffingAllocation[]): RalphVerificationPlan {
  const qualityLane = allocations.find((allocation) => allocation.reason.includes("evidence"));
  const signoffLane = allocations.find((allocation) => allocation.reason.includes("sign-off"));
  return {
    summary: "Use Ralph as the persistent execution and verification owner: implementation happens first, then evidence/regression checks, then final sign-off.",
    checkpoints: [
      "Run fresh verification commands before claiming completion.",
      `Keep ${qualityLane?.role ?? "the evidence lane"} focused on current-run test/build output and regression coverage.`,
      `Finish with ${signoffLane?.role ?? "the final sign-off lane"} reviewing completion evidence against acceptance criteria.`,
    ],
  };
}

function pickPrimaryRole(task: string, availableRoles: readonly string[], fallbackRole: string): string {
  const normalized = task.toLowerCase();
  if (/(check|find|inspect|locate|map|search|trace|understand|where|which files)/.test(normalized)) {
    return chooseAvailableRole(availableRoles, ["explorer", "explore", "implementer"], fallbackRole);
  }
  if (/(review|audit|quality|regression)/.test(normalized)) {
    return chooseAvailableRole(availableRoles, ["code-reviewer", "quality-reviewer", "implementer"], fallbackRole);
  }
  if (/(security|auth|authorization|authentication|xss|injection|cve|vulnerability)/.test(normalized)) {
    return chooseAvailableRole(availableRoles, ["security-reviewer", "code-reviewer", "implementer"], fallbackRole);
  }
  if (/(plan|prd|requirement|design)/.test(normalized)) {
    return chooseAvailableRole(availableRoles, ["planner", "plan-architect", "implementer"], fallbackRole);
  }
  return chooseAvailableRole(availableRoles, ["implementer", "executor"], fallbackRole);
}

function pickSpecialistRole(task: string, availableRoles: readonly string[], primaryRole: string, fallbackRole: string): string {
  const normalized = task.toLowerCase();
  if (/(readme|docs|documentation|changelog|migration)/.test(normalized)) {
    return chooseDistinctAvailableRole(availableRoles, ["librarian", "planner", "critic"], fallbackRole, [primaryRole]);
  }
  if (/(security|auth|authorization|authentication|xss|injection|cve|vulnerability)/.test(normalized)) {
    return chooseDistinctAvailableRole(availableRoles, ["security-reviewer", "code-reviewer"], fallbackRole, [primaryRole]);
  }
  if (/(test|spec|coverage|build|compile|lint|tsc)/.test(normalized)) {
    return chooseDistinctAvailableRole(availableRoles, ["verifier", "quality-reviewer"], fallbackRole, [primaryRole]);
  }
  return chooseDistinctAvailableRole(availableRoles, ["architect", "critic", "explorer"], fallbackRole, [primaryRole]);
}

export function buildRalphStaffingPlan(
  task: string,
  availableAgentTypes: readonly string[],
  options: { workerCount?: number; fallbackRole?: string } = {},
): RalphStaffingPlan {
  const fallbackRole = options.fallbackRole ?? "implementer";
  const workerCount = Math.max(1, options.workerCount ?? 3);
  const primaryRole = pickPrimaryRole(task, availableAgentTypes, fallbackRole);
  const qualityRole = chooseAvailableRole(availableAgentTypes, ["verifier", "quality-reviewer"], primaryRole);
  const signoffRole = chooseAvailableRole(availableAgentTypes, ["architect", "critic", "verifier"], qualityRole);
  const allocations: RalphStaffingAllocation[] = [];

  mergeAllocation(allocations, primaryRole, 1, "primary implementation lane");
  if (workerCount >= 2) mergeAllocation(allocations, qualityRole, 1, "evidence + regression checks");
  if (workerCount >= 3) mergeAllocation(allocations, signoffRole, 1, "final architecture / completion sign-off");
  if (workerCount >= 4) {
    const specialistRole = pickSpecialistRole(task, availableAgentTypes, primaryRole, primaryRole);
    mergeAllocation(allocations, specialistRole, workerCount - 3, "parallel specialist follow-up capacity");
  }

  return {
    mode: "ralph",
    availableAgentTypes: [...availableAgentTypes],
    recommendedHeadcount: workerCount,
    allocations,
    rosterSummary: availableAgentTypes.join(", "),
    staffingSummary: summarizeAllocations(allocations),
    launchHints: buildLaunchHints(task),
    verificationPlan: buildVerificationPlan(allocations),
  };
}
