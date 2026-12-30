import { Box, Text, useInput, useStdin, useWindowSize } from "ink";
import { useState } from "react";
import type { TODO } from "../events";
import { PLAN_MARKS, printable } from "../plain-output";

const MAX_ITEMS_SHOWN = 8;
/** With less room than this, only the current item is shown. */
const MIN_ITEMS_SHOWN = 3;
/** Rows for the box's border and footer, the reply, the activity and the budget. */
const ROWS_FOR_THE_REST = 9;

/** The plan. If it is long, the view follows the current item, and arrow keys scroll it. */
export function PlanBox({ items }: { items: TODO[] }) {
  const { rows } = useWindowSize();
  const { isRawModeSupported } = useStdin();
  const height = Math.min(MAX_ITEMS_SHOWN, rows - ROWS_FOR_THE_REST);
  const current = currentItem(items);
  const fits = items.length <= height;
  const canScroll = !fits && height >= MIN_ITEMS_SHOWN;

  // Kept with the item that was current, so the view follows the agent again as soon
  // as it moves on to another item.
  const [scroll, setScroll] = useState({ current: -1, top: 0 });
  const topOf = (saved: typeof scroll) =>
    planTop(items.length, height, current, saved.current === current ? saved.top : null);
  const top = topOf(scroll);

  useInput(
    (_input, key) => {
      const step = key.upArrow ? -1 : key.downArrow ? 1 : 0;
      if (step === 0) return;
      setScroll((saved) => ({
        current,
        top: planTop(items.length, height, current, topOf(saved) + step),
      }));
    },
    { isActive: isRawModeSupported && canScroll },
  );

  if (items.length === 0) return null;
  if (!fits && !canScroll) {
    return (
      <Text wrap="truncate-end">
        {`Plan ${current + 1}/${items.length}: ${itemText(items[current]!)}`}
      </Text>
    );
  }

  const shown = fits ? items : items.slice(top, top + height);
  const done = items.filter((item) => item.status === "done").length;
  const below = items.length - top - height;
  return (
    <Box borderStyle="round" borderDimColor flexDirection="column" paddingX={1}>
      {shown.map((item, row) => (
        <Box key={row} justifyContent="space-between">
          <Text
            wrap="truncate-end"
            dimColor={item.status === "done"}
            bold={item.status === "in_progress"}
          >
            {itemText(item)}
          </Text>
          {canScroll && (
            <Box flexShrink={0} marginLeft={1}>
              <Text dimColor>{inScrollThumb(row, top, height, items.length) ? "█" : "│"}</Text>
            </Box>
          )}
        </Box>
      ))}
      {canScroll && (
        <Text dimColor wrap="truncate-end">
          {`${done}/${items.length} done · ${top} above · ${below} below · ↑↓ to scroll`}
        </Text>
      )}
    </Box>
  );
}

/** The item in progress, or else the next one, or else the last one. */
export function currentItem(items: TODO[]): number {
  const active = items.findIndex((item) => item.status === "in_progress");
  if (active !== -1) return active;
  const next = items.findIndex((item) => item.status === "pending");
  return next === -1 ? items.length - 1 : next;
}

/** The first item in view. scrolledTo is null while the view follows the current item. */
export function planTop(
  count: number,
  height: number,
  current: number,
  scrolledTo: number | null,
): number {
  const top = scrolledTo ?? current - Math.floor((height - 1) / 2);
  return Math.max(0, Math.min(top, count - height));
}

/** Whether a row of the scroll bar belongs to the part that marks the view. */
export function inScrollThumb(row: number, top: number, height: number, count: number): boolean {
  const size = Math.max(1, Math.round((height * height) / count));
  const start = Math.round((top / (count - height)) * (height - size));
  return row >= start && row < start + size;
}

function itemText({ status, text }: TODO): string {
  return `${PLAN_MARKS[status]} ${printable(text).replace(/\s+/g, " ")}`;
}
