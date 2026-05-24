#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { executeArtifactOperation } from "../../cli/src/artifact/operations.js";
import { executeMemoryOperation } from "../../cli/src/memory/operations.js";

export const OMAGY_MCP_MEMORY_DISABLE_AUTO_START = "OMAGY_MCP_MEMORY_DISABLE_AUTO_START";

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

const TOOL_NAMES = new Set([
  "omagy_memory_read",
  "omagy_memory_write",
  "omagy_memory_add_note",
  "omagy_memory_add_directive",
  "omagy_notepad_read",
  "omagy_notepad_write_priority",
  "omagy_notepad_write_working",
  "omagy_notepad_write_manual",
  "omagy_notepad_prune",
  "omagy_notepad_stats",
  "omagy_artifact_list",
  "omagy_artifact_read",
]);

function text(value: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function buildMemoryServerTools() {
  return [
    {
      name: "omagy_memory_read",
      description: "Read .omagy/project-memory.json. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
    {
      name: "omagy_memory_write",
      description: "Write or merge .omagy/project-memory.json.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          memory: { type: "object" },
          merge: { type: "boolean" },
        },
        required: ["memory"],
      },
    },
    {
      name: "omagy_memory_add_note",
      description: "Add a categorized note to .omagy/project-memory.json.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          category: { type: "string" },
          content: { type: "string" },
        },
        required: ["content"],
      },
    },
    {
      name: "omagy_memory_add_directive",
      description: "Add a persistent directive to .omagy/project-memory.json.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          directive: { type: "string" },
          priority: { type: "string", enum: ["normal", "high"] },
          context: { type: "string" },
        },
        required: ["directive"],
      },
    },
    {
      name: "omagy_notepad_read",
      description: "Read .omagy/notepad.md or one notepad section. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          section: { type: "string", enum: ["all", "priority", "working", "manual"] },
        },
      },
    },
    {
      name: "omagy_notepad_write_priority",
      description: "Write to the Priority section in .omagy/notepad.md. Replaces existing priority content.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          content: { type: "string" },
        },
        required: ["content"],
      },
    },
    {
      name: "omagy_notepad_write_working",
      description: "Append a timestamped Working Memory entry to .omagy/notepad.md.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          content: { type: "string" },
        },
        required: ["content"],
      },
    },
    {
      name: "omagy_notepad_write_manual",
      description: "Append a Manual entry to .omagy/notepad.md.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          content: { type: "string" },
        },
        required: ["content"],
      },
    },
    {
      name: "omagy_notepad_prune",
      description: "Prune Working Memory entries older than N days from .omagy/notepad.md.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          daysOld: { type: "integer", minimum: 0 },
        },
      },
    },
    {
      name: "omagy_notepad_stats",
      description: "Get statistics about .omagy/notepad.md.",
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
    {
      name: "omagy_artifact_list",
      description: "List safe Omagy artifacts under .omagy/context, specs, interviews, plans, and reports. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
    {
      name: "omagy_artifact_read",
      description: "Read a safe Omagy artifact by repo-relative path. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          path: { type: "string" },
          max_bytes: { type: "number" },
        },
        required: ["path"],
      },
    },
  ];
}

export async function handleMemoryToolCall(request: ToolRequest): Promise<McpToolResult> {
  const { name, arguments: args = {} } = request.params;
  if (!TOOL_NAMES.has(name)) return text(`Unknown tool: ${name}`, true);
  if (name === "omagy_memory_read") return text(await executeMemoryOperation("memory_read", args));
  if (name === "omagy_memory_write") return text(await executeMemoryOperation("memory_write", args));
  if (name === "omagy_memory_add_note") return text(await executeMemoryOperation("memory_add_note", args));
  if (name === "omagy_memory_add_directive") return text(await executeMemoryOperation("memory_add_directive", args));
  if (name === "omagy_notepad_read") return text(await executeMemoryOperation("notepad_read", args));
  if (name === "omagy_notepad_write_priority") return text(await executeMemoryOperation("notepad_write_priority", args));
  if (name === "omagy_notepad_write_working") return text(await executeMemoryOperation("notepad_write_working", args));
  if (name === "omagy_notepad_write_manual") return text(await executeMemoryOperation("notepad_write_manual", args));
  if (name === "omagy_notepad_prune") return text(await executeMemoryOperation("notepad_prune", args));
  if (name === "omagy_notepad_stats") return text(await executeMemoryOperation("notepad_stats", args));
  if (name === "omagy_artifact_list") return text(await executeArtifactOperation("artifact_list", args));
  if (name === "omagy_artifact_read") return text(await executeArtifactOperation("artifact_read", args));
  return text(`Unknown tool: ${name}`, true);
}

export function createMemoryServer(): Server {
  const server = new Server(
    { name: "omagy-memory", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: buildMemoryServerTools() }));
  server.setRequestHandler(CallToolRequestSchema, handleMemoryToolCall);
  return server;
}

export async function startMemoryServer(): Promise<void> {
  const server = createMemoryServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.env[OMAGY_MCP_MEMORY_DISABLE_AUTO_START] !== "1") {
  await startMemoryServer();
}
