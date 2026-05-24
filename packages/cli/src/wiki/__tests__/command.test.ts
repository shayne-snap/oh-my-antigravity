import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeWikiOperation, wikiCommand } from "../command.js";
import { getWikiDir, titleToSlug } from "../storage.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-wiki-${name}-`));
}

test("wiki ingest creates canonical page, index, and log under omagy_wiki", async () => {
  const cwd = await tempDir("ingest");
  try {
    const result = await executeWikiOperation("wiki_ingest", {
      workingDirectory: cwd,
      title: "Auth Architecture",
      content: "Use token rotation and [[Session Store]].",
      tags: ["auth", "architecture"],
      category: "architecture",
      confidence: "high",
    }) as { created?: string[]; totalAffected?: number };
    assert.deepEqual(result.created, ["auth-architecture.md"]);
    assert.equal(result.totalAffected, 1);
    assert.equal(existsSync(join(getWikiDir(cwd), "auth-architecture.md")), true);
    assert.match(await readFile(join(getWikiDir(cwd), "index.md"), "utf8"), /Auth Architecture/);
    assert.match(await readFile(join(getWikiDir(cwd), "log.md"), "utf8"), /ingest/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wiki query supports CJK token matches", async () => {
  const cwd = await tempDir("query");
  try {
    await executeWikiOperation("wiki_ingest", {
      workingDirectory: cwd,
      title: "发布流程",
      content: "发布前必须运行验证并记录 release note。",
      tags: ["发布", "流程"],
      category: "convention",
    });
    const matches = await executeWikiOperation("wiki_query", { workingDirectory: cwd, query: "发布验证" }) as Array<{ page: { filename: string } }>;
    assert.equal(matches[0]?.page.filename, titleToSlug("发布流程"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("wiki command reads pages through JSON CLI surface", async () => {
  const cwd = await tempDir("command");
  const stdout: string[] = [];
  try {
    await wikiCommand(["wiki_add", "--input", JSON.stringify({ workingDirectory: cwd, title: "Decision Log", content: "Use CLI-first wiki.", category: "decision", tags: ["decision"] }), "--json"], {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
    });
    await wikiCommand(["wiki_read", "--input", JSON.stringify({ workingDirectory: cwd, page: "decision-log" }), "--json"], {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
    });
    const page = JSON.parse(stdout.at(-1) ?? "{}") as { frontmatter?: { title?: string }; content?: string };
    assert.equal(page.frontmatter?.title, "Decision Log");
    assert.match(page.content ?? "", /CLI-first wiki/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
