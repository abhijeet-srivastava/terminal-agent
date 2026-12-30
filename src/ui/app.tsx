import { Static, Text, type TextProps, useInput, useStdin } from "ink";
import { useEffect, useState } from "react";
import type { Limits } from "../agent";
import { PlanBox } from "./plan-box";
import type { LogKind, UiState } from "./state";

export type ShownLimits = Pick<
  Limits,
  "maxTurns" | "maxContextTokens" | "summarizeAtTokens" | "maxCostUsd"
>;

type AppProps = { state: UiState; limits: ShownLimits; onCtrlC: () => void };

const LOG_STYLES: Record<LogKind, TextProps> = {
  turn: { dimColor: true },
  reply: {},
  tool: { color: "cyan" },
  ok: { color: "green" },
  error: { color: "red" },
  output: { dimColor: true },
  notice: { color: "yellow" },
};

/** Finished text scrolls away above. The plan, activity and budget stay at the bottom. */
export function App({ state, limits, onCtrlC }: AppProps) {
  const { isRawModeSupported } = useStdin();
  // Reading the arrow keys turns off the terminal's own Ctrl-C signal, so it arrives here.
  useInput(
    (input, key) => {
      // Two quick presses can arrive together, as raw characters.
      const presses = key.ctrl && input === "c" ? 1 : input.split("\x03").length - 1;
      for (let i = 0; i < presses; i++) onCtrlC();
    },
    { isActive: isRawModeSupported },
  );

  return (
    <>
      <Static items={state.log}>
        {({ id, kind, text }) => (
          <Text key={id} {...LOG_STYLES[kind]}>
            {/* Ink gives empty text no height, which would lose blank lines. */}
            {text || " "}
          </Text>
        )}
      </Static>
      {state.replyText !== "" && <Text>{state.replyText}</Text>}
      <PlanBox items={state.plan} />
      {state.working && <Activity text={state.runningTool?.text ?? "Waiting for the model"} />}
      {state.turn > 0 && <Budget state={state} limits={limits} />}
    </>
  );
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function Activity({ text }: { text: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((current) => (current + 1) % SPINNER.length), 100);
    return () => clearInterval(timer);
  }, []);
  return <Text wrap="truncate-end">{`${SPINNER[frame]} ${text}`}</Text>;
}

const BUDGET_STYLES: Record<BudgetLevel, TextProps> = {
  normal: { dimColor: true },
  warning: { color: "yellow" },
  critical: { color: "red" },
};

function Budget({ state, limits }: { state: UiState; limits: ShownLimits }) {
  const { turn, contextTokens, costUsd } = state;
  const { maxTurns, maxContextTokens, summarizeAtTokens, maxCostUsd } = limits;
  // Context has its own warning level, because a high value is normal until the
  // history is summarized.
  const contextLevel = budgetLevel(contextTokens, maxContextTokens, summarizeAtTokens);
  return (
    <Text wrap="truncate-end">
      <Text {...BUDGET_STYLES[budgetLevel(turn, maxTurns)]}>{`Turn ${turn}/${maxTurns}`}</Text>
      <Text dimColor> · </Text>
      <Text {...BUDGET_STYLES[contextLevel]}>
        {`context ${thousands(contextTokens)}/${thousands(maxContextTokens)}`}
      </Text>
      <Text dimColor> · </Text>
      <Text {...BUDGET_STYLES[budgetLevel(costUsd, maxCostUsd)]}>
        {`$${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(2)}`}
      </Text>
    </Text>
  );
}

export type BudgetLevel = "normal" | "warning" | "critical";

/** How close a value is to the limit that fails the session. */
export function budgetLevel(used: number, limit: number, warnAt = limit * 0.7): BudgetLevel {
  if (used >= limit * 0.9) return "critical";
  return used >= warnAt ? "warning" : "normal";
}

function thousands(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}
