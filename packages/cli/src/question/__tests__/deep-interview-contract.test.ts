import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const skill = readFileSync(join(root, "skills", "deep-interview", "SKILL.md"), "utf8");

test("deep-interview skill aligns with omx-style purpose, profiles, and gates", () => {
  assert.match(skill, /Socratic deep interview with ambiguity gating/i);
  assert.match(skill, /intent-first Socratic clarification loop/i);
  assert.match(skill, /Quick \(`--quick`\).*threshold `<= 0\.30`; max rounds 5/i);
  assert.match(skill, /Standard \(`--standard`, default\).*threshold `<= 0\.20`; max rounds 12/i);
  assert.match(skill, /Deep \(`--deep`\).*threshold `<= 0\.15`; max rounds 20/i);
  assert.match(skill, /Autoresearch \(`--autoresearch`\).*\/omagy:autoresearch/i);
  assert.match(skill, /Non-goals` must be explicit/i);
  assert.match(skill, /Decision Boundaries` must be explicit/i);
  assert.match(skill, /pressure pass must be complete/i);
  assert.match(skill, /practical closure audit must pass/i);
});

test("deep-interview skill uses Omagy runtime surfaces instead of direct files", () => {
  assert.match(skill, /omagy question/i);
  assert.match(skill, /OMAGY_QUESTION_RETURN_PANE=\$TMUX_PANE omagy question/i);
  assert.match(skill, /answers\[0\]\.answer/i);
  assert.match(skill, /source": "deep-interview"/i);
  assert.match(skill, /omagy state write\/read --input '<json>' --json/i);
  assert.match(skill, /omagy artifact write --input/i);
  assert.match(skill, /omagy explore --prompt "<narrow lookup>" --json/i);
  assert.match(skill, /\/omagy:best-practice-research/i);
  assert.match(skill, /unsupported_prompt/i);
  assert.match(skill, /Use artifact CLI only/i);
  assert.ok(!/Do not write `\.omagy\/context`/i.test(skill));
});

test("deep-interview skill preserves omx-style context intake and scoring", () => {
  assert.match(skill, /Phase 0: Preflight Context Intake/i);
  assert.match(skill, /prompt-safe initial-context summary/i);
  assert.match(skill, /oversized initial-context summary gate is blocking/i);
  assert.match(skill, /the first interview round must ask for a concise prompt-safe summary/i);
  assert.match(skill, /Do not score ambiguity, do not run readiness gates, and do not hand off/i);
  assert.match(skill, /Route facts before judgment/i);
  assert.match(skill, /\[from-code\]\[auto-confirmed\]/i);
  assert.match(skill, /Breadth Ledger/i);
  assert.match(skill, /Dialectic Rhythm Guard/i);
  assert.match(skill, /ambiguity = 1 - \(intent \* 0\.30/i);
  assert.match(skill, /ambiguity = 1 - \(intent \* 0\.25/i);
});

test("deep-interview skill writes canonical Omagy artifacts and handoffs", () => {
  assert.match(skill, /\.omagy\/context\/\{slug\}-\{timestamp\}\.md/i);
  assert.match(skill, /\.omagy\/interviews\/\{slug\}-\{timestamp\}\.md/i);
  assert.match(skill, /\.omagy\/specs\/deep-interview-\{slug\}\.md/i);
  assert.match(skill, /Testable acceptance criteria/i);
  assert.match(skill, /Residual-risk warning/i);
  assert.match(skill, /\/omagy:plan` or `\/omagy:ralplan` \(Recommended\)/i);
  assert.match(skill, /\/omagy:ultrawork/i);
  assert.match(skill, /\/omagy:ralph/i);
  assert.match(skill, /\/omagy:team/i);
  assert.match(skill, /\/omagy:ultragoal/i);
  assert.match(skill, /\/omagy:autoresearch/i);
  assert.match(skill, /\/omagy:autoresearch-goal/i);
  assert.match(skill, /\/omagy:performance-goal/i);
  assert.match(skill, /Do not implement directly inside Deep Interview/i);
});

test("deep-interview skill adapts omx goal follow-ups to Omagy surfaces", () => {
  assert.match(skill, /--autoresearch/i);
  assert.match(skill, /Autoresearch-goal specialization/i);
  assert.match(skill, /omagy autoresearch start --input/i);
  assert.match(skill, /omagy autoresearch-goal create --topic/i);
  assert.match(skill, /omagy autoresearch-goal start --slug/i);
  assert.match(skill, /evaluator-gated performance goal/i);
  assert.match(skill, /durable Omagy goals under `\.omagy\/ultragoal\/`/i);
  assert.match(skill, /Do not migrate deprecated direct OMX `omx autoresearch` launch semantics into Omagy/i);
  assert.ok(!/hand off to `?\$autoresearch/i.test(skill));
  assert.ok(!/invoke `?\$autoresearch/i.test(skill));
  assert.ok(!/--codex-goal/i.test(skill));
  assert.ok(!/get_goal|create_goal|update_goal/i.test(skill));
});

test("deep-interview slash contract covers complex brownfield and research routing", () => {
  assert.match(skill, /Gather codebase facts with `omagy explore` before asking the user about internals/i);
  assert.match(skill, /Auto-confirm only descriptive facts/i);
  assert.match(skill, /If a finding implies what the new feature should do/i);
  assert.match(skill, /\[from-research\].*facts only, not decisions/i);
  assert.match(skill, /When unresolved ambiguity depends on current external best practices/i);
  assert.match(skill, /use `\/omagy:best-practice-research` before treating that ambiguity as settled/i);
});

test("deep-interview performance and autoresearch handoffs require concrete launch inputs", () => {
  assert.match(skill, /evaluator command and pass\/fail contract/i);
  assert.match(skill, /If those are missing, continue interviewing before handoff/i);
  assert.match(skill, /Research Topic/i);
  assert.match(skill, /Professor-Critic Rubric/i);
  assert.match(skill, /Evidence Standards/i);
  assert.match(skill, /Launch Readiness/i);
  assert.match(skill, /not launch-ready[\s\S]*TODO/i);
});
