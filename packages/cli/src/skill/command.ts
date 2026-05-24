import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type JsonObject = Record<string, unknown>;

export interface SkillCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

type SkillScope = "source" | "plugin" | "installed";

interface SkillMetadata {
  name: string;
  description: string;
  triggers: string[];
  argumentHint: string;
}

interface SkillRecord extends SkillMetadata {
  scope: SkillScope;
  path: string;
  relativePath: string;
  valid: boolean;
  issues: string[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_NAME = "oh-my-agy";
const PLUGIN_ID = "omagy";
const ROOT = findPackageRoot(__dirname);
const SOURCE_SKILLS_DIR = join(ROOT, "skills");
const PLUGIN_SKILLS_DIR = join(ROOT, "plugin", "skills");
const INSTALLED_SKILLS_DIR = join(homedir(), ".gemini", "antigravity-cli", "plugins", PLUGIN_ID, "skills");

const USAGE = `Usage: omagy skill <list|show|search|validate|add|edit|remove|sync> [args] [--input <json>] [--json]

Examples:
  omagy skill list --json
  omagy skill show ai-slop-cleaner --json
  omagy skill search cleanup --json
  omagy skill validate --json
  omagy skill add --input '{"name":"custom-skill","description":"Do custom work","triggers":["custom"]}' --json
  omagy skill edit custom-skill --input '{"description":"Updated description"}' --json
  omagy skill remove custom-skill --yes --json
`;

function findPackageRoot(startDir: string): string {
  let current = resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string };
        if (parsed.name === PACKAGE_NAME) return current;
      } catch {
        // Keep walking.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir, "../../../..");
}

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): JsonObject {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input must be a JSON object");
  }
  return parsed as JsonObject;
}

function skillDirs(): Record<SkillScope, string> {
  return {
    source: SOURCE_SKILLS_DIR,
    plugin: PLUGIN_SKILLS_DIR,
    installed: INSTALLED_SKILLS_DIR,
  };
}

function listSkillNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function parseListValue(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => stripQuotes(line.slice(2).trim()))
    .filter(Boolean);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readFrontmatter(content: string): SkillMetadata {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  const raw = match?.[1] ?? "";
  const metadata: SkillMetadata = { name: "", description: "", triggers: [], argumentHint: "" };
  const description = /^description:\s*(.*)$/m.exec(raw)?.[1];
  const name = /^name:\s*(.*)$/m.exec(raw)?.[1];
  const argumentHint = /^argument-hint:\s*(.*)$/m.exec(raw)?.[1];
  const triggerBlock = /^triggers:\s*\r?\n((?:\s*-\s*.*\r?\n?)*)/m.exec(raw)?.[1];
  const inlineTriggers = /^triggers:\s*\[(.*)\]\s*$/m.exec(raw)?.[1];
  metadata.name = name ? stripQuotes(name) : "";
  metadata.description = description ? stripQuotes(description) : "";
  metadata.argumentHint = argumentHint ? stripQuotes(argumentHint) : "";
  metadata.triggers = triggerBlock
    ? parseListValue(triggerBlock)
    : inlineTriggers
      ? inlineTriggers.split(",").map((item) => stripQuotes(item.trim())).filter(Boolean)
      : [];
  return metadata;
}

function readSkill(scope: SkillScope, name: string): SkillRecord | undefined {
  const root = skillDirs()[scope];
  const path = join(root, name, "SKILL.md");
  if (!existsSync(path)) return undefined;
  const content = readFileSync(path, "utf8");
  const metadata = readFrontmatter(content);
  const issues: string[] = [];
  if (metadata.name !== name) issues.push(`frontmatter name must be ${name}`);
  if (!metadata.description) issues.push("description is required");
  return {
    ...metadata,
    scope,
    path,
    relativePath: relative(ROOT, path),
    valid: issues.length === 0,
    issues,
  };
}

function listSkills(scopes: SkillScope[] = ["source", "plugin", "installed"]): SkillRecord[] {
  const records: SkillRecord[] = [];
  for (const scope of scopes) {
    for (const name of listSkillNames(skillDirs()[scope])) {
      const record = readSkill(scope, name);
      if (record) records.push(record);
    }
  }
  return records;
}

function validateSkillName(name: string): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error("skill name must be lowercase kebab-case");
  }
}

function inputString(input: JsonObject, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value.trim() : "";
}

function inputStringArray(input: JsonObject, key: string): string[] {
  const value = input[key];
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  return value.map(String).map((item) => item.trim()).filter(Boolean);
}

function metadataFromInput(input: JsonObject, fallbackName?: string): SkillMetadata {
  const name = inputString(input, "name") || fallbackName || "";
  validateSkillName(name);
  const description = inputString(input, "description");
  if (!description) throw new Error("description is required");
  return {
    name,
    description,
    triggers: inputStringArray(input, "triggers"),
    argumentHint: inputString(input, "argumentHint") || inputString(input, "argument-hint"),
  };
}

function renderFrontmatter(metadata: SkillMetadata): string {
  const lines = [
    "---",
    `name: ${metadata.name}`,
    `description: ${JSON.stringify(metadata.description)}`,
  ];
  if (metadata.triggers.length > 0) {
    lines.push("triggers:");
    lines.push(...metadata.triggers.map((trigger) => `  - ${JSON.stringify(trigger)}`));
  }
  if (metadata.argumentHint) lines.push(`argument-hint: ${JSON.stringify(metadata.argumentHint)}`);
  lines.push("---");
  return lines.join("\n");
}

function renderSkill(metadata: SkillMetadata, body?: string): string {
  const content = body?.trim()
    ? body.trim()
    : `# /omagy:${metadata.name}

## Purpose

${metadata.description}

## When To Use

- Use when the user explicitly asks for \`/omagy:${metadata.name}\`.
${metadata.triggers.map((trigger) => `- Use for ${trigger}.`).join("\n")}

## Workflow

1. Inspect the current project context.
2. Execute the smallest safe workflow that satisfies the request.
3. Report concrete evidence and remaining risks.
`;
  return `${renderFrontmatter(metadata)}\n\n${content.replace(/^# .*\n/, `# /omagy:${metadata.name}\n`)}\n`;
}

function writeSkill(scope: Exclude<SkillScope, "installed">, metadata: SkillMetadata, body?: string, overwrite = false): SkillRecord {
  const dir = join(skillDirs()[scope], metadata.name);
  const path = join(dir, "SKILL.md");
  if (existsSync(path) && !overwrite) throw new Error(`${scope} skill already exists: ${metadata.name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, renderSkill(metadata, body), "utf8");
  const record = readSkill(scope, metadata.name);
  if (!record) throw new Error(`failed to read written skill: ${metadata.name}`);
  return record;
}

function removeSkill(scope: Exclude<SkillScope, "installed">, name: string): boolean {
  validateSkillName(name);
  const dir = join(skillDirs()[scope], name);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

function replaceFrontmatter(content: string, metadata: SkillMetadata): string {
  const next = renderFrontmatter(metadata);
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
    return content.replace(/^---\r?\n[\s\S]*?\r?\n---/, next);
  }
  return `${next}\n\n${content}`;
}

function editSkill(scope: Exclude<SkillScope, "installed">, name: string, input: JsonObject): SkillRecord {
  validateSkillName(name);
  const path = join(skillDirs()[scope], name, "SKILL.md");
  if (!existsSync(path)) throw new Error(`${scope} skill not found: ${name}`);
  const current = readFileSync(path, "utf8");
  const currentMetadata = readFrontmatter(current);
  const nextName = inputString(input, "name") || currentMetadata.name || name;
  if (nextName !== name) throw new Error("rename is not supported by non-interactive edit; add the new skill and remove the old one");
  const nextMetadata: SkillMetadata = {
    name,
    description: inputString(input, "description") || currentMetadata.description,
    triggers: Array.isArray(input.triggers) ? inputStringArray(input, "triggers") : currentMetadata.triggers,
    argumentHint: inputString(input, "argumentHint") || inputString(input, "argument-hint") || currentMetadata.argumentHint,
  };
  if (!nextMetadata.description) throw new Error("description is required");
  const body = typeof input.body === "string" ? String(input.body) : undefined;
  writeFileSync(path, body == null ? replaceFrontmatter(current, nextMetadata) : renderSkill(nextMetadata, body), "utf8");
  const record = readSkill(scope, name);
  if (!record) throw new Error(`failed to read edited skill: ${name}`);
  return record;
}

function scopeFromInput(input: JsonObject, fallback: Exclude<SkillScope, "installed"> = "source"): Exclude<SkillScope, "installed"> {
  const value = typeof input.scope === "string" ? input.scope : fallback;
  if (value !== "source" && value !== "plugin") throw new Error("scope must be source or plugin");
  return value;
}

function outputText(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => {
      const record = item as Partial<SkillRecord>;
      return `${record.scope ?? "skill"}\t${record.name ?? ""}\t${record.description ?? ""}`;
    }).join("\n") + "\n";
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function executeSkillOperation(action: string, args: string[] = [], input: JsonObject = {}): unknown {
  if (action === "list") {
    return { skills: listSkills(), sourceRoot: SOURCE_SKILLS_DIR, pluginRoot: PLUGIN_SKILLS_DIR, installedRoot: INSTALLED_SKILLS_DIR };
  }
  if (action === "show") {
    const name = args[0] || inputString(input, "name");
    validateSkillName(name);
    const matches = (["source", "plugin", "installed"] as SkillScope[]).map((scope) => readSkill(scope, name)).filter((item): item is SkillRecord => Boolean(item));
    if (matches.length === 0) throw new Error(`skill not found: ${name}`);
    return { skill: name, matches };
  }
  if (action === "search") {
    const query = (args.join(" ") || inputString(input, "query")).trim().toLowerCase();
    if (!query) throw new Error("search query is required");
    const results = listSkills().filter((record) => {
      const content = readFileSync(record.path, "utf8").toLowerCase();
      return record.name.toLowerCase().includes(query)
        || record.description.toLowerCase().includes(query)
        || record.triggers.some((trigger) => trigger.toLowerCase().includes(query))
        || content.includes(query);
    });
    return { query, results };
  }
  if (action === "validate") {
    const source = listSkills(["source"]);
    const plugin = listSkills(["plugin"]);
    const sourceNames = source.map((record) => record.name);
    const pluginNames = plugin.map((record) => record.name);
    const missingInPlugin = sourceNames.filter((name) => !pluginNames.includes(name));
    const extraInPlugin = pluginNames.filter((name) => !sourceNames.includes(name));
    const contentMismatches = sourceNames.filter((name) => {
      const sourcePath = join(SOURCE_SKILLS_DIR, name, "SKILL.md");
      const pluginPath = join(PLUGIN_SKILLS_DIR, name, "SKILL.md");
      return existsSync(pluginPath) && readFileSync(sourcePath, "utf8") !== readFileSync(pluginPath, "utf8");
    });
    const invalid = [...source, ...plugin].filter((record) => !record.valid);
    return {
      ok: missingInPlugin.length === 0 && extraInPlugin.length === 0 && contentMismatches.length === 0 && invalid.length === 0,
      sourceCount: source.length,
      pluginCount: plugin.length,
      missingInPlugin,
      extraInPlugin,
      contentMismatches,
      invalid,
    };
  }
  if (action === "add") {
    const metadata = metadataFromInput(input, args[0]);
    const body = typeof input.body === "string" ? String(input.body) : undefined;
    const source = writeSkill("source", metadata, body);
    const plugin = writeSkill("plugin", metadata, body);
    return { added: true, source, plugin };
  }
  if (action === "edit") {
    const name = args[0] || inputString(input, "name");
    const scope = scopeFromInput(input);
    const edited = editSkill(scope, name, input);
    const mirrored = scope === "source" && existsSync(join(PLUGIN_SKILLS_DIR, name, "SKILL.md"))
      ? editSkill("plugin", name, input)
      : undefined;
    return { edited, mirrored };
  }
  if (action === "remove") {
    const name = args[0] || inputString(input, "name");
    if (!args.includes("--yes") && input.yes !== true) throw new Error("remove requires --yes or input.yes=true");
    const sourceRemoved = removeSkill("source", name);
    const pluginRemoved = removeSkill("plugin", name);
    if (!sourceRemoved && !pluginRemoved) throw new Error(`skill not found: ${name}`);
    return { removed: true, name, sourceRemoved, pluginRemoved };
  }
  if (action === "sync") {
    rmSync(PLUGIN_SKILLS_DIR, { recursive: true, force: true });
    mkdirSync(PLUGIN_SKILLS_DIR, { recursive: true });
    for (const name of listSkillNames(SOURCE_SKILLS_DIR)) {
      const metadata = readSkill("source", name);
      if (!metadata) continue;
      const content = readFileSync(metadata.path, "utf8");
      const dir = join(PLUGIN_SKILLS_DIR, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), content, "utf8");
    }
    return executeSkillOperation("validate");
  }
  throw new Error(`unknown skill action: ${action}`);
}

export async function skillCommand(args: string[], deps: SkillCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    stdout.write(USAGE);
    return;
  }
  try {
    const input = { ...parseInput(findArg(args, "--input")), ...(args.includes("--yes") ? { yes: true } : {}) };
    const positional = args.slice(1).filter((arg) => !arg.startsWith("--") && args[args.indexOf(arg) - 1] !== "--input");
    const result = executeSkillOperation(action, positional, input);
    stdout.write(shouldJson(args) ? `${JSON.stringify(result, null, 2)}\n` : outputText(Array.isArray((result as { skills?: unknown[] }).skills) ? (result as { skills: unknown[] }).skills : result));
  } catch (error) {
    stderr.write(`omagy skill: ${(error as Error).message}\n`);
    setExitCode(1);
  }
}
