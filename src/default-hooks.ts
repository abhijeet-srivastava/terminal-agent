import { resolve } from "node:path/posix";
import type { Hooks } from "./hooks";

/** The hooks for a real session. workFolder is the repo's path inside the sandbox. */
export function createHooks(workFolder: string): Hooks {
  return {
    async preToolUse({ toolCall: { name, input } }) {
      if (name !== "run_shell") return { decision: "allowed" };
      const command = (input as { command?: unknown } | null)?.command;
      const reason = typeof command === "string" && whyBlocked(command, workFolder);
      return reason ? { decision: "blocked", reason } : { decision: "allowed" };
    },
    async postToolUse({ result }) {
      return { ...result, output: hideSecrets(result.output) };
    },
    async sessionStart() {},
    async sessionEnd() {},
  };
}

const DELETES_REPO =
  "it would delete the whole repo, or delete or move its .git folder. Name specific files instead.";
const DELETES_IGNORED =
  "it would delete ignored files such as node_modules, which can't be installed again offline. " +
  "Leave out -x and -X, or name a folder.";
const DROPS_COMMITS =
  "it could drop or rewrite commits that are already saved, which ends the session. " +
  "To undo uncommitted changes, use git reset --hard without a commit. " +
  "Your changes are committed for you after every turn.";

/**
 * Finds commands that delete the repo, its .git or a folder above it, or move .git
 * away, and the forms of git clean, reset and commit that can ruin a session. Returns
 * the reason to block the command, or undefined to allow it. This catches mistakes, not
 * tricks: a shell command can be disguised in endless ways, and the sandbox is what
 * protects against those.
 */
export function whyBlocked(
  command: string,
  workFolder: string,
  startFolder = workFolder,
): string | undefined {
  let folder = startFolder;
  const { commands, nested } = splitCommands(command);
  for (const inner of nested) {
    const reason = whyBlocked(inner, workFolder, folder);
    if (reason) return reason;
  }

  /** Whether a path is the repo, a folder above it, or its .git. */
  const isRepo = (path: string) => {
    // Deleting everything in a folder is as bad as deleting the folder.
    const target = resolve(folder, path.replace(/(^|\/)\*$/, "$1") || ".");
    const isRepoOrAbove = target === "/" || `${workFolder}/`.startsWith(`${target}/`);
    return isRepoOrAbove || new Bun.Glob(target).match(`${workFolder}/.git`);
  };

  let previous: string[] = [];
  for (const { words: rawWords, piped } of commands) {
    const words = rawWords
      .map((word) => word.replaceAll(CURRENT_FOLDER, () => folder).replaceAll(REPO_FOLDER, () => workFolder))
      .filter(Boolean)
      // Leave out redirections, such as 2>&1 and > log.txt.
      .filter((word, i, all) => !/^\d*[<>]/.test(word) && !/^\d*(<|>>?)$/.test(all[i - 1] ?? ""));
    const input = piped ? previous : [];
    previous = words;

    if (words[0] === "cd" && words[1]) folder = resolve(folder, words[1]);

    // bash -c '...' and eval '...' run their text as a command.
    const shell = argsOf(words, "bash") ?? argsOf(words, "sh") ?? argsOf(words, "zsh");
    const script = shell?.[shell.findIndex((arg) => /^-[a-z]*c$/.test(arg)) + 1];
    if (shell?.some((arg) => /^-[a-z]*c$/.test(arg)) && script) {
      const reason = whyBlocked(script, workFolder, folder);
      if (reason) return reason;
    }
    if (words[0] === "eval") {
      const reason = whyBlocked(words.slice(1).join(" "), workFolder, folder);
      if (reason) return reason;
    }

    const git = argsOf(words, "git");
    const gitReason = git && whyGitBlocked(git, folder, workFolder, isRepo);
    if (gitReason) return gitReason;

    const find = argsOf(words, "find");
    if (find && findsWholeRepo(find, isRepo, true)) return DELETES_REPO;

    const mv = argsOf(words, "mv")?.filter((arg) => !arg.startsWith("-"));
    // In a shell, * leaves out .git, so moving * is only a reorganization.
    if (mv?.slice(0, -1).some((path) => !/(^|\/)\*[^/]*$/.test(path) && isRepo(path))) return DELETES_REPO;

    const rm = argsOf(words, "rm");
    if (!rm) continue;
    const recursive = rm.some((arg) => /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/.test(arg));
    if (recursive && rm.some((arg) => !arg.startsWith("-") && isRepo(arg))) return DELETES_REPO;

    if (!argsOf(words, "xargs")) continue;
    const listed = argsOf(input, "find");
    if (listed && findsWholeRepo(listed, isRepo, false)) return DELETES_REPO;
    if (recursive && input[0] === "ls") {
      const paths = input.slice(1).filter((arg) => !arg.startsWith("-"));
      if ((paths.length ? paths : ["."]).some(isRepo)) return DELETES_REPO;
    }
  }
  return undefined;
}

/** Checks git clean, reset and commit --amend, run from the given folder. */
function whyGitBlocked(
  args: string[],
  folder: string,
  workFolder: string,
  isRepo: (path: string) => boolean,
): string | undefined {
  // Options before the subcommand, such as git -C src clean.
  let start = 0;
  let gitFolder = folder;
  while (args[start]?.startsWith("-")) {
    if (args[start] === "-C") gitFolder = resolve(gitFolder, args[start + 1] ?? "");
    start += /^-[Cc]$/.test(args[start]!) ? 2 : 1;
  }
  const rest = args.slice(start + 1);

  if (args[start] === "clean") {
    const has = (flag: RegExp) => rest.some((arg) => flag.test(arg));
    if (has(/^(-[a-zA-Z]*n|--dry-run$)/) || !has(/^-[a-zA-Z]*[xX]/)) return undefined;
    const paths: string[] = [];
    let keepsPackages = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      // -e names files to keep, but not together with -X.
      if (/^(-[a-zA-Z]*e|--exclude)$/.test(arg)) keepsPackages ||= !!rest[++i]?.includes("node_modules");
      else if (arg.startsWith("--exclude=")) keepsPackages ||= arg.includes("node_modules");
      else if (!arg.startsWith("-")) paths.push(arg);
    }
    if (keepsPackages && !has(/^-[a-zA-Z]*X/)) return undefined;
    const cleansRepo = (paths.length ? paths : ["."]).some((path) => isRepo(resolve(gitFolder, path)));
    return cleansRepo ? DELETES_IGNORED : undefined;
  }

  if (!`${gitFolder}/`.startsWith(`${workFolder}/`)) return undefined;
  if (args[start] === "commit" && rest.includes("--amend")) return DROPS_COMMITS;
  if (args[start] === "reset") {
    const [target, ...paths] = rest.filter((arg) => !arg.startsWith("-"));
    // With paths, reset only unstages files.
    if (!target || /^(HEAD|@)$/.test(target) || paths.length || rest.includes("--")) return undefined;
    // With these options the name is a commit, and only git can tell if it is older.
    // Without them it could also be a path, so it must look like a commit.
    const isCommit =
      rest.some((arg) => /^--(hard|soft|mixed|merge|keep)$/.test(arg)) ||
      /[~^]|@\{|^ORIG_HEAD$|^[0-9a-f]{7,64}$/.test(target);
    return isCommit ? DROPS_COMMITS : undefined;
  }
  return undefined;
}

/** The words after a program's name, or undefined if the command doesn't use it. */
function argsOf(words: string[], program: string): string[] | undefined {
  const index = words.findIndex((word) => word === program || word.endsWith(`/${program}`));
  return index === -1 ? undefined : words.slice(index + 1);
}

/**
 * Whether find selects everything in the repo, or its .git. With mustDelete, it must
 * also delete what it selects, and only the tests before the delete count: in
 * "find . -delete -name x", the name comes too late to protect anything.
 */
function findsWholeRepo(
  args: string[],
  isRepo: (path: string) => boolean,
  mustDelete: boolean,
): boolean {
  let end = args.length;
  if (mustDelete) {
    end = args.findIndex(
      (arg, i) =>
        arg === "-delete" || (/^-(exec|ok)(dir)?$/.test(arg) && /^(.*\/)?rm$/.test(args[i + 1] ?? "")),
    );
    if (end === -1) return false;
  }
  const paths: string[] = [];
  let first = 0;
  for (; first < end; first++) {
    const arg = args[first]!;
    if (/^-[HLP]$/.test(arg)) continue;
    if (/^[-!(]/.test(arg)) break;
    paths.push(arg);
  }
  if (!(paths.length ? paths : ["."]).some(isRepo)) return false;

  // What comes before "or" is another branch, usually a folder to skip.
  let tests = args.slice(first, end);
  tests = tests.slice(Math.max(tests.lastIndexOf("-o"), tests.lastIndexOf("-or")) + 1);
  for (let i = 0; i < tests.length; i++) {
    const test = tests[i]!;
    const value = tests[i + 1] ?? "";
    if (test === "!" || test === "-not") {
      // Leaving something out still selects the rest.
      i++;
      if (tests[i + 1] && !tests[i + 1]!.startsWith("-")) i++;
    } else if (test === "-mindepth" || test === "-maxdepth") i++;
    else if (test === "-type" && /^[fd,]+$/.test(value)) i++;
    else if (/^-i?name$/.test(test) && new Bun.Glob(value).match(".git")) i++;
    else if (!/^([()]|-depth|-xdev|-mount|-print0?)$/.test(test)) return false;
  }
  return true;
}

// Stand-ins for folders that are only known while going through the commands.
const CURRENT_FOLDER = "\0current\0";
const REPO_FOLDER = "\0repo\0";

type ShellCommand = {
  words: string[];
  /** Whether it reads the output of the command before it. */
  piped: boolean;
};

/**
 * Splits a command line into commands and words. Quoted text stays one word, so a
 * commit message that mentions rm isn't mistaken for running it. nested holds the
 * commands inside "$(...)" and in text passed to a shell with <<, which do run.
 */
function splitCommands(line: string): { commands: ShellCommand[]; nested: string[] } {
  const nested: string[] = [];
  const source = line
    .replace(
      /(?<!<)<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:([\s\S]*?)\n)??[ \t]*\2(?=[\n)]|$)/g,
      (_match, _quote, _end, rest: string, body: string | undefined, offset: number) => {
        const before = line.slice(line.lastIndexOf("\n", offset) + 1, offset);
        if (body && /(^|[\s;&|/])(ba|z)?sh\b[^;&|]*$/.test(before)) nested.push(body);
        return rest;
      },
    )
    .replace(/\$\(\s*pwd(\s+-[LP])?\s*\)|`pwd`|\$PWD\b|\$\{PWD\}/g, CURRENT_FOLDER)
    .replace(
      /\$\(\s*git rev-parse --show-toplevel\s*\)|`git rev-parse --show-toplevel`/g,
      REPO_FOLDER,
    );

  const commands: ShellCommand[] = [];
  let current: ShellCommand = { words: [], piped: false };
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) current.words.push(word);
    word = undefined;
  };
  const tokens =
    /\\([\s\S])|'([^']*)'?|"((?:\\[\s\S]|[^"\\])*)"?|([<>]&)|([;&|\n()`]+)|([^\S\n]+)|([\s\S])/g;
  let commentEnd = 0;
  for (const token of source.matchAll(tokens)) {
    if (token.index < commentEnd) continue;
    const [, escaped, single, double, redirect, operator, space, other] = token;
    if (operator !== undefined) {
      endWord();
      if (current.words.length) {
        commands.push(current);
        current = { words: [], piped: operator.trim() === "|" };
      }
    } else if (space !== undefined) endWord();
    else if (escaped !== undefined) word = (word ?? "") + (escaped === "\n" ? "" : escaped);
    else if (double !== undefined) {
      word = (word ?? "") + double.replace(/\\(["\\$`])/g, "$1");
      for (const inner of double.matchAll(/(?<!\\)(?:\$\(([^)]*)\)?|`([^`]*)`)/g)) {
        nested.push(inner[1] ?? inner[2] ?? "");
      }
    } else if (other === "#" && word === undefined) {
      const newline = source.indexOf("\n", token.index);
      commentEnd = newline === -1 ? source.length : newline;
    } else word = (word ?? "") + (single ?? redirect ?? other ?? "");
  }
  endWord();
  if (current.words.length) commands.push(current);
  return { commands, nested };
}

const HIDDEN = "[hidden]";

/** Replaces secrets in well-known formats. */
export function hideSecrets(text: string): string {
  return (
    text
      // The end may be missing if only part of the file was read.
      .replace(
        /-----BEGIN ([A-Z ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g,
        HIDDEN,
      )
      .replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g, HIDDEN)
      .replace(/(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g, HIDDEN)
      .replace(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, HIDDEN)
      // AWS secret keys have no prefix, so they are found by their usual name.
      .replace(/(aws_secret_access_key["']?\s*[=:]\s*["']?)[A-Za-z0-9/+]{40}/gi, `$1${HIDDEN}`)
  );
}
