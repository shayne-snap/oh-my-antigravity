import {
  appendLog,
  deletePage,
  ingestKnowledge,
  isLegacyWikiFallbackActive,
  lintWiki,
  listPages,
  normalizeWikiPageName,
  queryWiki,
  readCanonicalPage,
  readIndex,
  readPage,
  titleToSlug,
  updateIndexUnsafe,
  withWikiLock,
} from "./index.js";
import type { WikiCategory } from "./types.js";

export interface WikiCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

type WikiOperationName =
  | "wiki_ingest"
  | "wiki_query"
  | "wiki_lint"
  | "wiki_add"
  | "wiki_list"
  | "wiki_read"
  | "wiki_delete"
  | "wiki_refresh";

const USAGE = `Usage: omagy wiki <wiki_ingest|wiki_query|wiki_lint|wiki_add|wiki_list|wiki_read|wiki_delete|wiki_refresh> [--input <json>] [--json]

Examples:
  omagy wiki wiki_ingest --input '{"title":"Auth Architecture","content":"...","tags":["auth"],"category":"architecture"}' --json
  omagy wiki wiki_query --input '{"query":"auth","tags":["auth"]}' --json
  omagy wiki wiki_read --input '{"page":"auth-architecture"}' --json
`;

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): Record<string, unknown> {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function operationForAction(action: string | undefined): WikiOperationName | undefined {
  if (action === "wiki_ingest" || action === "ingest") return "wiki_ingest";
  if (action === "wiki_query" || action === "query") return "wiki_query";
  if (action === "wiki_lint" || action === "lint") return "wiki_lint";
  if (action === "wiki_add" || action === "add") return "wiki_add";
  if (action === "wiki_list" || action === "list") return "wiki_list";
  if (action === "wiki_read" || action === "read") return "wiki_read";
  if (action === "wiki_delete" || action === "delete") return "wiki_delete";
  if (action === "wiki_refresh" || action === "refresh") return "wiki_refresh";
  return undefined;
}

function rootFromInput(input: Record<string, unknown>): string {
  return typeof input.workingDirectory === "string" && input.workingDirectory.trim()
    ? input.workingDirectory
    : process.cwd();
}

export async function executeWikiOperation(name: WikiOperationName, input: Record<string, unknown> = {}): Promise<unknown> {
  const root = rootFromInput(input);
  if (name === "wiki_ingest") {
    return ingestKnowledge(root, {
      title: String(input.title || ""),
      content: String(input.content || ""),
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      category: String(input.category || "reference") as WikiCategory,
      sources: Array.isArray(input.sources) ? input.sources.map(String) : undefined,
      confidence: typeof input.confidence === "string" ? input.confidence as "high" | "medium" | "low" : undefined,
    });
  }
  if (name === "wiki_query") {
    return queryWiki(root, String(input.query || ""), {
      tags: Array.isArray(input.tags) ? input.tags.map(String) : undefined,
      category: typeof input.category === "string" ? input.category as WikiCategory : undefined,
      limit: typeof input.limit === "number" ? input.limit : undefined,
    });
  }
  if (name === "wiki_lint") return lintWiki(root);
  if (name === "wiki_add") {
    const title = String(input.title || "");
    const slug = titleToSlug(title);
    if (readCanonicalPage(root, slug)) throw new Error(`Page "${slug}" already exists. Use wiki_ingest to merge into it.`);
    const result = ingestKnowledge(root, {
      title,
      content: String(input.content || ""),
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      category: typeof input.category === "string" ? input.category as WikiCategory : "reference",
    });
    appendLog(root, {
      timestamp: new Date().toISOString(),
      operation: "add",
      pagesAffected: result.created,
      summary: `Created wiki page ${slug}`,
    });
    return result;
  }
  if (name === "wiki_list") return { pages: listPages(root), index: readIndex(root) };
  if (name === "wiki_read") {
    const page = readPage(root, normalizeWikiPageName(String(input.page || "")));
    if (!page) throw new Error("Wiki page not found");
    return page;
  }
  if (name === "wiki_delete") {
    const filename = normalizeWikiPageName(String(input.page || ""));
    const deleted = deletePage(root, filename);
    if (!deleted) throw new Error(`Wiki page not found or reserved: ${filename}`);
    appendLog(root, {
      timestamp: new Date().toISOString(),
      operation: "delete",
      pagesAffected: [filename],
      summary: `Deleted wiki page ${filename}`,
    });
    return { deleted: true, page: filename };
  }
  if (name === "wiki_refresh") {
    if (isLegacyWikiFallbackActive(root)) {
      return {
        refreshed: false,
        legacyFallback: true,
        pages: listPages(root),
        index: readIndex(root),
        message: "Legacy .omagy/wiki fallback is read-only; copy selected pages into omagy_wiki/ before refreshing canonical metadata.",
      };
    }
    withWikiLock(root, () => {
      updateIndexUnsafe(root);
    });
    appendLog(root, {
      timestamp: new Date().toISOString(),
      operation: "add",
      pagesAffected: listPages(root),
      summary: "Refreshed wiki index and derived metadata surfaces",
    });
    return { refreshed: true, pages: listPages(root), index: readIndex(root) };
  }
  throw new Error(`Unknown wiki operation: ${name}`);
}

export async function wikiCommand(args: string[], deps: WikiCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });
  const action = args[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    stdout.write(USAGE);
    return;
  }
  const operation = operationForAction(action);
  if (!operation) {
    stderr.write(`${USAGE}\n`);
    setExitCode(1);
    return;
  }
  let input: Record<string, unknown>;
  try {
    input = parseInput(findArg(args, "--input"));
    const output = await executeWikiOperation(operation, input);
    stdout.write(`${JSON.stringify(output, null, args.includes("--json") ? 0 : 2)}\n`);
  } catch (error) {
    stderr.write(`omagy wiki: ${(error as Error).message}\n`);
    setExitCode(1);
  }
}
