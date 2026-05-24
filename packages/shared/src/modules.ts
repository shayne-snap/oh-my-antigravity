export interface OmagyModule {
  id: string;
  description: string;
  enabledByDefault: boolean;
  skills: string[];
  hooks: string[];
  mcpTools: string[];
}

export const OMAGY_MODULES: OmagyModule[] = [
  {
    id: "core",
    description: "Base plugin metadata, doctor skill, state CLI, and install diagnostics.",
    enabledByDefault: true,
    skills: ["doctor"],
    hooks: [],
    mcpTools: ["omagy_state_get", "omagy_state_set"],
  },
  {
    id: "ultrawork",
    description: "Grounded execution workflow with acceptance criteria and evidence tracking.",
    enabledByDefault: false,
    skills: ["ultrawork"],
    hooks: ["Stop", "PostToolUse"],
    mcpTools: ["omagy_task_create", "omagy_task_update", "omagy_task_list"],
  },
  {
    id: "ultragoal",
    description: "Durable artifact-backed multi-goal completion workflow adapted for agy.",
    enabledByDefault: false,
    skills: ["ultragoal"],
    hooks: ["Stop", "PostToolUse"],
    mcpTools: ["omagy_state_get", "omagy_state_set"],
  },
  {
    id: "ralph",
    description: "Bounded continuation loop on top of ultrawork.",
    enabledByDefault: false,
    skills: ["ralph"],
    hooks: ["Stop"],
    mcpTools: ["omagy_state_get", "omagy_state_set"],
  },
  {
    id: "team-lite",
    description: "Lightweight role coordination through shared state without external workers.",
    enabledByDefault: false,
    skills: ["team"],
    hooks: [],
    mcpTools: ["omagy_team_status"],
  },
  {
    id: "code-review",
    description: "Structured review and verification workflow.",
    enabledByDefault: false,
    skills: ["code-review"],
    hooks: [],
    mcpTools: [],
  },
  {
    id: "deep-interview",
    description: "Clarify goals, constraints, non-goals, and acceptance criteria before execution.",
    enabledByDefault: false,
    skills: ["deep-interview"],
    hooks: [],
    mcpTools: [],
  },
];
