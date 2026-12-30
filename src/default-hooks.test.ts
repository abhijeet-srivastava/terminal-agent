import { expect, test } from "bun:test";
import { createHooks, hideSecrets, whyBlocked } from "./default-hooks";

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
  expect(whyBlocked(command, "/work")).toContain("delete the whole repo");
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
  expect(whyBlocked(command, "/work")).toBeUndefined();
});

test.each([
  "find . -delete",
  "find -delete",
  "find /work -mindepth 1 -delete",
  "find . -type f -delete",
  "find . -delete -name '*.pyc'",
  "find . -not -path './.git/*' -delete",
  "find . -path ./.git -prune -o -type f -delete",
  "find . -name .git -exec rm -rf {} +",
  "find . -maxdepth 1 -exec rm -rf {} \\;",
  "find .git -type f -exec rm {} +",
  "find . -type f -print0 | xargs -0 rm",
  "ls -A | xargs rm -rf",
  "ls -A 2>&1 | xargs rm -rf",
  "ls -A 2> /dev/null | xargs rm -rf",
  "ls /work | xargs -I{} rm -rf {}",
  "rm -rf $(pwd)",
  'rm -rf "$(pwd)"/*',
  "rm -rf `pwd`",
  "rm -rf $(git rev-parse --show-toplevel)",
  'cd src && cd "$(git rev-parse --show-toplevel)" && rm -rf *',
  "mv .git /tmp/x",
  "mv .git .git.bak",
  "cd src && mv ../.git /tmp",
  "bash -c 'rm -rf .'",
  "cd src && sh -ec 'rm -rf ../.git'",
  'echo "$(rm -rf .)"',
  "bash <<'EOF'\nrm -rf .\nEOF",
  "cat > a.txt <<EOF\ndon't\nEOF\nrm -rf .",
  "echo it\\'s; rm -rf .",
])("blocks the common form %s", (command) => {
  expect(whyBlocked(command, "/work")).toContain("delete the whole repo");
});

test.each([
  "find . -name '*.pyc' -delete",
  "find . -type d -name node_modules -exec rm -rf {} +",
  "find . \\( -name a -o -name b \\) -delete",
  "find dist -delete",
  "find . -type f",
  "find . -name '*.ts' -exec grep -l rm {} +",
  "find . -name '*.log' | xargs rm",
  "cd dist && find . -delete",
  "ls dist/*.js | xargs rm -rf",
  "cd dist && ls | xargs rm -rf",
  "ls | grep log | xargs rm -rf",
  "rm -rf $(pwd)/dist",
  "mv src lib",
  "mv * packages/app/",
  "mv /tmp/x .git",
  "echo 'rm -rf .'",
  "git commit -m 'stop using rm -rf .'",
  'git commit -m "no more; rm -rf . here"',
  "git commit -F - <<'EOF'\nstop using rm -rf .\nEOF",
  "git commit -m \"$(cat <<'EOF'\nstop using rm -rf .\nEOF\n)\"",
  "bun test # not rm -rf .",
])("allows the harmless %s", (command) => {
  expect(whyBlocked(command, "/work")).toBeUndefined();
});

test.each([
  ["git clean -fdx", "node_modules"],
  ["git clean -xfd .", "node_modules"],
  ["git clean -f -d -X", "node_modules"],
  ["git clean -fdX -e node_modules", "node_modules"],
  ["cd src && git -C .. clean -fdx", "node_modules"],
  ["bun test; bash -c 'git clean -fdx'", "node_modules"],
  ["git reset --hard HEAD~2", "drop or rewrite"],
  ["git reset --hard HEAD^", "drop or rewrite"],
  ["git reset --hard abc1234", "drop or rewrite"],
  ["git -c core.pager=cat reset --hard main", "drop or rewrite"],
  ["git reset HEAD~1", "drop or rewrite"],
  ["git reset --soft main", "drop or rewrite"],
  ["git reset abc1234", "drop or rewrite"],
  ["git add -A && git commit --amend --no-edit", "drop or rewrite"],
])("blocks %s", (command, reason) => {
  expect(whyBlocked(command, "/work")).toContain(reason);
});

test.each([
  "git clean -fd",
  "git clean -ndx",
  "git clean -fdx dist",
  "git clean -fdx -e node_modules",
  "cd dist && git clean -fdx",
  "git reset --hard",
  "git reset --hard HEAD",
  "git reset --hard 2>&1",
  "git reset",
  "git reset src/a.ts",
  "git reset HEAD src/a.ts",
  "git reset HEAD~1 -- src/a.ts",
  "git commit -m 'explain --amend'",
  "cd /tmp/x && git commit --amend",
  "cd /tmp/x && git reset --hard HEAD~1",
  "git commit -m 'undo git reset --hard HEAD~2'",
])("allows %s", (command) => {
  expect(whyBlocked(command, "/work")).toBeUndefined();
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
