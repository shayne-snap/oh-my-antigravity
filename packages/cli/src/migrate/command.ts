import { applyMigration, detectMigration, doctorMigration, type MigrationInput } from "./operations.js";

export interface MigrateCommandDeps {
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  setExitCode?: (code: number) => void;
}

const USAGE = `Usage: omagy migrate <detect|apply|doctor> [--input <json>] [--json]

Native Antigravity CLI migration for skills and MCP only.

Examples:
  omagy migrate detect --json
  omagy migrate apply --input '{"applyToken":"<token-from-detect>"}' --json
  omagy migrate doctor --json
`;

function shouldJson(args: string[]): boolean {
  return args.includes("--json");
}

function findArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function parseInput(raw: string | undefined): MigrationInput {
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--input must be a JSON object");
  }
  return parsed as MigrationInput;
}

function renderDetect(result: Awaited<ReturnType<typeof detectMigration>>): string {
  const lines = [
    `Status: ${result.status}`,
    `Source records: ${result.summary.sourceRecords}`,
    `Canonical items: ${result.summary.canonicalItems}`,
    `Applyable: ${result.summary.applyable}`,
    `Mergeable duplicates: ${result.summary.mergeable}`,
    `Review required: ${result.summary.review_required}`,
    `Not migratable: ${result.summary.not_migratable}`,
    `Conflicts: ${result.summary.conflicts}`,
    `Skills target: ${result.targets.skillsDir}`,
    `MCP targets: ${result.targets.mcpConfigPaths.join(", ")}`,
  ];
  if (result.applyToken) {
    lines.push(`Apply token: ${result.applyToken}`);
  }
  if (result.conflicts.length > 0) {
    lines.push("", "Conflicts:");
    for (const conflict of result.conflicts) {
      lines.push(`- ${conflict.kind} ${conflict.name}: ${conflict.reason}`);
    }
  }
  if (result.review_required.length > 0) {
    lines.push("", "Review required:");
    for (const item of result.review_required) {
      lines.push(`- ${item.kind} ${item.targetName}: ${item.reason ?? "manual review required"}`);
    }
  }
  if (result.applyToken) {
    lines.push(
      "",
      "To apply safe canonical items, run:",
      `  omagy migrate apply --input '{"applyToken":"${result.applyToken}"}'`,
      "",
      "Apply will write only applyable and mergeable items to:",
      `- ${result.targets.skillsDir}`,
      ...result.targets.mcpConfigPaths.map((path) => `- ${path}`),
      "Review-required and conflicted items will be skipped.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderApply(result: Awaited<ReturnType<typeof applyMigration>>): string {
  return [
    "Migration applied.",
    `Skills migrated: ${result.applied.skills.length}`,
    `MCP servers migrated: ${result.applied.mcpServers.length}`,
    `Review-required skipped: ${result.applied.skippedReviewRequired.length}`,
    `Conflicts skipped: ${result.applied.skippedConflicts.length}`,
    `Audit: ${result.applied.auditPath ?? "(not written)"}`,
    "",
  ].join("\n");
}

function renderDoctor(result: Awaited<ReturnType<typeof doctorMigration>>): string {
  const lines = ["Migration doctor:"];
  for (const check of result.checks) lines.push(`${check.status.toUpperCase()} ${check.name}: ${check.message}`);
  return `${lines.join("\n")}\n`;
}

function redactDetect(result: Awaited<ReturnType<typeof detectMigration>>): unknown {
  const redactSourceRecord = (item: (typeof result.sourceRecords)[number]): unknown => {
    if (item.kind === "skill") return item;
    const { config: _config, ...safeItem } = item;
    return safeItem;
  };
  const redactCanonicalItem = (item: (typeof result.canonicalItems)[number]): unknown => {
    if (item.kind === "skill") return item;
    const { config: _config, sources, ...safeItem } = item;
    return { ...safeItem, sources: sources.map(redactSourceRecord) };
  };
  return {
    ...result,
    sourceRecords: result.sourceRecords.map(redactSourceRecord),
    canonicalItems: result.canonicalItems.map(redactCanonicalItem),
    migratable: result.migratable.map(redactSourceRecord),
    review_required: result.review_required.map(redactCanonicalItem),
  };
}

function redactApply(result: Awaited<ReturnType<typeof applyMigration>>): unknown {
  return { ...result, detect: redactDetect(result.detect) };
}

export async function migrateCommand(args: string[], deps: MigrateCommandDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const setExitCode = deps.setExitCode ?? ((code: number) => {
    process.exitCode = code;
  });

  const [subcommand = "", ...rest] = args;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    stdout.write(USAGE);
    return;
  }

  let input: MigrationInput;
  try {
    input = parseInput(findArg(rest, "--input"));
  } catch (error) {
    stderr.write(`omagy migrate: ${(error as Error).message}\n`);
    setExitCode(1);
    return;
  }

  try {
    if (subcommand === "detect") {
      const result = await detectMigration(input);
      stdout.write(shouldJson(rest) ? `${JSON.stringify(redactDetect(result), null, 2)}\n` : renderDetect(result));
      return;
    }
    if (subcommand === "apply") {
      const result = await applyMigration(input);
      stdout.write(shouldJson(rest) ? `${JSON.stringify(redactApply(result), null, 2)}\n` : renderApply(result));
      return;
    }
    if (subcommand === "doctor") {
      const result = await doctorMigration(input);
      stdout.write(shouldJson(rest) ? `${JSON.stringify(result, null, 2)}\n` : renderDoctor(result));
      if (!result.ok) setExitCode(1);
      return;
    }
    throw new Error(`unknown subcommand: ${subcommand}`);
  } catch (error) {
    const typedError = error as Error & { detect?: unknown; confirmationRequired?: boolean };
    const detect = typedError.detect;
    if (typedError.confirmationRequired) {
      if (shouldJson(rest)) {
        stdout.write(`${JSON.stringify({ ok: false, status: "confirmation_required", command: "omagy migrate apply", error: typedError.message, detect: detect ? redactDetect(detect as Awaited<ReturnType<typeof detectMigration>>) : undefined }, null, 2)}\n`);
      } else {
        stdout.write([
          "Migration apply requires confirmation.",
          "Run `omagy migrate detect --json`, review canonical applyable/mergeable/review-required/conflict items, then rerun apply with the current applyToken in --input.",
          "",
          detect ? renderDetect(detect as Awaited<ReturnType<typeof detectMigration>>) : "",
        ].join("\n"));
      }
      setExitCode(1);
      return;
    }
    if (shouldJson(rest) && detect) {
      stdout.write(`${JSON.stringify({ ok: false, command: "omagy migrate apply", error: (error as Error).message, detect: redactDetect(detect as Awaited<ReturnType<typeof detectMigration>>) }, null, 2)}\n`);
    } else {
      stderr.write(`omagy migrate: ${(error as Error).message}\n`);
    }
    setExitCode(1);
  }
}
