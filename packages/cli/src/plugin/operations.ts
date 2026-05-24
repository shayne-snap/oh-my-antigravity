import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

type JsonObject = Record<string, unknown>;

export interface PluginPaths {
  agyHome: string;
  cacheDir: string;
  metadataDir: string;
  indexesPath: string;
}

export interface PluginInput {
  agyHome?: string;
  target?: string;
  name?: string;
  query?: string;
  indexName?: string;
  indexUrl?: string;
  confirmToken?: string;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[], options?: { cwd?: string }) => CommandResult;

export interface PluginDeps {
  run?: CommandRunner;
  fetchText?: (url: string) => Promise<string>;
}

export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  manifestFile?: "plugin.json" | "gemini-extension.json";
  skills?: string;
  agents?: string;
  rules?: string;
  hooks?: string;
  mcpServers?: string;
}

export interface PluginComponentSummary {
  skills: number;
  agents: number;
  rules: number;
  hooks: number;
  mcpServers: number;
  docs: number;
}

export interface PluginInstallPlan {
  ok: boolean;
  status: "confirmation_required" | "blocked";
  command: "omagy plugin install";
  source: {
    type: "local" | "git" | "index";
    original: string;
    resolvedPath?: string;
    gitUrl?: string;
    subdir?: string;
    commit?: string;
  };
  plugin: {
    name: string;
    version?: string;
    description?: string;
  };
  target: {
    installedDir: string;
    metadataPath: string;
  };
  components: PluginComponentSummary;
  risks: string[];
  conflicts: string[];
  confirmToken?: string;
  validation: {
    ok: boolean;
    message: string;
  };
}

export interface PluginInstallResult {
  ok: boolean;
  command: "omagy plugin install";
  plan: PluginInstallPlan;
  installed: {
    name: string;
    enabled: boolean;
    metadataPath: string;
  };
  doctor: PluginDoctorResult;
}

export interface PluginRecord {
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  installedDir: string;
  source?: string;
  sourceType?: string;
  components: PluginComponentSummary;
  importedAt?: string;
  metadataPath?: string;
}

export interface PluginListResult {
  ok: boolean;
  command: "omagy plugin list";
  plugins: PluginRecord[];
}

export interface PluginDoctorResult {
  ok: boolean;
  command: "omagy plugin doctor";
  name: string;
  checks: Array<{ name: string; status: "pass" | "warn" | "fail"; message: string }>;
}

export interface PluginRemovePlan {
  ok: boolean;
  status: "confirmation_required" | "blocked";
  command: "omagy plugin remove";
  plugin?: PluginRecord;
  conflicts: string[];
  confirmToken?: string;
}

export interface PluginRemoveResult {
  ok: boolean;
  command: "omagy plugin remove";
  plan: PluginRemovePlan;
  removed: {
    name: string;
    metadataRemoved: boolean;
  };
}

export interface PluginIndexConfig {
  indexes: Array<{ name: string; url: string; addedAt: string }>;
}

export interface PluginIndexItem {
  name: string;
  description?: string;
  source: string;
  version?: string;
  tags?: string[];
  components?: string[];
}

export function resolvePluginPaths(input: PluginInput = {}): PluginPaths {
  const agyHome = input.agyHome ?? join(homedir(), ".gemini", "antigravity-cli");
  return {
    agyHome,
    cacheDir: join(agyHome, "omagy", "plugin-cache"),
    metadataDir: join(agyHome, "omagy", "plugin-installs"),
    indexesPath: join(agyHome, "omagy", "plugin-indexes.json"),
  };
}

export async function listPlugins(input: PluginInput = {}): Promise<PluginListResult> {
  const paths = resolvePluginPaths(input);
  const imports = readImportManifest(paths.agyHome);
  const importByName = new Map(imports.map((item) => [item.name, item]));
  const names = new Set<string>([...imports.map((item) => item.name)]);
  const pluginRoot = join(paths.agyHome, "plugins");
  if (existsSync(pluginRoot)) {
    for (const entry of readdirSync(pluginRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) names.add(entry.name);
    }
  }
  const plugins = [...names].sort().map((name) => {
    const installedDir = join(pluginRoot, name);
    const manifest = readPluginManifestFromRoot(installedDir);
    const metadataPath = join(paths.metadataDir, `${name}.json`);
    const metadata = readJsonFile<JsonObject>(metadataPath);
    const imported = importByName.get(name);
    return {
      name,
      version: manifest?.version,
      description: manifest?.description,
      enabled: Boolean(imported),
      installedDir,
      source: typeof metadata?.source === "string" ? metadata.source : imported?.source,
      sourceType: typeof metadata?.sourceType === "string" ? metadata.sourceType : undefined,
      components: summarizeComponents(installedDir, manifest),
      importedAt: imported?.importedAt,
      metadataPath: existsSync(metadataPath) ? metadataPath : undefined,
    };
  });
  return { ok: true, command: "omagy plugin list", plugins };
}

export async function planPluginInstall(target: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<PluginInstallPlan> {
  if (!target.trim()) throw new Error("plugin install target is required");
  const paths = resolvePluginPaths(input);
  const source = resolveInstallSource(target, paths, deps);
  const manifest = readPluginManifestFromRoot(source.resolvedPath);
  if (!manifest) throw new Error(`plugin.json or gemini-extension.json not found or invalid under ${source.resolvedPath}`);
  const targetDir = join(paths.agyHome, "plugins", manifest.name);
  const metadataPath = join(paths.metadataDir, `${manifest.name}.json`);
  const validation = validateWithAgy(source.resolvedPath, deps.run);
  const components = summarizeComponents(source.resolvedPath, manifest);
  const conflicts: string[] = [];
  if (existsSync(targetDir)) conflicts.push(`plugin target already exists: ${targetDir}`);
  const risks: string[] = [];
  if (components.hooks > 0) risks.push("plugin contains hooks");
  if (components.mcpServers > 0) risks.push("plugin contains MCP server config");
  const plan: PluginInstallPlan = {
    ok: validation.ok,
    status: validation.ok ? "confirmation_required" : "blocked",
    command: "omagy plugin install",
    source,
    plugin: { name: manifest.name, version: manifest.version, description: manifest.description },
    target: { installedDir: targetDir, metadataPath },
    components,
    risks,
    conflicts,
    validation,
  };
  if (validation.ok) plan.confirmToken = createToken({ kind: "install", plan: tokenInstallPlan(plan) });
  return plan;
}

export async function installPlugin(target: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<PluginInstallResult> {
  const plan = await planPluginInstall(target, input, deps);
  if (!plan.confirmToken || input.confirmToken !== plan.confirmToken) {
    const error = new Error("plugin install requires the current confirmToken from the install plan");
    Object.assign(error, { plan, confirmationRequired: true });
    throw error;
  }
  if (plan.conflicts.length > 0) throw new Error(`plugin install blocked: ${plan.conflicts.join("; ")}`);
  if (!plan.source.resolvedPath) throw new Error("plugin install source did not resolve to a local path");
  copyPluginDirectory(plan.source.resolvedPath, plan.target.installedDir);
  const run = deps.run ?? defaultRunner;
  const install = run("agy", ["plugin", "install", plan.target.installedDir]);
  if (install.status !== 0) throw new Error((install.stderr || install.stdout || "agy plugin install failed").trim());
  const enable = run("agy", ["plugin", "enable", plan.plugin.name]);
  if (enable.status !== 0 && !/already enabled/i.test(enable.stderr || enable.stdout)) {
    throw new Error((enable.stderr || enable.stdout || "agy plugin enable failed").trim());
  }
  writeJsonAtomic(plan.target.metadataPath, {
    name: plan.plugin.name,
    version: plan.plugin.version,
    sourceType: plan.source.type,
    source: plan.source.original,
    resolvedPath: plan.source.resolvedPath,
    gitUrl: plan.source.gitUrl,
    subdir: plan.source.subdir,
    commit: plan.source.commit,
    components: plan.components,
    installedAt: new Date().toISOString(),
  });
  const doctor = await doctorPlugin(plan.plugin.name, input, deps);
  if (!doctor.ok) throw new Error(`plugin installed but doctor failed: ${doctor.checks.filter((check) => check.status === "fail").map((check) => `${check.name}: ${check.message}`).join("; ")}`);
  return { ok: true, command: "omagy plugin install", plan, installed: { name: plan.plugin.name, enabled: true, metadataPath: plan.target.metadataPath }, doctor };
}

export async function doctorPlugin(name: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<PluginDoctorResult> {
  if (!name.trim()) throw new Error("plugin name is required");
  const paths = resolvePluginPaths(input);
  const installedDir = join(paths.agyHome, "plugins", name);
  const manifestPath = join(installedDir, "plugin.json");
  const manifest = readPluginManifestFromRoot(installedDir);
  const imports = readImportManifest(paths.agyHome);
  const checks: PluginDoctorResult["checks"] = [];
  checks.push(existsSync(installedDir)
    ? { name: "Installed directory", status: "pass", message: installedDir }
    : { name: "Installed directory", status: "fail", message: `${installedDir} is missing` });
  checks.push(manifest
    ? { name: "Plugin manifest", status: "pass", message: `${manifest.manifestFile ?? "plugin.json"} parses (${manifest.name}${manifest.version ? ` ${manifest.version}` : ""})` }
    : { name: "Plugin manifest", status: "fail", message: `${manifestPath} or gemini-extension.json is missing or invalid` });
  checks.push(imports.some((item) => item.name === name)
    ? { name: "Import manifest", status: "pass", message: `${name} is enabled/imported` }
    : { name: "Import manifest", status: "warn", message: `${name} is not present in import_manifest.json` });
  const agy = existsSync(installedDir) ? validateWithAgy(installedDir, deps.run) : { ok: false, message: "installed directory missing" };
  checks.push(agy.ok
    ? { name: "agy plugin validate", status: "pass", message: agy.message }
    : { name: "agy plugin validate", status: "fail", message: agy.message });
  const metadataPath = join(paths.metadataDir, `${name}.json`);
  checks.push(existsSync(metadataPath)
    ? { name: "Omagy metadata", status: "pass", message: metadataPath }
    : { name: "Omagy metadata", status: "warn", message: "no Omagy install metadata found" });
  return { ok: checks.every((check) => check.status !== "fail"), command: "omagy plugin doctor", name, checks };
}

export async function planPluginRemove(name: string, input: PluginInput = {}): Promise<PluginRemovePlan> {
  if (!name.trim()) throw new Error("plugin name is required");
  const listed = await listPlugins(input);
  const plugin = listed.plugins.find((item) => item.name === name);
  const conflicts = plugin ? [] : [`plugin not found: ${name}`];
  const plan: PluginRemovePlan = {
    ok: Boolean(plugin),
    status: plugin ? "confirmation_required" : "blocked",
    command: "omagy plugin remove",
    plugin,
    conflicts,
  };
  if (plugin) plan.confirmToken = createToken({ kind: "remove", plugin: tokenRemovePlan(plugin) });
  return plan;
}

export async function removePlugin(name: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<PluginRemoveResult> {
  const plan = await planPluginRemove(name, input);
  if (!plan.confirmToken || input.confirmToken !== plan.confirmToken) {
    const error = new Error("plugin remove requires the current confirmToken from the remove plan");
    Object.assign(error, { plan, confirmationRequired: true });
    throw error;
  }
  const run = deps.run ?? defaultRunner;
  const disable = run("agy", ["plugin", "disable", name]);
  if (disable.status !== 0 && !/not enabled|not found|already disabled/i.test(disable.stderr || disable.stdout)) {
    throw new Error((disable.stderr || disable.stdout || "agy plugin disable failed").trim());
  }
  const uninstall = run("agy", ["plugin", "uninstall", name]);
  if (uninstall.status !== 0) throw new Error((uninstall.stderr || uninstall.stdout || "agy plugin uninstall failed").trim());
  if (plan.plugin?.installedDir && existsSync(plan.plugin.installedDir)) rmSync(plan.plugin.installedDir, { recursive: true, force: true });
  let metadataRemoved = false;
  if (plan.plugin?.metadataPath && existsSync(plan.plugin.metadataPath)) {
    rmSync(plan.plugin.metadataPath, { force: true });
    metadataRemoved = true;
  }
  return { ok: true, command: "omagy plugin remove", plan, removed: { name, metadataRemoved } };
}

export async function validatePluginPath(path: string, deps: PluginDeps = {}): Promise<{ ok: boolean; command: "omagy plugin validate"; path: string; validation: { ok: boolean; message: string }; manifest?: PluginManifest; components?: PluginComponentSummary }> {
  const root = resolvePluginRoot(path);
  const manifest = readPluginManifestFromRoot(root);
  const validation = validateWithAgy(root, deps.run);
  return { ok: Boolean(manifest) && validation.ok, command: "omagy plugin validate", path: root, validation, manifest, components: manifest ? summarizeComponents(root, manifest) : undefined };
}

export async function addPluginIndex(name: string, url: string, input: PluginInput = {}): Promise<{ ok: boolean; command: "omagy plugin index add"; indexes: PluginIndexConfig["indexes"] }> {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error("index name is required and must be simple");
  if (!url.trim()) throw new Error("index url is required");
  const paths = resolvePluginPaths(input);
  const config = readIndexConfig(paths.indexesPath);
  const next = config.indexes.filter((item) => item.name !== name);
  next.push({ name, url, addedAt: new Date().toISOString() });
  writeJsonAtomic(paths.indexesPath, { indexes: next.sort((a, b) => a.name.localeCompare(b.name)) });
  return { ok: true, command: "omagy plugin index add", indexes: next.sort((a, b) => a.name.localeCompare(b.name)) };
}

export async function listPluginIndexes(input: PluginInput = {}): Promise<{ ok: boolean; command: "omagy plugin index list"; indexes: PluginIndexConfig["indexes"] }> {
  const paths = resolvePluginPaths(input);
  return { ok: true, command: "omagy plugin index list", indexes: readIndexConfig(paths.indexesPath).indexes };
}

export async function searchPluginIndex(query: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<{ ok: boolean; command: "omagy plugin index search"; query: string; results: Array<PluginIndexItem & { index: string }> }> {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error("index search query is required");
  const paths = resolvePluginPaths(input);
  const indexes = readIndexConfig(paths.indexesPath).indexes;
  const results: Array<PluginIndexItem & { index: string }> = [];
  for (const index of indexes) {
    const items = await loadIndexItems(index.url, deps);
    for (const item of items) {
      const haystack = [item.name, item.description ?? "", ...(item.tags ?? [])].join(" ").toLowerCase();
      if (haystack.includes(q)) results.push({ ...item, index: index.name });
    }
  }
  return { ok: true, command: "omagy plugin index search", query, results };
}

export async function resolveIndexInstallTarget(ref: string, input: PluginInput = {}, deps: PluginDeps = {}): Promise<string> {
  const [indexName, pluginName] = ref.split("/");
  if (!indexName || !pluginName) throw new Error("index install target must be <index>/<plugin>");
  const paths = resolvePluginPaths(input);
  const index = readIndexConfig(paths.indexesPath).indexes.find((item) => item.name === indexName);
  if (!index) throw new Error(`plugin index not found: ${indexName}`);
  const item = (await loadIndexItems(index.url, deps)).find((entry) => entry.name === pluginName);
  if (!item) throw new Error(`plugin not found in index: ${ref}`);
  return item.source;
}

function resolveInstallSource(target: string, paths: PluginPaths, deps: PluginDeps): PluginInstallPlan["source"] & { resolvedPath: string } {
  if (isGitTarget(target)) {
    const parsed = parseGitTarget(target);
    const cache = join(paths.cacheDir, sha256(target).slice(0, 16));
    mkdirSync(dirname(cache), { recursive: true });
    if (!existsSync(cache)) {
      const clone = (deps.run ?? defaultRunner)("git", ["clone", "--depth", "1", parsed.url, cache]);
      if (clone.status !== 0) throw new Error((clone.stderr || clone.stdout || "git clone failed").trim());
    } else {
      (deps.run ?? defaultRunner)("git", ["fetch", "--all", "--prune"], { cwd: cache });
    }
    const commit = (deps.run ?? defaultRunner)("git", ["rev-parse", "HEAD"], { cwd: cache });
    const resolvedPath = resolvePluginRoot(join(cache, parsed.subdir ?? ""));
    return { type: "git", original: target, gitUrl: parsed.url, subdir: parsed.subdir, commit: commit.status === 0 ? commit.stdout.trim() : undefined, resolvedPath };
  }
  return { type: "local", original: target, resolvedPath: resolvePluginRoot(target) };
}

function parseGitTarget(target: string): { url: string; subdir?: string } {
  const hash = target.indexOf("#");
  if (hash < 0) return { url: target };
  const url = target.slice(0, hash);
  const subdir = target.slice(hash + 1).replace(/^subdir=/, "");
  return { url, subdir: subdir || undefined };
}

function isGitTarget(target: string): boolean {
  return /^https?:\/\/.*\.git(?:#.*)?$/.test(target)
    || /^https?:\/\/github\.com\/[^/]+\/[^/#]+\/?(?:#.*)?$/.test(target)
    || /^git@/.test(target);
}

function resolvePluginRoot(path: string): string {
  const absolute = resolve(path);
  if (hasPluginManifest(absolute)) return absolute;
  if (hasPluginManifest(join(absolute, "plugin"))) return join(absolute, "plugin");
  throw new Error(`plugin.json or gemini-extension.json not found under ${absolute}`);
}

function hasPluginManifest(root: string): boolean {
  return existsSync(join(root, "plugin.json")) || existsSync(join(root, "gemini-extension.json"));
}

function readPluginManifestFromRoot(root: string): PluginManifest | undefined {
  return readPluginManifest(join(root, "plugin.json"), "plugin.json")
    ?? readPluginManifest(join(root, "gemini-extension.json"), "gemini-extension.json");
}

function readPluginManifest(path: string, manifestFile: PluginManifest["manifestFile"] = "plugin.json"): PluginManifest | undefined {
  const raw = readJsonFile<JsonObject>(path);
  if (!raw || typeof raw.name !== "string" || !raw.name.trim()) return undefined;
  return {
    name: raw.name.trim(),
    version: typeof raw.version === "string" ? raw.version : undefined,
    description: typeof raw.description === "string" ? raw.description : undefined,
    manifestFile,
    skills: typeof raw.skills === "string" ? raw.skills : undefined,
    agents: typeof raw.agents === "string" ? raw.agents : undefined,
    rules: typeof raw.rules === "string" ? raw.rules : undefined,
    hooks: typeof raw.hooks === "string" ? raw.hooks : undefined,
    mcpServers: typeof raw.mcpServers === "string" ? raw.mcpServers : undefined,
  };
}

function summarizeComponents(root: string, manifest?: PluginManifest): PluginComponentSummary {
  return {
    skills: countDirs(root, manifest?.skills ?? "skills"),
    agents: countFilesOrDirs(root, manifest?.agents ?? "agents"),
    rules: countFilesOrDirs(root, manifest?.rules ?? "rules"),
    hooks: countHookEntries(root, manifest?.hooks ?? "hooks/hooks.json"),
    mcpServers: countMcpServers(root, manifest?.mcpServers ?? "mcp_config.json"),
    docs: countFilesOrDirs(root, "docs"),
  };
}

function countDirs(root: string, relativePath: string): number {
  const dir = join(root, relativePath);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
}

function countFilesOrDirs(root: string, relativePath: string): number {
  const dir = join(root, relativePath);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).length;
}

function countHookEntries(root: string, relativePath: string): number {
  const hooks = readJsonFile<{ hooks?: unknown[] | Record<string, unknown> }>(join(root, relativePath));
  if (Array.isArray(hooks?.hooks)) return hooks.hooks.length;
  if (hooks?.hooks && typeof hooks.hooks === "object") return Object.keys(hooks.hooks).length;
  return 0;
}

function countMcpServers(root: string, relativePath: string): number {
  const config = readJsonFile<{ mcpServers?: Record<string, unknown> }>(join(root, relativePath));
  return config?.mcpServers && typeof config.mcpServers === "object" ? Object.keys(config.mcpServers).length : 0;
}

function validateWithAgy(path: string, runner?: CommandRunner): { ok: boolean; message: string } {
  const result = (runner ?? defaultRunner)("agy", ["plugin", "validate", path]);
  const message = (result.stdout || result.stderr || "").trim();
  return { ok: result.status === 0, message: message || (result.status === 0 ? "validated" : "validation failed") };
}

function copyPluginDirectory(source: string, target: string): void {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true, dereference: false, errorOnExist: false, force: true });
}

function readImportManifest(agyHome: string): Array<{ name: string; source?: string; importedAt?: string; components?: string[] }> {
  const fromFile = readJsonFile<{ imports?: Array<{ name?: string; source?: string; importedAt?: string; components?: string[] }> }>(join(agyHome, "import_manifest.json"))?.imports ?? [];
  const fromAgy = readAgyPluginList();
  const byName = new Map<string, { name: string; source?: string; importedAt?: string; components?: string[] }>();
  for (const item of [...fromFile, ...fromAgy]) {
    if (typeof item.name === "string") byName.set(item.name, { name: item.name, source: item.source, importedAt: item.importedAt, components: item.components });
  }
  return [...byName.values()];
}

function readAgyPluginList(): Array<{ name?: string; source?: string; importedAt?: string; components?: string[] }> {
  const result = defaultRunner("agy", ["plugin", "list"]);
  if (result.status !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout) as { imports?: Array<{ name?: string; source?: string; importedAt?: string; components?: string[] }> };
    return Array.isArray(parsed.imports) ? parsed.imports : [];
  } catch {
    return [];
  }
}

function readIndexConfig(path: string): PluginIndexConfig {
  const parsed = readJsonFile<PluginIndexConfig>(path);
  return { indexes: Array.isArray(parsed?.indexes) ? parsed.indexes.filter((item) => typeof item.name === "string" && typeof item.url === "string") : [] };
}

async function loadIndexItems(url: string, deps: PluginDeps): Promise<PluginIndexItem[]> {
  const text = url.startsWith("file://")
    ? readFileSync(url.replace(/^file:\/\//, ""), "utf8")
    : url.startsWith("/") || url.startsWith(".")
      ? readFileSync(resolve(url), "utf8")
      : deps.fetchText
        ? await deps.fetchText(url)
        : (() => { throw new Error("remote plugin indexes require a fetchText implementation"); })();
  const parsed = JSON.parse(text) as { plugins?: PluginIndexItem[] };
  return Array.isArray(parsed.plugins) ? parsed.plugins.filter((item) => typeof item.name === "string" && typeof item.source === "string") : [];
}

function tokenInstallPlan(plan: PluginInstallPlan): unknown {
  return {
    source: plan.source,
    plugin: plan.plugin,
    target: plan.target,
    components: plan.components,
    risks: plan.risks,
    conflicts: plan.conflicts,
  };
}

function tokenRemovePlan(plugin: PluginRecord): unknown {
  return { name: plugin.name, installedDir: plugin.installedDir, version: plugin.version, metadataPath: plugin.metadataPath };
}

function createToken(value: unknown): string {
  return sha256(stableStringify(value));
}

function defaultRunner(command: string, args: string[], options?: { cwd?: string }): CommandResult {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: options?.cwd });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function readJsonFile<T = JsonObject>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

function sha256(content: unknown): string {
  return createHash("sha256").update(typeof content === "string" ? content : stableStringify(content)).digest("hex");
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as JsonObject).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sortDeep(item)]));
}
