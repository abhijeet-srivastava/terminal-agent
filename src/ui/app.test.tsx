import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { DEFAULT_LIMITS } from "../agent";
import type { TODO } from "../events";
import { App, budgetLevel } from "./app";
import { currentItem, inScrollThumb, planTop } from "./plan-box";
import { initialState, type UiState } from "./state";

/** Items before `current` are done, and the rest are pending. */
function plan(count: number, current: number): TODO[] {
  return Array.from({ length: count }, (_, i) => ({
    id: "same",
    text: `Item ${i + 1}.`,
    status: i < current ? "done" : i === current ? "in_progress" : "pending",
  }));
}

function show(state: Partial<UiState>, onCtrlC = () => {}) {
  const view = (changes: Partial<UiState>) => (
    <App state={{ ...initialState(), ...changes }} limits={DEFAULT_LIMITS} onCtrlC={onCtrlC} />
  );
  const screen = render(view(state));
  return {
    text: () => screen.lastFrame() ?? "",
    update: (changes: Partial<UiState>) => screen.rerender(view(changes)),
    press: async (keys: string) => {
      await Bun.sleep(20);
      screen.stdin.write(keys);
      await Bun.sleep(50);
    },
    close: () => screen.unmount(),
  };
}

test("shows the log, reply, plan, activity and budget from top to bottom", () => {
  const screen = show({
    log: [{ id: 0, kind: "notice", text: "Logged" }],
    replyText: "Writing",
    plan: plan(2, 1),
    working: true,
    runningTool: { id: "1", text: "git {}" },
    turn: 4,
    contextTokens: 12_000,
    costUsd: 0.0132,
  });
  const parts = [
    "Logged",
    "Writing",
    "[x] Item 1.",
    "[>] Item 2.",
    "git {}",
    "Turn 4/50 · context 12k/200k · $0.0132/$0.50",
  ];
  const places = parts.map((part) => screen.text().indexOf(part));
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(screen.text()).not.toContain("to scroll");
  screen.close();
});

test("arrow keys scroll a long plan, until the agent moves to another item", async () => {
  const screen = show({ plan: plan(14, 5) });
  expect(screen.text()).toContain("5/14 done · 2 above · 4 below");
  await screen.press("\x1b[B");
  expect(screen.text()).toContain("3 above · 3 below");
  await screen.press("\x1b[A");
  await screen.press("\x1b[A");
  expect(screen.text()).toContain("1 above · 5 below");
  screen.update({ plan: plan(14, 6) });
  expect(screen.text()).toContain("6/14 done · 3 above · 3 below");
  screen.close();
});

test("passes on every Ctrl-C, even two that arrive together", async () => {
  let presses = 0;
  const screen = show({}, () => presses++);
  await screen.press("\x03");
  expect(presses).toBe(1);
  await screen.press("\x03\x03");
  expect(presses).toBe(3);
  await screen.press("c");
  expect(presses).toBe(3);
  screen.close();
});

test("the plan view stays inside the plan", () => {
  expect(planTop(14, 8, 0, null)).toBe(0);
  expect(planTop(14, 8, 5, null)).toBe(2);
  expect(planTop(14, 8, 13, null)).toBe(6);
  expect(planTop(14, 8, 5, -1)).toBe(0);
  expect(planTop(14, 8, 5, 99)).toBe(6);
});

test("the current item is the active one, then the next one, then the last one", () => {
  expect(currentItem(plan(3, 1))).toBe(1);
  expect(currentItem(plan(3, 1).filter((item) => item.status !== "in_progress"))).toBe(1);
  expect(currentItem(plan(3, 3))).toBe(2);
});

test("the scroll bar reaches both ends", () => {
  const bar = (top: number, count: number) =>
    Array.from({ length: 8 }, (_, row) => (inScrollThumb(row, top, 8, count) ? "#" : ".")).join("");
  expect(bar(0, 16)).toBe("####....");
  expect(bar(8, 16)).toBe("....####");
  expect(bar(192, 200)).toBe(".......#");
});

test("the budget warns at 70% and 90%, or at a level of its own", () => {
  expect(budgetLevel(34, 50)).toBe("normal");
  expect(budgetLevel(35, 50)).toBe("warning");
  expect(budgetLevel(45, 50)).toBe("critical");
  expect(budgetLevel(149_000, 200_000, 150_000)).toBe("normal");
  expect(budgetLevel(150_000, 200_000, 150_000)).toBe("warning");
});
