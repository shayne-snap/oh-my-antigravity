import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyMigration, detectMigration, type MigrationInput } from "../operations.js";

async function fixture(): Promise<{ root: string; input: MigrationInput }> {
  const root = await mkdtemp(join(tmpdir(), "omagy-migrate-"));
  const input = {
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
    geminiHome: join(root, "gemini"),
    antigravityIdeHome: join(root, "antigravity-ide"),
    cursorHome: join(root, "cursor"),
    agyHome: join(root, "agy"),
  };
  await mkdir(join(input.codexHome, "skills", "codex-review"), { recursive: true });
  await writeFile(join(input.codexHome, "skills", "codex-review", "SKILL.md"), "---\nname: codex-review\ndescription: Review from Codex.\n---\n# Codex Review\n", "utf8");
  await writeFile(
    join(input.codexHome, "config.toml"),
    [
      "[mcp_servers.codex_state]",
      'command = "node"',
      'args = ["/tmp/state-server.js"]',
      "enabled = true",
      "",
      "[mcp_servers.remote_docs]",
      'url = "https://example.com/mcp"',
      "",
      "[mcp_servers.remote_docs.http_headers]",
      '"X-Test" = "1"',
      '"enabled" = true',
      "",
    ].join("\n"),
    "utf8",
  );

  await mkdir(join(input.claudeHome, "skills", "claude-smoke"), { recursive: true });
  await writeFile(join(input.claudeHome, "skills", "claude-smoke", "SKILL.md"), "---\nname: claude-smoke\ndescription: Smoke from Claude.\n---\n# Claude Smoke\n", "utf8");
  await writeFile(join(root, ".claude.json"), JSON.stringify({ projects: { [root]: { mcpServers: { claude_state: { command: "node", args: ["/tmp/claude-state.js"], type: "stdio", env: {} } } } } }, null, 2), "utf8");

  await mkdir(join(input.geminiHome, "skills", "gemini-smoke"), { recursive: true });
  await writeFile(join(input.geminiHome, "skills", "gemini-smoke", "SKILL.md"), "---\nname: gemini-smoke\ndescription: Smoke from Gemini.\n---\n# Gemini Smoke\n", "utf8");
  await writeFile(join(input.geminiHome, "settings.json"), JSON.stringify({ mcpServers: { gemini_state: { command: "node", args: ["/tmp/gemini-state.js"] } } }, null, 2), "utf8");

  await mkdir(join(input.antigravityIdeHome, "global_skills", "ide-smoke"), { recursive: true });
  await writeFile(join(input.antigravityIdeHome, "global_skills", "ide-smoke", "SKILL.md"), "---\nname: ide-smoke\ndescription: Smoke from legacy IDE.\n---\n# IDE Smoke\n", "utf8");
  await writeFile(join(input.antigravityIdeHome, "mcp_config.json"), JSON.stringify({ mcpServers: { ide_only: { command: "node", args: ["/tmp/ide-only.js"] } } }, null, 2), "utf8");

  await mkdir(join(input.cursorHome, "skills", "cursor-user"), { recursive: true });
  await writeFile(join(input.cursorHome, "skills", "cursor-user", "SKILL.md"), "---\nname: cursor-user\ndescription: User Cursor skill.\n---\n# Cursor User\n", "utf8");
  await mkdir(join(input.cursorHome, "skills-cursor", "builtin"), { recursive: true });
  await writeFile(join(input.cursorHome, "skills-cursor", "builtin", "SKILL.md"), "---\nname: builtin\ndescription: Built-in Cursor skill.\n---\n# Builtin\n", "utf8");
  await writeFile(join(input.cursorHome, "mcp.json"), JSON.stringify({ mcpServers: { cursor_fetch: { command: "npx", args: ["mcp-fetch-server"] } } }, null, 2), "utf8");

  return { root, input };
}

test("detect finds source records and canonical items", async () => {
  const { input } = await fixture();
  const result = await detectMigration(input);

  assert.equal(result.ok, true);
  assert.equal(result.status, "ready");
  assert.equal(result.summary.sourceRecords, 11);
  assert.equal(result.summary.canonicalItems, 11);
  assert.equal(result.summary.applyable + result.summary.mergeable, 11);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.review_required.length, 0);
  assert.ok(result.sourceRecords.some((item) => item.kind === "skill" && item.targetName === "codex-review"));
  assert.ok(result.canonicalItems.some((item) => item.kind === "skill" && item.targetName === "cursor-user"));
  assert.ok(result.canonicalItems.some((item) => item.kind === "skill" && item.targetName === "ide-smoke"));
  assert.ok(result.canonicalItems.some((item) => item.kind === "mcp" && item.targetName === "codex-state"));
  assert.ok(result.canonicalItems.some((item) => item.kind === "mcp" && item.targetName === "ide-only"));
  assert.ok(result.canonicalItems.some((item) => item.kind === "mcp" && item.targetName === "remote-docs"));
  const remoteDocs = result.canonicalItems.find((item) => item.kind === "mcp" && item.targetName === "remote-docs");
  assert.deepEqual(remoteDocs?.kind === "mcp" ? remoteDocs.config : undefined, { headers: { "X-Test": "1" }, serverUrl: "https://example.com/mcp" });
  assert.ok(result.not_migratable.some((item) => item.source === "cursor" && item.name === "builtin" && /Cursor-managed/i.test(item.reason)));
});

test("apply writes canonical agy skills, MCP config, metadata, and is idempotent", async () => {
  const { input } = await fixture();
  const detect = await detectMigration(input);
  const first = await applyMigration({ ...input, applyToken: detect.applyToken });
  const secondDetect = await detectMigration(input);
  const second = await applyMigration({ ...input, applyToken: secondDetect.applyToken });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.ok(existsSync(join(input.agyHome!, "skills", "codex-review", "SKILL.md")));
  assert.ok(existsSync(join(input.agyHome!, "skills", "codex-review", ".omagy-migration.json")));
  assert.ok(existsSync(join(input.agyHome!, "omagy", "migrations", "applied.json")));

  const mcp = JSON.parse(await readFile(join(input.agyHome!, "mcp_config.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
  assert.ok(mcp.mcpServers?.["codex-state"]);
  assert.ok(mcp.mcpServers?.["claude-state"]);
  assert.ok(mcp.mcpServers?.["gemini-state"]);
  assert.ok(mcp.mcpServers?.["ide-only"]);
  assert.ok(mcp.mcpServers?.["cursor-fetch"]);
});

test("legacy Antigravity IDE global skill symlink is detected and applied", async () => {
  const { input, root } = await fixture();
  const realSkill = join(root, "shared-skills", "linked-skill");
  await mkdir(realSkill, { recursive: true });
  await writeFile(join(realSkill, "SKILL.md"), "---\nname: linked-skill\ndescription: Linked legacy IDE skill.\n---\n# Linked\n", "utf8");
  const fs = await import("node:fs") as unknown as { symlinkSync: (target: string, path: string) => void };
  fs.symlinkSync(realSkill, join(input.antigravityIdeHome!, "global_skills", "linked-skill"));

  const detect = await detectMigration(input);
  const linked = detect.canonicalItems.find((item) => item.kind === "skill" && item.targetName === "linked-skill");
  assert.equal(linked?.status, "applyable");
  assert.equal(linked?.sources[0]?.source, "antigravity-ide");

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(applied.applied.skills.includes("linked-skill"));
  assert.ok(existsSync(join(input.agyHome!, "skills", "linked-skill", "SKILL.md")));
});

test("host-specific skills are not migratable and include an explicit reason", async () => {
  const { input } = await fixture();
  await mkdir(join(input.codexHome!, "skills", "codex-runtime"), { recursive: true });
  await writeFile(
    join(input.codexHome!, "skills", "codex-runtime", "SKILL.md"),
    "---\nname: codex-runtime\ndescription: Codex runtime skill.\n---\nUse $ralph, omx_state, and .omx/context for this workflow.\n",
    "utf8",
  );

  const detect = await detectMigration(input);
  assert.ok(!detect.sourceRecords.some((item) => item.kind === "skill" && item.targetName === "codex-runtime"));
  assert.ok(detect.not_migratable.some((item) => item.kind === "skill" && item.name === "codex-runtime" && /host-specific/i.test(item.reason)));
});

test("apply removes previously migrated host-specific skills when unchanged", async () => {
  const { input } = await fixture();
  const targetDir = join(input.agyHome!, "skills", "codex-runtime");
  const content = "---\nname: codex-runtime\ndescription: Codex runtime skill.\n---\nUse $ralph and .omx/context.\n";
  await mkdir(join(input.codexHome!, "skills", "codex-runtime"), { recursive: true });
  await writeFile(join(input.codexHome!, "skills", "codex-runtime", "SKILL.md"), content, "utf8");
  await mkdir(targetDir, { recursive: true });
  await writeFile(join(targetDir, "SKILL.md"), content, "utf8");
  await writeFile(join(targetDir, ".omagy-migration.json"), JSON.stringify({ kind: "skill", fingerprint: "will-be-overwritten" }, null, 2), "utf8");

  const crypto = await import("node:crypto");
  const fingerprint = crypto.createHash("sha256").update(content).digest("hex");
  await writeFile(join(targetDir, ".omagy-migration.json"), JSON.stringify({ kind: "skill", fingerprint }, null, 2), "utf8");

  const detect = await detectMigration(input);
  assert.ok(detect.not_migratable.some((item) => item.kind === "skill" && item.name === "codex-runtime"));
  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(applied.applied.removedSkills.includes("codex-runtime"));
  assert.equal(existsSync(join(targetDir, "SKILL.md")), false);
});

test("apply requires current detect token before writing", async () => {
  const { input } = await fixture();

  let rejected = false;
  try {
    await applyMigration(input);
  } catch (error) {
    rejected = true;
    assert.match((error as Error).message, /requires the current applyToken/);
  }
  assert.equal(rejected, true);
  assert.equal(existsSync(join(input.agyHome!, "skills", "codex-review", "SKILL.md")), false);

  const detect = await detectMigration(input);
  assert.ok(detect.applyToken);
  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.equal(applied.ok, true);
  assert.ok(existsSync(join(input.agyHome!, "skills", "codex-review", "SKILL.md")));
});

test("apply removes equivalent MCP source aliases while writing canonical names", async () => {
  const { input } = await fixture();
  await mkdir(input.agyHome!, { recursive: true });
  await writeFile(
    join(input.agyHome!, "mcp_config.json"),
    JSON.stringify({ mcpServers: { codex_state: { command: "node", args: ["/tmp/state-server.js"] } } }, null, 2),
    "utf8",
  );

  const detect = await detectMigration(input);
  const codexState = detect.canonicalItems.find((item) => item.kind === "mcp" && item.targetName === "codex-state");
  assert.equal(codexState?.status, "applyable");

  await applyMigration({ ...input, applyToken: detect.applyToken });
  const mcp = JSON.parse(await readFile(join(input.agyHome!, "mcp_config.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
  assert.ok(mcp.mcpServers?.["codex-state"]);
  assert.equal(mcp.mcpServers?.codex_state, undefined);
  const effectiveMcp = JSON.parse(await readFile(join(input.geminiHome!, "config", "mcp_config.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
  assert.ok(effectiveMcp.mcpServers?.["codex-state"]);
  assert.equal(effectiveMcp.mcpServers?.codex_state, undefined);
});

test("existing unmanaged target skill is skipped while safe items apply", async () => {
  const { input } = await fixture();
  await mkdir(join(input.agyHome!, "skills", "codex-review"), { recursive: true });
  await writeFile(join(input.agyHome!, "skills", "codex-review", "SKILL.md"), "---\nname: codex-review\ndescription: User owned.\n---\n# User\n", "utf8");

  const detect = await detectMigration(input);
  assert.equal(detect.ok, true);
  assert.equal(detect.status, "partial");
  assert.equal(detect.summary.applyable + detect.summary.mergeable, detect.summary.canonicalItems - 1);
  assert.ok(detect.conflicts.some((conflict) => conflict.kind === "skill" && conflict.name === "codex-review"));

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(!applied.applied.skills.includes("codex-review"));
  assert.ok(applied.applied.skills.includes("claude-smoke"));
  assert.ok(existsSync(join(input.agyHome!, "mcp_config.json")));
  const targetSkill = await readFile(join(input.agyHome!, "skills", "codex-review", "SKILL.md"), "utf8");
  assert.match(targetSkill, /User owned/);
});

test("different existing MCP server config is skipped while other safe servers apply", async () => {
  const { input } = await fixture();
  await mkdir(input.agyHome!, { recursive: true });
  await writeFile(join(input.agyHome!, "mcp_config.json"), JSON.stringify({ mcpServers: { "codex-state": { command: "python", args: ["other.py"] } } }, null, 2), "utf8");

  const detect = await detectMigration(input);
  assert.equal(detect.status, "partial");
  assert.ok(detect.conflicts.some((conflict) => conflict.kind === "mcp" && conflict.name === "codex-state"));

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(!applied.applied.mcpServers.includes("codex-state"));
  assert.ok(applied.applied.mcpServers.includes("cursor-fetch"));
  const mcp = JSON.parse(await readFile(join(input.agyHome!, "mcp_config.json"), "utf8")) as { mcpServers?: Record<string, { command?: string }> };
  assert.equal(mcp.mcpServers?.["codex-state"]?.command, "python");
  assert.ok(mcp.mcpServers?.["cursor-fetch"]);
});

test("duplicate source MCP logical server with host-only differences is mergeable", async () => {
  const { input, root } = await fixture();
  await writeFile(join(root, ".claude.json"), JSON.stringify({ mcpServers: { "codex-state": { command: "node", args: ["/tmp/state-server.js"], type: "stdio", env: {} } } }, null, 2), "utf8");
  await writeFile(join(input.geminiHome!, "settings.json"), JSON.stringify({ mcpServers: { "codex-state": { command: "node", args: ["/tmp/state-server.js"] } } }, null, 2), "utf8");

  const detect = await detectMigration(input);
  const merged = detect.canonicalItems.find((item) => item.kind === "mcp" && item.targetName === "codex-state");
  assert.equal(merged?.status, "mergeable");
  assert.equal(merged?.sources.length, 3);
  assert.equal(detect.review_required.length, 0);

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(applied.applied.mcpServers.includes("codex-state"));
  const mcp = JSON.parse(await readFile(join(input.agyHome!, "mcp_config.json"), "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> };
  assert.deepEqual(mcp.mcpServers?.["codex-state"], { args: ["/tmp/state-server.js"], command: "node" });
});

test("same logical MCP with different effective config requires review and is not applied", async () => {
  const { input } = await fixture();
  await writeFile(join(input.cursorHome!, "mcp.json"), JSON.stringify({ mcpServers: { "codex-state": { command: "node", args: ["/tmp/different.js"] } } }, null, 2), "utf8");

  const detect = await detectMigration(input);
  assert.equal(detect.status, "partial");
  assert.ok(detect.review_required.some((item) => item.kind === "mcp" && item.targetName === "codex-state" && /different effective config/i.test(item.reason ?? "")));

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(!applied.applied.mcpServers.includes("codex-state"));
  assert.ok(applied.applied.mcpServers.includes("gemini-state"));
});

test("duplicate source skills with same content merge, different content requires review", async () => {
  const { input } = await fixture();
  await mkdir(join(input.claudeHome!, "skills", "shared"), { recursive: true });
  await mkdir(join(input.geminiHome!, "skills", "shared"), { recursive: true });
  const sharedContent = "---\nname: shared\ndescription: Shared skill.\n---\n# Shared\n";
  await writeFile(join(input.claudeHome!, "skills", "shared", "SKILL.md"), sharedContent, "utf8");
  await writeFile(join(input.geminiHome!, "skills", "shared", "SKILL.md"), sharedContent, "utf8");
  await mkdir(join(input.codexHome!, "skills", "needs-review"), { recursive: true });
  await mkdir(join(input.cursorHome!, "skills", "needs-review"), { recursive: true });
  await writeFile(join(input.codexHome!, "skills", "needs-review", "SKILL.md"), "---\nname: needs-review\ndescription: Codex copy.\n---\n# A\n", "utf8");
  await writeFile(join(input.cursorHome!, "skills", "needs-review", "SKILL.md"), "---\nname: needs-review\ndescription: Cursor copy.\n---\n# B\n", "utf8");

  const detect = await detectMigration(input);
  const shared = detect.canonicalItems.find((item) => item.kind === "skill" && item.targetName === "shared");
  assert.equal(shared?.status, "mergeable");
  assert.equal(shared?.sources.length, 2);
  assert.ok(detect.review_required.some((item) => item.kind === "skill" && item.targetName === "needs-review"));

  const applied = await applyMigration({ ...input, applyToken: detect.applyToken });
  assert.ok(applied.applied.skills.includes("shared"));
  assert.ok(!applied.applied.skills.includes("needs-review"));
});
