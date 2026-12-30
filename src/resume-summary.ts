import type { TODO } from "./events";
import { PLAN_MARKS, printable, shorten } from "./plain-output";
import type { RestoredSession } from "./restore";
import type { ToolCall } from "./tools";

/** What the user sees before a session resumes: done so far, pending, and the next step. */
export function resumeSummary(session: RestoredSession): string {
  const { plan, pendingCalls } = session;
  const done = plan.filter((item) => item.status === "done");
  const pending = plan.filter((item) => item.status !== "done");

  const lines = [`Task: ${oneLine(session.task)}`, `Last run: ${lastRun(session)}`, soFar(session)];
  if (plan.length === 0) lines.push("Plan: the agent had not made one.");
  if (done.length > 0) lines.push("Done:", ...done.map(planLine));
  if (pending.length > 0) lines.push("Pending:", ...pending.map(planLine));

  if (session.finished) {
    lines.push("The task was already finished. Only the cleanup is left.");
    return lines.join("\n");
  }
  const current = pending.find((item) => item.status === "in_progress") ?? pending[0];
  const otherwise = pendingCalls.length > 0 ? "the unfinished tool calls" : "the agent's next step";
  lines.push(`Starts with: ${current ? oneLine(current.text) : otherwise}`);
  if (pendingCalls.length > 0) {
    lines.push("Unfinished tool calls:");
    for (const { call, started } of pendingCalls) {
      lines.push(`  > ${callText(call)} (${started ? "was interrupted" : "never ran"})`);
    }
  }
  return lines.join("\n");
}

/** A short entry for the list of sessions. */
export function sessionListEntry(sessionId: string, session: RestoredSession): string {
  return [
    `  ${sessionId}  ${lastRun(session)}`,
    `    ${oneLine(session.task)}`,
    `    ${soFar(session)}`,
  ].join("\n");
}

export function callText({ name, input }: ToolCall): string {
  return oneLine(`${name} ${JSON.stringify(input) ?? ""}`);
}

function lastRun({ finished, lastEnd }: RestoredSession): string {
  if (finished) return "finished, but not cleaned up";
  if (!lastEnd) return "crashed";
  if (lastEnd.outcome === "failed") return `failed: ${oneLine(lastEnd.reason)}`;
  return lastEnd.outcome === "cancelled" ? "stopped by you" : lastEnd.outcome;
}

function soFar({ turnsDone, totalCostUsd, plan }: RestoredSession): string {
  const done = plan.filter((item) => item.status === "done").length;
  const steps = plan.length > 0 ? `, ${done} of ${plan.length} plan items done` : "";
  return `So far: ${turnsDone} ${turnsDone === 1 ? "turn" : "turns"}, $${totalCostUsd.toFixed(4)}${steps}`;
}

function planLine({ status, text }: TODO): string {
  return `  ${PLAN_MARKS[status]} ${oneLine(text)}`;
}

function oneLine(text: string): string {
  return shorten(printable(text).replace(/\s+/g, " ").trim());
}
