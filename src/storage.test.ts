import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "./events";
import type { SavedState } from "./state";
import { loadSession, openSessionStorage } from "./storage";

let root: string;
const path = (file: string) => join(root, ".agent", "session-1", file);
const turn = (n: number): AgentEvent => ({ type: "turn_started", turn: n });
const state = (n: number): SavedState => ({
  turn: n,
  totalCostUsd: n / 10,
  plan: [],
  sandboxId: "sandbox-1",
  branch: "agent/session-1",
  lastCommit: `commit-${n}`,
});

/** An event as it is read back, with the time it was saved. */
const timed = (event: AgentEvent) => ({ ...event, time: expect.any(String) });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-storage-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("reads back events in order, and the latest state", async () => {
  const storage = await openSessionStorage(root, "session-1");
  await storage.log.append(turn(1));
  await storage.log.append({ type: "message", message: { role: "user", content: "a\nb é" } });
  await storage.state.save(state(1));
  await storage.state.save(state(2));
  await storage.close();

  expect(await loadSession(root, "session-1")).toEqual({
    events: [
      timed(turn(1)),
      timed({ type: "message", message: { role: "user", content: "a\nb é" } }),
    ],
    state: state(2),
  });
});

test("reopening adds to the files instead of replacing them", async () => {
  for (const n of [1, 2]) {
    const storage = await openSessionStorage(root, "session-1");
    await storage.log.append(turn(n));
    await storage.close();
  }

  expect((await loadSession(root, "session-1")).events).toEqual([timed(turn(1)), timed(turn(2))]);
});

test("a half-written last line is ignored, then removed on reopen", async () => {
  const first = await openSessionStorage(root, "session-1");
  await first.log.append(turn(1));
  await first.state.save(state(1));
  await first.close();
  await appendFile(path("events.jsonl"), '{"type":"turn_st');
  await appendFile(path("state.jsonl"), '{"turn":2');

  expect(await loadSession(root, "session-1")).toEqual({ events: [timed(turn(1))], state: state(1) });

  const second = await openSessionStorage(root, "session-1");
  await second.log.append(turn(2));
  await second.close();
  expect((await loadSession(root, "session-1")).events).toEqual([timed(turn(1)), timed(turn(2))]);
});

test("damage before the last line is reported", async () => {
  const storage = await openSessionStorage(root, "session-1");
  await storage.close();
  await appendFile(path("events.jsonl"), `broken\n${JSON.stringify(turn(1))}\n`);

  await expect(loadSession(root, "session-1")).rejects.toThrow("line 1");
});

test("a missing session is empty", async () => {
  expect(await loadSession(root, "nothing-here")).toEqual({ events: [], state: null });
});

test("a session ID can't point outside the folder", async () => {
  await expect(openSessionStorage(root, "../../etc")).rejects.toThrow("Invalid session ID");
  await expect(loadSession(root, "")).rejects.toThrow("Invalid session ID");
});

test("only the current user can read the files", async () => {
  await (await openSessionStorage(root, "session-1")).close();

  expect((await stat(path("events.jsonl"))).mode & 0o777).toBe(0o600);
});
