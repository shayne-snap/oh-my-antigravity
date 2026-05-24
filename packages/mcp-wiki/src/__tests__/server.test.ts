import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLegacyWikiDir, getWikiDir, isLegacyWikiFallbackActive, listPages, serializePage } from "../../../cli/src/wiki/storage.js";
import { WIKI_SCHEMA_VERSION } from "../../../cli/src/wiki/types.js";

process.env.OMAGY_MCP_WIKI_DISABLE_AUTO_START = "1";

const { buildWikiServerTools, handleWikiToolCall } = await import("../server.js");

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-mcp-wiki-${name}-`));
}

function textPayload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

test("wiki MCP exposes expected tools", () => {
  const names = buildWikiServerTools().map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "wiki_add",
    "wiki_delete",
    "wiki_ingest",
    "wiki_lint",
    "wiki_list",
    "wiki_query",
    "wiki_read",
    "wiki_refresh",
  ].sort());
});

test("wiki MCP writes canonical pages and reads them back", async () => {
  const cwd = await tempDir("write");
  try {
    const add = await handleWikiToolCall({ params: { name: "wiki_add", arguments: { workingDirectory: cwd, title: "Runtime Notes", content: "MCP-backed local wiki.", tags: ["runtime"], category: "reference" } } });
    assert.equal("isError" in add ? add.isError : false, false);
    assert.equal(existsSync(join(getWikiDir(cwd), "runtime-notes.md")), true);

    const read = await handleWikiToolCall({ params: { name: "wiki_read", arguments: { workingDirectory: cwd, page: "runtime-notes" } } });
    const page = textPayload(read) as { frontmatter?: { title?: string } };
    assert.equal(page.frontmatter?.title, "Runtime Notes");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wiki refresh leaves legacy fallback read-only", async () => {
  const cwd = await tempDir("legacy");
  try {
    writeLegacyPage(cwd, "Legacy Only", "legacy content");
    const response = await handleWikiToolCall({ params: { name: "wiki_refresh", arguments: { workingDirectory: cwd } } });
    const payload = textPayload(response) as { refreshed?: boolean; legacyFallback?: boolean };
    assert.equal(payload.refreshed, false);
    assert.equal(payload.legacyFallback, true);
    assert.equal(existsSync(getWikiDir(cwd)), false);
    assert.equal(isLegacyWikiFallbackActive(cwd), true);
    assert.deepEqual(listPages(cwd), ["legacy-only.md"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

function writeLegacyPage(root: string, title: string, content: string): void {
  const now = new Date().toISOString();
  const filename = `${title.toLowerCase().replace(/\s+/g, "-")}.md`;
  const legacyDir = getLegacyWikiDir(root);
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, filename), serializePage({
    filename,
    frontmatter: {
      title,
      tags: ["legacy"],
      created: now,
      updated: now,
      sources: [],
      links: [],
      category: "reference",
      confidence: "medium",
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: `\n# ${title}\n\n${content}\n`,
  }));
}
