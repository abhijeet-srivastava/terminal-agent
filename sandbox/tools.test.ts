import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTools } from "./tools";

// ripgrep and git are tested in the real container, in docker-sandbox.test.ts.
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sandbox-tools-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(name: string, input: unknown, signal = new AbortController().signal) {
  const tool = createTools(root).find((tool) => tool.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(input, signal);
}
const file = (path: string) => Bun.file(join(root, path));

test("schemas describe the input, with only required fields required", () => {
  const readFile = createTools(root).find((tool) => tool.name === "read_file");
  expect(readFile?.inputSchema).toMatchObject({ type: "object", required: ["path"] });
});

test("wrong input is explained to the model", async () => {
  expect(await run("read_file", { file: "x" })).toMatchObject({
    ok: false,
    output: expect.stringContaining("path"),
  });
  expect(await run("read_file", "not json")).toMatchObject({ ok: false });
});

describe("read_file", () => {
  test("reads part of a file and says which part", async () => {
    await Bun.write(file("a.txt"), "one\ntwo\nthree\nfour");
    expect(await run("read_file", { path: "a.txt", offset: 2, limit: 2 })).toEqual({
      ok: true,
      output: "[lines 2-3 of 4]\ntwo\nthree",
    });
  });

  test("reports missing files, binary files and offsets past the end", async () => {
    await Bun.write(file("b.bin"), "a\0b");
    await Bun.write(file("a.txt"), "one");
    expect(await run("read_file", { path: "nope" })).toEqual({
      ok: false,
      output: "File not found.",
    });
    expect((await run("read_file", { path: "b.bin" })).ok).toBe(false);
    expect((await run("read_file", { path: "a.txt", offset: 9 })).ok).toBe(false);
  });
});

describe("edit_file", () => {
  test("replaces text literally and keeps the file mode", async () => {
    await Bun.write(file("a.sh"), "echo old");
    await chmod(join(root, "a.sh"), 0o755);
    const result = await run("edit_file", { path: "a.sh", old_text: "old", new_text: "$& $1" });
    expect(result.ok).toBe(true);
    expect(await file("a.sh").text()).toBe("echo $& $1");
    expect((await stat(join(root, "a.sh"))).mode & 0o777).toBe(0o755);
  });

  test("refuses missing or repeated text and leaves the file alone", async () => {
    await Bun.write(file("a.txt"), "aaa");
    for (const old_text of ["b", "aa"]) {
      expect((await run("edit_file", { path: "a.txt", old_text, new_text: "x" })).ok).toBe(false);
    }
    expect(await file("a.txt").text()).toBe("aaa");
  });

  test("creates files in new folders, but never overwrites one", async () => {
    const input = { path: "new/a.txt", old_text: "", new_text: "hi" };
    expect((await run("edit_file", input)).ok).toBe(true);
    expect(await file("new/a.txt").text()).toBe("hi");
    expect((await run("edit_file", input)).ok).toBe(false);
  });
});

describe("run_shell", () => {
  test("returns output, errors and the exit code", async () => {
    const result = await run("run_shell", { command: "echo out; echo err >&2; exit 3" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("out");
    expect(result.output).toContain("err");
    expect(result.output).toContain("[exit code 3]");
  });

  test("a timeout stops child processes too", async () => {
    const result = await run("run_shell", {
      command: "(sleep 2; touch late) & wait",
      timeout_seconds: 1,
    });
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining("stopped after 1") });
    await Bun.sleep(1_500);
    expect(await file("late").exists()).toBe(false);
  });

  test("cancelling stops the command", async () => {
    const controller = new AbortController();
    const result = run("run_shell", { command: "sleep 30" }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect(await result).toMatchObject({ ok: false, output: expect.stringContaining("by the user") });
  });

  test("a background process does not block the result", async () => {
    const started = Date.now();
    expect((await run("run_shell", { command: "sleep 30 & echo started" })).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("huge output keeps its start and end", async () => {
    const { output } = await run("run_shell", {
      command: "echo first; head -c 5000000 /dev/zero | tr '\\0' x; echo; echo last",
    });
    expect(output).toStartWith("first");
    expect(output).toContain("bytes dropped");
    expect(output).toContain("last\n");
    expect(output.length).toBeLessThan(1_100_000);
  });
});
