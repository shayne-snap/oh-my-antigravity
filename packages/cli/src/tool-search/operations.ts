import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type ToolSearchScope = "all" | "agy-cache" | "omagy-mcp";

export interface ToolSearchArgs {
  query?: unknown;
  scope?: unknown;
  limit?: unknown;
  agyHome?: unknown;
}

export interface ToolSearchResult {
  server: string;
  name: string;
  description: string;
  parameters?: unknown;
  annotations?: unknown;
  source: "agy-cache" | "omagy-mcp";
  path?: string;
  score: number;
}

export interface ToolSearchEnvelope {
  ok: boolean;
  command: "omagy tool-search";
  query: string;
  scope: ToolSearchScope;
  count: number;
  truncated: boolean;
  tools: ToolSearchResult[];
  warnings: string[];
}

interface RawTool {
  name?: unknown;
  description?: unknown;
  parameters?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function stringArg(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function parseScope(value: unknown): ToolSearchScope {
  if (value == null || value === "") return "all";
  if (value === "all" || value === "agy-cache" || value === "omagy-mcp") return value;
  throw new Error("scope must be one of: all, agy-cache, omagy-mcp");
}

function parseLimit(value: unknown): number {
  if (value == null || value === "") return DEFAULT_LIMIT;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("limit must be a positive integer");
  return Math.min(parsed, MAX_LIMIT);
}

function agyMcpRoot(agyHome: unknown): string {
  const home = stringArg(agyHome);
  return join(home || join(homedir(), ".gemini", "antigravity-cli"), "mcp");
}

async function listJsonFiles(dir: string, warnings: string[]): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      warnings.push(`agy MCP cache not found: ${dir}`);
      return [];
    }
    warnings.push(`cannot read agy MCP cache ${dir}: ${(error as Error).message}`);
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listJsonFiles(path, warnings));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".json")) files.push(path);
  }
  return files;
}

function normalizeTool(raw: RawTool, source: "agy-cache" | "omagy-mcp", server: string, path?: string): ToolSearchResult | null {
  if (typeof raw.name !== "string" || raw.name.trim() === "") return null;
  return {
    server,
    name: raw.name.trim(),
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    parameters: raw.parameters ?? raw.inputSchema,
    annotations: raw.annotations,
    source,
    ...(path ? { path } : {}),
    score: 0,
  };
}

async function readAgyCacheTools(root: string, warnings: string[]): Promise<ToolSearchResult[]> {
  const files = await listJsonFiles(root, warnings);
  const tools: ToolSearchResult[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as RawTool;
      const server = basename(dirname(file));
      const tool = normalizeTool(parsed, "agy-cache", server, file);
      if (tool) tools.push(tool);
    } catch (error) {
      warnings.push(`skipped invalid tool descriptor ${file}: ${(error as Error).message}`);
    }
  }
  return tools;
}

async function readOmagyMcpTools(warnings: string[]): Promise<ToolSearchResult[]> {
  try {
    process.env.OMAGY_MCP_STATE_DISABLE_AUTO_START = "1";
    process.env.OMAGY_MCP_MEMORY_DISABLE_AUTO_START = "1";
    process.env.OMAGY_MCP_WIKI_DISABLE_AUTO_START = "1";
    const [{ buildStateServerTools }, { buildMemoryServerTools }, { buildWikiServerTools }] = await Promise.all([
      import("../../../mcp-state/src/server.js"),
      import("../../../mcp-memory/src/server.js"),
      import("../../../mcp-wiki/src/server.js"),
    ]);
    return [
      ...buildStateServerTools().map((tool: RawTool) => normalizeTool(tool, "omagy-mcp", "omagy_state")),
      ...buildMemoryServerTools().map((tool: RawTool) => normalizeTool(tool, "omagy-mcp", "omagy_memory")),
      ...buildWikiServerTools().map((tool: RawTool) => normalizeTool(tool, "omagy-mcp", "omagy_wiki")),
    ].filter((tool): tool is ToolSearchResult => Boolean(tool));
  } catch (error) {
    warnings.push(`cannot load Omagy MCP tools: ${(error as Error).message}`);
    return [];
  }
}

function parameterText(parameters: unknown): string {
  if (!parameters || typeof parameters !== "object") return "";
  try {
    return JSON.stringify(parameters);
  } catch {
    return "";
  }
}

function scoreTool(tool: ToolSearchResult, query: string): ToolSearchResult | null {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return { ...tool, score: 0 };
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const haystacks = {
    server: tool.server.toLowerCase(),
    name: tool.name.toLowerCase(),
    description: tool.description.toLowerCase(),
    parameters: parameterText(tool.parameters).toLowerCase(),
  };
  let score = 0;
  for (const token of tokens) {
    if (haystacks.name === token) score += 100;
    else if (haystacks.name.includes(token)) score += 50;
    else if (haystacks.server.includes(token)) score += 25;
    else if (haystacks.description.includes(token)) score += 10;
    else if (haystacks.parameters.includes(token)) score += 5;
    else return null;
  }
  return { ...tool, score };
}

export async function executeToolSearchOperation(args: ToolSearchArgs = {}): Promise<ToolSearchEnvelope> {
  const query = stringArg(args.query);
  const scope = parseScope(args.scope);
  const limit = parseLimit(args.limit);
  const warnings: string[] = [];

  const groups = await Promise.all([
    scope === "all" || scope === "agy-cache" ? readAgyCacheTools(agyMcpRoot(args.agyHome), warnings) : [],
    scope === "all" || scope === "omagy-mcp" ? readOmagyMcpTools(warnings) : [],
  ]);
  const seen = new Set<string>();
  const scored = groups
    .flat()
    .filter((tool) => {
      const key = `${tool.source}:${tool.server}:${tool.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((tool) => scoreTool(tool, query))
    .filter((tool): tool is ToolSearchResult => Boolean(tool))
    .sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.name.localeCompare(b.name));

  const tools = scored.slice(0, limit);
  return {
    ok: true,
    command: "omagy tool-search",
    query,
    scope,
    count: scored.length,
    truncated: scored.length > tools.length,
    tools,
    warnings,
  };
}
