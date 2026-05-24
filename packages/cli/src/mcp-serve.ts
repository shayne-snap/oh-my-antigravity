const MCP_SERVE_HELP = `Usage:
  omagy mcp-serve state
  omagy mcp-serve memory
  omagy mcp-serve wiki
  omagy mcp-serve trace

Launch an Omagy stdio MCP server target through the installed omagy CLI.

Supported targets: state, memory, wiki, trace
`;

const ENTRYPOINT_MARKER_ENV = "OMAGY_MCP_ENTRYPOINT_MARKER";

type McpServeLoader = () => Promise<unknown>;

const LOADERS: Record<string, McpServeLoader> = {
  state: async () => await import("../../mcp-state/src/server.js"),
  memory: async () => await import("../../mcp-memory/src/server.js"),
  wiki: async () => await import("../../mcp-wiki/src/server.js"),
  trace: async () => await import("../../mcp-trace/src/server.js"),
};

export function normalizeMcpServeTarget(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "state" || normalized === "state-server" || normalized === "state-server.js") return "state";
  if (normalized === "memory" || normalized === "memory-server" || normalized === "memory-server.js") return "memory";
  if (normalized === "wiki" || normalized === "wiki-server" || normalized === "wiki-server.js") return "wiki";
  if (normalized === "trace" || normalized === "trace-server" || normalized === "trace-server.js") return "trace";
  return null;
}

export async function mcpServeCommand(args: string[], options: { loaders?: Record<string, McpServeLoader>; env?: NodeJS.ProcessEnv; keepProcessAlive?: boolean } = {}): Promise<void> {
  const [targetArg, ...rest] = args;
  if (!targetArg || targetArg === "--help" || targetArg === "-h" || targetArg === "help") {
    process.stdout.write(MCP_SERVE_HELP);
    return;
  }
  if (targetArg === "--list-tools" && rest[0] === "--json") {
    process.env.OMAGY_MCP_STATE_DISABLE_AUTO_START = "1";
    process.env.OMAGY_MCP_MEMORY_DISABLE_AUTO_START = "1";
    process.env.OMAGY_MCP_WIKI_DISABLE_AUTO_START = "1";
    process.env.OMAGY_MCP_TRACE_DISABLE_AUTO_START = "1";
    const { buildStateServerTools } = await import("../../mcp-state/src/server.js");
    const { buildMemoryServerTools } = await import("../../mcp-memory/src/server.js");
    const { buildWikiServerTools } = await import("../../mcp-wiki/src/server.js");
    const { buildTraceServerTools } = await import("../../mcp-trace/src/server.js");
    const targets = {
      state: buildStateServerTools(),
      memory: buildMemoryServerTools(),
      wiki: buildWikiServerTools(),
      trace: buildTraceServerTools(),
    };
    process.stdout.write(`${JSON.stringify({ targets, tools: [...targets.state, ...targets.memory, ...targets.wiki, ...targets.trace] })}\n`);
    return;
  }

  const target = normalizeMcpServeTarget(targetArg);
  if (!target) throw new Error(`Unknown MCP target: ${targetArg}\n${MCP_SERVE_HELP.trim()}`);
  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help")) {
    process.stdout.write(MCP_SERVE_HELP);
    return;
  }
  if (rest.length > 0) throw new Error(`Unexpected arguments: ${rest.join(" ")}\n${MCP_SERVE_HELP.trim()}`);

  const env = options.env ?? process.env;
  const loaders = options.loaders ?? LOADERS;
  env[ENTRYPOINT_MARKER_ENV] = `${target}-server.js`;
  await loaders[target]!();
  if (options.keepProcessAlive === false) return;
  await new Promise<never>(() => undefined);
}
