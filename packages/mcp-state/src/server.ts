#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readReviewStateRef } from "../../cli/src/review/state.js";
import { executeStateOperation } from "../../cli/src/state/operations.js";
import { resolveWorkingDirectoryForState } from "../../cli/src/state/paths.js";
import { readRunState, readModeStateRefs } from "../../cli/src/workflow/run-state.js";
import { executeTeamApiOperation, resolveTeamApiOperation, TEAM_API_OPERATIONS } from "../../cli/src/team/api.js";
import { listTasks, readTeamConfig, readTeamPhase, readWorkerHeartbeat, readWorkerStatus } from "../../cli/src/team/state.js";

export const OMAGY_MCP_STATE_DISABLE_AUTO_START = "OMAGY_MCP_STATE_DISABLE_AUTO_START";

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
  "omagy_state_read",
  "omagy_state_list_active",
  "omagy_state_get_status",
  "omagy_workflow_status",
  "omagy_code_review_status",
  "omagy_team_summary",
  "omagy_team_api",
]);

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

function countTasks(tasks: Array<{ status: string }>): Record<string, number> {
  return {
    total: tasks.length,
    pending: tasks.filter((task) => task.status === "pending").length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    in_progress: tasks.filter((task) => task.status === "in_progress").length,
    completed: tasks.filter((task) => task.status === "completed").length,
    failed: tasks.filter((task) => task.status === "failed").length,
  };
}

export function buildStateServerTools() {
  return [
    {
      name: "omagy_state_read",
      description: "Read Omagy state for a specific mode. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["doctor", "deep-interview", "plan", "ralplan", "review", "ultrawork", "ultragoal", "ultraqa", "ralph", "team", "skill-active"] },
          workingDirectory: { type: "string" },
          session_id: { type: "string" },
        },
        required: ["mode"],
      },
    },
    {
      name: "omagy_state_list_active",
      description: "List active Omagy state modes. Read-only and side-effect-free.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
          session_id: { type: "string" },
        },
      },
    },
    {
      name: "omagy_state_get_status",
      description: "Read detailed status for one or all Omagy state modes. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["doctor", "deep-interview", "plan", "ralplan", "review", "ultrawork", "ultragoal", "ultraqa", "ralph", "team", "skill-active"] },
          workingDirectory: { type: "string" },
          session_id: { type: "string" },
        },
      },
    },
    {
      name: "omagy_workflow_status",
      description: "Read Omagy workflow run-state and mode states. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
    {
      name: "omagy_code_review_status",
      description: "Read the latest Omagy code-review verdict. Missing code-review evidence fails closed. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          workingDirectory: { type: "string" },
        },
      },
    },
    {
      name: "omagy_team_summary",
      description: "Read an Omagy team summary, including phase, workers, and task counts. Read-only.",
      annotations: READ_ONLY_ANNOTATION,
      inputSchema: {
        type: "object",
        properties: {
          team_name: { type: "string" },
          workingDirectory: { type: "string" },
        },
        required: ["team_name"],
      },
    },
    {
      name: "omagy_team_api",
      description: "Invoke the structured Omagy team runtime API without shell JSON quoting. Mutating operations are allowed by operation contract.",
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...TEAM_API_OPERATIONS] },
          input: { type: "object" },
          workingDirectory: { type: "string" },
        },
        required: ["operation", "input"],
      },
    },
  ];
}

async function workflowStatus(args: Record<string, unknown>): Promise<McpToolResult> {
  const cwd = resolveWorkingDirectoryForState(stringArg(args, "workingDirectory"));
  const [run_state, modes] = await Promise.all([readRunState(cwd), readModeStateRefs(cwd)]);
  return text({ command: "omagy_workflow_status", run_state, modes });
}

async function reviewStatus(args: Record<string, unknown>): Promise<McpToolResult> {
  const cwd = resolveWorkingDirectoryForState(stringArg(args, "workingDirectory"));
  const ref = await readReviewStateRef(cwd);
  if (!ref) {
    return text({
      command: "omagy_code_review_status",
      status: "missing",
      clean: false,
      reason: "Review evidence missing; fail closed.",
    });
  }
  return text({
    command: "omagy_code_review_status",
    status: ref.state.active ? "active" : "ok",
    clean: ref.state.review_verdict?.clean === true,
    review_verdict: ref.state.review_verdict,
    return_to_fix_reason: ref.state.return_to_fix_reason,
    path: ref.path,
    state: ref.state,
  });
}

async function teamSummary(args: Record<string, unknown>): Promise<McpToolResult> {
  const cwd = resolveWorkingDirectoryForState(stringArg(args, "workingDirectory"));
  const teamName = stringArg(args, "team_name");
  if (!teamName) throw new Error("team_name is required");
  const config = await readTeamConfig(cwd, teamName);
  if (!config) return text({ command: "omagy_team_summary", exists: false, team_name: teamName });
  const [phase, tasks, workerStates] = await Promise.all([
    readTeamPhase(cwd, teamName),
    listTasks(cwd, teamName),
    Promise.all(config.workers.map(async (worker) => ({
      name: worker.name,
      status: await readWorkerStatus(cwd, teamName, worker.name),
      heartbeat: await readWorkerHeartbeat(cwd, teamName, worker.name),
      assigned_tasks: worker.assigned_tasks,
      pane_id: worker.pane_id,
      worktree_path: worker.worktree_path,
    }))),
  ]);
  return text({
    command: "omagy_team_summary",
    exists: true,
    team_name: teamName,
    phase,
    tasks: { ...countTasks(tasks), items: tasks },
    workers: workerStates,
    config,
  });
}

async function teamApi(args: Record<string, unknown>): Promise<McpToolResult> {
  const cwd = resolveWorkingDirectoryForState(stringArg(args, "workingDirectory"));
  const rawOperation = stringArg(args, "operation");
  if (!rawOperation) throw new Error("operation is required");
  const operation = resolveTeamApiOperation(rawOperation);
  if (!operation) throw new Error(`unsupported team operation: ${rawOperation}`);
  const input = args.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("input must be an object");
  return text(await executeTeamApiOperation(operation, input as Record<string, unknown>, cwd));
}

export async function handleStateToolCall(request: ToolRequest): Promise<McpToolResult> {
  const { name, arguments: args = {} } = request.params;
  try {
    if (!TOOL_NAMES.has(name)) return text(`Unknown tool: ${name}`, true);
    if (name === "omagy_state_read") {
      return executeStateOperation("state_read", args);
    }
    if (name === "omagy_state_list_active") {
      return executeStateOperation("state_list_active", args);
    }
    if (name === "omagy_state_get_status") {
      return executeStateOperation("state_get_status", args);
    }
    if (name === "omagy_workflow_status") return workflowStatus(args);
    if (name === "omagy_code_review_status") return reviewStatus(args);
    if (name === "omagy_team_summary") return teamSummary(args);
    if (name === "omagy_team_api") return teamApi(args);
    return text(`Unknown tool: ${name}`, true);
  } catch (error) {
    return text((error as Error).message, true);
  }
}

export function createStateServer(): Server {
  const server = new Server(
    { name: "omagy-state", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: buildStateServerTools() }));
  server.setRequestHandler(CallToolRequestSchema, handleStateToolCall);
  return server;
}

export async function startStateServer(): Promise<void> {
  const server = createStateServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.env[OMAGY_MCP_STATE_DISABLE_AUTO_START] !== "1") {
  await startStateServer();
}
