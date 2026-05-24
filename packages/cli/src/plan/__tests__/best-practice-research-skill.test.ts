import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = new URL("../../../../../..", import.meta.url).pathname;

async function readSkill(path: string): Promise<string> {
  return readFile(join(root, path, "best-practice-research", "SKILL.md"), "utf8");
}

test("best-practice-research skill exists as a bounded Omagy workflow wrapper", async () => {
  const content = await readSkill("skills");
  assert.match(content, /name: best-practice-research/);
  assert.match(content, /workflow wrapper/i);
  assert.match(content, /not a new research authority/i);
  assert.match(content, /does not replace the\s+researcher lane/i);
  assert.match(content, /\/omagy:ralplan/);
  assert.match(content, /\/omagy:deep-interview/);
  assert.match(content, /\/omagy:team/);
});

test("best-practice-research routes local facts and external evidence through Omagy surfaces", async () => {
  const content = await readSkill("skills");
  assert.match(content, /omagy explore --prompt "<narrow lookup>" --json/);
  assert.match(content, /Antigravity\/Omagy researcher lane/i);
  assert.match(content, /normal external\s+research path/i);
  assert.match(content, /official\/upstream URLs/i);
  assert.match(content, /Do not invent authority from memory/i);
});

test("best-practice-research preserves source quality and output contract", async () => {
  const content = await readSkill("skills");
  assert.match(content, /Prefer official documentation,\s+upstream source,\s+release notes,\s+changelogs,\s+standards,\s+and maintainer guidance/i);
  assert.match(content, /Include source URLs for material claims/i);
  assert.match(content, /State date\/version context/i);
  assert.match(content, /Flag stale,\s+conflicting,\s+undocumented,\s+or version-mismatched evidence/i);
  assert.match(content, /### Direct Recommendation/);
  assert.match(content, /### Evidence Used/);
  assert.match(content, /### Version \/ Date Context/);
  assert.match(content, /### Repo-Local Context/);
  assert.match(content, /### Boundaries \/ Non-goals/);
  assert.match(content, /### Handoff/);
});

test("best-practice-research handles current version-sensitive slash prompts", async () => {
  const content = await readSkill("skills");
  assert.match(content, /version-aware guidance/i);
  assert.match(content, /official recommendations/i);
  assert.match(content, /current best-practice claims/i);
  assert.match(content, /Do not invent authority from memory/i);
  assert.match(content, /Version \/ Date Context/i);
  assert.match(content, /Flag stale,\s+conflicting,\s+undocumented,\s+or version-mismatched evidence/i);
});

test("best-practice-research separates official evidence from recommendations and handoff", async () => {
  const content = await readSkill("skills");
  assert.match(content, /Official\/upstream: <source URL> - <what it establishes>/);
  assert.match(content, /Supplemental, if any: <source URL> - <why it is secondary>/);
  assert.match(content, /<what this research does not decide>/);
  assert.match(content, /<planning\/execution\/test implications>/);
  assert.match(content, /source-backed recommendation is reusable by the caller/i);
});

test("best-practice-research keeps dependency selection and implementation out of scope", async () => {
  const content = await readSkill("skills");
  assert.match(content, /whether to adopt,\s+replace,\s+upgrade,\s+or compare\s+dependencies/i);
  assert.match(content, /route back to `\/omagy:plan` with an explicit dependency\s+decision scope/i);
  assert.match(content, /does not choose the dependency/i);
  assert.match(content, /Stop and route upward if the task becomes dependency comparison,\s+broad\s+architecture,\s+or implementation/i);
});

test("best-practice-research plugin mirror matches canonical skill", async () => {
  const canonical = await readSkill("skills");
  const mirrored = await readSkill(join("plugin", "skills"));
  assert.equal(mirrored, canonical);
});
