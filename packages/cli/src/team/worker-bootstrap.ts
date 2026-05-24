import type { ApprovedPlanContext, TeamTask } from "./types.js";
import { buildApprovedTeamExecutionBinding, renderApprovedExecutionGuidanceLines, renderLeaderOwnedApprovedExecutionSection } from "./approved-execution.js";

function approvedPlanSection(approvedPlan?: ApprovedPlanContext): string {
  if (!approvedPlan) return "";
  const binding = buildApprovedTeamExecutionBinding(approvedPlan);
  return `
## Approved Plan Context

Read the PRD before implementation:
   omagy artifact read --input '{"path":"${approvedPlan.source_path}","max_bytes":24000}' --json

Read the matching test specs:
${approvedPlan.test_spec_paths.map((path) => `   omagy artifact read --input '{"path":"${path}","max_bytes":16000}' --json`).join("\n") || "   <missing test spec paths>"}

Approved launch command: ${approvedPlan.command}

${renderLeaderOwnedApprovedExecutionSection(binding) ?? ""}

${renderApprovedExecutionGuidanceLines(binding).join("\n")}
`;
}

export function generateInitialInbox(workerName: string, teamName: string, role: string, tasks: TeamTask[], options: { teamStateRoot: string; task: string; approvedPlan?: ApprovedPlanContext; contextSnapshotPath?: string; workerAgentsPath?: string }): string {
  const assigned = tasks.filter((task) => task.owner === workerName || task.role === role);
  return `# Omagy Team Inbox

Team: ${teamName}
Worker: ${workerName}
Role: ${role}
Task: ${options.task}

State root: ${options.teamStateRoot}
Context snapshot: ${options.contextSnapshotPath ?? "<not recorded>"}
Worker instructions: ${options.workerAgentsPath ?? "<not recorded>"}
${approvedPlanSection(options.approvedPlan)}

## First Actions

1. Read the context snapshot and worker instructions listed above.
2. ACK startup:
   \`omagy team api append-event --input '{"team_name":"${teamName}","type":"worker_state_changed","worker":"${workerName}","reason":"ACK ${workerName} ready"}' --json\`
3. List tasks:
   \`omagy team api list-tasks --input '{"team_name":"${teamName}"}' --json\`
4. Claim ready work:
   \`omagy team api claim-task --input '{"team_name":"${teamName}","task_id":"<id>","worker":"${workerName}"}' --json\`
5. Report completion:
   \`omagy team api transition-task-status --input '{"team_name":"${teamName}","task_id":"<id>","from":"in_progress","to":"completed","claim_token":"<token>","result":"PASS: <evidence>"}' --json\`

Assigned task ids: ${assigned.map((task) => `task-${task.id}`).join(", ") || "none yet"}
`;
}

export function generateTriggerMessage(workerName: string, teamName: string, stateRoot?: string): string {
  return `[omagy] ${workerName}: check team ${teamName} inbox${stateRoot ? ` at ${stateRoot}` : ""}`;
}

export function generateMailboxTriggerMessage(workerName: string, teamName: string, count: number, stateRoot?: string): string {
  return `[omagy] ${workerName}: ${count} mailbox message(s) for ${teamName}${stateRoot ? ` at ${stateRoot}` : ""}`;
}

export function generateShutdownInbox(teamName: string, workerName: string): string {
  return `# Omagy Team Shutdown

Team: ${teamName}
Worker: ${workerName}

Stop after preserving any useful work and acknowledge shutdown:
   omagy team api write-shutdown-ack --input '{"team_name":"${teamName}","worker":"${workerName}","reason":"shutdown acknowledged"}' --json
`;
}
