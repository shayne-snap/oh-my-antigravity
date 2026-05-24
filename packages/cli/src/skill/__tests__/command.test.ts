import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

function omagy(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js"), ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("omagy skill list, show, search, and validate expose Omagy skill scopes", () => {
  const list = omagy(["skill", "list", "--json"]);
  assert.equal(list.status, 0, list.stderr || list.stdout);
  const listed = JSON.parse(list.stdout) as { skills?: Array<{ name?: string; scope?: string }> };
  assert.ok(listed.skills?.some((skill) => skill.name === "ai-slop-cleaner" && skill.scope === "source"));
  assert.ok(listed.skills?.some((skill) => skill.name === "skill" && skill.scope === "plugin"));

  const show = omagy(["skill", "show", "skill", "--json"]);
  assert.equal(show.status, 0, show.stderr || show.stdout);
  const shown = JSON.parse(show.stdout) as { skill?: string; matches?: Array<{ scope?: string; description?: string }> };
  assert.equal(shown.skill, "skill");
  assert.ok(shown.matches?.some((match) => match.scope === "source" && /Manage Omagy plugin skills/i.test(match.description ?? "")));

  const search = omagy(["skill", "search", "deslop", "--json"]);
  assert.equal(search.status, 0, search.stderr || search.stdout);
  const searched = JSON.parse(search.stdout) as { results?: Array<{ name?: string }> };
  assert.ok(searched.results?.some((result) => result.name === "ai-slop-cleaner"));

  const validate = omagy(["skill", "validate", "--json"]);
  assert.equal(validate.status, 0, validate.stderr || validate.stdout);
  const validated = JSON.parse(validate.stdout) as { ok?: boolean; missingInPlugin?: string[]; contentMismatches?: string[] };
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.missingInPlugin, []);
  assert.deepEqual(validated.contentMismatches, []);

  const sync = omagy(["skill", "sync", "--json"]);
  assert.equal(sync.status, 0, sync.stderr || sync.stdout);
  const synced = JSON.parse(sync.stdout) as { ok?: boolean; sourceCount?: number; pluginCount?: number };
  assert.equal(synced.ok, true);
  assert.equal(synced.sourceCount, synced.pluginCount);
});

test("omagy skill add, edit, and remove mutate source and plugin mirrors explicitly", async () => {
  const name = "zz-omagy-skill-test";
  const sourceDir = join(process.cwd(), "skills", name);
  const pluginDir = join(process.cwd(), "plugin", "skills", name);
  await rm(sourceDir, { recursive: true, force: true });
  await rm(pluginDir, { recursive: true, force: true });

  try {
    const add = omagy(["skill", "add", "--input", JSON.stringify({
      name,
      description: "Temporary skill for command tests",
      triggers: ["temporary", "skill-test"],
      argumentHint: "<target>",
    }), "--json"]);
    assert.equal(add.status, 0, add.stderr || add.stdout);
    assert.equal(existsSync(join(sourceDir, "SKILL.md")), true);
    assert.equal(existsSync(join(pluginDir, "SKILL.md")), true);

    const edit = omagy(["skill", "edit", name, "--input", JSON.stringify({
      description: "Updated temporary skill for command tests",
      triggers: ["updated"],
    }), "--json"]);
    assert.equal(edit.status, 0, edit.stderr || edit.stdout);
    const source = await readFile(join(sourceDir, "SKILL.md"), "utf8");
    const plugin = await readFile(join(pluginDir, "SKILL.md"), "utf8");
    assert.match(source, /Updated temporary skill/);
    assert.match(source, /"updated"/);
    assert.equal(plugin, source);

    const removeWithoutConfirmation = omagy(["skill", "remove", name, "--json"]);
    assert.ok(removeWithoutConfirmation.status !== 0);
    assert.match(removeWithoutConfirmation.stderr, /remove requires --yes/);
    assert.equal(existsSync(join(sourceDir, "SKILL.md")), true);

    const remove = omagy(["skill", "remove", name, "--yes", "--json"]);
    assert.equal(remove.status, 0, remove.stderr || remove.stdout);
    assert.equal(existsSync(sourceDir), false);
    assert.equal(existsSync(pluginDir), false);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(pluginDir, { recursive: true, force: true });
  }
});
