import {
  addPluginIndex,
  doctorPlugin,
  installPlugin,
  listPluginIndexes,
  listPlugins,
  planPluginInstall,
  planPluginRemove,
  removePlugin,
  resolveIndexInstallTarget,
  searchPluginIndex,
  validatePluginPath,
  type PluginInput,
} from "./operations.js";

type JsonObject = Record<string, unknown>;

export interface PluginCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy plugin <list|show|doctor|install|remove|validate|index> [args] [--input <json>] [--json]

Examples:
  omagy plugin list --json
  omagy plugin doctor omagy --json
  omagy plugin install ./plugin --json
  omagy plugin install ./plugin --confirm-token <token> --json
  omagy plugin remove omagy --json
  omagy plugin remove omagy --confirm-token <token> --json
  omagy plugin index add official ./plugins.json --json
  omagy plugin index search review --json
`;

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): PluginInput {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--input must be a JSON object");
  return parsed as PluginInput;
}

function positional(args: string[]): string[] {
  const skipNext = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input" || args[i] === "--confirm-token") skipNext.add(i + 1);
  }
  return args.filter((arg, index) => !arg.startsWith("--") && !skipNext.has(index));
}

function withConfirmToken(input: PluginInput, args: string[]): PluginInput {
  const pos = positional(args);
  const confirmIndex = pos.indexOf("confirm");
  return { ...input, confirmToken: findArg(args, "--confirm-token") ?? (confirmIndex >= 0 ? pos[confirmIndex + 1] : undefined) ?? input.confirmToken };
}

function renderList(result: Awaited<ReturnType<typeof listPlugins>>): string {
  if (result.plugins.length === 0) return "No Antigravity plugins are installed.\n";
  return result.plugins.map((plugin) => {
    const enabled = plugin.enabled ? "enabled" : "disabled";
    const version = plugin.version ? ` ${plugin.version}` : "";
    return `${plugin.name}${version}\t${enabled}\tskills=${plugin.components.skills} agents=${plugin.components.agents} mcp=${plugin.components.mcpServers} hooks=${plugin.components.hooks}`;
  }).join("\n") + "\n";
}

function renderInstallPlan(plan: Awaited<ReturnType<typeof planPluginInstall>>): string {
  const lines = [
    `Plugin install plan: ${plan.plugin.name}${plan.plugin.version ? ` ${plan.plugin.version}` : ""}`,
    `Status: ${plan.status}`,
    `Source: ${plan.source.original}`,
    `Target: ${plan.target.installedDir}`,
    `Components: skills=${plan.components.skills}, agents=${plan.components.agents}, rules=${plan.components.rules}, mcpServers=${plan.components.mcpServers}, hooks=${plan.components.hooks}, docs=${plan.components.docs}`,
    `Validation: ${plan.validation.ok ? "pass" : "fail"} - ${plan.validation.message}`,
  ];
  if (plan.risks.length > 0) lines.push(`Risks: ${plan.risks.join("; ")}`);
  if (plan.conflicts.length > 0) lines.push(`Conflicts: ${plan.conflicts.join("; ")}`);
  lines.push("No files have been written.");
  if (plan.confirmToken) {
    lines.push(
      "",
      "To confirm, copy and run one of these commands:",
      `/omagy:plugin install ${plan.source.original} confirm ${plan.confirmToken}`,
      `omagy plugin install ${plan.source.original} --confirm-token ${plan.confirmToken}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderRemovePlan(plan: Awaited<ReturnType<typeof planPluginRemove>>): string {
  if (!plan.plugin) return `Plugin remove blocked: ${plan.conflicts.join("; ")}\n`;
  const lines = [
    `Plugin remove plan: ${plan.plugin.name}${plan.plugin.version ? ` ${plan.plugin.version}` : ""}`,
    `Status: ${plan.status}`,
    `Installed dir: ${plan.plugin.installedDir}`,
    `Metadata: ${plan.plugin.metadataPath ?? "(none)"}`,
    "No files have been removed.",
  ];
  if (plan.confirmToken) {
    lines.push(
      "",
      "To confirm, copy and run one of these commands:",
      `/omagy:plugin remove ${plan.plugin.name} confirm ${plan.confirmToken}`,
      `omagy plugin remove ${plan.plugin.name} --confirm-token ${plan.confirmToken}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderDoctor(result: Awaited<ReturnType<typeof doctorPlugin>>): string {
  return [`Plugin doctor: ${result.name}`, ...result.checks.map((check) => `${check.status.toUpperCase()} ${check.name}: ${check.message}`)].join("\n") + "\n";
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function pluginNamesHint(plugins: Array<{ name: string }>): string {
  if (plugins.length === 0) return "No plugins are installed.";
  return `Available plugins: ${plugins.map((plugin) => plugin.name).join(", ")}`;
}

function stripConfirmArgs(args: string[]): string[] {
  const confirmIndex = args.indexOf("confirm");
  return confirmIndex >= 0 ? args.slice(0, confirmIndex) : args;
}

export async function pluginCommand(args: string[], deps: PluginCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const [action = "", ...rest] = args;
  if (!action || action === "help" || action === "--help" || action === "-h") {
    stdout.write(USAGE);
    return;
  }

  let input: PluginInput;
  try {
    input = withConfirmToken(parseInput(findArg(rest, "--input")), rest);
  } catch (error) {
    stderr.write(`omagy plugin: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  try {
    const pos = stripConfirmArgs(positional(rest));
    if (action === "list") {
      const result = await listPlugins(input);
      stdout.write(shouldJson(rest) ? renderJson(result) : renderList(result));
      return;
    }
    if (action === "show") {
      const name = pos[0] ?? input.name ?? "";
      const result = await listPlugins(input);
      const plugin = result.plugins.find((item) => item.name === name);
      if (!plugin) throw new Error(`${name ? `plugin not found: ${name}. ` : "plugin name is required. "}${pluginNamesHint(result.plugins)}`);
      stdout.write(shouldJson(rest) ? renderJson({ ok: true, command: "omagy plugin show", plugin }) : `${JSON.stringify(plugin, null, 2)}\n`);
      return;
    }
    if (action === "doctor") {
      const name = pos[0] ?? input.name ?? "";
      if (!name) {
        const result = await listPlugins(input);
        throw new Error(`plugin name is required. ${pluginNamesHint(result.plugins)}`);
      }
      const result = await doctorPlugin(name, input);
      stdout.write(shouldJson(rest) ? renderJson(result) : renderDoctor(result));
      if (!result.ok) setExitCode(1);
      return;
    }
    if (action === "install") {
      const target = pos[0] ?? input.target ?? "";
      if (input.confirmToken) {
        const result = await installPlugin(target, input);
        stdout.write(shouldJson(rest) ? renderJson(result) : `Plugin installed: ${result.installed.name}\n`);
      } else {
        const plan = await planPluginInstall(target, input);
        stdout.write(shouldJson(rest) ? renderJson(plan) : renderInstallPlan(plan));
        if (!plan.ok) setExitCode(1);
      }
      return;
    }
    if (action === "remove") {
      const name = pos[0] ?? input.name ?? "";
      if (!name) {
        const result = await listPlugins(input);
        throw new Error(`plugin name is required. ${pluginNamesHint(result.plugins)}`);
      }
      if (input.confirmToken) {
        const result = await removePlugin(name, input);
        stdout.write(shouldJson(rest) ? renderJson(result) : `Plugin removed: ${result.removed.name}\n`);
      } else {
        const plan = await planPluginRemove(name, input);
        stdout.write(shouldJson(rest) ? renderJson(plan) : renderRemovePlan(plan));
        if (!plan.ok) setExitCode(1);
      }
      return;
    }
    if (action === "validate") {
      const target = pos[0] ?? input.target ?? "";
      const result = await validatePluginPath(target);
      stdout.write(shouldJson(rest) ? renderJson(result) : `${result.validation.message}\n`);
      if (!result.ok) setExitCode(1);
      return;
    }
    if (action === "index") {
      const [sub = "", ...indexArgs] = pos;
      if (sub === "add") {
        const result = await addPluginIndex(indexArgs[0] ?? input.indexName ?? "", indexArgs[1] ?? input.indexUrl ?? "", input);
        stdout.write(shouldJson(rest) ? renderJson(result) : `Plugin index added: ${indexArgs[0] ?? input.indexName}\n`);
        return;
      }
      if (sub === "list") {
        const result = await listPluginIndexes(input);
        stdout.write(shouldJson(rest) ? renderJson(result) : result.indexes.map((item) => `${item.name}\t${item.url}`).join("\n") + "\n");
        return;
      }
      if (sub === "search") {
        const query = indexArgs.join(" ") || input.query || "";
        const result = await searchPluginIndex(query, input);
        stdout.write(shouldJson(rest) ? renderJson(result) : result.results.map((item) => `${item.index}/${item.name}\t${item.description ?? ""}`).join("\n") + "\n");
        return;
      }
      if (sub === "install") {
        const ref = indexArgs[0] ?? input.target ?? "";
        const target = await resolveIndexInstallTarget(ref, input);
        if (input.confirmToken) {
          const result = await installPlugin(target, input);
          stdout.write(shouldJson(rest) ? renderJson(result) : `Plugin installed: ${result.installed.name}\n`);
        } else {
          const plan = await planPluginInstall(target, input);
          stdout.write(shouldJson(rest) ? renderJson({ ...plan, indexRef: ref }) : renderInstallPlan(plan));
        }
        return;
      }
      throw new Error("unknown plugin index action");
    }
    throw new Error(`unknown plugin action: ${action}`);
  } catch (error) {
    const typed = error as Error & { plan?: unknown; confirmationRequired?: boolean };
    if (typed.confirmationRequired && shouldJson(rest)) {
      stdout.write(renderJson({ ok: false, status: "confirmation_required", error: typed.message, plan: typed.plan }));
    } else {
      stderr.write(`omagy plugin: ${typed.message}\n`);
    }
    setExitCode(1);
  }
}
