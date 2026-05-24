import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensureRalphProgressLedger,
  readRalphProgressLedger,
  recordRalphProgressEntry,
  recordRalphVisualFeedback,
  resolveRalphProgressPath,
} from "../persistence.js";

async function tempDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `omagy-ralph-progress-${name}-`));
}

test("Ralph progress ledger is created as canonical schema v2 JSON", async () => {
  const cwd = await tempDir("ensure");
  try {
    const result = await ensureRalphProgressLedger(cwd);
    assert.equal(result.path, join(cwd, ".omagy", "state", "ralph-progress.json"));
    assert.equal(result.ledger.schema_version, 2);
    assert.deepEqual(result.ledger.entries, []);
    const raw = await readFile(result.path, "utf8");
    assert.match(raw, /"schema_version": 2/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Ralph progress entry appends to the canonical ledger", async () => {
  const cwd = await tempDir("record");
  try {
    const result = await recordRalphProgressEntry(cwd, {
      kind: "verification",
      status: "pass",
      summary: "npm test passed",
      command: "npm test",
      evidence: ["179 tests passed"],
      phase: "verifying",
    });
    assert.equal(result.summary.entry_count, 1);
    assert.equal(result.entry.kind, "verification");
    const ledger = await readRalphProgressLedger(cwd);
    assert.equal(ledger.entries[0]?.summary, "npm test passed");
    assert.equal(ledger.entries[0]?.command, "npm test");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Ralph progress read recovers from corrupt JSON without legacy migration", async () => {
  const cwd = await tempDir("corrupt");
  try {
    const path = resolveRalphProgressPath(cwd);
    await writeFile(path, "{not json", "utf8").catch(async () => {
      await ensureRalphProgressLedger(cwd);
      await writeFile(path, "{not json", "utf8");
    });
    const ledger = await readRalphProgressLedger(cwd);
    assert.equal(ledger.schema_version, 2);
    assert.deepEqual(ledger.entries, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Ralph visual feedback records threshold and bounded next actions", async () => {
  const cwd = await tempDir("visual");
  try {
    const result = await recordRalphVisualFeedback(cwd, {
      score: 88,
      verdict: "watch",
      category_match: true,
      differences: ["button spacing differs"],
      suggestions: ["tighten spacing"],
      threshold: 90,
      reasoning: "close but not exact",
    });
    assert.equal(result.summary.visual_feedback_count, 1);
    assert.equal(result.feedback.passes_threshold, false);
    assert.deepEqual(result.feedback.next_actions, ["tighten spacing", "Resolve difference: button spacing differs"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
