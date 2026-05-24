import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

const LOCAL_FAST_PATH_MAX_FILES = 2_000;
const LOCAL_FAST_PATH_MAX_MATCHES = 40;
const LOCAL_FAST_PATH_FILE_MAX_BYTES = 16_384;
const LOCAL_FAST_PATH_FILE_MAX_LINES = 240;
const SHELL_TIMEOUT_MS = 30_000;
const SHELL_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist", "target", ".omagy"]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set(["log", "diff", "status", "show", "branch", "rev-parse"]);
const SHELL_ROUTE_DISALLOWED_PATTERN = /[|&;><`$()]/;
const EXPLICIT_SHELL_PREFIX_PATTERN = /^run\s+/i;

export interface ExploreEnvelope {
  ok: boolean;
  command: "omagy explore";
  backend?: "local-fast-path" | "read-only-shell";
  reason?: string;
  cwd?: string;
  prompt?: string;
  truncated?: boolean;
  results?: string[];
  stdout?: string;
  stderr?: string;
  exit_code?: number | null;
  code?: string;
  error?: string;
}

export interface ExploreArgs {
  prompt?: unknown;
  promptFile?: unknown;
  workingDirectory?: unknown;
}

interface RelativeLookupPath {
  path: string;
  mode: "content" | "metadata";
}

interface LocalFastPathResult {
  kind: "file" | "path" | "text";
  lines: string[];
  truncated?: boolean;
}

interface ShellRoute {
  argv: string[];
  reason: "git-read-only" | "shell-read-only";
}

function okEnvelope(extra: Omit<ExploreEnvelope, "ok" | "command">): ExploreEnvelope {
  return { ok: true, command: "omagy explore", ...extra };
}

function errorEnvelope(code: string, error: string): ExploreEnvelope {
  return { ok: false, command: "omagy explore", code, error };
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error("value must be a string");
  const trimmed = value.trim();
  return trimmed || undefined;
}

function resolveCwd(value: unknown): string {
  const raw = optionalString(value);
  return resolve(raw ?? process.cwd());
}

function normalizeRelativeLookupPath(prompt: string): RelativeLookupPath | undefined {
  const trimmed = prompt.trim();
  const match = trimmed.match(/^(?:open|show|cat|read|find|locate)\s+([A-Za-z0-9._/@+-][A-Za-z0-9._/@+\-/]*)$/i);
  const candidate = match?.[1] ?? (/^[A-Za-z0-9._/@+-][A-Za-z0-9._/@+\-/]*$/.test(trimmed) ? trimmed : undefined);
  if (!candidate || candidate.startsWith("/") || candidate.includes("..")) return undefined;
  const command = match?.[0].split(/\s+/, 1)[0]?.toLowerCase();
  return { path: candidate, mode: command && ["cat", "read", "show"].includes(command) ? "content" : "metadata" };
}

function normalizeTextLookup(prompt: string): string | undefined {
  const match = prompt.trim().match(/^(?:search(?:\s+for)?|grep|find\s+text)\s+(.+)$/i);
  const term = match?.[1]?.trim().replace(/^["']|["']$/g, "");
  if (!term || term.length < 2) return undefined;
  if (SHELL_ROUTE_DISALLOWED_PATTERN.test(term) || term.includes("\n")) return undefined;
  return term;
}

async function collectRepositoryFiles(cwd: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [cwd];
  while (pending.length > 0 && files.length < LOCAL_FAST_PATH_MAX_FILES) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) pending.push(fullPath);
        continue;
      }
      if (entry.isFile()) files.push(fullPath);
      if (files.length >= LOCAL_FAST_PATH_MAX_FILES) break;
    }
  }
  return files;
}

async function readBoundedTextFile(path: string, size: number): Promise<{ lines: string[]; truncated: boolean }> {
  const bytesToRead = Math.min(size, LOCAL_FAST_PATH_FILE_MAX_BYTES + 1);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await open(path, "r");
  try {
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
    const truncatedByBytes = bytesRead > LOCAL_FAST_PATH_FILE_MAX_BYTES || size > LOCAL_FAST_PATH_FILE_MAX_BYTES;
    const content = buffer.subarray(0, Math.min(bytesRead, LOCAL_FAST_PATH_FILE_MAX_BYTES)).toString("utf8").replace(/\r\n/g, "\n");
    const allLines = content.split("\n");
    const truncatedByLines = allLines.length > LOCAL_FAST_PATH_FILE_MAX_LINES;
    return { lines: allLines.slice(0, LOCAL_FAST_PATH_FILE_MAX_LINES), truncated: truncatedByBytes || truncatedByLines };
  } finally {
    await handle.close();
  }
}

async function resolveLocalFastPath(prompt: string, cwd: string): Promise<LocalFastPathResult | undefined> {
  const relativeLookup = normalizeRelativeLookupPath(prompt);
  if (relativeLookup) {
    const root = resolve(cwd);
    const target = resolve(cwd, relativeLookup.path);
    if ((target === root || target.startsWith(`${root}${sep}`)) && existsSync(target)) {
      const linkStat = await lstat(target);
      if (linkStat.isSymbolicLink()) return undefined;
      const targetStat = await stat(target);
      const relativePath = relative(cwd, target) || ".";
      if (targetStat.isDirectory()) {
        const entries = (await readdir(target)).slice(0, LOCAL_FAST_PATH_MAX_MATCHES);
        return { kind: "path", lines: [`${relativePath}/`, ...entries.map((entry) => `${relativePath === "." ? "" : `${relativePath}/`}${entry}`)] };
      }
      if (targetStat.isFile()) {
        if (relativeLookup.mode === "content") {
          const { lines, truncated } = await readBoundedTextFile(target, targetStat.size);
          return {
            kind: "file",
            truncated,
            lines: [
              `${relativePath} (${targetStat.size} bytes; showing up to ${LOCAL_FAST_PATH_FILE_MAX_BYTES} bytes / ${LOCAL_FAST_PATH_FILE_MAX_LINES} lines)`,
              "---",
              ...lines,
              ...(truncated ? [`--- [truncated: file exceeds local fast-path limit]`] : []),
            ],
          };
        }
        return { kind: "path", lines: [`${relativePath} (${targetStat.size} bytes)`] };
      }
    }
  }

  const textLookup = normalizeTextLookup(prompt);
  if (!textLookup) return undefined;
  const needle = textLookup.toLowerCase();
  const matches: string[] = [];
  for (const filePath of await collectRepositoryFiles(cwd)) {
    if (matches.length >= LOCAL_FAST_PATH_MAX_MATCHES) break;
    const relativePath = relative(cwd, filePath);
    if (relativePath.toLowerCase().includes(needle)) {
      matches.push(relativePath);
      continue;
    }
    try {
      const targetStat = await stat(filePath);
      if (!targetStat.isFile() || targetStat.size > LOCAL_FAST_PATH_FILE_MAX_BYTES) continue;
      const { lines } = await readBoundedTextFile(filePath, targetStat.size);
      const line = lines.findIndex((value) => value.toLowerCase().includes(needle));
      if (line >= 0) matches.push(`${relativePath}:${line + 1}`);
    } catch {
      continue;
    }
  }
  return matches.length ? { kind: "text", lines: matches, truncated: matches.length >= LOCAL_FAST_PATH_MAX_MATCHES } : undefined;
}

function tokenizeShellCommand(commandText: string): string[] | undefined {
  const trimmed = commandText.trim();
  if (!trimmed || SHELL_ROUTE_DISALLOWED_PATTERN.test(trimmed) || trimmed.includes("\\") || trimmed.includes("\n")) return undefined;
  const tokens = trimmed.match(/"[^"]*"|'[^']*'|\S+/g);
  if (!tokens) return undefined;
  return tokens.map((token) => (token.startsWith("\"") && token.endsWith("\"")) || (token.startsWith("'") && token.endsWith("'")) ? token.slice(1, -1) : token);
}

function isReadOnlyGitArgs(args: readonly string[]): boolean {
  const subcommand = args[1]?.toLowerCase();
  if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;
  if (subcommand === "diff") return args.some((arg) => /^--(?:stat|name-only|name-status|numstat|shortstat)$/.test(arg));
  if (subcommand === "show") return args.some((arg) => /^--(?:stat|summary|name-only|name-status)$/.test(arg));
  return true;
}

function argsStayRelative(args: readonly string[]): boolean {
  return args.slice(1).every((arg) => !arg.startsWith("/") && !arg.split(/[\\/]+/).includes(".."));
}

export function resolveReadOnlyShellRoute(prompt: string): ShellRoute | undefined {
  const explicit = EXPLICIT_SHELL_PREFIX_PATTERN.test(prompt.trim());
  const normalized = prompt.trim().replace(EXPLICIT_SHELL_PREFIX_PATTERN, "");
  const argv = tokenizeShellCommand(normalized);
  if (!argv?.length) return undefined;
  const command = argv[0]?.toLowerCase();
  if (!command) return undefined;
  if (command === "git" && isReadOnlyGitArgs(argv)) return { argv, reason: "git-read-only" };
  if (explicit && ["find", "ls", "rg", "grep"].includes(command) && argsStayRelative(argv)) return { argv, reason: "shell-read-only" };
  return undefined;
}

function runReadOnlyShell(route: ShellRoute, cwd: string): ExploreEnvelope {
  const result = spawnSync(route.argv[0]!, route.argv.slice(1), {
    cwd,
    encoding: "utf8",
    timeout: SHELL_TIMEOUT_MS,
    maxBuffer: SHELL_OUTPUT_LIMIT_BYTES,
  });
  if (result.error) {
    return errorEnvelope("shell_error", result.error.message);
  }
  return okEnvelope({
    backend: "read-only-shell",
    reason: route.reason,
    cwd,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exit_code: result.status,
    truncated: false,
  });
}

export async function executeExploreOperation(args: ExploreArgs = {}): Promise<ExploreEnvelope> {
  try {
    const cwd = resolveCwd(args.workingDirectory);
    const prompt = optionalString(args.prompt) ?? (args.promptFile ? (await readFile(optionalString(args.promptFile)!, "utf8")).trim() : undefined);
    if (!prompt) return errorEnvelope("missing_prompt", "Missing prompt. Provide --prompt or --prompt-file.");
    const local = await resolveLocalFastPath(prompt, cwd);
    if (local) {
      return okEnvelope({
        backend: "local-fast-path",
        reason: `${local.kind} lookup`,
        cwd,
        prompt,
        results: local.lines,
        truncated: Boolean(local.truncated),
      });
    }
    const shellRoute = resolveReadOnlyShellRoute(prompt);
    if (shellRoute) return runReadOnlyShell(shellRoute, cwd);
    return errorEnvelope("unsupported_prompt", "No safe local explore route matched this prompt. Use a narrower file/path/text lookup or explicit read-only shell prompt.");
  } catch (error) {
    return errorEnvelope("explore_error", (error as Error).message);
  }
}
