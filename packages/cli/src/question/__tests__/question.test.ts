import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeQuestionInput } from "../types.js";
import { runDeepInterviewQuestion } from "../deep-interview.js";
import type { OmagyQuestionProcessRunner } from "../client.js";

function tempWorkdir(name: string): string {
  return join(process.cwd(), ".tmp", "question-tests", `${name}-${randomUUID()}`);
}

async function withWorkdir<T>(name: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = tempWorkdir(name);
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function omagyBin(): string {
  return join(process.cwd(), "dist", "packages", "cli", "src", "omagy.js");
}

async function waitForQuestionId(dir: string): Promise<string> {
  const questionsDir = join(dir, ".omagy", "state", "questions");
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const entries = await readdir(questionsDir, { withFileTypes: true }).catch(() => []);
    const record = entries.find((entry) => entry.isFile() && entry.name.endsWith(".json"));
    if (record) return record.name.replace(/\.json$/, "");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(false, "expected question record file");
  return "";
}

function runOmagy(args: string[], options: { cwd: string; env?: Record<string, string | undefined> }): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [omagyBin(), ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("normalizes single and batch question input", () => {
  const single = normalizeQuestionInput({
    question: "Pick one",
    options: ["A", { label: "B", value: "b" }],
    allow_other: false,
    type: "single-answerable",
    source: "deep-interview",
  });
  assert.equal(single.questions?.[0]?.id, "q-1");
  assert.equal(single.questions?.[0]?.options[1]?.value, "b");
  assert.equal(single.questions?.[0]?.source, "deep-interview");

  const batch = normalizeQuestionInput({
    header: "Batch",
    questions: [
      { id: "first", question: "First?", options: ["A"], allow_other: false },
      { id: "second", question: "Second?", options: ["B"], allow_other: false, type: "multi-answerable" },
    ],
  });
  assert.equal(batch.questions?.length, 2);
  assert.equal(batch.questions?.[1]?.multi_select, true);
});

test("omagy question blocks until answer submission and returns structured payload", async () => {
  await withWorkdir("blocking", async (dir) => {
    const input = JSON.stringify({
      question: "Pick one",
      options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
      allow_other: false,
      source: "deep-interview",
    });
    const child = spawn(process.execPath, [omagyBin(), "question", "--input", input, "--json"], {
      cwd: dir,
      env: { ...process.env, OMAGY_QUESTION_TEST_RENDERER: "noop", OMAGY_QUESTION_WAIT_TIMEOUT_MS: "5000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });

    const questionId = await waitForQuestionId(dir);
    const answer = JSON.stringify({
      answer: { kind: "option", value: "b", selected_labels: ["B"], selected_values: ["b"] },
    });
    const submit = runOmagy(["question", "--answer-question-id", questionId, "--answer", answer, "--json"], { cwd: dir });
    assert.equal(submit.status, 0, submit.stderr || submit.stdout);

    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0, stderr || stdout);
    const payload = JSON.parse(stdout) as { ok: boolean; answer: { value: string }; answers: Array<{ answer: { value: string } }>; prompt: { source: string } };
    assert.equal(payload.ok, true);
    assert.equal(payload.answer.value, "b");
    assert.equal(payload.answers[0]?.answer.value, "b");
    assert.equal(payload.prompt.source, "deep-interview");
  });
});

test("batch questions omit legacy single-question projections", async () => {
  await withWorkdir("batch", async (dir) => {
    const input = JSON.stringify({
      header: "Batch prompt",
      questions: [
        { id: "first", question: "First?", options: [{ label: "A", value: "a" }], allow_other: false },
        { id: "second", question: "Second?", options: [{ label: "D", value: "d" }], allow_other: false },
      ],
    });
    const child = spawn(process.execPath, [omagyBin(), "question", "--input", input, "--json"], {
      cwd: dir,
      env: { ...process.env, OMAGY_QUESTION_TEST_RENDERER: "noop", OMAGY_QUESTION_WAIT_TIMEOUT_MS: "5000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });

    const questionId = await waitForQuestionId(dir);
    const answer = JSON.stringify({
      answers: [
        { question_id: "first", index: 0, answer: { kind: "option", value: "a", selected_labels: ["A"], selected_values: ["a"] } },
        { question_id: "second", index: 1, answer: { kind: "option", value: "d", selected_labels: ["D"], selected_values: ["d"] } },
      ],
    });
    const submit = runOmagy(["question", "--answer-question-id", questionId, "--answer", answer, "--json"], { cwd: dir });
    assert.equal(submit.status, 0, submit.stderr || submit.stdout);

    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0, stderr || stdout);
    const payload = JSON.parse(stdout) as Record<string, unknown> & { answers: Array<{ answer: { value: string } }> };
    assert.equal(payload.answers.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "answer"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "prompt"), false);
  });
});

test("answer submission rejects schema-invalid answers", async () => {
  await withWorkdir("invalid-answer", async (dir) => {
    const input = JSON.stringify({ question: "Pick one", options: [{ label: "A", value: "a" }], allow_other: false });
    const child = spawn(process.execPath, [omagyBin(), "question", "--input", input, "--json"], {
      cwd: dir,
      env: { ...process.env, OMAGY_QUESTION_TEST_RENDERER: "noop", OMAGY_QUESTION_WAIT_TIMEOUT_MS: "5000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", () => undefined);
    const questionId = await waitForQuestionId(dir);
    const badAnswer = JSON.stringify({
      answer: { kind: "option", value: "missing", selected_labels: ["Missing"], selected_values: ["missing"] },
    });
    const submit = runOmagy(["question", "--answer-question-id", questionId, "--answer", badAnswer, "--json"], { cwd: dir });
    assert.equal(submit.status, 1);
    const payload = JSON.parse(submit.stdout) as { ok: boolean; error: { code: string } };
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "question_invalid_answer");
    child.kill();
  });
});

test("deep-interview question enforcement is pending while question process runs and satisfied after success", async () => {
  await withWorkdir("deep", async (dir) => {
    const sessionId = "sess-di";
    await mkdir(join(dir, ".omagy", "state", "sessions", sessionId), { recursive: true });
    await writeFile(join(dir, ".omagy", "state", "session.json"), JSON.stringify({ session_id: sessionId }), "utf8");
    const statePath = join(dir, ".omagy", "state", "sessions", sessionId, "deep-interview-state.json");
    await writeFile(statePath, JSON.stringify({ active: true, mode: "deep-interview", current_phase: "intent-first" }), "utf8");
    let observedPending = false;
    const runner: OmagyQuestionProcessRunner = async () => {
      const inFlight = JSON.parse(await readFile(statePath, "utf8")) as { question_enforcement?: { status?: string }; lifecycle_outcome?: string; run_outcome?: string; active?: boolean };
      observedPending = inFlight.question_enforcement?.status === "pending";
      assert.equal(inFlight.lifecycle_outcome, "askuserQuestion");
      assert.equal(inFlight.run_outcome, "blocked_on_user");
      assert.equal(inFlight.active, false);
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          question_id: "question-1",
          session_id: sessionId,
          questions: [{ id: "q-1", question: "Next?", options: [{ label: "Go", value: "go" }], allow_other: false, other_label: "Other", multi_select: false, type: "single-answerable" }],
          answers: [{ question_id: "q-1", index: 0, answer: { kind: "option", value: "go", selected_labels: ["Go"], selected_values: ["go"] } }],
          answer: { kind: "option", value: "go", selected_labels: ["Go"], selected_values: ["go"] },
        }),
      };
    };

    const result = await runDeepInterviewQuestion(
      { question: "Next?", options: [{ label: "Go", value: "go" }], allow_other: false },
      { cwd: dir, argv1: omagyBin(), runner },
    );
    assert.equal(result.question_id, "question-1");
    assert.equal(observedPending, true);
    const finalState = JSON.parse(await readFile(statePath, "utf8")) as { question_enforcement?: { status?: string; question_id?: string }; lifecycle_outcome?: string; run_outcome?: string };
    assert.equal(finalState.question_enforcement?.status, "satisfied");
    assert.equal(finalState.question_enforcement?.question_id, "question-1");
    assert.equal(finalState.lifecycle_outcome, undefined);
    assert.equal(finalState.run_outcome, undefined);
  });
});
