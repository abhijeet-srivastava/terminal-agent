import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockSession } from "./session-lock";
import { listSessionIds, openSessionStorage } from "./storage";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-lock-"));
  await (await openSessionStorage(root, "session-1")).close();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("only one holder at a time", () => {
  const unlock = lockSession(root, "session-1");
  expect(unlock).not.toBeNull();
  expect(lockSession(root, "session-1")).toBeNull();
  unlock?.();
  const again = lockSession(root, "session-1");
  expect(again).not.toBeNull();
  again?.();
});

test("a killed process releases its lock", async () => {
  const script = `
    import { lockSession } from ${JSON.stringify(join(import.meta.dir, "session-lock.ts"))};
    globalThis.unlock = lockSession(${JSON.stringify(root)}, "session-1");
    console.log(globalThis.unlock ? "locked" : "busy");
    await Bun.sleep(60_000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe" });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain("locked");
  expect(lockSession(root, "session-1")).toBeNull();

  child.kill("SIGKILL");
  await child.exited;
  const unlock = lockSession(root, "session-1");
  expect(unlock).not.toBeNull();
  unlock?.();
});

test("lists saved sessions, oldest first", async () => {
  await (await openSessionStorage(root, "session-0")).close();
  expect(await listSessionIds(root)).toEqual(["session-0", "session-1"]);
  expect(await listSessionIds(join(root, "nowhere"))).toEqual([]);
});
