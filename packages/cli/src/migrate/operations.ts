import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createHash, randomUUID } from "node:crypto";

type JsonObject = Record<string, unknown>;

export type MigrationSource = "codex" | "claude" | "gemini" | "antigravity-ide" | "cursor";
export type MigrationKind = "skill" | "mcp";

export interface MigrationPaths {
  codexHome: string;
  claudeHome: string;
  geminiHome: string;
  antigravityIdeHome: string;
  cursorHome: string;
  agyHome: string;
}

export interface MigrationInput {
  codexHome?: string;
  claudeHome?: string;
  geminiHome?: string;
  antigravityIdeHome?: string;
  cursorHome?: string;
  agyHome?: string;
  applyToken?: string;
}

export interface MigratableSkill {
  kind: "skill";
  source: MigrationSource;
  name: string;
  targetName: string;
  sourcePath: string;
  targetPath: string;
  fingerprint: string;
}

export interface MigratableMcp {
  kind: "mcp";
  source: MigrationSource;
  name: string;
  targetName: string;
  sourcePath: string;
  config: JsonObject;
  fingerprint: string;
}

export type MigratableItem = MigratableSkill | MigratableMcp;
export type MigrationSourceRecord = MigratableItem;

export type CanonicalMigrationStatus = "applyable" | "mergeable" | "review_required" | "conflict";

export interface CanonicalMigrationBase {
  kind: MigrationKind;
  status: CanonicalMigrationStatus;
  name: string;
  targetName: string;
  targetPath: string;
  sources: MigrationSourceRecord[];
  fingerprint: string;
  reason?: string;
  ignoredDifferences?: string[];
}

export interface CanonicalMigrationSkill extends CanonicalMigrationBase {
  kind: "skill";
  sourcePath?: string;
}

export interface CanonicalMigrationMcp extends CanonicalMigrationBase {
  kind: "mcp";
  config?: JsonObject;
}

export type CanonicalMigrationItem = CanonicalMigrationSkill | CanonicalMigrationMcp;

export interface NotMigratableItem {
  kind: string;
  source: MigrationSource;
  name: string;
  sourcePath: string;
  reason: string;
}

export interface MigrationConflict {
  kind: MigrationKind;
  name: string;
  targetPath: string;
  reason: string;
  sources: Array<{ source: MigrationSource; path: string }>;
}

export interface MigrationDetectResult {
  ok: boolean;
  status: "ready" | "partial" | "blocked" | "empty";
  command: "omagy migrate detect";
  targets: {
    skillsDir: string;
    mcpConfigPath: string;
    mcpConfigPaths: string[];
    auditPath: string;
  };
  sourceRecords: MigrationSourceRecord[];
  canonicalItems: CanonicalMigrationItem[];
  /** @deprecated Use sourceRecords. Kept only for in-process callers compiled against older types. */
  migratable: MigratableItem[];
  not_migratable: NotMigratableItem[];
  conflicts: MigrationConflict[];
  review_required: CanonicalMigrationItem[];
  summary: {
    sourceRecords: number;
    canonicalItems: number;
    applyable: number;
    mergeable: number;
    review_required: number;
    not_migratable: number;
    conflicts: number;
  };
  applyToken?: string;
}

export interface MigrationApplyResult {
  ok: boolean;
  command: "omagy migrate apply";
  detect: MigrationDetectResult;
  applied: {
    skills: string[];
    mcpServers: string[];
    removedSkills: string[];
    skippedConflicts: MigrationConflict[];
    skippedReviewRequired: CanonicalMigrationItem[];
    auditPath?: string;
  };
}

export interface MigrationDoctorResult {
  ok: boolean;
  command: "omagy migrate doctor";
  targets: MigrationDetectResult["targets"];
  checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }>;
}

interface ExistingSkillMigration {
  kind?: string;
  source?: { agent?: string; path?: string; name?: string };
  sourceFingerprint?: string;
  sources?: Array<{ agent?: string; path?: string; name?: string; fingerprint?: string }>;
  fingerprint?: string;
}

const AGENT_SOURCE_ORDER: MigrationSource[] = ["codex", "claude", "gemini", "antigravity-ide", "cursor"];

export function resolveMigrationPaths(input: MigrationInput = {}): MigrationPaths {
  const home = homedir();
  return {
    codexHome: input.codexHome ?? join(home, ".codex"),
    claudeHome: input.claudeHome ?? join(home, ".claude"),
    geminiHome: input.geminiHome ?? join(home, ".gemini"),
    antigravityIdeHome: input.antigravityIdeHome ?? join(home, ".gemini", "antigravity-ide"),
    cursorHome: input.cursorHome ?? join(home, ".cursor"),
    agyHome: input.agyHome ?? join(home, ".gemini", "antigravity-cli"),
  };
}

export async function detectMigration(input: MigrationInput = {}): Promise<MigrationDetectResult> {
  const paths = resolveMigrationPaths(input);
  const targets = {
    skillsDir: join(paths.agyHome, "skills"),
    mcpConfigPath: join(paths.agyHome, "mcp_config.json"),
    mcpConfigPaths: uniqueStrings([
      join(paths.agyHome, "mcp_config.json"),
      join(paths.geminiHome, "config", "mcp_config.json"),
    ]),
    auditPath: join(paths.agyHome, "omagy", "migrations", "applied.json"),
  };
  const sourceRecords: MigrationSourceRecord[] = [];
  const notMigratable: NotMigratableItem[] = [];

  const skillSources: Array<{ source: MigrationSource; dir: string; cursorManaged?: boolean }> = [
    { source: "codex", dir: join(paths.codexHome, "skills") },
    { source: "claude", dir: join(paths.claudeHome, "skills") },
    { source: "gemini", dir: join(paths.geminiHome, "skills") },
    { source: "antigravity-ide", dir: join(paths.antigravityIdeHome, "global_skills") },
    { source: "cursor", dir: join(paths.cursorHome, "skills") },
    { source: "cursor", dir: join(paths.cursorHome, "skills-cursor"), cursorManaged: true },
  ];

  for (const source of skillSources) {
    const records = await readSkillSource(source.source, source.dir, targets.skillsDir, source.cursorManaged === true);
    sourceRecords.push(...records.migratable);
    notMigratable.push(...records.notMigratable);
  }

  for (const source of AGENT_SOURCE_ORDER) {
    const records = await readMcpSource(source, paths);
    sourceRecords.push(...records.migratable);
    notMigratable.push(...records.notMigratable);
  }

  const canonicalItems = await canonicalizeItems(sourceRecords, targets);
  const conflicts = canonicalItems.filter((item) => item.status === "conflict").map(conflictFromCanonical);
  const reviewRequired = canonicalItems.filter((item) => item.status === "review_required");
  const safeItems = safeCanonicalItems(canonicalItems);
  const hasBlockedItems = conflicts.length > 0 || reviewRequired.length > 0;
  const status = safeItems.length > 0
    ? hasBlockedItems ? "partial" : "ready"
    : hasBlockedItems ? "blocked" : sourceRecords.length > 0 ? "blocked" : "empty";
  const result: MigrationDetectResult = {
    ok: status === "ready" || status === "partial",
    status,
    command: "omagy migrate detect",
    targets,
    sourceRecords,
    canonicalItems,
    migratable: sourceRecords,
    not_migratable: notMigratable,
    conflicts,
    review_required: reviewRequired,
    summary: {
      sourceRecords: sourceRecords.length,
      canonicalItems: canonicalItems.length,
      applyable: canonicalItems.filter((item) => item.status === "applyable").length,
      mergeable: canonicalItems.filter((item) => item.status === "mergeable").length,
      review_required: reviewRequired.length,
      not_migratable: notMigratable.length,
      conflicts: conflicts.length,
    },
  };
  if (safeItems.length > 0) result.applyToken = createApplyToken(result);
  return result;
}

export async function applyMigration(input: MigrationInput = {}): Promise<MigrationApplyResult> {
  const detect = await detectMigration(input);
  const itemsToApply = safeCanonicalItems(detect.canonicalItems);
  if (itemsToApply.length === 0 && (detect.conflicts.length > 0 || detect.review_required.length > 0)) {
    const error = new Error("no safe canonical migration items; review required and conflicts must be resolved first");
    Object.assign(error, { detect });
    throw error;
  }
  if (!detect.applyToken || input.applyToken !== detect.applyToken) {
    const error = new Error("migration apply requires the current applyToken from omagy migrate detect");
    Object.assign(error, { detect, confirmationRequired: true });
    throw error;
  }

  const skillItems = itemsToApply.filter((item): item is CanonicalMigrationSkill => item.kind === "skill");
  const mcpItems = itemsToApply.filter((item): item is CanonicalMigrationMcp => item.kind === "mcp");
  const appliedSkills: string[] = [];
  const appliedMcp: string[] = [];
  const removedSkills = await cleanupManagedNotMigratableSkills(detect, skillItems);

  for (const item of skillItems) {
    if (!item.sourcePath) continue;
    const content = await readFile(item.sourcePath, "utf8");
    const targetDir = dirname(item.targetPath);
    await mkdir(targetDir, { recursive: true });
    await writeFileAtomic(item.targetPath, content);
    await writeJsonAtomic(join(targetDir, ".omagy-migration.json"), {
      kind: "skill",
      sources: item.sources.map((source) => ({ agent: source.source, path: source.sourcePath, name: source.name, fingerprint: source.fingerprint })),
      targetName: item.targetName,
      canonicalStatus: item.status,
      fingerprint: item.fingerprint,
      ignoredDifferences: item.ignoredDifferences ?? [],
      migratedAt: new Date().toISOString(),
    });
    appliedSkills.push(item.targetName);
  }

  if (mcpItems.length > 0) {
    for (const path of detect.targets.mcpConfigPaths) {
      const existing = await readTargetMcpConfig(path);
      const nextServers = { ...existing.mcpServers };
      for (const item of mcpItems) {
        if (!item.config) continue;
        for (const alias of mcpAliasNamesToClean(item, nextServers)) {
          delete nextServers[alias];
        }
        nextServers[item.targetName] = item.config;
      }
      await writeJsonAtomic(path, { ...existing.root, mcpServers: sortObject(nextServers) });
    }
    appliedMcp.push(...mcpItems.map((item) => item.targetName));
  }

  await writeJsonAtomic(detect.targets.auditPath, {
    migratedAt: new Date().toISOString(),
    targets: detect.targets,
    sourceRecords: detect.sourceRecords.map(auditSourceRecord),
    canonicalItems: detect.canonicalItems.map(auditCanonicalItem),
    skills: skillItems.map((item) => ({ sources: item.sources.map(sourceRef), sourcePath: item.sourcePath, targetName: item.targetName, status: item.status, fingerprint: item.fingerprint, ignoredDifferences: item.ignoredDifferences ?? [] })),
    mcpServers: mcpItems.map((item) => ({ sources: item.sources.map(sourceRef), targetName: item.targetName, status: item.status, fingerprint: item.fingerprint, ignoredDifferences: item.ignoredDifferences ?? [] })),
    removedSkills,
    skippedReviewRequired: detect.review_required.map(auditCanonicalItem),
    skippedConflicts: detect.conflicts,
  });

  return { ok: true, command: "omagy migrate apply", detect, applied: { skills: appliedSkills.sort(), mcpServers: appliedMcp.sort(), removedSkills: removedSkills.sort(), skippedConflicts: detect.conflicts, skippedReviewRequired: detect.review_required, auditPath: detect.targets.auditPath } };
}

export async function doctorMigration(input: MigrationInput = {}): Promise<MigrationDoctorResult> {
  const detect = await detectMigration(input);
  const mcpConfigChecks = await Promise.all(detect.targets.mcpConfigPaths.map(async (path) => {
    const target = await readTargetMcpConfigForDetect(path);
    if (target.error) return { name: "MCP target", status: "fail" as const, message: `${path}: ${target.error}` };
    const count = Object.keys(target.mcpServers).length;
    return count > 0
      ? { name: "MCP target", status: "pass" as const, message: `${path}: ${count} server(s)` }
      : { name: "MCP target", status: "warn" as const, message: `${path}: no servers configured` };
  }));
  const checks: MigrationDoctorResult["checks"] = [
    { name: "Skills target", status: "pass", message: detect.targets.skillsDir },
    ...mcpConfigChecks,
    detect.conflicts.length === 0 && detect.review_required.length === 0
      ? { name: "Canonical review", status: "pass", message: "no migration conflicts or review-required items detected" }
      : detect.status === "blocked"
        ? { name: "Canonical review", status: "fail", message: `${detect.conflicts.length} conflict(s) and ${detect.review_required.length} review-required item(s) block all detected items` }
        : { name: "Canonical review", status: "warn", message: `${detect.conflicts.length} conflict(s) and ${detect.review_required.length} review-required item(s) will be skipped by apply` },
    detect.canonicalItems.length > 0
      ? { name: "Canonical items", status: "pass", message: `${detect.canonicalItems.length} canonical item(s), ${safeCanonicalItems(detect.canonicalItems).length} safe to apply` }
      : { name: "Migratable items", status: "warn", message: "no migratable skills or MCP servers found" },
  ];
  return { ok: checks.every((check) => check.status !== "fail"), command: "omagy migrate doctor", targets: detect.targets, checks };
}

async function readSkillSource(source: MigrationSource, root: string, targetSkillsDir: string, cursorManaged: boolean): Promise<{ migratable: MigratableSkill[]; notMigratable: NotMigratableItem[] }> {
  const migratable: MigratableSkill[] = [];
  const notMigratable: NotMigratableItem[] = [];
  if (!existsSync(root)) return { migratable, notMigratable };
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const isSymlink = typeof (entry as unknown as { isSymbolicLink?: () => boolean }).isSymbolicLink === "function" && (entry as unknown as { isSymbolicLink: () => boolean }).isSymbolicLink();
    if (!entry.isDirectory() && !isSymlink) continue;
    const sourcePath = join(root, entry.name, "SKILL.md");
    if (!existsSync(sourcePath)) {
      if (isSymlink) {
        notMigratable.push({ kind: "skill", source, name: entry.name, sourcePath, reason: "skill symlink does not resolve to a SKILL.md file" });
      }
      continue;
    }
    if (cursorManaged) {
      notMigratable.push({ kind: "skill", source, name: entry.name, sourcePath, reason: "Cursor-managed built-in skill; use ~/.cursor/skills for user-owned skills" });
      continue;
    }
    const content = await readFile(sourcePath, "utf8");
    const metadata = readSkillFrontmatter(content);
    const name = metadata.name || entry.name;
    const targetName = normalizeName(name);
    if (!metadata.description) {
      notMigratable.push({ kind: "skill", source, name, sourcePath, reason: "SKILL.md is missing required description frontmatter" });
      continue;
    }
    if (!targetName) {
      notMigratable.push({ kind: "skill", source, name, sourcePath, reason: "skill name cannot be normalized to kebab-case" });
      continue;
    }
    const hostSpecificReason = hostSpecificSkillReason(content);
    if (hostSpecificReason) {
      notMigratable.push({ kind: "skill", source, name, sourcePath, reason: hostSpecificReason });
      continue;
    }
    migratable.push({ kind: "skill", source, name, targetName, sourcePath, targetPath: join(targetSkillsDir, targetName, "SKILL.md"), fingerprint: sha256(content) });
  }
  return { migratable, notMigratable };
}

async function readMcpSource(source: MigrationSource, paths: MigrationPaths): Promise<{ migratable: MigratableMcp[]; notMigratable: NotMigratableItem[] }> {
  if (source === "codex") return readCodexMcp(join(paths.codexHome, "config.toml"));
  if (source === "claude") return readClaudeMcp(join(dirname(paths.claudeHome), ".claude.json"));
  if (source === "gemini") return readJsonMcp(source, join(paths.geminiHome, "settings.json"));
  if (source === "antigravity-ide") return readJsonMcp(source, join(paths.antigravityIdeHome, "mcp_config.json"));
  return readJsonMcp(source, join(paths.cursorHome, "mcp.json"));
}

async function readJsonMcp(source: MigrationSource, path: string): Promise<{ migratable: MigratableMcp[]; notMigratable: NotMigratableItem[] }> {
  const migratable: MigratableMcp[] = [];
  const notMigratable: NotMigratableItem[] = [];
  const parsed = await readJsonFile(path);
  if (!parsed) return { migratable, notMigratable };
  const servers = parsed.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { migratable, notMigratable };
  for (const [name, rawConfig] of Object.entries(servers as JsonObject)) {
    const config = normalizeMcpConfig(rawConfig);
    if (!config) {
      notMigratable.push({ kind: "mcp", source, name, sourcePath: path, reason: "MCP server config must be an object" });
      continue;
    }
    migratable.push({ kind: "mcp", source, name, targetName: name, sourcePath: path, config, fingerprint: sha256(stableStringify(config)) });
  }
  return { migratable, notMigratable };
}

async function readClaudeMcp(path: string): Promise<{ migratable: MigratableMcp[]; notMigratable: NotMigratableItem[] }> {
  const migratable: MigratableMcp[] = [];
  const notMigratable: NotMigratableItem[] = [];
  const parsed = await readJsonFile(path);
  if (!parsed) return { migratable, notMigratable };
  const seen = new Map<string, JsonObject>();
  collectMcpServers(parsed, (name, config) => {
    if (!seen.has(name)) seen.set(name, config);
  });
  for (const [name, rawConfig] of seen) {
    const config = normalizeMcpConfig(rawConfig);
    if (!config) {
      notMigratable.push({ kind: "mcp", source: "claude", name, sourcePath: path, reason: "MCP server config must be an object" });
      continue;
    }
    migratable.push({ kind: "mcp", source: "claude", name, targetName: name, sourcePath: path, config, fingerprint: sha256(stableStringify(config)) });
  }
  return { migratable, notMigratable };
}

async function readCodexMcp(path: string): Promise<{ migratable: MigratableMcp[]; notMigratable: NotMigratableItem[] }> {
  const migratable: MigratableMcp[] = [];
  const notMigratable: NotMigratableItem[] = [];
  if (!existsSync(path)) return { migratable, notMigratable };
  const content = await readFile(path, "utf8");
  const servers = parseCodexMcpServers(content);
  for (const [name, rawConfig] of Object.entries(servers)) {
    const config = normalizeMcpConfig(rawConfig);
    if (!config) {
      notMigratable.push({ kind: "mcp", source: "codex", name, sourcePath: path, reason: "Codex MCP server config cannot be converted" });
      continue;
    }
    migratable.push({ kind: "mcp", source: "codex", name, targetName: name, sourcePath: path, config, fingerprint: sha256(stableStringify(config)) });
  }
  return { migratable, notMigratable };
}

async function canonicalizeItems(items: MigrationSourceRecord[], targets: MigrationDetectResult["targets"]): Promise<CanonicalMigrationItem[]> {
  const skills = items.filter((item): item is MigratableSkill => item.kind === "skill");
  const mcps = items.filter((item): item is MigratableMcp => item.kind === "mcp");
  return [
    ...(await canonicalizeSkills(skills, targets)),
    ...(await canonicalizeMcps(mcps, targets)),
  ].sort((a, b) => `${a.kind}:${a.targetName}`.localeCompare(`${b.kind}:${b.targetName}`));
}

async function canonicalizeSkills(items: MigratableSkill[], targets: MigrationDetectResult["targets"]): Promise<CanonicalMigrationSkill[]> {
  const byName = new Map<string, MigratableSkill[]>();
  for (const item of items) addGroup(byName, item.targetName, item);
  const canonical: CanonicalMigrationSkill[] = [];
  for (const [targetName, rawGroup] of byName) {
    const group = sortSources(rawGroup);
    const targetPath = join(targets.skillsDir, targetName, "SKILL.md");
    const fingerprints = new Set(group.map((item) => item.fingerprint));
    const selected = group[0];
    if (fingerprints.size > 1) {
      canonical.push({
        kind: "skill",
        status: "review_required",
        name: targetName,
        targetName,
        targetPath,
        sources: group,
        fingerprint: sha256(stableStringify({ kind: "skill", targetName, fingerprints: [...fingerprints].sort(), sources: group.map(sourceRef) })),
        reason: "multiple source skills normalize to the same target name with different content",
      });
      continue;
    }
    if (existsSync(targetPath)) {
      const metadataPath = join(dirname(targetPath), ".omagy-migration.json");
      const metadata = await readJsonFile<ExistingSkillMigration>(metadataPath);
      if (!metadata || metadata.kind !== "skill") {
        canonical.push({
          kind: "skill",
          status: "conflict",
          name: targetName,
          targetName,
          targetPath,
          sourcePath: selected?.sourcePath,
          sources: group,
          fingerprint: selected?.fingerprint ?? sha256(targetName),
          reason: "target skill exists and is not managed by Omagy migration",
        });
        continue;
      }
    }
    canonical.push({
      kind: "skill",
      status: group.length > 1 ? "mergeable" : "applyable",
      name: selected?.name ?? targetName,
      targetName,
      targetPath,
      sourcePath: selected?.sourcePath,
      sources: group,
      fingerprint: selected?.fingerprint ?? sha256(targetName),
      ignoredDifferences: group.length > 1 ? ["identical skill content from multiple sources"] : [],
    });
  }
  return canonical;
}

async function canonicalizeMcps(items: MigratableMcp[], targets: MigrationDetectResult["targets"]): Promise<CanonicalMigrationMcp[]> {
  const groups = groupMcpRecords(items);
  const targetMcp = await readTargetMcpConfigsForDetect(targets.mcpConfigPaths);
  if (targetMcp.error) {
    return groups.map((group) => {
      const targetName = canonicalMcpTargetName(group);
      return {
        kind: "mcp",
        status: "conflict",
        name: targetName,
        targetName,
        targetPath: targets.mcpConfigPath,
        sources: sortSources(group),
        fingerprint: sha256(stableStringify({ kind: "mcp", targetName, sources: group.map(sourceRef), error: targetMcp.error })),
        reason: targetMcp.error,
      };
    });
  }

  const canonical: CanonicalMigrationMcp[] = [];
  for (const rawGroup of groups) {
    const group = sortSources(rawGroup);
    const targetName = canonicalMcpTargetName(group);
    const effectiveConfigs = group.map((item) => normalizeMcpEffectiveConfig(item.config));
    const effectiveFingerprints = new Set(effectiveConfigs.map(stableStringify));
    const ignoredDifferences = [...new Set(group.flatMap((item) => ignoredMcpDifferences(item.config).map((entry) => `${item.source}:${item.name} ${entry}`)))].sort();
    if (effectiveFingerprints.size > 1) {
      canonical.push({
        kind: "mcp",
        status: "review_required",
        name: targetName,
        targetName,
        targetPath: targets.mcpConfigPath,
        sources: group,
        fingerprint: sha256(stableStringify({ kind: "mcp", targetName, effectiveFingerprints: [...effectiveFingerprints].sort(), sources: group.map(sourceRef) })),
        reason: "multiple source MCP servers refer to the same logical server with different effective config",
        ignoredDifferences,
      });
      continue;
    }
    const selectedConfig = effectiveConfigs[0] ?? {};
    const existing = targetMcp.mcpServers[targetName];
    if (existing && stableStringify(normalizeMcpEffectiveConfig(existing)) !== stableStringify(selectedConfig)) {
      canonical.push({
        kind: "mcp",
        status: "conflict",
        name: targetName,
        targetName,
        targetPath: targets.mcpConfigPath,
        sources: group,
        fingerprint: sha256(stableStringify({ kind: "mcp", targetName, selectedConfig, existing: normalizeMcpEffectiveConfig(existing) })),
        reason: "target MCP server already exists with different effective config",
        ignoredDifferences,
      });
      continue;
    }
    canonical.push({
      kind: "mcp",
      status: group.length > 1 || ignoredDifferences.length > 0 ? "mergeable" : "applyable",
      name: targetName,
      targetName,
      targetPath: targets.mcpConfigPath,
      sources: group,
      config: selectedConfig,
      fingerprint: sha256(stableStringify({ kind: "mcp", targetName, config: selectedConfig })),
      ignoredDifferences,
    });
  }
  return canonical;
}

function groupMcpRecords(items: MigratableMcp[]): MigratableMcp[][] {
  const parent = items.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index] ?? index] ?? index;
      index = parent[index] ?? index;
    }
    return index;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };
  const byLooseName = new Map<string, number>();
  const byIdentity = new Map<string, number>();
  items.forEach((item, index) => {
    const loose = looseMcpName(item.targetName);
    const existingLoose = byLooseName.get(loose);
    if (existingLoose !== undefined) union(index, existingLoose);
    else byLooseName.set(loose, index);
    const identity = mcpIdentityKey(item.config);
    if (!identity) return;
    const existingIdentity = byIdentity.get(identity);
    if (existingIdentity !== undefined) union(index, existingIdentity);
    else byIdentity.set(identity, index);
  });
  const groups = new Map<number, MigratableMcp[]>();
  items.forEach((item, index) => addGroup(groups, find(index), item));
  return [...groups.values()];
}

function canonicalMcpTargetName(items: MigratableMcp[]): string {
  const sorted = sortSources(items);
  const preferred = sorted.find((item) => item.targetName.includes("-")) ?? sorted[0];
  return normalizeName(preferred?.targetName ?? preferred?.name ?? "mcp-server");
}

function looseMcpName(name: string): string {
  return normalizeName(name).replace(/-/g, "");
}

function mcpIdentityKey(config: JsonObject): string | undefined {
  const effective = normalizeMcpEffectiveConfig(config);
  if (effective.command) return stableStringify({ command: effective.command, args: effective.args ?? [] });
  if (effective.serverUrl) return stableStringify({ serverUrl: effective.serverUrl });
  return undefined;
}

function normalizeMcpEffectiveConfig(config: JsonObject): JsonObject {
  const output = { ...config };
  if (typeof output.url === "string" && output.serverUrl === undefined) {
    output.serverUrl = output.url;
  }
  output.headers = normalizeStringMap(output.headers);
  output.env = normalizeStringMap(output.env);
  delete output.url;
  delete output.enabled;
  delete output.startup_timeout_sec;
  delete output.transport;
  if (output.type === "stdio") delete output.type;
  if (output.headers === undefined || isEmptyObject(output.headers)) delete output.headers;
  if (output.env === undefined || isEmptyObject(output.env)) delete output.env;
  return sortObject(output);
}

function ignoredMcpDifferences(config: JsonObject): string[] {
  const ignored: string[] = [];
  if (config.enabled !== undefined) ignored.push("ignored enabled");
  if (config.startup_timeout_sec !== undefined) ignored.push("ignored startup_timeout_sec");
  if (config.type === "stdio") ignored.push("ignored type=stdio");
  if (isEmptyObject(config.env)) ignored.push("ignored empty env");
  return ignored;
}

function mcpAliasNamesToClean(item: CanonicalMigrationMcp, existingServers: Record<string, JsonObject>): string[] {
  if (!item.config) return [];
  const selected = stableStringify(normalizeMcpEffectiveConfig(item.config));
  const candidates = new Set<string>();
  for (const source of item.sources) {
    if (source.kind !== "mcp") continue;
    candidates.add(source.name);
    candidates.add(source.targetName);
  }
  const aliases: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || candidate === item.targetName) continue;
    const existing = existingServers[candidate];
    if (!existing) continue;
    if (stableStringify(normalizeMcpEffectiveConfig(existing)) === selected) aliases.push(candidate);
  }
  return aliases.sort();
}

async function cleanupManagedNotMigratableSkills(detect: MigrationDetectResult, skillItems: CanonicalMigrationSkill[]): Promise<string[]> {
  const safeTargetNames = new Set(skillItems.map((item) => item.targetName));
  const removed: string[] = [];
  for (const item of detect.not_migratable) {
    if (item.kind !== "skill" || !/^host-specific/i.test(item.reason)) continue;
    const targetName = normalizeName(item.name);
    if (!targetName) continue;
    if (safeTargetNames.has(targetName)) continue;
    const targetDir = join(detect.targets.skillsDir, targetName);
    const targetPath = join(targetDir, "SKILL.md");
    const metadata = await readJsonFile<ExistingSkillMigration>(join(targetDir, ".omagy-migration.json"));
    if (!metadata || metadata.kind !== "skill" || !existsSync(targetPath)) continue;
    const currentFingerprint = sha256(await readFile(targetPath, "utf8"));
    const managedFingerprints = new Set<string>();
    if (metadata.fingerprint) managedFingerprints.add(metadata.fingerprint);
    if (metadata.sourceFingerprint) managedFingerprints.add(metadata.sourceFingerprint);
    for (const source of metadata.sources ?? []) {
      if (source.fingerprint) managedFingerprints.add(source.fingerprint);
    }
    if (!managedFingerprints.has(currentFingerprint)) continue;
    await rm(targetDir, { recursive: true, force: true });
    removed.push(targetName);
  }
  return removed;
}

function hostSpecificSkillReason(content: string): string | undefined {
  const markers: Array<[RegExp, string]> = [
    [/\[OMX\]|\boh-my-codex\b|\bomx[_ -]|\$[a-z][a-z0-9-]*|\.omx\//i, "host-specific OMX/Codex skill contract; migrate manually after adapting to Antigravity CLI"],
    [/\bdelegate\s*\(|\brun_in_background\b|\bToolSearch\s*\(|\bask_codex\b|\bomx_state\b/i, "host-specific Codex tool/runtime contract; migrate manually after adapting to Antigravity CLI"],
    [/\bClaude Code\b|\.claude\//i, "host-specific Claude Code skill contract; migrate manually after adapting to Antigravity CLI"],
    [/\bCursor-managed\b|\.cursor\//i, "host-specific Cursor skill contract; migrate manually after adapting to Antigravity CLI"],
  ];
  for (const [pattern, reason] of markers) {
    if (pattern.test(content)) return reason;
  }
  return undefined;
}

function isEmptyObject(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value as JsonObject).length === 0;
}

function parseCodexMcpServers(content: string): Record<string, JsonObject> {
  const servers: Record<string, JsonObject> = {};
  let currentName = "";
  let nestedKey = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const serverHeader = /^\[mcp_servers\.([^\].]+)\]$/.exec(line);
    const nestedHeader = /^\[mcp_servers\.([^\].]+)\.([^\]]+)\]$/.exec(line);
    if (serverHeader) {
      currentName = stripQuotes(serverHeader[1]);
      nestedKey = "";
      servers[currentName] ??= {};
      continue;
    }
    if (nestedHeader) {
      currentName = stripQuotes(nestedHeader[1]);
      nestedKey = stripQuotes(nestedHeader[2]);
      servers[currentName] ??= {};
      servers[currentName][nestedKey] ??= {};
      continue;
    }
    if (!currentName) continue;
    const parsed = parseTomlAssignment(line);
    if (!parsed) continue;
    if (nestedKey) {
      const nested = servers[currentName][nestedKey];
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        (nested as JsonObject)[parsed.key] = parsed.value;
      }
    } else {
      servers[currentName][parsed.key] = parsed.value;
    }
  }
  return servers;
}

function parseTomlAssignment(line: string): { key: string; value: unknown } | undefined {
  const index = line.indexOf("=");
  if (index < 0) return undefined;
  const key = stripQuotes(line.slice(0, index).trim());
  const rawValue = line.slice(index + 1).trim();
  if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
    const inner = rawValue.slice(1, -1).trim();
    if (!inner) return { key, value: [] };
    return { key, value: splitTomlArray(inner).map(parseTomlScalar) };
  }
  return { key, value: parseTomlScalar(rawValue) };
}

function parseTomlScalar(raw: string): unknown {
  const value = raw.trim();
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  if (value === "true") return true;
  if (value === "false") return false;
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : value;
}

function splitTomlArray(raw: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i] ?? "";
    if (quote) {
      current += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function normalizeMcpConfig(rawConfig: unknown): JsonObject | undefined {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) return undefined;
  const input = rawConfig as JsonObject;
  const output: JsonObject = {};
  for (const key of ["command", "args", "env", "url", "serverUrl", "headers", "type", "transport", "startup_timeout_sec", "enabled", "http_headers"]) {
    if (input[key] === undefined) continue;
    const targetKey = key === "http_headers" ? "headers" : key === "url" ? "serverUrl" : key;
    output[targetKey] = input[key];
  }
  const effective = normalizeMcpEffectiveConfig(output);
  if (!effective.command && !effective.serverUrl) return undefined;
  return sortObject(effective);
}

function normalizeStringMap(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const output: JsonObject = {};
  for (const [key, raw] of Object.entries(value as JsonObject)) {
    if (typeof raw === "string") output[key] = raw;
  }
  return output;
}

function collectMcpServers(value: unknown, visit: (name: string, config: JsonObject) => void): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectMcpServers(item, visit);
    return;
  }
  const object = value as JsonObject;
  const servers = object.mcpServers;
  if (servers && typeof servers === "object" && !Array.isArray(servers)) {
    for (const [name, config] of Object.entries(servers as JsonObject)) {
      if (config && typeof config === "object" && !Array.isArray(config)) visit(name, config as JsonObject);
    }
  }
  for (const child of Object.values(object)) collectMcpServers(child, visit);
}

async function readTargetMcpConfig(path: string): Promise<{ root: JsonObject; mcpServers: Record<string, JsonObject> }> {
  const parsed = await readJsonFile(path);
  if (!parsed) return { root: {}, mcpServers: {} };
  const servers = parsed.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { root: parsed, mcpServers: {} };
  return { root: parsed, mcpServers: servers as Record<string, JsonObject> };
}

async function readTargetMcpConfigForDetect(path: string): Promise<{ mcpServers: Record<string, JsonObject>; error?: string }> {
  if (!existsSync(path)) return { mcpServers: {} };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as JsonObject;
    const servers = parsed.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { mcpServers: {} };
    return { mcpServers: servers as Record<string, JsonObject> };
  } catch (error) {
    return { mcpServers: {}, error: `target mcp_config.json is invalid: ${(error as Error).message}` };
  }
}

async function readTargetMcpConfigsForDetect(paths: string[]): Promise<{ mcpServers: Record<string, JsonObject>; error?: string }> {
  const merged: Record<string, JsonObject> = {};
  for (const path of paths) {
    const target = await readTargetMcpConfigForDetect(path);
    if (target.error) return target;
    for (const [name, config] of Object.entries(target.mcpServers)) {
      if (merged[name] === undefined) merged[name] = config;
    }
  }
  return { mcpServers: merged };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function readSkillFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  const raw = match?.[1] ?? "";
  return {
    name: /^name:\s*(.*)$/m.exec(raw)?.[1]?.trim().replace(/^["']|["']$/g, ""),
    description: /^description:\s*(.*)$/m.exec(raw)?.[1]?.trim().replace(/^["']|["']$/g, ""),
  };
}

function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function readJsonFile<T = JsonObject>(path: string): Promise<T | undefined> {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  await writeFile(temp, content, "utf8");
  await rename(temp, path);
  await rm(temp, { force: true }).catch(() => undefined);
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (!value || typeof value !== "object") return value;
  return sortObject(value as JsonObject);
}

function sortObject(object: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, sortDeep(value)]));
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return trimmed.slice(1, -1);
  return trimmed;
}

function addGroup<K, T>(map: Map<K, T[]>, key: K, value: T): void {
  const existing = map.get(key) ?? [];
  existing.push(value);
  map.set(key, existing);
}

function sourceRef(item: MigratableItem): { source: MigrationSource; path: string } {
  return { source: item.source, path: item.sourcePath };
}

function safeCanonicalItems(items: CanonicalMigrationItem[]): Array<CanonicalMigrationSkill | CanonicalMigrationMcp> {
  return items.filter((item): item is CanonicalMigrationSkill | CanonicalMigrationMcp => item.status === "applyable" || item.status === "mergeable");
}

function conflictFromCanonical(item: CanonicalMigrationItem): MigrationConflict {
  return {
    kind: item.kind,
    name: item.targetName,
    targetPath: item.targetPath,
    reason: item.reason ?? "migration item conflicts with existing Antigravity target",
    sources: item.sources.map(sourceRef),
  };
}

function sortSources<T extends { source: MigrationSource; name: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const sourceDelta = AGENT_SOURCE_ORDER.indexOf(a.source) - AGENT_SOURCE_ORDER.indexOf(b.source);
    if (sourceDelta !== 0) return sourceDelta;
    return a.name.localeCompare(b.name);
  });
}

function auditSourceRecord(item: MigrationSourceRecord): JsonObject {
  return {
    kind: item.kind,
    source: item.source,
    name: item.name,
    targetName: item.targetName,
    sourcePath: item.sourcePath,
    fingerprint: item.fingerprint,
  };
}

function auditCanonicalItem(item: CanonicalMigrationItem): JsonObject {
  return {
    kind: item.kind,
    status: item.status,
    name: item.name,
    targetName: item.targetName,
    targetPath: item.targetPath,
    sources: item.sources.map(sourceRef),
    fingerprint: item.fingerprint,
    reason: item.reason,
    ignoredDifferences: item.ignoredDifferences ?? [],
  };
}

function createApplyToken(detect: MigrationDetectResult): string {
  const applyable = safeCanonicalItems(detect.canonicalItems);
  return sha256(stableStringify({
    targets: detect.targets,
    applyable: applyable.map((item) => ({
      kind: item.kind,
      targetName: item.targetName,
      status: item.status,
      fingerprint: item.fingerprint,
      sources: item.sources.map(sourceRef),
    })),
    conflicts: detect.conflicts.map((conflict) => ({
      kind: conflict.kind,
      name: conflict.name,
      targetPath: conflict.targetPath,
      reason: conflict.reason,
    })),
    reviewRequired: detect.review_required.map((item) => ({
      kind: item.kind,
      targetName: item.targetName,
      reason: item.reason,
      fingerprint: item.fingerprint,
    })),
  }));
}

export function relativeMigrationPath(base: string, path: string): string {
  return relative(base, path) || ".";
}
