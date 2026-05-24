import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  addPluginIndex,
  doctorPlugin,
  installPlugin,
  listPlugins,
  planPluginInstall,
  planPluginRemove,
  removePlugin,
  resolveIndexInstallTarget,
  searchPluginIndex,
  validatePluginPath,
  type CommandRunner,
  type PluginInput,
} from "../operations.js";

async function pluginFixture(): Promise<{ root: string; pluginDir: string; input: PluginInput; calls: string[]; run: CommandRunner }> {
  const root = await mkdtemp(join(tmpdir(), "omagy-plugin-"));
  const pluginDir = join(root, "sample-plugin");
  const input = { agyHome: join(root, "agy") };
  await mkdir(join(pluginDir, "skills", "sample"), { recursive: true });
  await mkdir(join(pluginDir, "agents"), { recursive: true });
  await mkdir(join(pluginDir, "rules"), { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
    name: "sample",
    version: "1.2.3",
    description: "Sample plugin",
    skills: "./skills/",
    agents: "./agents/",
    rules: "./rules/",
    hooks: "./hooks/hooks.json",
    mcpServers: "./mcp_config.json",
  }, null, 2), "utf8");
  await writeFile(join(pluginDir, "skills", "sample", "SKILL.md"), "---\nname: sample\ndescription: Sample.\n---\n# Sample\n", "utf8");
  await mkdir(join(pluginDir, "hooks"), { recursive: true });
  await writeFile(join(pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks: [{ event: "Stop", command: "node hook.js" }] }), "utf8");
  await writeFile(join(pluginDir, "mcp_config.json"), JSON.stringify({ mcpServers: { sample: { command: "node", args: ["server.js"] } } }), "utf8");

  const calls: string[] = [];
  const run: CommandRunner = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command === "agy" && args[0] === "plugin" && args[1] === "install") {
      return { status: 0, stdout: "installed", stderr: "" };
    }
    if (command === "agy" && args[0] === "plugin" && args[1] === "enable") {
      awaitInstallSideEffect(input.agyHome!, "sample", pluginDir);
      return { status: 0, stdout: "enabled", stderr: "" };
    }
    if (command === "agy" && args[0] === "plugin" && args[1] === "disable") {
      return { status: 0, stdout: "disabled", stderr: "" };
    }
    if (command === "agy" && args[0] === "plugin" && args[1] === "uninstall") {
      return { status: 0, stdout: "uninstalled", stderr: "" };
    }
    if (command === "agy" && args[0] === "plugin" && args[1] === "validate") {
      return { status: 0, stdout: "[ok] plugin", stderr: "" };
    }
    return { status: 0, stdout: "ok", stderr: "" };
  };
  return { root, pluginDir, input, calls, run };
}

function awaitInstallSideEffect(agyHome: string, name: string, sourceDir: string): void {
  const target = join(agyHome, "plugins", name);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(sourceDir, target, { recursive: true });
  writeFileSync(join(agyHome, "import_manifest.json"), JSON.stringify({ imports: [{ name, source: "local-install", importedAt: "now" }] }, null, 2));
}

test("local install plans summarize plugin and require token before writing", async () => {
  const { pluginDir, input, run } = await pluginFixture();
  const plan = await planPluginInstall(pluginDir, input, { run });

  assert.equal(plan.ok, true);
  assert.equal(plan.status, "confirmation_required");
  assert.equal(plan.plugin.name, "sample");
  assert.equal(plan.components.skills, 1);
  assert.equal(plan.components.hooks, 1);
  assert.equal(plan.components.mcpServers, 1);
  assert.ok(plan.risks.includes("plugin contains hooks"));
  assert.ok(plan.confirmToken);
  assert.equal(existsSync(plan.target.metadataPath), false);

  let rejected = false;
  try {
    await installPlugin(pluginDir, input, { run });
  } catch (error) {
    rejected = true;
    assert.match((error as Error).message, /confirmToken/);
  }
  assert.equal(rejected, true);
});

test("install with token delegates to agy and writes metadata", async () => {
  const { pluginDir, input, calls, run } = await pluginFixture();
  const plan = await planPluginInstall(pluginDir, input, { run });
  const result = await installPlugin(pluginDir, { ...input, confirmToken: plan.confirmToken }, { run });

  assert.equal(result.ok, true);
  assert.ok(calls.some((call) => call.startsWith("agy plugin install")));
  assert.ok(calls.some((call) => call === "agy plugin enable sample"));
  assert.ok(existsSync(result.installed.metadataPath));
  assert.equal(result.doctor.ok, true);
});

test("list doctor and remove use installed metadata and token gate", async () => {
  const { pluginDir, input, run } = await pluginFixture();
  const installPlan = await planPluginInstall(pluginDir, input, { run });
  await installPlugin(pluginDir, { ...input, confirmToken: installPlan.confirmToken }, { run });

  const list = await listPlugins(input);
  assert.ok(list.plugins.some((plugin) => plugin.name === "sample" && plugin.enabled));
  const doctor = await doctorPlugin("sample", input, { run });
  assert.equal(doctor.ok, true);

  const removePlan = await planPluginRemove("sample", input);
  assert.ok(removePlan.confirmToken);
  await assertRejectsToken(() => removePlugin("sample", input, { run }));
  const removed = await removePlugin("sample", { ...input, confirmToken: removePlan.confirmToken }, { run });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed.metadataRemoved, true);
});

test("validate and index search/install target resolution work", async () => {
  const { root, pluginDir, input, run } = await pluginFixture();
  const validated = await validatePluginPath(pluginDir, { run });
  assert.equal(validated.ok, true);

  const indexPath = join(root, "plugins.json");
  await writeFile(indexPath, JSON.stringify({ plugins: [{ name: "sample", description: "Review helper", source: pluginDir, tags: ["review"] }] }, null, 2), "utf8");
  await addPluginIndex("local", indexPath, input);
  const search = await searchPluginIndex("review", input);
  assert.equal(search.results[0]?.name, "sample");
  const target = await resolveIndexInstallTarget("local/sample", input);
  assert.equal(target, pluginDir);
});

test("github plugin urls without git suffix and gemini-extension manifests are supported", async () => {
  const root = await mkdtemp(join(tmpdir(), "omagy-plugin-github-"));
  const input = { agyHome: join(root, "agy") };
  const calls: string[] = [];
  const run: CommandRunner = (command, args, options) => {
    calls.push([command, ...args].join(" "));
    if (command === "git" && args[0] === "clone") {
      const cloneTarget = args[4];
      mkdirSync(join(cloneTarget, "skills", "sample"), { recursive: true });
      writeFileSync(join(cloneTarget, "gemini-extension.json"), JSON.stringify({
        name: "github-sample",
        version: "0.1.0",
        description: "GitHub extension sample",
      }, null, 2));
      writeFileSync(join(cloneTarget, "skills", "sample", "SKILL.md"), "---\nname: sample\ndescription: Sample.\n---\n# Sample\n");
      return { status: 0, stdout: "cloned", stderr: "" };
    }
    if (command === "git" && args[0] === "rev-parse") {
      assert.ok(options?.cwd);
      return { status: 0, stdout: "abc123\n", stderr: "" };
    }
    if (command === "agy" && args[0] === "plugin" && args[1] === "validate") {
      return { status: 0, stdout: "[ok] plugin", stderr: "" };
    }
    return { status: 0, stdout: "ok", stderr: "" };
  };

  const plan = await planPluginInstall("https://github.com/example/github-sample", input, { run });

  assert.equal(plan.ok, true);
  assert.equal(plan.source.type, "git");
  assert.equal(plan.source.gitUrl, "https://github.com/example/github-sample");
  assert.equal(plan.source.commit, "abc123");
  assert.equal(plan.plugin.name, "github-sample");
  assert.equal(plan.plugin.version, "0.1.0");
  assert.equal(plan.components.skills, 1);
  assert.ok(plan.confirmToken);
  assert.ok(calls.some((call) => call.startsWith("git clone --depth 1 https://github.com/example/github-sample ")));
});

async function assertRejectsToken(fn: () => Promise<unknown>): Promise<void> {
  let rejected = false;
  try {
    await fn();
  } catch (error) {
    rejected = true;
    assert.match((error as Error).message, /confirmToken/);
  }
  assert.equal(rejected, true);
}
