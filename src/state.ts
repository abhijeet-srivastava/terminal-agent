import type { TODO } from "./events";

/** One line of state.jsonl. Everything else is rebuilt from events.jsonl. */
export type SavedState = {
  turn: number;
  totalCostUsd: number;
  plan: TODO[];
  sandboxId: string;
  branch: string;
  /** The commit the agent started from. Missing in sessions saved before 2026-12-30. */
  baseCommit?: string;
  lastCommit: string | null;
};

export interface StateStore {
  /** Adds the full state as a new line. The last complete line is the current one. */
  save(state: SavedState): Promise<void>;
}
