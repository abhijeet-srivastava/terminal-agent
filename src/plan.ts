import type { TODO } from "./events";
import type { ToolDefinition } from "./tools";

/** Runs on this machine, not in the sandbox: it only changes the agent's own state. */
export const updatePlanTool: ToolDefinition = {
  name: "update_plan",
  description:
    "Replace your whole plan. Send every item each time, including finished ones. " +
    "Call this when you start a task and whenever an item's status changes.",
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            text: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "done"] },
          },
          required: ["id", "text", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["items"],
    additionalProperties: false,
  },
};

/** Returns null if the model's input does not match the schema. */
export function parsePlan(input: unknown): TODO[] | null {
  if (typeof input !== "object" || input === null || !("items" in input)) return null;
  if (!Array.isArray(input.items) || !input.items.every(isTodo)) return null;
  return input.items.map(({ id, text, status }) => ({ id, text, status }));
}

function isTodo(value: unknown): value is TODO {
  if (typeof value !== "object" || value === null) return false;
  const { id, text, status } = value as Record<string, unknown>;
  return (
    typeof id === "string" &&
    typeof text === "string" &&
    (status === "pending" || status === "in_progress" || status === "done")
  );
}
