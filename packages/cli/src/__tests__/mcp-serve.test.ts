import assert from "node:assert/strict";
import test from "node:test";
import { mcpServeCommand, normalizeMcpServeTarget } from "../mcp-serve.js";

test("mcp serve target normalization accepts state aliases", () => {
  assert.equal(normalizeMcpServeTarget("state"), "state");
  assert.equal(normalizeMcpServeTarget("state-server"), "state");
  assert.equal(normalizeMcpServeTarget("state-server.js"), "state");
  assert.equal(normalizeMcpServeTarget("memory"), "memory");
  assert.equal(normalizeMcpServeTarget("memory-server"), "memory");
  assert.equal(normalizeMcpServeTarget("memory-server.js"), "memory");
  assert.equal(normalizeMcpServeTarget("wiki"), "wiki");
  assert.equal(normalizeMcpServeTarget("wiki-server"), "wiki");
  assert.equal(normalizeMcpServeTarget("wiki-server.js"), "wiki");
  assert.equal(normalizeMcpServeTarget("trace"), "trace");
  assert.equal(normalizeMcpServeTarget("trace-server"), "trace");
  assert.equal(normalizeMcpServeTarget("trace-server.js"), "trace");
});

test("mcp serve sets entrypoint marker before loading target", async () => {
  const env: NodeJS.ProcessEnv = {};
  const loaded: string[] = [];
  await mcpServeCommand(["state"], {
    env,
    keepProcessAlive: false,
    loaders: {
      state: async () => {
        loaded.push(env.OMAGY_MCP_ENTRYPOINT_MARKER ?? "missing");
      },
    },
  });
  assert.equal(env.OMAGY_MCP_ENTRYPOINT_MARKER, "state-server.js");
  assert.deepEqual(loaded, ["state-server.js"]);
});

test("mcp serve sets memory entrypoint marker before loading memory target", async () => {
  const env: NodeJS.ProcessEnv = {};
  const loaded: string[] = [];
  await mcpServeCommand(["memory"], {
    env,
    keepProcessAlive: false,
    loaders: {
      memory: async () => {
        loaded.push(env.OMAGY_MCP_ENTRYPOINT_MARKER ?? "missing");
      },
    },
  });
  assert.equal(env.OMAGY_MCP_ENTRYPOINT_MARKER, "memory-server.js");
  assert.deepEqual(loaded, ["memory-server.js"]);
});

test("mcp serve sets wiki entrypoint marker before loading wiki target", async () => {
  const env: NodeJS.ProcessEnv = {};
  const loaded: string[] = [];
  await mcpServeCommand(["wiki"], {
    env,
    keepProcessAlive: false,
    loaders: {
      wiki: async () => {
        loaded.push(env.OMAGY_MCP_ENTRYPOINT_MARKER ?? "missing");
      },
    },
  });
  assert.equal(env.OMAGY_MCP_ENTRYPOINT_MARKER, "wiki-server.js");
  assert.deepEqual(loaded, ["wiki-server.js"]);
});

test("mcp serve sets trace entrypoint marker before loading trace target", async () => {
  const env: NodeJS.ProcessEnv = {};
  const loaded: string[] = [];
  await mcpServeCommand(["trace"], {
    env,
    keepProcessAlive: false,
    loaders: {
      trace: async () => {
        loaded.push(env.OMAGY_MCP_ENTRYPOINT_MARKER ?? "missing");
      },
    },
  });
  assert.equal(env.OMAGY_MCP_ENTRYPOINT_MARKER, "trace-server.js");
  assert.deepEqual(loaded, ["trace-server.js"]);
});

test("mcp serve rejects unknown targets before setting marker", async () => {
  const env: NodeJS.ProcessEnv = {};
  let failed = false;
  try {
    await mcpServeCommand(["unknown"], { env, keepProcessAlive: false });
  } catch (error) {
    failed = /Unknown MCP target/.test((error as Error).message);
  }
  assert.equal(failed, true);
  assert.equal(env.OMAGY_MCP_ENTRYPOINT_MARKER, undefined);
});
