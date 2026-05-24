import { capturePane, paneLooksReady, sendKeysToPane } from "./tmux.js";

export interface NudgeConfig {
  delayMs: number;
  maxCount: number;
  message: string;
  scanIntervalMs: number;
}

export const DEFAULT_NUDGE_CONFIG: NudgeConfig = {
  delayMs: 30_000,
  maxCount: 3,
  scanIntervalMs: 5_000,
  message: "Next: read your inbox/mailbox, continue your assigned task now, and if blocked send the leader a concrete status update.",
};

interface PaneNudgeState {
  nudgeCount: number;
  firstIdleAt: number | null;
  lastNudgeAt: number | null;
}

export function paneHasActiveTask(capture: string): boolean {
  return [
    /omagy team api claim-task/i,
    /omagy team api transition-task-status/i,
    /current_task_id/i,
    /\bin_progress\b/i,
    /\bworking\b/i,
    /Running\.\.\./i,
    /●\s*(Bash|Read|Write|Edit|Search|Agent|Task|ManageTask)/i,
  ].some((pattern) => pattern.test(capture));
}

export function isPaneIdleCapture(capture: string): boolean {
  return paneLooksReady(capture) && !paneHasActiveTask(capture);
}

export function isPaneIdle(paneId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const captured = capturePane(paneId, 80, env);
  return Boolean(captured && isPaneIdleCapture(captured));
}

export class NudgeTracker {
  private readonly config: NudgeConfig;
  private readonly states = new Map<string, PaneNudgeState>();
  private lastScanAt = 0;

  constructor(config?: Partial<NudgeConfig>) {
    this.config = { ...DEFAULT_NUDGE_CONFIG, ...config };
  }

  checkAndNudge(
    paneIds: string[],
    leaderPaneId: string | undefined | null,
    env: NodeJS.ProcessEnv = process.env,
  ): string[] {
    const now = Date.now();
    if (now - this.lastScanAt < this.config.scanIntervalMs) return [];
    this.lastScanAt = now;
    const nudged: string[] = [];

    for (const paneId of paneIds) {
      if (!paneId || paneId === leaderPaneId) continue;
      let state = this.states.get(paneId);
      if (!state) {
        state = { nudgeCount: 0, firstIdleAt: null, lastNudgeAt: null };
        this.states.set(paneId, state);
      }
      if (state.nudgeCount >= this.config.maxCount) continue;
      if (!isPaneIdle(paneId, env)) {
        state.firstIdleAt = null;
        continue;
      }
      state.firstIdleAt ??= now;
      if (now - state.firstIdleAt < this.config.delayMs) continue;
      if (sendKeysToPane(paneId, this.config.message, env)) {
        state.nudgeCount += 1;
        state.lastNudgeAt = now;
        state.firstIdleAt = null;
        nudged.push(paneId);
      }
    }

    return nudged;
  }

  getSummary(): Record<string, { nudgeCount: number; lastNudgeAt: number | null }> {
    const summary: Record<string, { nudgeCount: number; lastNudgeAt: number | null }> = {};
    for (const [paneId, state] of this.states) {
      if (state.nudgeCount > 0) summary[paneId] = { nudgeCount: state.nudgeCount, lastNudgeAt: state.lastNudgeAt };
    }
    return summary;
  }

  get totalNudges(): number {
    let total = 0;
    for (const state of this.states.values()) total += state.nudgeCount;
    return total;
  }
}

const TRACKERS = new Map<string, NudgeTracker>();

export function teamNudgeTracker(teamName: string, config?: Partial<NudgeConfig>): NudgeTracker {
  const existing = TRACKERS.get(teamName);
  if (existing && !config) return existing;
  const tracker = new NudgeTracker(config);
  TRACKERS.set(teamName, tracker);
  return tracker;
}
