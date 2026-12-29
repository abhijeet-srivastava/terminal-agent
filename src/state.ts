import type { TODO } from "./events";

/** One line of state.jsonl. Everything else is rebuilt from events.jsonl. */
export type SavedState = {
  turn: number;
  totalCostUsd: number;
  plan: TODO[];
  sandboxId: string;
  branch: string;
  lastCommit: string | null;
};

export interface StateStore {
  /** Adds the full state as a new line. The last complete line is the current one. */
  save(state: SavedState): Promise<void>;
}
