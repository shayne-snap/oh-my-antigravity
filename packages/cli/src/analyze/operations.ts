import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { executeExploreOperation, type ExploreEnvelope } from "../explore/operations.js";

export interface AnalyzeArgs {
  prompt?: unknown;
  promptFile?: unknown;
  workingDirectory?: unknown;
  probe?: unknown;
}

export interface AnalyzeEnvelope {
  ok: boolean;
  command: "omagy analyze";
  mode?: "read-only-analysis";
  cwd?: string;
  question?: string;
  read_only?: boolean;
  evidence_labels?: ["Evidence", "Inference", "Unknown"];
  output_sections?: string[];
  recommended_agy_lanes?: string[];
  explore_probe?: ExploreEnvelope;
  synthesis_contract?: {
    ranked: boolean;
    confidence_required: boolean;
    file_references_required: boolean;
    evidence_vs_inference_required: boolean;
  };
  next_instruction?: string;
  code?: string;
  error?: string;
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw new Error("value must be a string");
  const trimmed = value.trim();
  return trimmed || undefined;
}

async function resolvePrompt(args: AnalyzeArgs): Promise<string | undefined> {
  const prompt = optionalString(args.prompt);
  const promptFile = optionalString(args.promptFile);
  if (prompt && promptFile) throw new Error("Choose exactly one of prompt or promptFile");
  if (prompt) return prompt;
  if (promptFile) return (await readFile(promptFile, "utf8")).trim();
  return undefined;
}

function errorEnvelope(code: string, error: string): AnalyzeEnvelope {
  return { ok: false, command: "omagy analyze", code, error };
}

export async function executeAnalyzeOperation(args: AnalyzeArgs = {}): Promise<AnalyzeEnvelope> {
  try {
    const cwd = resolve(optionalString(args.workingDirectory) ?? process.cwd());
    const question = await resolvePrompt(args);
    if (!question) return errorEnvelope("missing_prompt", "Missing prompt. Provide --prompt or --prompt-file.");

    const probePrompt = optionalString(args.probe) ?? question;
    const exploreProbe = await executeExploreOperation({ prompt: probePrompt, workingDirectory: cwd });

    return {
      ok: true,
      command: "omagy analyze",
      mode: "read-only-analysis",
      cwd,
      question,
      read_only: true,
      evidence_labels: ["Evidence", "Inference", "Unknown"],
      output_sections: ["Question", "Ranked synthesis", "Evidence", "Inference", "Unknowns / limits"],
      recommended_agy_lanes: ["explorer", "analyst"],
      explore_probe: exploreProbe,
      synthesis_contract: {
        ranked: true,
        confidence_required: true,
        file_references_required: true,
        evidence_vs_inference_required: true,
      },
      next_instruction: exploreProbe.ok
        ? "Use the probe evidence as the first read-only fact, inspect additional files as needed, then answer with ranked synthesis and explicit Evidence/Inference/Unknown sections."
        : "Use agy's native explorer or direct read-only inspection for bounded follow-up probes, then answer with ranked synthesis and explicit Evidence/Inference/Unknown sections.",
    };
  } catch (error) {
    return errorEnvelope("analyze_error", (error as Error).message);
  }
}

