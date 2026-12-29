import { expect, test } from "bun:test";
import { createHooks, deletesRepo, hideSecrets } from "./default-hooks";

test.each([
  "rm -rf .",
  "rm -rf *",
  "rm -fr ./*",
  "rm -rf /work",
  "rm -rf /work/",
  "rm -rf /work/*",
  "rm -rf /",
  "rm -rf /*",
  "rm -rf ..",
  "rm -r .git",
  "rm -rf ./.git/",
  "rm -rf .git/*",
  "rm -rf .git*",
  'rm -rf "$PWD"',
  "rm --recursive --force .git",
  "sudo /bin/rm -rf .git",
  "bun test && rm -rf src .git",
  "cd src && rm -rf ../.git",
])("blocks %s", (command) => {
  expect(deletesRepo(command, "/work")).toBe(true);
});

test.each([
  "rm -rf dist",
  "rm -rf dist/*",
  "rm -rf node_modules .cache",
  "cd dist && rm -rf *",
  "rm .git/index.lock",
  "rm -rf /tmp/x",
  "rm -rf /workshop",
  "rm old.ts",
  "git rm -r src/old",
  "grep -r . src",
])("allows %s", (command) => {
  expect(deletesRepo(command, "/work")).toBe(false);
});

test("the hooks block the command and clean the output", async () => {
  const hooks = createHooks("/work");
  const toolCall = { id: "1", name: "run_shell", input: { command: "rm -rf .git" } };
  expect((await hooks.preToolUse({ toolCall })).decision).toBe("blocked");
  expect((await hooks.preToolUse({ toolCall: { ...toolCall, input: "bad" } })).decision).toBe(
    "allowed",
  );
  const result = { ok: false, output: `key: sk-${"a1".repeat(15)}` };
  expect(await hooks.postToolUse({ toolCall, result })).toEqual({
    ok: false,
    output: "key: [hidden]",
  });
});

test("hides every known key format", () => {
  const body = "Ab1".repeat(14);
  expect(hideSecrets(`x ghp_${body} y`)).toBe("x [hidden] y");
  expect(hideSecrets(`github_pat_${body}`)).toBe("[hidden]");
  expect(hideSecrets("id=AKIAABCDEFGHIJKLMNOP")).toBe("id=[hidden]");
  expect(hideSecrets(`AWS_SECRET_ACCESS_KEY="${body.slice(0, 40)}"`)).toBe(
    'AWS_SECRET_ACCESS_KEY="[hidden]"',
  );
  const label = "RSA PRIVATE KEY";
  expect(hideSecrets(`a\n-----BEGIN ${label}-----\nxyz\n-----END ${label}-----\nb`)).toBe(
    "a\n[hidden]\nb",
  );
  expect(hideSecrets(`-----BEGIN ${label}-----\ncut off`)).toBe("[hidden]");
});

test("leaves ordinary text alone", () => {
  const text = "task-list-with-a-very-long-name-here sk-short const token = getToken();";
  expect(hideSecrets(text)).toBe(text);
});
