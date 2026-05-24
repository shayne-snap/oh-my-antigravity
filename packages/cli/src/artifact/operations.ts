import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkingDirectoryForState } from "../state/paths.js";

export type ArtifactOperationName = "artifact_list" | "artifact_read" | "artifact_write";

export type ArtifactKind = "context" | "spec" | "interview" | "plan" | "draft" | "report";

export interface ArtifactEnvelope {
  ok: boolean;
  path?: string;
  kind?: ArtifactKind;
  bytes?: number;
  updated_at?: string;
  truncated?: boolean;
  content?: string;
  artifacts?: ArtifactEntry[];
  code?: string;
  error?: string;
}

export interface ArtifactEntry {
  path: string;
  kind: ArtifactKind;
  bytes: number;
  updated_at: string;
}

interface ArtifactArgs {
  path?: unknown;
  content?: unknown;
  json?: unknown;
  workingDirectory?: unknown;
  max_bytes?: unknown;
}

const SAFE_ROOTS: Array<{ kind: ArtifactKind; prefix: string }> = [
  { kind: "context", prefix: ".omagy/context/" },
  { kind: "spec", prefix: ".omagy/specs/" },
  { kind: "interview", prefix: ".omagy/interviews/" },
  { kind: "plan", prefix: ".omagy/plans/" },
  { kind: "draft", prefix: ".omagy/drafts/" },
  { kind: "report", prefix: ".omagy/reports/" },
];

const ALLOWED_SUFFIXES = [".md", ".json"] as const;

function errorEnvelope(code: string, error: string): ArtifactEnvelope {
  return { ok: false, code, error };
}

function stringArg(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function contentArg(value: unknown): string {
  if (typeof value !== "string") throw new Error("content must be a string");
  if (value.length === 0) throw new Error("content must not be empty");
  return value;
}

function parseMaxBytes(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error("max_bytes must be a positive integer");
  }
  return value;
}

function slashPath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function safeRootForPath(path: string): { kind: ArtifactKind; prefix: string } | undefined {
  return SAFE_ROOTS.find((root) => path.startsWith(root.prefix));
}

function validateArtifactPath(input: unknown): { relativePath: string; root: { kind: ArtifactKind; prefix: string } } {
  const raw = stringArg(input, "path");
  if (raw.includes("\0")) throw new Error("path must not contain NUL bytes");
  if (isAbsolute(raw)) throw new Error("path must be repo-relative");
  const normalized = slashPath(raw);
  if (normalized.split("/").some((segment) => segment === ".." || segment === "")) {
    throw new Error("path must not contain empty or parent segments");
  }
  if (!ALLOWED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    throw new Error(`path must end with ${ALLOWED_SUFFIXES.join(" or ")}`);
  }
  const root = safeRootForPath(normalized);
  if (!root) {
    throw new Error(`path must live under ${SAFE_ROOTS.map((item) => item.prefix).join(", ")}`);
  }
  return { relativePath: normalized, root };
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function ensureWithinRepo(cwd: string, absolutePath: string): Promise<void> {
  const realCwd = realpathSync(cwd);
  const existingTarget = existsSync(absolutePath) ? absolutePath : dirname(absolutePath);
  const realTarget = existsSync(existingTarget) ? realpathSync(existingTarget) : resolve(existingTarget);
  if (!isInside(realCwd, realTarget)) throw new Error("path escapes the working directory");
}

function byteLength(content: string): number {
  return new TextEncoder().encode(content).length;
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tempPath, content, "utf8");
  await rename(tempPath, path);
}

async function artifactList(args: ArtifactArgs): Promise<ArtifactEnvelope> {
  const cwd = resolveWorkingDirectoryForState(typeof args.workingDirectory === "string" ? args.workingDirectory : undefined);
  const artifacts: ArtifactEntry[] = [];

  async function walk(rootPath: string, kind: ArtifactKind): Promise<void> {
    if (!existsSync(rootPath)) return;
    const entries = await readdir(rootPath, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(rootPath, entry.name);
      if (entry.isDirectory()) {
        await walk(child, kind);
        continue;
      }
      if (!entry.isFile() || !ALLOWED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
      const info = await stat(child);
      const raw = await readFile(child, "utf8");
      artifacts.push({
        path: slashPath(relative(cwd, child).replace(/\\/g, "/")),
        kind,
        bytes: byteLength(raw),
        updated_at: new Date(info.mtimeMs).toISOString(),
      });
    }
  }

  for (const root of SAFE_ROOTS) await walk(join(cwd, root.prefix), root.kind);
  artifacts.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, artifacts };
}

async function artifactRead(args: ArtifactArgs): Promise<ArtifactEnvelope> {
  const cwd = resolveWorkingDirectoryForState(typeof args.workingDirectory === "string" ? args.workingDirectory : undefined);
  const { relativePath, root } = validateArtifactPath(args.path);
  const path = join(cwd, relativePath);
  await ensureWithinRepo(cwd, path);
  if (!existsSync(path)) return errorEnvelope("artifact_missing", `${relativePath} does not exist`);
  const info = await stat(path);
  const maxBytes = parseMaxBytes(args.max_bytes);
  const raw = await readFile(path, "utf8");
  const content = maxBytes && byteLength(raw) > maxBytes
    ? raw.slice(0, maxBytes)
    : raw;
  return {
    ok: true,
    path: relativePath,
    kind: root.kind,
    bytes: byteLength(raw),
    updated_at: new Date(info.mtimeMs).toISOString(),
    content,
    truncated: maxBytes != null && byteLength(raw) > maxBytes,
  };
}

async function artifactWrite(args: ArtifactArgs): Promise<ArtifactEnvelope> {
  const cwd = resolveWorkingDirectoryForState(typeof args.workingDirectory === "string" ? args.workingDirectory : undefined);
  const { relativePath, root } = validateArtifactPath(args.path);
  const path = join(cwd, relativePath);
  await mkdir(join(cwd, root.prefix), { recursive: true });
  await ensureWithinRepo(cwd, path);
  const content = args.json != null
    ? `${JSON.stringify(args.json, null, 2)}\n`
    : contentArg(args.content);
  await atomicWrite(path, content);
  const info = await stat(path);
  return {
    ok: true,
    path: relativePath,
    kind: root.kind,
    bytes: byteLength(content),
    updated_at: new Date(info.mtimeMs).toISOString(),
  };
}

export async function executeArtifactOperation(name: ArtifactOperationName, args: ArtifactArgs = {}): Promise<ArtifactEnvelope> {
  try {
    if (name === "artifact_list") return await artifactList(args);
    if (name === "artifact_read") return await artifactRead(args);
    if (name === "artifact_write") return await artifactWrite(args);
    return errorEnvelope("unknown_operation", `Unknown artifact operation: ${name}`);
  } catch (error) {
    return errorEnvelope("artifact_error", (error as Error).message);
  }
}
