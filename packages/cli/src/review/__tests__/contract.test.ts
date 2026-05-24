import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const codeReviewSkill = readFileSync(join(root, "skills", "code-review", "SKILL.md"), "utf8");
const aiSlopCleanerSkill = readFileSync(join(root, "skills", "ai-slop-cleaner", "SKILL.md"), "utf8");
const pluginAiSlopCleanerSkill = readFileSync(join(root, "plugin", "skills", "ai-slop-cleaner", "SKILL.md"), "utf8");
const ultraworkSkill = readFileSync(join(root, "skills", "ultrawork", "SKILL.md"), "utf8");
const ralphSkill = readFileSync(join(root, "skills", "ralph", "SKILL.md"), "utf8");
const teamSkill = readFileSync(join(root, "skills", "team", "SKILL.md"), "utf8");
const workerSkill = readFileSync(join(root, "skills", "worker", "SKILL.md"), "utf8");
const agentTiers = readFileSync(join(root, "internal", "shared", "agent-tiers.md"), "utf8");
const transitionContract = readFileSync(join(root, "internal", "contracts", "multi-state-transition-contract.md"), "utf8");
const terminalStopContract = readFileSync(join(root, "internal", "contracts", "explicit-terminal-stop-model.md"), "utf8");
const codeReviewerAgent = readFileSync(join(root, "plugin", "agents", "code-reviewer.md"), "utf8");
const architectAgent = readFileSync(join(root, "plugin", "agents", "architect.md"), "utf8");
const workflowRule = readFileSync(join(root, "plugin", "rules", "workflow.md"), "utf8");

test("code-review skill requires code-reviewer and architect lanes", () => {
  assert.match(codeReviewSkill, /code-reviewer` lane/i);
  assert.match(codeReviewSkill, /architect` lane/i);
  assert.match(codeReviewSkill, /two-lane review/i);
  assert.match(codeReviewSkill, /Both lanes run in parallel and produce distinct outputs/i);
});

test("code-review skill defines deterministic synthesis and architecture status", () => {
  assert.match(codeReviewSkill, /Architectural Status Contract/i);
  assert.match(codeReviewSkill, /CLEAR/i);
  assert.match(codeReviewSkill, /WATCH/i);
  assert.match(codeReviewSkill, /BLOCK/i);
  assert.match(codeReviewSkill, /If architect status is \*\*BLOCK\*\*, final recommendation is \*\*REQUEST CHANGES\*\*/i);
  assert.match(codeReviewSkill, /Else if architect status is \*\*WATCH\*\*, final recommendation is \*\*COMMENT\*\*/i);
});

test("code-review skill keeps plain code-review read-only and avoids auto-fix promises", () => {
  assert.match(codeReviewSkill, /Plain `\/omagy:code-review` is read-only/i);
  assert.match(codeReviewSkill, /does not edit files, run automatic\s+fixes, persist workflow gate state/i);
  assert.match(codeReviewSkill, /\/omagy:ralph code-review then fix all issues/i);
  assert.match(codeReviewSkill, /\/omagy:ultrawork review all files/i);
});

test("code-review skill follows the omx-style direct native subagent path", () => {
  assert.match(codeReviewSkill, /Identify Changes/i);
  assert.match(codeReviewSkill, /git diff/i);
  assert.match(codeReviewSkill, /specific files, current project directory,\s+explicit path, branch, PR, or entire change set/i);
  assert.match(codeReviewSkill, /If `git diff` is unavailable but the current directory is clearly the\s+project under review, use the current project directory as the scope/i);
  assert.match(codeReviewSkill, /Do not scan sibling repositories to pick a target implicitly/i);
  assert.match(codeReviewSkill, /Do not inspect Antigravity brain,\s+transcript, conversation, or generated log directories/i);
  assert.match(codeReviewSkill, /broad project audit, not a\s+merge gate for a specific change/i);
  assert.match(codeReviewSkill, /dormant, internal,\s+or future-workflow risks as WATCH/i);
  assert.match(codeReviewSkill, /Scope Mode: PROJECT_AUDIT/i);
  assert.match(codeReviewSkill, /Files Reviewed: 4 focused files/i);
  assert.match(codeReviewSkill, /Audit Recommendation: REQUEST CHANGES \/ COMMENT \/ APPROVE/i);
  assert.match(codeReviewSkill, /Merge Recommendation: N\/A - no specific diff, PR, or change set was reviewed/i);
  assert.match(codeReviewSkill, /never present the final verdict as a direct merge\s+recommendation/i);
  assert.match(codeReviewSkill, /audit recommendation: REQUEST CHANGES \/ COMMENT \/ APPROVE/i);
  assert.match(codeReviewSkill, /Do not write `final recommendation` or bare\s+`RECOMMENDATION` in `PROJECT_AUDIT` mode/i);
  assert.match(codeReviewSkill, /Use agy's native subagent capability directly/i);
  assert.match(codeReviewSkill, /TypeName": "code-reviewer"/i);
  assert.match(codeReviewSkill, /TypeName": "architect"/i);
  assert.match(codeReviewSkill, /Plain code-review does not write workflow gate state/i);
  assert.match(codeReviewSkill, /Structured review gate\s+state belongs to higher-level workflow or pipeline/i);
  assert.ok(!/omagy code-review start --json/i.test(codeReviewSkill));
  assert.ok(!/omagy code-review record-lane/i.test(codeReviewSkill));
  assert.ok(!/omagy code-review synthesize/i.test(codeReviewSkill));
  assert.ok(!/review_required:true/i.test(codeReviewSkill));
});

test("ai-slop-cleaner skill defines Omagy scoped deslop workflow", () => {
  assert.equal(pluginAiSlopCleanerSkill, aiSlopCleanerSkill);
  assert.match(aiSlopCleanerSkill, /# \/omagy:ai-slop-cleaner/i);
  assert.match(aiSlopCleanerSkill, /behavior-preserving cleanup workflow/i);
  assert.match(aiSlopCleanerSkill, /omagy ralph status --json/i);
  assert.match(aiSlopCleanerSkill, /deslop_changed_files_path/i);
  assert.match(aiSlopCleanerSkill, /Ralph-owned changed files/i);
  assert.match(aiSlopCleanerSkill, /record `status":"noop"`/i);
  assert.match(aiSlopCleanerSkill, /omagy ralph record --input '\{"kind":"deslop"/i);
  assert.match(aiSlopCleanerSkill, /regression evidence and architect approval/i);
  assert.match(aiSlopCleanerSkill, /quality-reviewer` only as an optional review lane/i);
  assert.match(aiSlopCleanerSkill, /Lock behavior first/i);
  assert.match(aiSlopCleanerSkill, /Write a cleanup plan before editing/i);
  assert.match(aiSlopCleanerSkill, /Classify smells/i);
  assert.match(aiSlopCleanerSkill, /Duplication or repeated control flow/i);
  assert.match(aiSlopCleanerSkill, /Dead code, stale branches/i);
  assert.match(aiSlopCleanerSkill, /Needless abstraction/i);
  assert.match(aiSlopCleanerSkill, /Boundary violations/i);
  assert.match(aiSlopCleanerSkill, /AI SLOP CLEANUP REPORT/i);
  assert.ok(!/oh-my-codex/i.test(aiSlopCleanerSkill));
  assert.ok(!/\.omx\//i.test(aiSlopCleanerSkill));
});

test("team skill keeps durable runtime separate from default review", () => {
  assert.match(teamSkill, /Do not use Team as the default implementation of `\/omagy:code-review`/i);
  assert.match(teamSkill, /Plain code-review\s+uses native agy subagents/i);
  assert.match(teamSkill, /durable multi-worker review/i);
  assert.match(teamSkill, /coexist with `\/omagy:ralph` or `\/omagy:ultrawork`/i);
  assert.match(teamSkill, /\.omagy\/context\//i);
  assert.match(teamSkill, /worker-agents\.md/i);
  assert.match(teamSkill, /read-delivery-log/i);
  assert.match(teamSkill, /omagy team scale <team-name> <worker-count>/i);
  assert.match(teamSkill, /Direct `tmux send-keys` is a\s+runtime transport\/fallback/i);
  assert.match(teamSkill, /Startup success must be verified from Omagy runtime state/i);
  assert.match(teamSkill, /omagy team status <team-name> --json/i);
  assert.match(teamSkill, /worker\s+panes are stopped at an agy trust\/auth prompt/i);
});

test("worker skill defines the OMX-style team worker protocol", () => {
  assert.match(workerSkill, /OMAGY_TEAM_WORKER/);
  assert.match(workerSkill, /omagy team api send-message/);
  assert.match(workerSkill, /ACK: <workerName> initialized/);
  assert.match(workerSkill, /omagy team api list-tasks/);
  assert.match(workerSkill, /omagy team api claim-task/);
  assert.match(workerSkill, /omagy team api transition-task-status/);
  assert.match(workerSkill, /omagy team api mailbox-mark-delivered/);
  assert.match(workerSkill, /omagy team api update-worker-heartbeat/);
  assert.match(workerSkill, /omagy team api write-shutdown-ack/);
  assert.match(workerSkill, /Do not\s+directly edit `\.omagy\/state\/team\/\*\*` JSON files/i);
});

test("ultrawork treats code-review as evidence, not a default completion gate", () => {
  assert.match(ultraworkSkill, /\/omagy:code-review/i);
  assert.match(ultraworkSkill, /Plain code-review does not write workflow\s+gate state/i);
  assert.match(ultraworkSkill, /fresh verification\s+evidence is\s+required/i);
  assert.ok(!/review_required/i.test(ultraworkSkill));
  assert.ok(!/return_to_fix_reason/i.test(ultraworkSkill));
});

test("ultrawork contract aligns with omx execution-layer boundaries", () => {
  assert.match(ultraworkSkill, /Omagy adaptation of OMX Ultrawork/i);
  assert.match(ultraworkSkill, /component, not a\s+standalone persistence mode/i);
  assert.match(ultraworkSkill, /not Ralph's persistence loop, architect\s+sign-off, deslop, or long-running completion guarantees/i);
  assert.match(ultraworkSkill, /direct-tool lane/i);
  assert.match(ultraworkSkill, /background evidence lanes/i);
  assert.match(ultraworkSkill, /Define pass\/fail acceptance criteria before launching execution lanes/i);
  assert.match(ultraworkSkill, /Classify dependency shape/i);
  assert.match(ultraworkSkill, /Choose self vs delegate deliberately/i);
  assert.match(ultraworkSkill, /Close with lightweight evidence/i);
  assert.match(ultraworkSkill, /Ralph owns persistence, architect verification, deslop, and the full\s+verified-completion promise/i);
  assert.match(ultraworkSkill, /multi-state transition contract/i);
  assert.match(ultraworkSkill, /Allowed peer overlap: `\/omagy:team` \+ `\/omagy:ultrawork`/i);
  assert.match(ultraworkSkill, /Denied overlap: `\/omagy:ralph` \+ `\/omagy:ultrawork`/i);
});

test("ultrawork uses agy and Omagy surfaces instead of copying Codex-only APIs", () => {
  assert.match(ultraworkSkill, /Use the available Omagy agent roster for lanes/i);
  assert.match(ultraworkSkill, /internal\/shared\/agent-tiers\.md/);
  assert.match(ultraworkSkill, /implementer/);
  assert.match(ultraworkSkill, /explorer/);
  assert.match(ultraworkSkill, /verifier/);
  assert.match(ultraworkSkill, /omagy state write/);
  assert.match(ultraworkSkill, /omagy workflow complete --mode ultrawork/);
  assert.match(ultraworkSkill, /omagy cancel --mode ultrawork/);
  assert.match(ultraworkSkill, /Activate lightweight Ultrawork state before any task execution/i);
  assert.match(ultraworkSkill, /Do not run\s+the requested work first and backfill state later/i);
  assert.match(ultraworkSkill, /Runtime preflight and activation gate/i);
  assert.match(ultraworkSkill, /activate Ultrawork state with\s+`omagy state write \.\.\. active:true` before performing the requested\s+file reads, build\/test commands, implementation work, or verification/i);
  assert.match(ultraworkSkill, /Only lightweight shaping is allowed before activation/i);
  assert.match(ultraworkSkill, /Do not read target files,\s+run build\/test commands,\s+inspect requested artifacts,\s+or execute task\s+work before activation/i);
  assert.match(ultraworkSkill, /If the user requests `read-only`, `do not modify files`, or equivalent/i);
  assert.match(ultraworkSkill, /Attempt to verify no workspace changes; if Git or an explicit filesystem\s+audit is unavailable, mark cleanliness `not verified`/i);
  assert.match(ultraworkSkill, /Do not phrase the\s+acceptance criterion as "confirm no source code was modified"/i);
  assert.match(ultraworkSkill, /Close every activated Ultrawork run through the Omagy workflow runtime/i);
  assert.match(ultraworkSkill, /Do not present Ultrawork as complete when neither runtime\s+close path has executed in the current run/i);
  assert.ok(!/omx_state/i.test(ultraworkSkill));
  assert.ok(!/delegate\(role=/i.test(ultraworkSkill));
  assert.ok(!/run_in_background: true/i.test(ultraworkSkill));
});

test("ultrawork requires current-run evidence for final claims", () => {
  assert.match(ultraworkSkill, /Evidence_Discipline/i);
  assert.match(ultraworkSkill, /current run/i);
  assert.match(ultraworkSkill, /Do not report `package\.json`\s+fields,\s+skill frontmatter,\s+README headings,\s+config values,\s+or test names/i);
  assert.match(ultraworkSkill, /not verified/i);
  assert.match(ultraworkSkill, /If the user asks for parallel work but the work is only quick foreground\s+reads/i);
  assert.match(ultraworkSkill, /Do not write broad claims such as "verified by parallel subagent"/i);
  assert.match(ultraworkSkill, /name the lane role and available lane identity/i);
  assert.match(ultraworkSkill, /Final verification reports must include an evidence-source column or inline\s+source marker/i);
  assert.match(ultraworkSkill, /Do\s+not group several requested fields under one generic "parallel subagent"/i);
  assert.match(ultraworkSkill, /Name the host evidence surface exactly enough to match the current run/i);
  assert.match(ultraworkSkill, /Antigravity,\s+prefer `Read\(\.\.\.\)`, `Bash\(\.\.\.\)`/i);
  assert.match(ultraworkSkill, /Do not write stale Codex-specific labels such as\s+`view_file`/i);
  assert.match(ultraworkSkill, /Reporting fields that were not read in the current run/i);
  assert.match(ultraworkSkill, /Using a generic subagent source without lane evidence/i);
  assert.match(ultraworkSkill, /Backfilling runtime state after task execution/i);
  assert.match(ultraworkSkill, /Using the wrong host evidence label/i);
  assert.match(ultraworkSkill, /Treat `read-only`, `no files modified`, `no source changes`/i);
  assert.match(ultraworkSkill, /Acceptance criteria must not pre-claim cleanliness/i);
  assert.match(ultraworkSkill, /write "attempt to verify no workspace changes" rather than "confirm no source\s+code was modified"/i);
  assert.match(ultraworkSkill, /The final report's acceptance-criteria labels must follow the same rule/i);
  assert.match(ultraworkSkill, /Do\s+not use a left-column label such as "do not modify files", "no files\s+modified", or "不修改任何文件" when the evidence is `not verified`/i);
  assert.match(ultraworkSkill, /"attempted workspace cleanliness verification" or "尝试验证无工作区变更"/i);
  assert.match(ultraworkSkill, /git status --short/);
  assert.match(ultraworkSkill, /git diff --stat/);
  assert.match(ultraworkSkill, /Claiming no files were modified without a cleanliness check/i);
  assert.match(ultraworkSkill, /Do not write "no source files were modified", "no files were modified"/i);
  assert.match(ultraworkSkill, /No source-writing tool call was observed; workspace\s+cleanliness is not verified/i);
  assert.match(ultraworkSkill, /This applies to final notes as well as the evidence table/i);
  assert.match(ultraworkSkill, /If the evidence\s+table says workspace cleanliness is `not verified`, the closing note must not\s+say "As requested, no files were modified"/i);
  assert.match(ultraworkSkill, /workspace\s+cleanliness is not verified because `<cleanliness command>` failed or was\s+unavailable/i);
  assert.match(ultraworkSkill, /Contradicting an unverified cleanliness check/i);
  assert.match(ultraworkSkill, /Contradicting the evidence table from a final note/i);
  assert.match(ultraworkSkill, /The note upgrades an unverified cleanliness result into a verified\s+claim/i);
  assert.match(ultraworkSkill, /Pre-claiming cleanliness in acceptance criteria/i);
  assert.match(ultraworkSkill, /The acceptance criterion promises proof that the run does not have/i);
  assert.match(ultraworkSkill, /Pre-claiming cleanliness in the final report label/i);
  assert.match(ultraworkSkill, /The left column still states an unproven acceptance condition/i);
  assert.match(ultraworkSkill, /Completing only in prose without closing runtime state/i);
  assert.match(ultraworkSkill, /Do not complete Ultrawork in prose only/i);
  assert.match(ultraworkSkill, /Every file-field or behavior claim in the final report is backed/i);
  assert.match(ultraworkSkill, /Every subagent-backed claim names the lane role\/id/i);
  assert.match(ultraworkSkill, /The final report has an evidence source for each requested acceptance\s+criterion/i);
  assert.match(ultraworkSkill, /Evidence sources use the current host's actual tool names\/surfaces/i);
  assert.match(ultraworkSkill, /Read-only\/no-modification acceptance criteria are phrased as attempted\s+verification/i);
  assert.match(ultraworkSkill, /Final report labels do not use "do not modify files", "no files\s+modified", or "不修改任何文件" when the evidence is `not verified`/i);
  assert.match(ultraworkSkill, /Any `read-only` or `no files modified` claim is backed/i);
  assert.match(ultraworkSkill, /The closing note does not override a `not verified` cleanliness result/i);
  assert.match(ultraworkSkill, /final report does not claim Ultrawork completion unless the current\s+run executed one of those runtime close paths/i);
});

test("ultrawork has Omagy agent tier guidance adapted from omx", () => {
  assert.match(agentTiers, /LOW/);
  assert.match(agentTiers, /STANDARD/);
  assert.match(agentTiers, /THOROUGH/);
  assert.match(agentTiers, /implementer/);
  assert.match(agentTiers, /explorer/);
  assert.match(agentTiers, /security-reviewer/);
  assert.match(agentTiers, /frontier-orchestrator/);
  assert.match(agentTiers, /deep-worker/);
  assert.match(agentTiers, /fast-lane/);
});

test("multi-state transition contract documents narrow Ultrawork overlap", () => {
  assert.match(transitionContract, /team \+ ultrawork/i);
  assert.match(transitionContract, /team \+ ralph/i);
  assert.match(transitionContract, /ralph \+ ultrawork` is denied/i);
  assert.match(transitionContract, /plan \+ ultrawork` is denied/i);
  assert.match(transitionContract, /review \+ ultrawork` is denied/i);
  assert.match(transitionContract, /deep-interview -> ultrawork/i);
  assert.match(transitionContract, /omagy state clear --input/i);
  assert.match(transitionContract, /omagy_state_clear/i);
});

test("explicit terminal stop model documents canonical Omagy lifecycle outcomes", () => {
  for (const outcome of ["finished", "blocked", "failed", "userinterlude", "askuserQuestion"]) {
    assert.match(terminalStopContract, new RegExp(`\`${outcome}\``));
  }
  assert.match(terminalStopContract, /`complete`, `completed`, `done`/);
  assert.match(terminalStopContract, /normalize to `userinterlude`/);
  assert.match(terminalStopContract, /`lifecycle_outcome` wins/i);
});

test("execution skills use approved plan handoff gates", () => {
  assert.match(teamSkill, /omagy plan handoff --mode team/i);
  assert.match(teamSkill, /omagy team from-plan/i);
  assert.match(teamSkill, /missing,\s*ambiguous,\s*or lacks a matching test spec/i);
  assert.match(ultraworkSkill, /Plan-approved execution enters through `\/omagy:ralph` or `\/omagy:team`/i);
  assert.ok(!/omagy plan handoff --mode ultrawork/i.test(ultraworkSkill));
  assert.ok(!/approved_plan/i.test(ultraworkSkill));
  assert.match(ralphSkill, /omagy plan handoff --mode ralph/i);
  assert.match(ralphSkill, /approved_plan/i);
});

test("workflow rules route plugin-scoped Ralph slash prompts into runtime", () => {
  assert.match(workflowRule, /plugin-scoped slash prompts as workflow invocations/i);
  assert.match(workflowRule, /\/omagy:ralph/i);
  assert.match(workflowRule, /load the Ralph execution contract/i);
  assert.match(workflowRule, /omagy ralph \.\.\./i);
  assert.match(workflowRule, /Do not answer that\s+`\/omagy:ralph` is an unknown external system/i);
  assert.match(workflowRule, /outside Ralph state/i);
});

test("ralph requires omx-style pre-context intake before execution", () => {
  assert.match(ralphSkill, /Pre-context Intake/i);
  assert.match(ralphSkill, /\.omagy\/context\/\{task-slug\}-\{timestamp\}\.md/i);
  assert.match(ralphSkill, /context_snapshot_path/i);
  assert.match(ralphSkill, /task statement/i);
  assert.match(ralphSkill, /desired outcome/i);
  assert.match(ralphSkill, /known facts\/evidence/i);
  assert.match(ralphSkill, /constraints/i);
  assert.match(ralphSkill, /unknowns\/open questions/i);
  assert.match(ralphSkill, /likely codebase touchpoints/i);
  assert.match(ralphSkill, /omagy ralph start/i);
  assert.match(ralphSkill, /omagy ralph progress --json/i);
  assert.match(ralphSkill, /omagy ralph record --input/i);
  assert.match(ralphSkill, /max_iterations":50/i);
});

test("ralph contract aligns with omx persistence loop semantics", () => {
  assert.match(ralphSkill, /<Purpose>/);
  assert.match(ralphSkill, /<Invocation_Contract>/);
  assert.match(ralphSkill, /<Use_When>/);
  assert.match(ralphSkill, /<Do_Not_Use_When>/);
  assert.match(ralphSkill, /<Execution_Policy>/);
  assert.match(ralphSkill, /<Steps>/);
  assert.match(ralphSkill, /<Tool_Usage>/);
  assert.match(ralphSkill, /<Evidence_Discipline>/);
  assert.match(ralphSkill, /<Final_Response_Wording_Gate>/);
  assert.match(ralphSkill, /State Management/i);
  assert.match(ralphSkill, /<Escalation_And_Stop_Conditions>/);
  assert.match(ralphSkill, /<Final_Checklist>/);
  assert.match(ralphSkill, /wraps the\s+Ultrawork execution discipline/i);
  assert.match(ralphSkill, /Treat every `\/omagy:ralph \.\.\.` invocation as a Ralph runtime invocation/i);
  assert.match(ralphSkill, /first tool action for a new Ralph task must be `omagy ralph start`/i);
  assert.match(ralphSkill, /Do not run `Read`, `ListDir`, `Search`, `Bash`, `command -v`/i);
  assert.match(ralphSkill, /build\/test commands, target file reads, implementation work, or verification\s+before Ralph runtime activation/i);
  assert.match(ralphSkill, /Do not satisfy the user request only by running the requested file\s+reads,\s+edits,\s+tests,\s+or verification commands outside Ralph runtime state/i);
  assert.match(ralphSkill, /infer a compact `task`,\s+`desired_outcome`,\s+`known_facts`,\s+`constraints`,\s+`unknowns`,\s+and `touchpoints`/i);
  assert.match(ralphSkill, /Use Ultrawork's parallel execution discipline without activating a separate\s+`\/omagy:ultrawork` workflow state/i);
  assert.match(ralphSkill, /Fire independent agy subagent lanes in parallel/i);
  assert.match(ralphSkill, /Use agy's available long-task,\s+Schedule,\s+foreground command,\s+or native\s+subagent behavior/i);
  assert.match(ralphSkill, /Do not claim that the Omagy\s+CLI itself starts subagents/i);
  assert.match(ralphSkill, /Use the current\s+host's actual evidence labels,\s+such as `Read\(\.\.\.\)`, `Bash\(\.\.\.\)`/i);
  assert.match(ralphSkill, /do not write stale\s+Codex-specific labels such as `view_file`/i);
  assert.match(ralphSkill, /If the user requests `read-only`, `do not modify files`, `no source changes`/i);
  assert.match(ralphSkill, /mark workspace cleanliness `not verified`/i);
  assert.match(ralphSkill, /cleanliness check is a Ralph completion gate for no-modification\s+requests/i);
  assert.match(ralphSkill, /before calling\s+`omagy ralph complete`/i);
  assert.match(ralphSkill, /completion_audit\.verification_evidence` must include the cleanliness check\s+command and result/i);
  assert.match(ralphSkill, /A non-zero verification command exit is failed verification/i);
  assert.match(ralphSkill, /do not write `completion_audit\.passed:true`/i);
  assert.match(ralphSkill, /Failure\s+observation can be reported as observed,\s+but it is not passing verification\s+evidence for Ralph completion/i);
  assert.match(ralphSkill, /If cleanliness is `not_verified`, the final answer must include exactly this\s+sentence and no other cleanliness\/no-modification sentence/i);
  assert.match(ralphSkill, /do not translate, paraphrase, soften, or add Chinese\s+equivalents/i);
  assert.match(ralphSkill, /可以确认没有执行任何写操作/i);
  assert.match(ralphSkill, /没有修改任何文件/i);
  assert.match(ralphSkill, /Do not write "no source files were modified", "no files were modified",\s+"未修改源代码"/i);
  assert.match(ralphSkill, /No source-writing tool call was observed; workspace cleanliness is not\s+verified because `<cleanliness command>` failed or was unavailable/i);
  assert.match(ralphSkill, /must not upgrade an\s+unverified cleanliness result into a verified no-modification claim/i);
  assert.match(ralphSkill, /Do not write "代码保持完全干净", "code remains clean"/i);
  assert.match(ralphSkill, /do not soften the disclaimer with phrases\s+such as "可以确认", "严格遵循无源文件修改", "confirmed no modification"/i);
  assert.match(ralphSkill, /do not say "没有任何源文件被修改", "未改变任何工作区文件",\s+"no files were changed"/i);
  assert.match(ralphSkill, /Say only that no source-writing tool\s+call was observed and that workspace cleanliness is not verified/i);
  assert.match(ralphSkill, /completion_audit\.prompt_to_artifact_checklist`\s+must use a neutral left-side label/i);
  assert.match(ralphSkill, /Attempted workspace cleanliness\s+verification/i);
  assert.match(ralphSkill, /do not use "No source\s+modification", "Do not modify files", "不修改源代码"/i);
  assert.match(ralphSkill, /\.omagy\/state\/ralph-progress\.json/i);
  assert.match(ralphSkill, /canonical progress\s+ledger/i);
  assert.match(ralphSkill, /architect verdicts/i);
  assert.match(ralphSkill, /cleanup\/deslop results/i);
  assert.match(ralphSkill, /omagy ralph record-visual/i);
  assert.match(ralphSkill, /Architect verification \(required\)/i);
  assert.match(ralphSkill, /Ralph's floor is always architect verification/i);
  assert.match(ralphSkill, /THOROUGH-style scrutiny/i);
  assert.match(ralphSkill, /quality-reviewer/i);
  assert.match(ralphSkill, /\/omagy:ai-slop-cleaner/i);
  assert.match(ralphSkill, /Mandatory deslop \/ cleanup pass/i);
  assert.match(ralphSkill, /Regression re-verification/i);
  assert.match(ralphSkill, /Post-cleanup regression verification passed/i);
  assert.match(ralphSkill, /omagy ralph cancel --json/i);
  assert.match(ralphSkill, /omagy state read --input '\{"mode":"ralph"\}' --json/i);
  assert.match(ralphSkill, /completion_audit_gate: "blocked"/i);
  assert.match(ralphSkill, /host_objective/i);
  assert.match(ralphSkill, /Antigravity currently does not expose Codex Goal Mode tools/i);
  assert.match(ralphSkill, /Do not place `prompt_to_artifact_checklist` or `verification_evidence` as\s+bare top-level fields/i);
  assert.match(ralphSkill, /internal\/contracts\/explicit-terminal-stop-model\.md/i);
  assert.ok(!/<Immediate_Invocation_Rules>/i.test(ralphSkill));
  assert.ok(!/User-level read-only smoke tests/i.test(ralphSkill));
  assert.ok(!/\.omx\//i.test(ralphSkill));
  assert.ok(!/omx_state/i.test(ralphSkill));
  assert.ok(!/ask_codex/i.test(ralphSkill));
  assert.ok(!/oh-my-codex:ai-slop-cleaner/i.test(ralphSkill));
  assert.ok(!/run_in_background: true/i.test(ralphSkill));
  assert.ok(!/delegate\(role=/i.test(ralphSkill));
});

test("ralph contract documents OMX-style PRD mode startup gate", () => {
  assert.match(ralphSkill, /Advanced PRD Mode/i);
  assert.match(ralphSkill, /\/omagy:ralph --prd/i);
  assert.match(ralphSkill, /\.omagy\/prd\.json/i);
  assert.match(ralphSkill, /userStories/i);
  assert.match(ralphSkill, /architect_validation/i);
  assert.match(ralphSkill, /prd_startup_gate: "passed"/i);
});

test("ralph review-then-fix uses completion audit instead of code-review gate state", () => {
  assert.match(ralphSkill, /review-then-fix loop/i);
  assert.match(ralphSkill, /\/omagy:code-review/i);
  assert.match(ralphSkill, /completion audit/i);
  assert.match(ralphSkill, /prompt_to_artifact_checklist/i);
  assert.match(ralphSkill, /verification_evidence/i);
  assert.ok(!/review_required/i.test(ralphSkill));
  assert.ok(!/return_to_fix_reason/i.test(ralphSkill));
  assert.match(ralphSkill, /next Ralph iteration/i);
});

test("code-review skill sample output keeps issue counts consistent", () => {
  const totalIssues = codeReviewSkill.match(/Total Issues: (\d+)/i);
  const criticalCount = codeReviewSkill.match(/CRITICAL \((\d+)\)/i);
  const highCount = codeReviewSkill.match(/HIGH \((\d+)\)/i);
  const mediumCount = codeReviewSkill.match(/MEDIUM \((\d+)\)/i);
  const lowCount = codeReviewSkill.match(/LOW \((\d+)\)/i);
  assert.ok(totalIssues && criticalCount && highCount && mediumCount && lowCount);
  if (!totalIssues || !criticalCount || !highCount || !mediumCount || !lowCount) return;
  assert.equal(
    Number(totalIssues[1]),
    Number(criticalCount[1]) + Number(highCount[1]) + Number(mediumCount[1]) + Number(lowCount[1]),
  );
  assert.match(codeReviewSkill, /Architectural Status: WATCH/i);
  assert.match(codeReviewSkill, /RECOMMENDATION: COMMENT/i);
  assert.match(codeReviewSkill, /Scope Mode: DIFF_REVIEW/i);
});

test("code-reviewer and architect agents have separate ownership", () => {
  assert.match(codeReviewerAgent, /code\/spec\/security lane/i);
  assert.match(codeReviewerAgent, /Do not absorb architectural ownership/i);
  assert.match(codeReviewerAgent, /Do not inspect Antigravity brain,\s+transcript, conversation, or generated log directories/i);
  assert.match(codeReviewerAgent, /broad project audit instead of a\s+merge gate for a specific change/i);
  assert.match(architectAgent, /architecture and devil's-advocate lane/i);
  assert.match(architectAgent, /Do not implement fixes/i);
  assert.match(architectAgent, /Architectural status/i);
  assert.match(architectAgent, /do not use BLOCK for dormant, internal, or\s+future-workflow risks/i);
  assert.match(architectAgent, /current audited\s+entrypoint from being merge-ready/i);
});
