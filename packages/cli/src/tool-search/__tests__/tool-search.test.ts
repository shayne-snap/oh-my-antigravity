import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeToolSearchOperation } from "../operations.js";

async function fixtureAgyHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omagy-tool-search-"));
  await mkdir(join(root, "mcp", "git"), { recursive: true });
  await mkdir(join(root, "mcp", "broken"), { recursive: true });
  await writeFile(
    join(root, "mcp", "git", "git_status.json"),
    JSON.stringify({
      name: "git_status",
      description: "Show the working tree status.",
      parameters: {
        type: "object",
        properties: {
          directory: { type: "string" },
        },
      },
    }),
    "utf8",
  );
  await writeFile(join(root, "mcp", "broken", "bad.json"), "{", "utf8");
  return root;
}

test("tool search reads agy MCP cache descriptors", async () => {
  const agyHome = await fixtureAgyHome();
  const result = await executeToolSearchOperation({ agyHome, scope: "agy-cache", query: "git status" });

  assert.equal(result.ok, true);
  assert.equal(result.command, "omagy tool-search");
  assert.equal(result.count, 1);
  assert.equal(result.tools[0]?.server, "git");
  assert.equal(result.tools[0]?.name, "git_status");
  assert.equal(result.tools[0]?.source, "agy-cache");
  assert.match(result.warnings.join("\n"), /skipped invalid tool descriptor/);
});

test("tool search filters by parameter keys and enforces limit", async () => {
  const agyHome = await fixtureAgyHome();
  const result = await executeToolSearchOperation({ agyHome, scope: "agy-cache", query: "directory", limit: 1 });

  assert.equal(result.count, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0]?.name, "git_status");
});

test("tool search exposes Omagy MCP tools without starting stdio servers", async () => {
  const result = await executeToolSearchOperation({ scope: "omagy-mcp", query: "workflow status", limit: 10 });

  assert.equal(result.ok, true);
  assert.equal(result.tools.some((tool) => tool.name === "omagy_workflow_status"), true);
  assert.equal(result.tools.every((tool) => tool.source === "omagy-mcp"), true);
});

test("tool search validates scope and limit", async () => {
  let scopeError = "";
  try {
    await executeToolSearchOperation({ scope: "bad" });
  } catch (error) {
    scopeError = (error as Error).message;
  }
  assert.match(scopeError, /scope must be one of/);

  let limitError = "";
  try {
    await executeToolSearchOperation({ limit: 0 });
  } catch (error) {
    limitError = (error as Error).message;
  }
  assert.match(limitError, /limit must be a positive integer/);
});
