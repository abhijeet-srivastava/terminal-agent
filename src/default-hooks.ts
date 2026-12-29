import { resolve } from "node:path/posix";
import type { Hooks } from "./hooks";

/** The hooks for a real session. workFolder is the repo's path inside the sandbox. */
export function createHooks(workFolder: string): Hooks {
  return {
    async preToolUse({ toolCall: { name, input } }) {
      if (name !== "run_shell") return { decision: "allowed" };
      const command = (input as { command?: unknown } | null)?.command;
      if (typeof command === "string" && deletesRepo(command, workFolder)) {
        return {
          decision: "blocked",
          reason: "it would delete the whole repo or its .git folder. Delete specific files instead.",
        };
      }
      return { decision: "allowed" };
    },
    async postToolUse({ result }) {
      return { ...result, output: hideSecrets(result.output) };
    },
    async sessionStart() {},
    async sessionEnd() {},
  };
}

/**
 * Finds a recursive rm of the repo, its .git or a folder above it. This catches
 * mistakes, not tricks: a shell command can be disguised in endless ways, and the
 * sandbox is what protects against those.
 */
export function deletesRepo(command: string, workFolder: string): boolean {
  let folder = workFolder;
  for (const part of command.split(/[;&|\n()]+/)) {
    const words = part
      .replace(/\$\{?PWD\}?/g, () => folder)
      .replace(/["']/g, "")
      .split(/\s+/)
      .filter(Boolean);

    if (words[0] === "cd" && words[1]) folder = resolve(folder, words[1]);

    const rm = words.findIndex((word) => word === "rm" || word.endsWith("/rm"));
    if (rm === -1) continue;
    const args = words.slice(rm + 1);
    if (!args.some((arg) => /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/.test(arg))) continue;

    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      // Deleting everything in a folder is as bad as deleting the folder.
      const target = resolve(folder, arg.replace(/(^|\/)\*$/, "$1") || ".");
      const isRepoOrAbove = target === "/" || `${workFolder}/`.startsWith(`${target}/`);
      if (isRepoOrAbove || new Bun.Glob(target).match(`${workFolder}/.git`)) return true;
    }
  }
  return false;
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
