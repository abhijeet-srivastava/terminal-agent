// The rules of the benchmark. Both agents get the same ones.

export type Settings = {
  tasksPerRepo: number;
  /** Fixes the random choice of tasks, so that anyone can repeat it. */
  seed: number;
  /** One turn is one reply from the model. */
  maxTurns: number;
  maxCostUsd: number;
  /** For one agent on one task, without the grading. */
  maxMinutes: number;
};

export const SETTINGS: Settings = {
  tasksPerRepo: 10,
  seed: 20261231,
  // More than our agent's normal 50, because these repos are large.
  maxTurns: 100,
  maxCostUsd: 0.5,
  // The same as in the official protocol.
  maxMinutes: 50,
};

/** If more than this share of an agent's runs stop at the turn limit, revisit the limit. */
export const MAX_TURN_LIMIT_SHARE = 0.1;
