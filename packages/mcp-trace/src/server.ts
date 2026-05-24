#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { traceSummary, traceTimeline } from "../../cli/src/trace/operations.js";

export const OMAGY_MCP_TRACE_DISABLE_AUTO_START = "OMAGY_MCP_TRACE_DISABLE_AUTO_START";

type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type ToolRequest = {
  params: {
    name: string;
    arguments?: Record<string, unknown>;
  };
};

const READ_ONLY_ANNOTATION = { readOnlyHint: true };
const TOOL_NAMES = new Set(["omagy_trace_timeline", "omagy_trace_summary"]);

function text(value: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value == null) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} must be a non-empty string`);
  return value.trim();
}

function positiveIntegerArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value == null) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  throw new Error(`${key} must be a positive integer`);
}

export function buildTraceServerTools() {
  return [
    {
      name: "omagy_trace_timeline",
      description: "Show Omagy agent flow trace timeline from .omagy/logs and mode state. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          filter: { type: "string", enum: ["all", "turns", "modes"] },
          last: { type: "integer", minimum: 1 },
        },
      },
    },
    {
      name: "omagy_trace_summary",
      description: "Show Omagy trace aggregate counts, active mode lifecycle counts, and metrics. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
  ];
}

export async function handleTraceToolCall(request: ToolRequest): Promise<McpToolResult> {
  const { name, arguments: args = {} } = request.params;
  try {
    if (!TOOL_NAMES.has(name)) return text(`Unknown tool: ${name}`, true);
    if (name === "omagy_trace_timeline") {
      return text(await traceTimeline({
        workingDirectory: stringArg(args, "workingDirectory"),
        filter: stringArg(args, "filter"),
        last: positiveIntegerArg(args, "last"),
      }));
    }
    if (name === "omagy_trace_summary") {
      return text(await traceSummary({ workingDirectory: stringArg(args, "workingDirectory") }));
    }
    return text(`Unknown tool: ${name}`, true);
  } catch (error) {
    return text((error as Error).message, true);
  }
}

export function createTraceServer(): Server {
  const server = new Server(
    { name: "omagy-trace", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: buildTraceServerTools() }));
  server.setRequestHandler(CallToolRequestSchema, handleTraceToolCall);
  return server;
}

export async function startTraceServer(): Promise<void> {
  const server = createTraceServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.env[OMAGY_MCP_TRACE_DISABLE_AUTO_START] !== "1") {
  startTraceServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
