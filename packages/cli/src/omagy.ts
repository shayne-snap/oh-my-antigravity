#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { artifactCommand } from "./artifact/command.js";
import { analyzeCommand } from "./analyze/command.js";
import { autopilotCommand } from "./autopilot/command.js";
import { autoresearchCommand } from "./autoresearch/command.js";
import { autoresearchGoalCommand } from "./autoresearch-goal/command.js";
import { cancelCommand } from "./cancel/command.js";
import { exploreCommand } from "./explore/command.js";
import { hookCommand } from "./hook/command.js";
import { hudCommand } from "./hud/command.js";
import { mcpServeCommand } from "./mcp-serve.js";
import { memoryCommand } from "./memory/command.js";
import { migrateCommand } from "./migrate/command.js";
import { noteCommand } from "./note/command.js";
import { performanceGoalCommand } from "./performance-goal/command.js";
import { pipelineCommand } from "./pipeline/command.js";
import { pluginCommand } from "./plugin/command.js";
import { planCommand } from "./plan/command.js";
import { questionCommand } from "./question/command.js";
import { ralphCommand } from "./ralph/command.js";
import { codeReviewCommand } from "./review/command.js";
import { skillCommand } from "./skill/command.js";
import { stateCommand } from "./state/command.js";
import { teamCommand } from "./team/command.js";
import { toolSearchCommand } from "./tool-search/command.js";
import { traceCommand } from "./trace/command.js";
import { ultragoalCommand } from "./ultragoal/command.js";
import { ultraqaCommand } from "./ultraqa/command.js";
import { wikiCommand } from "./wiki/command.js";
import { workflowCommand } from "./workflow/command.js";

type JsonObject = Record<string, unknown>;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_NAME = "oh-my-agy";
const PLUGIN_ID = "omagy";
const LEGACY_PLUGIN_ID = "oh-my-antigravity";
const ROOT = findPackageRoot(__dirname);
const PACKAGE_JSON = join(ROOT, "package.json");
const PLUGIN_DIR = join(ROOT, "plugin");
const ROOT_SKILLS_DIR = join(ROOT, "skills");
const ROOT_DOCS_DIR = join(ROOT, "docs");
const ROOT_INTERNAL_DIR = join(ROOT, "internal");
const ROOT_AGENTS_DIR = join(ROOT, "agents");
const ROOT_RULES_DIR = join(ROOT, "rules");
const ROOT_HOOKS_DIR = join(ROOT, "hooks");
const ROOT_MCP_CONFIG = join(ROOT, "mcp_config.json");
const ROOT_MANIFEST = join(ROOT, "plugin.json");
const PLUGIN_SKILLS_DIR = join(PLUGIN_DIR, "skills");
const PLUGIN_AGENTS_DIR = join(PLUGIN_DIR, "agents");
const PLUGIN_RULES_DIR = join(PLUGIN_DIR, "rules");
const PLUGIN_DOCS_DIR = join(PLUGIN_DIR, "docs");
const PLUGIN_INTERNAL_DIR = join(PLUGIN_DIR, "internal");
const PLUGIN_HOOKS_DIR = join(PLUGIN_DIR, "hooks");
const PLUGIN_MCP_CONFIG = join(PLUGIN_DIR, "mcp_config.json");
const PLUGIN_MANIFEST = join(PLUGIN_DIR, "plugin.json");
const AGY_HOME = join(homedir(), ".gemini", "antigravity-cli");
const INSTALLED_PLUGIN_DIR = join(AGY_HOME, "plugins", PLUGIN_ID);
const LEGACY_INSTALLED_PLUGIN_DIR = join(AGY_HOME, "plugins", LEGACY_PLUGIN_ID);
const AGY_MCP_DIR = join(AGY_HOME, "mcp");
const STATE_DIR = ".omagy";

interface Check {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  details?: JsonObject;
}

function findPackageRoot(startDir: string): string {
  let current = resolve(startDir);
  for (let i = 0; i < 8; i++) {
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
  return resolve(startDir, "../../..");
}

function readJson<T = JsonObject>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function packageVersion(): string {
  const pkg = readJson<{ version?: string }>(PACKAGE_JSON);
  return pkg.version ?? "0.0.0";
}

function printHelp(): void {
  console.log(`omagy ${packageVersion()}

Usage:
  omagy version
  omagy doctor [--json]
  omagy setup [--dry-run]
  omagy uninstall [--dry-run]
  omagy hook <PreToolUse|PostToolUse|Stop>
  omagy hud [--json|--watch|--tmux] [--preset=minimal|focused|full]
  omagy cancel [--mode <ultrawork|ultragoal|ultraqa|ralph|team|review|autopilot>|--all] [--json]
  omagy question --input <json> [--json]
  omagy analyze --prompt "<question>" [--probe "<narrow lookup>"] [--json]
  omagy explore --prompt "<prompt>" [--json|--verbose]
  omagy tool-search [--input <json>] [--json]
  omagy migrate <detect|apply|doctor> [--input <json>] [--json]
  omagy plugin <list|show|doctor|install|remove|validate|index> [args] [--input <json>] [--json]
  omagy skill <list|show|search|validate|add|edit|remove|sync> [args] [--input <json>] [--json]
  omagy code-review [status|record] [--json]
  omagy artifact <list|read|write> [--input <json>] [--json]
  omagy memory <read|write|add-note|add-directive|notepad-read|notepad-write-priority|notepad-write-working|notepad-write-manual|notepad-prune|notepad-stats> [--input <json>] [--json]
  omagy note <read|write-priority|write-working|write-manual|prune|stats> [--input <json>] [--json]
  omagy wiki <wiki_ingest|wiki_query|wiki_lint|wiki_add|wiki_list|wiki_read|wiki_delete|wiki_refresh> [--input <json>] [--json]
  omagy trace <timeline|summary> [--input <json>] [--json]
  omagy plan <status|start|draft|record-review|complete|cancel|handoff> [--mode <team|ralph|ultragoal>] [--input <json>] [--json]
  omagy pipeline <start|status|next|record-stage|complete|cancel> [--input <json>] [--json]
  omagy autopilot [start|status|next|record-phase|record-review|complete|cancel] [task text...] [--input <json>] [--json]
  omagy ralph [start|status|next|progress|record|record-visual|complete|cancel] [task text...] [--input <json>] [--json]
  omagy autoresearch <start|status|complete|cancel> [--input <json>] [--json]
  omagy autoresearch-goal <create|start|verdict|complete|status> ...
  omagy performance-goal <create|start|checkpoint|complete|status> ...
  omagy ultragoal <create-goals|complete-goals|status|checkpoint|steer|record-review-blockers> ...
  omagy ultraqa <start|status|record-scenario|complete> ...
  omagy mcp-serve <state|memory|wiki|trace>
  omagy state <read|write|clear|list-active|get-status> [--input <json>] [--json]
  omagy workflow <status|next|context|cancel|complete> [--json]
  omagy team [N:role] [--worktree|--no-worktree] <task>
  omagy team from-plan|status|recover|rebalance|await|checkpoint|integrate|commit-hygiene|shutdown|api ...
`);
}

function run(command: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runWithInput(command: string, args: string[], input: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { encoding: "utf8", input });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function assertWritableProjectState(): Check {
  const dir = join(process.cwd(), STATE_DIR, "state");
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return { name: "Project state", status: "pass", message: `${STATE_DIR}/state/ is writable` };
  } catch (error) {
    return {
      name: "Project state",
      status: "fail",
      message: `${STATE_DIR}/state/ is not writable: ${(error as Error).message}`,
    };
  }
}

function checkLegacyStateFile(): Check {
  const path = join(process.cwd(), STATE_DIR, "state.json");
  if (!existsSync(path)) {
    return { name: "Legacy state", status: "pass", message: "no ignored legacy state file found" };
  }
  return {
    name: "Legacy state",
    status: "warn",
    message: `${STATE_DIR}/state.json is ignored by the runtime; state now lives in ${STATE_DIR}/state/<mode>-state.json`,
    details: { path },
  };
}

function checkQuestionCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "question", "--help"]);
  if (result.status !== 0) {
    return { name: "Question command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy question --help failed" };
  }
  return result.stdout.includes("omagy question")
    ? { name: "Question command", status: "pass", message: "omagy question is available" }
    : { name: "Question command", status: "fail", message: "omagy question help output is unexpected", details: { stdout: result.stdout } };
}

function checkQuestionNoopSmoke(): Check {
  const input = JSON.stringify({
    question: "Doctor smoke?",
    options: [{ label: "OK", value: "ok" }],
    allow_other: false,
    source: "doctor",
  });
  const result = spawnSync(
    "node",
    [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "question", "--input", input, "--json"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, OMAGY_QUESTION_TEST_RENDERER: "noop", OMAGY_QUESTION_WAIT_TIMEOUT_MS: "1" },
    },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return /Timed out waiting for question answer/.test(output)
    ? { name: "Question smoke", status: "pass", message: "noop renderer starts and waits for answers" }
    : { name: "Question smoke", status: "fail", message: (result.stderr || result.stdout || "unexpected question smoke result").trim() };
}

function checkTmuxQuestionContext(): Check {
  const tmux = run(process.env.TMUX_BINARY?.trim() || "tmux", ["-V"]);
  if (tmux.status !== 0) {
    return { name: "tmux question context", status: "warn", message: "tmux is unavailable; omagy question can still use noop/native fallbacks" };
  }
  const pane = process.env.TMUX_PANE?.trim();
  return pane
    ? { name: "tmux question context", status: "pass", message: `tmux available with pane ${pane}` }
    : { name: "tmux question context", status: "warn", message: "tmux is installed but current process is outside a tmux pane" };
}

function checkTeamCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "team", "--help"]);
  if (result.status !== 0) {
    return { name: "Team command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy team --help failed" };
  }
  const required = ["from-plan", "recover", "rebalance", "checkpoint", "integrate", "commit-hygiene", "--worktree"];
  const missing = required.filter((token) => !result.stdout.includes(token));
  return result.stdout.includes("omagy team") && missing.length === 0
    ? { name: "Team command", status: "pass", message: "omagy team runtime maturity commands are available" }
    : missing.length > 0
      ? { name: "Team command", status: "fail", message: `omagy team help is missing: ${missing.join(", ")}`, details: { stdout: result.stdout } }
    : { name: "Team command", status: "fail", message: "omagy team help output is unexpected", details: { stdout: result.stdout } };
}

function checkWorkflowCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "workflow", "status", "--json"]);
  if (result.status !== 0) return { name: "Workflow command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy workflow status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: unknown };
    return parsed.command === "omagy workflow status"
      ? { name: "Workflow command", status: "pass", message: "omagy workflow lifecycle command is available" }
      : { name: "Workflow command", status: "fail", message: "omagy workflow status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Workflow command", status: "fail", message: `workflow status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkRalphCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "ralph", "--help"]);
  if (result.status !== 0) return { name: "Ralph command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy ralph --help failed" };
  return result.stdout.includes("omagy ralph start") && result.stdout.includes("omagy ralph complete")
    ? { name: "Ralph command", status: "pass", message: "omagy ralph runtime command is available" }
    : { name: "Ralph command", status: "fail", message: "omagy ralph help output is unexpected", details: { stdout: result.stdout } };
}

function checkReviewCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "code-review", "status", "--json"]);
  if (result.status !== 0) return { name: "Code-review command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy code-review status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: unknown; clean?: unknown };
    return parsed.command === "omagy code-review status" && parsed.clean === false
      ? { name: "Code-review command", status: "pass", message: "omagy code-review status is available and fails closed without evidence" }
      : { name: "Code-review command", status: "fail", message: "omagy code-review status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Code-review command", status: "fail", message: `code-review status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkUltraqaCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "ultraqa", "--help"]);
  if (result.status !== 0) return { name: "UltraQA command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy ultraqa --help failed" };
  return result.stdout.includes("omagy ultraqa") && result.stdout.includes("record-scenario") && result.stdout.includes("complete")
    ? { name: "UltraQA command", status: "pass", message: "omagy ultraqa adversarial QA lifecycle command is available" }
    : { name: "UltraQA command", status: "fail", message: "omagy ultraqa help output is unexpected", details: { stdout: result.stdout } };
}

function checkMcpServeCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "mcp-serve", "--help"]);
  if (result.status !== 0) return { name: "MCP serve command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy mcp-serve --help failed" };
  return result.stdout.includes("omagy mcp-serve state") && result.stdout.includes("omagy mcp-serve memory") && result.stdout.includes("omagy mcp-serve wiki") && result.stdout.includes("omagy mcp-serve trace")
    ? { name: "MCP serve command", status: "pass", message: "omagy mcp-serve state, memory, wiki, and trace are available" }
    : { name: "MCP serve command", status: "fail", message: "mcp-serve help output is unexpected", details: { stdout: result.stdout } };
}

function checkMcpToolsListSmoke(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "mcp-serve", "--list-tools", "--json"]);
  if (result.status !== 0) return { name: "MCP tools list smoke", status: "fail", message: (result.stderr || result.stdout).trim() || "mcp tools list smoke failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { tools?: Array<{ name?: string }> };
    const names = new Set((parsed.tools ?? []).map((tool) => tool.name));
    const required = [
      "omagy_state_read",
      "omagy_state_list_active",
      "omagy_state_get_status",
      "omagy_workflow_status",
      "omagy_code_review_status",
      "omagy_team_summary",
      "omagy_team_api",
      "omagy_memory_read",
      "omagy_memory_write",
      "omagy_notepad_read",
      "omagy_notepad_write_priority",
      "wiki_query",
      "wiki_ingest",
      "omagy_artifact_list",
      "omagy_artifact_read",
      "omagy_trace_timeline",
      "omagy_trace_summary",
    ];
    const missing = required.filter((name) => !names.has(name));
    return missing.length === 0
      ? { name: "MCP tools list smoke", status: "pass", message: `${required.length} MCP tool(s) are exposed, including structured team, memory, and wiki APIs` }
      : { name: "MCP tools list smoke", status: "fail", message: `missing MCP tools: ${missing.join(", ")}`, details: parsed as JsonObject };
  } catch (error) {
    return { name: "MCP tools list smoke", status: "fail", message: `MCP tools list output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkTraceCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "trace", "summary", "--json"]);
  if (result.status !== 0) return { name: "Trace command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy trace summary failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: string; turns?: unknown; modes?: unknown };
    return parsed.command === "omagy trace summary" && typeof parsed.turns === "object" && typeof parsed.modes === "object"
      ? { name: "Trace command", status: "pass", message: "omagy trace summary reads logs, modes, and metrics" }
      : { name: "Trace command", status: "fail", message: "omagy trace summary output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Trace command", status: "fail", message: `trace summary output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkArtifactCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "artifact", "list", "--json"]);
  if (result.status !== 0) return { name: "Artifact command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy artifact list failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; artifacts?: unknown };
    return parsed.ok === true && Array.isArray(parsed.artifacts)
      ? { name: "Artifact command", status: "pass", message: "omagy artifact list returns a JSON envelope" }
      : { name: "Artifact command", status: "fail", message: "artifact list output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Artifact command", status: "fail", message: `artifact list output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkMemoryCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "memory", "read", "--json"]);
  if (result.status !== 0) return { name: "Memory command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy memory read failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; memory?: unknown };
    return parsed.ok === true && typeof parsed.memory === "object"
      ? { name: "Memory command", status: "pass", message: "omagy memory read returns a JSON envelope" }
      : { name: "Memory command", status: "fail", message: "memory read output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Memory command", status: "fail", message: `memory read output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkPlanCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "plan", "status", "--json"]);
  if (result.status !== 0) return { name: "Plan command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy plan status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; command?: unknown; planning_complete?: unknown };
    return parsed.ok === true && parsed.command === "omagy plan status" && typeof parsed.planning_complete === "boolean"
      ? { name: "Plan command", status: "pass", message: "omagy plan status returns a JSON envelope" }
      : { name: "Plan command", status: "fail", message: "plan status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Plan command", status: "fail", message: `plan status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkAutopilotCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "autopilot", "status", "--json"]);
  if (result.status !== 0) return { name: "Autopilot command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy autopilot status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: unknown; status?: unknown; active?: unknown };
    return parsed.command === "omagy autopilot status" && (parsed.status === "missing" || parsed.status === "active" || parsed.active === false)
      ? { name: "Autopilot command", status: "pass", message: "omagy autopilot runtime command is available" }
      : { name: "Autopilot command", status: "fail", message: "autopilot status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Autopilot command", status: "fail", message: `autopilot status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkPipelineCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "pipeline", "status", "--json"]);
  if (result.status !== 0) return { name: "Pipeline command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy pipeline status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; command?: unknown; state?: unknown };
    return parsed.ok === true && parsed.command === "omagy pipeline status" && Object.hasOwn(parsed, "state")
      ? { name: "Pipeline command", status: "pass", message: "omagy pipeline runtime command is available" }
      : { name: "Pipeline command", status: "fail", message: "pipeline status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Pipeline command", status: "fail", message: `pipeline status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkAutoresearchCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "autoresearch", "status", "--json"]);
  if (result.status !== 0) return { name: "Autoresearch command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy autoresearch status failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; command?: unknown; state?: unknown };
    return parsed.ok === true && parsed.command === "omagy autoresearch status" && Object.hasOwn(parsed, "state")
      ? { name: "Autoresearch command", status: "pass", message: "omagy autoresearch validator-gated runtime command is available" }
      : { name: "Autoresearch command", status: "fail", message: "autoresearch status output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Autoresearch command", status: "fail", message: `autoresearch status output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkExploreCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "explore", "--prompt", "package.json", "--json"]);
  if (result.status !== 0) return { name: "Explore command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy explore failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; command?: unknown; backend?: unknown };
    return parsed.ok === true && parsed.command === "omagy explore" && typeof parsed.backend === "string"
      ? { name: "Explore command", status: "pass", message: `omagy explore returns ${String(parsed.backend)}` }
      : { name: "Explore command", status: "fail", message: "explore output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Explore command", status: "fail", message: `explore output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkToolSearchCommand(): Check {
  const result = run("node", [
    join(ROOT, "dist", "packages", "cli", "src", "omagy.js"),
    "tool-search",
    "--input",
    JSON.stringify({ query: "omagy", scope: "all", limit: 5 }),
    "--json",
  ]);
  if (result.status !== 0) return { name: "Tool-search command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy tool-search failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; command?: unknown; tools?: unknown };
    return parsed.ok === true && parsed.command === "omagy tool-search" && Array.isArray(parsed.tools)
      ? { name: "Tool-search command", status: "pass", message: "omagy tool-search returns a JSON envelope" }
      : { name: "Tool-search command", status: "fail", message: "tool-search output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Tool-search command", status: "fail", message: `tool-search output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkHudCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "hud", "--json"]);
  if (result.status !== 0) return { name: "HUD command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy hud --json failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: unknown; preset?: unknown };
    return parsed.command === "omagy hud" && parsed.preset === "focused"
      ? { name: "HUD command", status: "pass", message: "omagy hud --json is available" }
      : { name: "HUD command", status: "fail", message: "omagy hud output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "HUD command", status: "fail", message: `HUD output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkCancelCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "cancel", "--json"]);
  if (result.status !== 0) return { name: "Cancel command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy cancel --json failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { command?: unknown; status?: unknown };
    return parsed.command === "omagy cancel"
      ? { name: "Cancel command", status: "pass", message: `omagy cancel is available (${String(parsed.status ?? "unknown")})` }
      : { name: "Cancel command", status: "fail", message: "omagy cancel output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Cancel command", status: "fail", message: `cancel output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkTeamApiSmoke(): Check {
  const input = JSON.stringify({ team_name: "doctor-smoke" });
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "team", "api", "list-tasks", "--input", input, "--json"]);
  if (result.status !== 0) return { name: "Team API smoke", status: "fail", message: (result.stderr || result.stdout).trim() || "team api smoke failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { ok?: boolean; error?: { code?: string } };
    return parsed.ok === true
      ? { name: "Team API smoke", status: "pass", message: "team api list-tasks returns a JSON envelope" }
      : { name: "Team API smoke", status: "fail", message: `team api returned error ${parsed.error?.code ?? "unknown"}`, details: parsed as JsonObject };
  } catch (error) {
    return { name: "Team API smoke", status: "fail", message: `team api output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkTeamMcpPolicy(): Check {
  const path = existsSync(join(INSTALLED_PLUGIN_DIR, "mcp_config.json"))
    ? join(INSTALLED_PLUGIN_DIR, "mcp_config.json")
    : join(PLUGIN_DIR, "mcp_config.json");
  try {
    const parsed = readJson<{ mcpServers?: unknown }>(path);
    const servers = parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers as JsonObject
      : {};
    return Object.keys(servers).includes("omagy_state")
      ? { name: "Team MCP policy", status: "pass", message: "structured team API is exposed through omagy_state MCP; CLI remains the same runtime implementation" }
      : { name: "Team MCP policy", status: "fail", message: "omagy_state MCP server is not enabled; structured team API is unavailable", details: { path, servers } };
  } catch (error) {
    return { name: "Team MCP policy", status: "fail", message: `cannot read MCP policy: ${(error as Error).message}`, details: { path } };
  }
}

function checkHookCommand(): Check {
  const result = run("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "hook", "Stop"]);
  if (result.status !== 0) return { name: "Hook command", status: "fail", message: (result.stderr || result.stdout).trim() || "omagy hook Stop failed" };
  try {
    const parsed = JSON.parse(result.stdout) as { continue?: unknown };
    return parsed.continue === true
      ? { name: "Hook command", status: "pass", message: "omagy hook Stop accepts empty payload" }
      : { name: "Hook command", status: "fail", message: "omagy hook Stop output is unexpected", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Hook command", status: "fail", message: `omagy hook Stop output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkHookLauncher(): Check {
  const path = join(INSTALLED_PLUGIN_DIR, "hooks", "omagy-command.json");
  if (!existsSync(path)) return { name: "Hook launcher", status: "fail", message: "installed hooks/omagy-command.json is missing; rerun \"omagy setup\"", details: { path } };
  try {
    const parsed = readJson<{ command?: unknown; argsPrefix?: unknown }>(path);
    const valid = typeof parsed.command === "string" && parsed.command.trim() && Array.isArray(parsed.argsPrefix) && parsed.argsPrefix.every((arg) => typeof arg === "string");
    return valid
      ? { name: "Hook launcher", status: "pass", message: "installed hook launcher pins the omagy CLI command", details: { path, launcher: parsed as JsonObject } }
      : { name: "Hook launcher", status: "fail", message: "installed hook launcher has invalid shape", details: { path, launcher: parsed as JsonObject } };
  } catch (error) {
    return { name: "Hook launcher", status: "fail", message: `installed hook launcher is invalid: ${(error as Error).message}`, details: { path } };
  }
}

function checkHookStopBlockSmoke(): Check {
  const payload = JSON.stringify({ cwd: ROOT });
  const stateDir = join(ROOT, ".tmp", "doctor-hook-state");
  const env = { ...process.env, OMAGY_ROOT: stateDir };
  mkdirSync(join(stateDir, ".omagy", "state"), { recursive: true });
  writeJson(join(stateDir, ".omagy", "state", "ultrawork-state.json"), { active: true, current_phase: "executing" });
  const result = spawnSync("node", [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "hook", "Stop"], { encoding: "utf8", input: payload, env });
  rmSync(stateDir, { recursive: true, force: true });
  if (result.status !== 0) return { name: "Hook Stop block smoke", status: "fail", message: ((result.stderr ?? "") || (result.stdout ?? "")).trim() || "hook Stop block smoke failed" };
  try {
    const parsed = JSON.parse(result.stdout ?? "") as { continue?: unknown; decision?: unknown };
    return parsed.continue === false && parsed.decision === "block"
      ? { name: "Hook Stop block smoke", status: "pass", message: "active ultrawork state blocks Stop" }
      : { name: "Hook Stop block smoke", status: "fail", message: "active ultrawork state did not block Stop", details: parsed as JsonObject };
  } catch (error) {
    return { name: "Hook Stop block smoke", status: "fail", message: `hook Stop block output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function listSkillNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function copyDirIfExists(source: string, target: string, dryRun = false): void {
  if (!existsSync(source)) return;
  if (dryRun) {
    console.log(`DRY RUN mirror ${source.replace(`${ROOT}/`, "")} -> ${target.replace(`${ROOT}/`, "")}`);
    return;
  }
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
}

function syncPlugin(options: { dryRun?: boolean; quiet?: boolean } = {}): void {
  const dryRun = options.dryRun === true;
  const version = packageVersion();
  const manifest = existsSync(ROOT_MANIFEST)
    ? readJson<JsonObject>(ROOT_MANIFEST)
    : existsSync(PLUGIN_MANIFEST)
      ? readJson<JsonObject>(PLUGIN_MANIFEST)
      : {};
  manifest.name = PLUGIN_ID;
  manifest.version = version;
  manifest.description = "Workflow layer and skill bundle for Antigravity CLI (agy).";
  manifest.skills = "./skills/";
  manifest.hooks = "./hooks/hooks.json";
  manifest.mcpServers = "./mcp_config.json";

  if (dryRun) {
    console.log(`DRY RUN write ${ROOT_MANIFEST.replace(`${ROOT}/`, "")}`);
    console.log(`DRY RUN write ${PLUGIN_MANIFEST.replace(`${ROOT}/`, "")}`);
  } else {
    mkdirSync(PLUGIN_DIR, { recursive: true });
    writeJson(ROOT_MANIFEST, manifest);
    writeJson(PLUGIN_MANIFEST, manifest);
  }

  copyDirIfExists(ROOT_SKILLS_DIR, PLUGIN_SKILLS_DIR, dryRun);
  copyDirIfExists(ROOT_DOCS_DIR, PLUGIN_DOCS_DIR, dryRun);
  copyDirIfExists(ROOT_INTERNAL_DIR, PLUGIN_INTERNAL_DIR, dryRun);
  copyDirIfExists(ROOT_AGENTS_DIR, PLUGIN_AGENTS_DIR, dryRun);
  copyDirIfExists(ROOT_RULES_DIR, PLUGIN_RULES_DIR, dryRun);
  copyDirIfExists(ROOT_HOOKS_DIR, PLUGIN_HOOKS_DIR, dryRun);
  if (existsSync(ROOT_MCP_CONFIG)) {
    if (dryRun) console.log(`DRY RUN copy ${ROOT_MCP_CONFIG.replace(`${ROOT}/`, "")} -> ${PLUGIN_MCP_CONFIG.replace(`${ROOT}/`, "")}`);
    else cpSync(ROOT_MCP_CONFIG, PLUGIN_MCP_CONFIG);
  }

  if (!options.quiet) {
    const action = dryRun ? "Would sync" : "Synced";
    console.log(`${action} root plugin and packaged plugin mirror for ${PLUGIN_ID} ${version}`);
  }
}

function verifyPlugin(options: { runAgy?: boolean } = {}): Check[] {
  const checks: Check[] = [];
  const version = packageVersion();

  if (!existsSync(PLUGIN_MANIFEST)) {
    checks.push({ name: "Plugin manifest", status: "fail", message: "plugin/plugin.json is missing" });
    return checks;
  }

  let manifest: JsonObject;
  try {
    manifest = readJson<JsonObject>(PLUGIN_MANIFEST);
    checks.push({ name: "Plugin manifest", status: "pass", message: "plugin/plugin.json parses" });
  } catch (error) {
    checks.push({ name: "Plugin manifest", status: "fail", message: `invalid JSON: ${(error as Error).message}` });
    return checks;
  }

  checks.push(
    manifest.name === PLUGIN_ID
      ? { name: "Plugin name", status: "pass", message: `name is ${PLUGIN_ID}` }
      : { name: "Plugin name", status: "fail", message: `expected ${PLUGIN_ID}, got ${String(manifest.name)}` },
  );

  checks.push(
    manifest.version === version
      ? { name: "Plugin version", status: "pass", message: `version matches package.json (${version})` }
      : { name: "Plugin version", status: "fail", message: `expected ${version}, got ${String(manifest.version)}` },
  );

  if (!existsSync(ROOT_MANIFEST)) {
    checks.push({ name: "Root plugin manifest", status: "fail", message: "plugin.json is missing" });
  } else {
    try {
      const rootManifest = readJson<JsonObject>(ROOT_MANIFEST);
      checks.push(
        rootManifest.name === PLUGIN_ID && rootManifest.version === version
          ? { name: "Root plugin manifest", status: "pass", message: `plugin.json matches ${PLUGIN_ID} ${version}` }
          : { name: "Root plugin manifest", status: "fail", message: `expected ${PLUGIN_ID} ${version}, got ${String(rootManifest.name)} ${String(rootManifest.version)}` },
      );
    } catch (error) {
      checks.push({ name: "Root plugin manifest", status: "fail", message: `invalid JSON: ${(error as Error).message}` });
    }
  }

  const rootSkillNames = listSkillNames(ROOT_SKILLS_DIR);
  if (rootSkillNames.length === 0) {
    checks.push({ name: "Root plugin skills", status: "fail", message: "skills has no skills" });
  } else {
    const missing = rootSkillNames.filter((name) => !existsSync(join(ROOT_SKILLS_DIR, name, "SKILL.md")));
    checks.push(
      missing.length === 0
        ? { name: "Root plugin skills", status: "pass", message: `${rootSkillNames.length} skill(s) have SKILL.md` }
        : { name: "Root plugin skills", status: "fail", message: `missing SKILL.md: ${missing.join(", ")}` },
    );
  }

  const skillNames = listSkillNames(PLUGIN_SKILLS_DIR);
  if (skillNames.length === 0) {
    checks.push({ name: "Plugin skills", status: "fail", message: "plugin/skills has no skills" });
  } else {
    const missing = skillNames.filter((name) => !existsSync(join(PLUGIN_SKILLS_DIR, name, "SKILL.md")));
    checks.push(
      missing.length === 0
        ? { name: "Plugin skills", status: "pass", message: `${skillNames.length} skill(s) have SKILL.md` }
        : { name: "Plugin skills", status: "fail", message: `missing SKILL.md: ${missing.join(", ")}` },
    );
  }

  const assetGroups: Array<[string, string, string[]]> = [
    ["Root plugin agents", ROOT_AGENTS_DIR, ["analyst.md", "planner.md", "explorer.md", "implementer.md", "code-reviewer.md", "architect.md", "plan-architect.md", "critic.md", "quality-reviewer.md", "security-reviewer.md", "verifier.md", "librarian.md"]],
    ["Root plugin rules", ROOT_RULES_DIR, ["workflow.md", "safety.md", "verification.md", "team-runtime.md"]],
    ["Root plugin docs", ROOT_DOCS_DIR, ["getting-started.md", "concepts.md"]],
    ["Root plugin internal", ROOT_INTERNAL_DIR, ["shared/agent-tiers.md", "contracts/multi-state-transition-contract.md", "contracts/explicit-terminal-stop-model.md"]],
    ["Plugin agents", PLUGIN_AGENTS_DIR, ["analyst.md", "planner.md", "explorer.md", "implementer.md", "code-reviewer.md", "architect.md", "plan-architect.md", "critic.md", "quality-reviewer.md", "security-reviewer.md", "verifier.md", "librarian.md"]],
    ["Plugin rules", PLUGIN_RULES_DIR, ["workflow.md", "safety.md", "verification.md", "team-runtime.md"]],
    ["Plugin docs", PLUGIN_DOCS_DIR, ["getting-started.md", "concepts.md"]],
    ["Plugin internal", PLUGIN_INTERNAL_DIR, ["shared/agent-tiers.md", "contracts/multi-state-transition-contract.md", "contracts/explicit-terminal-stop-model.md"]],
  ];
  for (const [label, dir, required] of assetGroups) {
    const missing = required.filter((file) => !existsSync(join(dir, file)));
    checks.push(
      missing.length === 0
        ? { name: label, status: "pass", message: `${required.length} file(s) present` }
        : { name: label, status: "fail", message: `missing: ${missing.join(", ")}` },
    );
  }

  for (const [label, value] of [
    ["Source hooks", manifest.hooks],
    ["Source MCP config", manifest.mcpServers],
  ] as const) {
    if (typeof value !== "string") continue;
    const target = join(PLUGIN_DIR, value);
    try {
      readJson(target);
      checks.push({ name: label, status: "pass", message: `${value} parses` });
    } catch (error) {
      checks.push({ name: label, status: "fail", message: `${value} invalid or missing: ${(error as Error).message}` });
    }
  }

  for (const [label, path] of [
    ["Root hooks", join(ROOT, "hooks", "hooks.json")],
    ["Root MCP config", ROOT_MCP_CONFIG],
  ] as const) {
    try {
      readJson(path);
      checks.push({ name: label, status: "pass", message: `${path.replace(`${ROOT}/`, "")} parses` });
    } catch (error) {
      checks.push({ name: label, status: "fail", message: `${path.replace(`${ROOT}/`, "")} invalid or missing: ${(error as Error).message}` });
    }
  }

  if (options.runAgy !== false) {
    const rootAgy = run("agy", ["plugin", "validate", ROOT]);
    checks.push(
      rootAgy.status === 0
        ? { name: "agy root plugin validate", status: "pass", message: rootAgy.stdout.trim() || "validated" }
        : { name: "agy root plugin validate", status: "fail", message: (rootAgy.stderr || rootAgy.stdout).trim() || "failed" },
    );

    const agy = run("agy", ["plugin", "validate", PLUGIN_DIR]);
    checks.push(
      agy.status === 0
        ? { name: "agy mirror plugin validate", status: "pass", message: agy.stdout.trim() || "validated" }
        : { name: "agy mirror plugin validate", status: "fail", message: (agy.stderr || agy.stdout).trim() || "failed" },
    );
  }

  return checks;
}

function printChecks(checks: Check[], json = false): void {
  const summary = {
    pass: checks.filter((check) => check.status === "pass").length,
    warn: checks.filter((check) => check.status === "warn").length,
    fail: checks.filter((check) => check.status === "fail").length,
  };
  if (json) {
    console.log(JSON.stringify({ ok: summary.fail === 0, summary, checks }, null, 2));
    return;
  }
  for (const check of checks) {
    const mark = check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
    console.log(`${mark} ${check.name}: ${check.message}`);
  }
}

function doctor(args: string[]): void {
  const checks: Check[] = [
    checkPlatformSupport(),
    checkAgyCli(),
    checkAgyPluginLifecycle(),
    checkAgyHome(),
    checkAuth(),
    checkSourcePlugin(),
    checkInstalledPlugin(),
    checkImportManifest(),
    checkInstallMetadata(),
    checkSkillMirror(),
    checkInstalledSkillFrontmatter(),
    checkInstalledReferenceMirror(),
    checkHooksSmoke(),
    checkMcpConfig(),
    assertWritableProjectState(),
    checkLegacyStateFile(),
    checkQuestionCommand(),
    checkQuestionNoopSmoke(),
    checkTmuxQuestionContext(),
    checkTeamCommand(),
    checkWorkflowCommand(),
    checkRalphCommand(),
    checkReviewCommand(),
    checkUltraqaCommand(),
    checkArtifactCommand(),
    checkMemoryCommand(),
    checkPlanCommand(),
    checkAutopilotCommand(),
    checkPipelineCommand(),
    checkAutoresearchCommand(),
    checkExploreCommand(),
    checkToolSearchCommand(),
    checkTraceCommand(),
    checkMcpServeCommand(),
    checkMcpToolsListSmoke(),
    checkHudCommand(),
    checkCancelCommand(),
    checkTeamApiSmoke(),
    checkTeamMcpPolicy(),
    checkHookCommand(),
    checkHookLauncher(),
    checkHookStopBlockSmoke(),
    ...verifyPlugin({ runAgy: true }),
  ];
  printChecks(checks, shouldJson(args));
  if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
}

function checkPlatformSupport(): Check {
  if (process.platform === "win32") {
    return {
      name: "Platform support",
      status: "warn",
      message: "native Windows is not supported yet; use WSL2 for Omagy",
      details: { platform: process.platform, recommended: "WSL2" },
    };
  }
  return { name: "Platform support", status: "pass", message: `${process.platform} supported`, details: { platform: process.platform } };
}

function checkAgyCli(): Check {
  const agyVersion = run("agy", ["--version"]);
  return agyVersion.status === 0
    ? { name: "agy CLI", status: "pass", message: `agy ${agyVersion.stdout.trim()}`, details: { version: agyVersion.stdout.trim() } }
    : { name: "agy CLI", status: "fail", message: "agy is not available on PATH" };
}

function checkAgyPluginLifecycle(): Check {
  const agyPluginHelp = run("agy", ["plugin", "help"]);
  const pluginHelp = `${agyPluginHelp.stdout}\n${agyPluginHelp.stderr}`;
  const required = ["validate", "install", "list", "enable", "disable"];
  const missing = required.filter((cmd) => !pluginHelp.includes(cmd));
  return agyPluginHelp.status === 0 && missing.length === 0
    ? { name: "agy plugin", status: "pass", message: "plugin lifecycle commands are available", details: { commands: required } }
    : { name: "agy plugin", status: "fail", message: `missing plugin lifecycle commands: ${missing.join(", ") || "help failed"}`, details: { missing } };
}

function checkAgyHome(): Check {
  return existsSync(AGY_HOME)
    ? { name: "Antigravity home", status: "pass", message: AGY_HOME, details: { path: AGY_HOME } }
    : { name: "Antigravity home", status: "warn", message: `${AGY_HOME} not found; run agy once to initialize`, details: { path: AGY_HOME } };
}

function checkAuth(): Check {
  const onboarding = join(AGY_HOME, "cache", "onboarding.json");
  const hasApiKey = Boolean(process.env.ANTIGRAVITY_API_KEY?.trim());
  let authenticated = hasApiKey;
  let source = hasApiKey ? "ANTIGRAVITY_API_KEY" : "none";
  if (!authenticated && existsSync(onboarding)) {
    try {
      const parsed = readJson<{ onboardingComplete?: boolean; consumerOnboardingComplete?: boolean; enterpriseOnboardingComplete?: boolean }>(onboarding);
      authenticated = parsed.onboardingComplete === true || parsed.consumerOnboardingComplete === true || parsed.enterpriseOnboardingComplete === true;
      source = authenticated ? "onboarding cache" : "onboarding cache incomplete";
    } catch {
      source = "onboarding cache unreadable";
    }
  }
  return authenticated
    ? { name: "Authentication", status: "pass", message: `${source} reports complete`, details: { source, onboarding } }
    : { name: "Authentication", status: "warn", message: "not authenticated by onboarding heuristic or ANTIGRAVITY_API_KEY", details: { source, onboarding } };
}

function checkSourcePlugin(): Check {
  const manifest = readPluginManifest(PLUGIN_MANIFEST);
  if (!manifest.ok) return { name: "Source plugin", status: "fail", message: manifest.error, details: { path: PLUGIN_MANIFEST } };
  const skillNames = listSkillNames(PLUGIN_SKILLS_DIR);
  return {
    name: "Source plugin",
    status: "pass",
    message: `source plugin ${manifest.value.version ?? "unknown"} with ${skillNames.length} skill(s)`,
    details: { path: PLUGIN_DIR, version: manifest.value.version, skillNames },
  };
}

function checkInstalledPlugin(): Check {
  if (!existsSync(INSTALLED_PLUGIN_DIR)) {
    return {
      name: "Installed plugin",
      status: "fail",
      message: `${INSTALLED_PLUGIN_DIR} not found; run "omagy setup"`,
      details: { path: INSTALLED_PLUGIN_DIR },
    };
  }
  const manifest = readPluginManifest(join(INSTALLED_PLUGIN_DIR, "plugin.json"));
  if (!manifest.ok) return { name: "Installed plugin", status: "fail", message: manifest.error, details: { path: INSTALLED_PLUGIN_DIR } };
  return {
    name: "Installed plugin",
    status: "pass",
    message: `installed plugin ${manifest.value.version ?? "unknown"} found`,
    details: { path: INSTALLED_PLUGIN_DIR, version: manifest.value.version },
  };
}

function checkImportManifest(): Check {
  const path = join(AGY_HOME, "import_manifest.json");
  if (!existsSync(path)) {
    return { name: "Import manifest", status: "fail", message: `${path} is missing; run "omagy setup"`, details: { path } };
  }
  try {
    const parsed = readJson<{ imports?: Array<{ name?: string; importedAt?: string; components?: string[] }> }>(path);
    const entry = parsed.imports?.find((item) => item.name === PLUGIN_ID);
    return entry
      ? { name: "Import manifest", status: "pass", message: `${PLUGIN_ID} is registered`, details: { path, entry } }
      : { name: "Import manifest", status: "fail", message: `${PLUGIN_ID} is not registered; run "omagy setup"`, details: { path } };
  } catch (error) {
    return { name: "Import manifest", status: "fail", message: `invalid import manifest: ${(error as Error).message}`, details: { path } };
  }
}

function checkInstallMetadata(): Check {
  const path = join(INSTALLED_PLUGIN_DIR, ".omagy-install.json");
  if (!existsSync(path)) {
    return { name: "Install metadata", status: "warn", message: ".omagy-install.json is missing; rerun \"omagy setup\"", details: { path } };
  }
  try {
    const metadata = readJson<{ version?: string; installed_plugin_dir?: string; source_plugin_dir?: string }>(path);
    const expected = packageVersion();
    if (metadata.version !== expected) {
      return { name: "Install metadata", status: "fail", message: `installed version ${metadata.version ?? "unknown"} does not match package ${expected}`, details: { path, metadata } };
    }
    return { name: "Install metadata", status: "pass", message: `.omagy-install.json matches package ${expected}`, details: { path, metadata } };
  } catch (error) {
    return { name: "Install metadata", status: "fail", message: `invalid install metadata: ${(error as Error).message}`, details: { path } };
  }
}

function checkSkillMirror(): Check {
  const source = listSkillNames(PLUGIN_SKILLS_DIR);
  const installed = listSkillNames(join(INSTALLED_PLUGIN_DIR, "skills"));
  const missing = source.filter((name) => !installed.includes(name));
  const extra = installed.filter((name) => !source.includes(name));
  if (!existsSync(INSTALLED_PLUGIN_DIR)) {
    return { name: "Skill mirror", status: "fail", message: "installed plugin is missing; cannot compare skills" };
  }
  if (missing.length || extra.length) {
    return {
      name: "Skill mirror",
      status: "fail",
      message: `source/installed skills differ (missing=${missing.length}, extra=${extra.length})`,
      details: { source, installed, missing, extra },
    };
  }
  return { name: "Skill mirror", status: "pass", message: `${installed.length} installed skill(s) match source`, details: { skills: installed } };
}

function checkInstalledSkillFrontmatter(): Check {
  const skillsDir = join(INSTALLED_PLUGIN_DIR, "skills");
  const skillNames = listSkillNames(skillsDir);
  const invalid: string[] = [];
  for (const name of skillNames) {
    const skillPath = join(skillsDir, name, "SKILL.md");
    if (!existsSync(skillPath)) {
      invalid.push(`${name}: missing SKILL.md`);
      continue;
    }
    const frontmatter = readSkillFrontmatter(skillPath);
    if (frontmatter.name !== name || !frontmatter.description) {
      invalid.push(`${name}: invalid frontmatter`);
    }
  }
  return invalid.length === 0
    ? { name: "Installed skill metadata", status: "pass", message: `${skillNames.length} installed skill(s) have name/description frontmatter`, details: { skillNames } }
    : { name: "Installed skill metadata", status: "fail", message: invalid.join("; "), details: { invalid } };
}

function checkInstalledReferenceMirror(): Check {
  const agentTiersPath = join(INSTALLED_PLUGIN_DIR, "internal", "shared", "agent-tiers.md");
  const transitionContractPath = join(INSTALLED_PLUGIN_DIR, "internal", "contracts", "multi-state-transition-contract.md");
  const terminalContractPath = join(INSTALLED_PLUGIN_DIR, "internal", "contracts", "explicit-terminal-stop-model.md");
  const missing = [agentTiersPath, transitionContractPath, terminalContractPath].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    return { name: "Installed internal references", status: "fail", message: `installed internal references are missing: ${missing.map((path) => path.replace(`${INSTALLED_PLUGIN_DIR}/internal/`, "")).join(", ")}`, details: { missing } };
  }
  const agentTiers = readFileSync(agentTiersPath, "utf8");
  const transitionContract = readFileSync(transitionContractPath, "utf8");
  const terminalContract = readFileSync(terminalContractPath, "utf8");
  const ok = /LOW/.test(agentTiers)
    && /STANDARD/.test(agentTiers)
    && /THOROUGH/.test(agentTiers)
    && /implementer/.test(agentTiers)
    && /team \+ ultrawork/.test(transitionContract)
    && /ralph \+ ultrawork/.test(transitionContract)
    && /omagy_state_clear/.test(transitionContract)
    && /finished/.test(terminalContract)
    && /blocked/.test(terminalContract)
    && /failed/.test(terminalContract)
    && /userinterlude/.test(terminalContract)
    && /askuserQuestion/.test(terminalContract);
  return ok
    ? { name: "Installed internal references", status: "pass", message: "installed shared references and workflow contracts are present", details: { agentTiersPath, transitionContractPath, terminalContractPath } }
    : { name: "Installed internal references", status: "fail", message: "installed internal references are incomplete", details: { agentTiersPath, transitionContractPath, terminalContractPath } };
}

function checkHooksSmoke(): Check {
  const hooksPath = join(INSTALLED_PLUGIN_DIR, "hooks", "hooks.json");
  const handlerPath = join(INSTALLED_PLUGIN_DIR, "hooks", "omagy-hook.mjs");
  try {
    readJson(hooksPath);
  } catch (error) {
    return { name: "Hook smoke", status: "fail", message: `invalid hooks.json: ${(error as Error).message}`, details: { hooksPath } };
  }
  if (!existsSync(handlerPath)) {
    return { name: "Hook smoke", status: "fail", message: "omagy-hook.mjs is missing", details: { handlerPath } };
  }
  const result = runWithInput("node", [handlerPath, "Stop"], "{\"hook_event_name\":\"Stop\"}\n");
  if (result.status !== 0) {
    return { name: "Hook smoke", status: "fail", message: (result.stderr || result.stdout).trim() || "hook handler failed", details: { handlerPath } };
  }
  try {
    const parsed = JSON.parse(result.stdout) as JsonObject;
    return {
      name: "Hook smoke",
      status: typeof parsed === "object" && parsed !== null ? "pass" : "fail",
      message: "installed hook handler accepts a minimal Stop payload",
      details: { handlerPath, output: parsed },
    };
  } catch (error) {
    return { name: "Hook smoke", status: "fail", message: `hook output is not JSON: ${(error as Error).message}`, details: { stdout: result.stdout } };
  }
}

function checkMcpConfig(): Check {
  const path = join(INSTALLED_PLUGIN_DIR, "mcp_config.json");
  if (!existsSync(path)) return { name: "MCP config", status: "warn", message: "installed mcp_config.json is missing", details: { path } };
  try {
    const parsed = readJson<{ mcpServers?: unknown }>(path);
    const serverCount = parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? Object.keys(parsed.mcpServers as JsonObject).length
      : -1;
    if (serverCount < 0) {
      return { name: "MCP config", status: "fail", message: "mcpServers must be an object", details: { path } };
    }
    return serverCount === 0
      ? { name: "MCP config", status: "warn", message: "MCP config is valid but no servers are enabled yet", details: { path, serverCount } }
      : { name: "MCP config", status: "pass", message: `${serverCount} MCP server(s) configured`, details: { path, serverCount } };
  } catch (error) {
    return { name: "MCP config", status: "fail", message: `invalid MCP config: ${(error as Error).message}`, details: { path } };
  }
}

function readPluginManifest(path: string): { ok: true; value: JsonObject } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: false, error: `${path} is missing` };
  try {
    return { ok: true, value: readJson<JsonObject>(path) };
  } catch (error) {
    return { ok: false, error: `invalid plugin manifest: ${(error as Error).message}` };
  }
}

function readSkillFrontmatter(path: string): { name?: string; description?: string } {
  const content = readFileSync(path, "utf8");
  if (!content.startsWith("---")) return {};
  const end = content.indexOf("\n---", 3);
  if (end < 0) return {};
  const frontmatter = content.slice(3, end).split(/\r?\n/);
  const result: { name?: string; description?: string } = {};
  for (const line of frontmatter) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const value = match[2].trim().replace(/^["']|["']$/g, "");
    if (key === "name") result.name = value;
    if (key === "description") result.description = value;
  }
  return result;
}

function install(args: string[]): void {
  const dryRun = args.includes("--dry-run");
  syncPlugin({ dryRun, quiet: !dryRun });
  const checks = verifyPlugin({ runAgy: true });
  printChecks(checks);
  if (checks.some((check) => check.status === "fail")) {
    process.exitCode = 1;
    return;
  }

  const installCommand = ["plugin", "install", PLUGIN_DIR];
  if (dryRun) {
    console.log(`DRY RUN remove ${INSTALLED_PLUGIN_DIR}`);
    console.log(`DRY RUN agy ${installCommand.join(" ")}`);
  } else {
    rmSync(INSTALLED_PLUGIN_DIR, { recursive: true, force: true });
    const result = run("agy", installCommand);
    if (result.status !== 0) {
      console.error((result.stderr || result.stdout).trim());
      process.exitCode = 1;
      return;
    }
    if (result.stdout.trim()) console.log(result.stdout.trim());
    if (!existsSync(join(INSTALLED_PLUGIN_DIR, "plugin.json"))) {
      mkdirSync(dirname(INSTALLED_PLUGIN_DIR), { recursive: true });
      cpSync(PLUGIN_DIR, INSTALLED_PLUGIN_DIR, { recursive: true });
    }
  }

  if (dryRun) {
    console.log(`DRY RUN agy plugin enable ${PLUGIN_ID}`);
  } else if (!isPluginListed()) {
    const cmdArgs = ["plugin", "enable", PLUGIN_ID];
    if (dryRun) {
      console.log(`DRY RUN agy ${cmdArgs.join(" ")}`);
    }
    const result = run("agy", cmdArgs);
    if (result.status !== 0) {
      const output = (result.stderr || result.stdout).trim();
      if (/already enabled/i.test(output)) {
        console.log(output);
      } else {
        console.error(output);
        process.exitCode = 1;
        return;
      }
    }
    if (result.stdout.trim()) console.log(result.stdout.trim());
  }

  const metadata = {
    name: PLUGIN_ID,
    package_name: PACKAGE_NAME,
    version: packageVersion(),
    installed_at: new Date().toISOString(),
    source_plugin_dir: PLUGIN_DIR,
    installed_plugin_dir: INSTALLED_PLUGIN_DIR,
    modules: ["core"],
  };
  if (dryRun) {
    console.log(`DRY RUN write ${join(INSTALLED_PLUGIN_DIR, ".omagy-install.json")}`);
    writeInstalledHookLauncher(true);
  }
  else {
    writeJson(join(INSTALLED_PLUGIN_DIR, ".omagy-install.json"), metadata);
    writeInstalledHookLauncher(false);
    syncInstalledMcpToolCache(false);
    cleanupLegacyInstall();
  }
}

function writeInstalledHookLauncher(dryRun: boolean): void {
  const path = join(INSTALLED_PLUGIN_DIR, "hooks", "omagy-command.json");
  const launcher = {
    command: process.execPath,
    argsPrefix: [join(ROOT, "dist", "packages", "cli", "src", "omagy.js")],
    packageRoot: ROOT,
    writtenAt: new Date().toISOString(),
  };
  if (dryRun) {
    console.log(`DRY RUN write ${path}`);
    return;
  }
  writeJson(path, launcher);
}

function syncInstalledMcpToolCache(dryRun: boolean): void {
  const result = run(process.execPath, [join(ROOT, "dist", "packages", "cli", "src", "omagy.js"), "mcp-serve", "--list-tools", "--json"]);
  if (result.status !== 0) {
    console.warn(`WARN failed to list Omagy MCP tools: ${(result.stderr || result.stdout).trim()}`);
    return;
  }
  let parsed: { targets?: Record<string, Array<{ name?: string; description?: string; inputSchema?: unknown }>> };
  try {
    parsed = JSON.parse(result.stdout) as typeof parsed;
  } catch (error) {
    console.warn(`WARN failed to parse Omagy MCP tool list: ${(error as Error).message}`);
    return;
  }
  const serverMap: Record<string, string> = {
    state: "omagy_state",
    memory: "omagy_memory",
    wiki: "omagy_wiki",
    trace: "omagy_trace",
  };
  for (const [target, serverName] of Object.entries(serverMap)) {
    const tools = parsed.targets?.[target] ?? [];
    const serverDir = join(AGY_MCP_DIR, serverName);
    if (dryRun) {
      console.log(`DRY RUN rewrite ${serverDir}`);
      continue;
    }
    rmSync(serverDir, { recursive: true, force: true });
    mkdirSync(serverDir, { recursive: true });
    for (const tool of tools) {
      if (!tool.name) continue;
      writeJson(join(serverDir, `${tool.name}.json`), {
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
      });
    }
  }
}

function isPluginListed(): boolean {
  const result = run("agy", ["plugin", "list"]);
  if (result.status !== 0) return false;
  try {
    const parsed = JSON.parse(result.stdout) as { imports?: Array<{ name?: string }> };
    return parsed.imports?.some((entry) => entry.name === PLUGIN_ID) === true;
  } catch {
    return result.stdout.includes(PLUGIN_ID);
  }
}

function cleanupLegacyInstall(): void {
  const listed = run("agy", ["plugin", "list"]);
  const hasLegacy = listed.status === 0 && listed.stdout.includes(LEGACY_PLUGIN_ID);
  if (hasLegacy) {
    const result = run("agy", ["plugin", "uninstall", LEGACY_PLUGIN_ID]);
    if (result.status === 0 && result.stdout.trim()) console.log(result.stdout.trim());
  }
  if (existsSync(LEGACY_INSTALLED_PLUGIN_DIR)) {
    rmSync(LEGACY_INSTALLED_PLUGIN_DIR, { recursive: true, force: true });
  }
  rmSync(join(AGY_MCP_DIR, "omagy_state", "omagy_review_status.json"), { force: true });
}

function uninstall(args: string[]): void {
  const dryRun = args.includes("--dry-run");
  if (dryRun) {
    console.log(`DRY RUN agy plugin uninstall ${PLUGIN_ID}`);
    return;
  }
  const result = run("agy", ["plugin", "uninstall", PLUGIN_ID]);
  if (result.status !== 0) {
    console.error((result.stderr || result.stdout).trim());
    process.exitCode = 1;
    return;
  }
  if (result.stdout.trim()) console.log(result.stdout.trim());
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  try {
    if (!command || command === "help" || command === "--help" || command === "-h") return printHelp();
    if (command === "version" || command === "--version" || command === "-v") return console.log(packageVersion());
    if (command === "sync-plugin") return syncPlugin({ quiet: args.includes("--quiet") });
    if (command === "verify-plugin") {
      const checks = verifyPlugin({ runAgy: !args.includes("--no-agy") });
      if (!args.includes("--quiet")) printChecks(checks, shouldJson(args));
      if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
      return;
    }
    if (command === "doctor") return doctor(args);
    if (command === "install" || command === "setup") return install(args);
    if (command === "uninstall") return uninstall(args);
    if (command === "hook") return hookCommand(args);
    if (command === "hud") return hudCommand(args);
    if (command === "cancel") return cancelCommand(args);
    if (command === "question") return questionCommand(args);
    if (command === "analyze") return analyzeCommand(args);
    if (command === "explore") return exploreCommand(args);
    if (command === "tool-search") return toolSearchCommand(args);
    if (command === "migrate") return migrateCommand(args);
    if (command === "plugin") return pluginCommand(args);
    if (command === "skill") return skillCommand(args);
    if (command === "code-review") return codeReviewCommand(args);
    if (command === "artifact") return artifactCommand(args);
    if (command === "memory") return memoryCommand(args);
    if (command === "note") return noteCommand(args);
    if (command === "wiki") return wikiCommand(args);
    if (command === "trace") return traceCommand(args);
    if (command === "plan") return planCommand(args);
    if (command === "pipeline") return pipelineCommand(args);
    if (command === "autopilot") return autopilotCommand(args);
    if (command === "ralph") return ralphCommand(args);
    if (command === "autoresearch") return autoresearchCommand(args);
    if (command === "autoresearch-goal") return autoresearchGoalCommand(args);
    if (command === "performance-goal") return performanceGoalCommand(args);
    if (command === "ultragoal") return ultragoalCommand(args);
    if (command === "ultraqa") return ultraqaCommand(args);
    if (command === "mcp-serve") return mcpServeCommand(args);
    if (command === "state") return stateCommand(args);
    if (command === "workflow") return workflowCommand(args);
    if (command === "team") {
      await teamCommand(args);
      return;
    }
    throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    console.error(`omagy: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
