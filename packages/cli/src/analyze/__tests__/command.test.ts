import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeCommand } from "../command.js";

async function withTempRepo<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "omagy-analyze-command-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    return await fn(cwd);
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
}

test("analyze command returns read-only contract with initial explore probe", async () => {
  await withTempRepo(async (cwd) => {
    await writeFile(join(cwd, "package.json"), "{\"name\":\"demo\"}\n", "utf8");
    let stdout = "";
    await analyzeCommand(["--prompt", "why is package metadata demo?", "--probe", "package.json", "--json"], {
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    });
    const parsed = JSON.parse(stdout) as {
      ok?: boolean;
      command?: string;
      mode?: string;
      question?: string;
      read_only?: boolean;
      evidence_labels?: string[];
      recommended_agy_lanes?: string[];
      explore_probe?: { ok?: boolean; command?: string; backend?: string };
      synthesis_contract?: { ranked?: boolean; evidence_vs_inference_required?: boolean };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, "omagy analyze");
    assert.equal(parsed.mode, "read-only-analysis");
    assert.equal(parsed.question, "why is package metadata demo?");
    assert.equal(parsed.read_only, true);
    assert.deepEqual(parsed.evidence_labels, ["Evidence", "Inference", "Unknown"]);
    assert.deepEqual(parsed.recommended_agy_lanes, ["explorer", "analyst"]);
    assert.equal(parsed.explore_probe?.ok, true);
    assert.equal(parsed.explore_probe?.command, "omagy explore");
    assert.equal(parsed.explore_probe?.backend, "local-fast-path");
    assert.equal(parsed.synthesis_contract?.ranked, true);
    assert.equal(parsed.synthesis_contract?.evidence_vs_inference_required, true);
  });
});

test("analyze command reports missing prompt", async () => {
  let stderr = "";
  let exitCode = 0;
  await analyzeCommand(["--json"], {
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    setExitCode: (code) => { exitCode = code; },
  });
  assert.equal(exitCode, 1);
  assert.match(stderr, /Missing prompt/);
});

test("analyze skill binds OMX contract to Omagy and agy surfaces", () => {
  const root = process.cwd();
  const canonical = readFileSync(join(root, "skills", "analyze", "SKILL.md"), "utf8");
  const plugin = readFileSync(join(root, "plugin", "skills", "analyze", "SKILL.md"), "utf8");
  assert.equal(plugin, canonical);
  assert.match(canonical, /# \/omagy:analyze/i);
  assert.match(canonical, /read-only by contract/i);
  assert.match(canonical, /omagy analyze --prompt "<question>" --json/i);
  assert.match(canonical, /Question-Aligned Synthesis/i);
  assert.match(canonical, /Start from the asked question, not a generic debugger template/i);
  assert.match(canonical, /Acceptable Evidence/i);
  assert.match(canonical, /Direct code paths, contracts, tests, generated artifacts, configs, or docs/i);
  assert.match(canonical, /Multiple independent files pointing to the same conclusion/i);
  assert.match(canonical, /Unsupported speculation is not evidence/i);
  assert.match(canonical, /Parallel Exploration And Team Escalation/i);
  assert.match(canonical, /Default to direct read-only analysis for simple questions/i);
  assert.match(canonical, /Use `\/omagy:team` only when the analysis needs durable coordination/i);
  assert.match(canonical, /Do not present `\/omagy:team` as the default analyze path/i);
  assert.match(canonical, /state-backed monitoring, terminal task evidence, and\s+shutdown evidence/i);
  assert.match(canonical, /Evidence.*Inference.*Unknown/is);
  assert.match(canonical, /agy-native read-only inspection/i);
  assert.match(canonical, /explorer` and `analyst`/i);
  assert.ok(!/\.codex\/skills/i.test(canonical));
  assert.ok(!/Codex-specific runtime APIs/i.test(canonical.replace(/instead\s+of\s+Codex-specific runtime APIs/i, "")));
});
