import { resolve } from "node:path";
import { z } from "zod";
import type { Tool } from "../src/tools";
import { runCommand } from "./run-command";

// These run inside the sandbox. They don't restrict paths or commands: the
// container is the boundary, and it holds nothing but a copy of the repo.

const MAX_FILE_BYTES = 10_000_000;

export function createTools(root: string): Tool<unknown>[] {
  return [
    defineTool({
      name: "read_file",
      description:
        "Read a text file. Long results are cut in the middle, so read long files in " +
        "parts with offset and limit.",
      schema: z.strictObject({
        path: z.string().describe("Path relative to the repo root"),
        offset: z.int().min(1).default(1).describe("First line to read, counted from 1"),
        limit: z.int().min(1).max(2000).default(400).describe("Most lines to read"),
      }),
      async run({ path, offset, limit }) {
        const text = await readText(resolve(root, path));
        const lines = text.split("\n");
        const part = lines.slice(offset - 1, offset - 1 + limit);
        if (part.length === 0) {
          return { ok: false, output: `The file has only ${lines.length} lines.` };
        }
        const last = offset + part.length - 1;
        return {
          ok: true,
          output: `[lines ${offset}-${last} of ${lines.length}]\n${part.join("\n")}`,
        };
      },
    }),

    defineTool({
      name: "edit_file",
      description:
        "Replace old_text with new_text in a file. old_text must match exactly once. " +
        "To create a new file, leave old_text empty.",
      schema: z.strictObject({
        path: z.string().describe("Path relative to the repo root"),
        old_text: z.string(),
        new_text: z.string(),
      }),
      async run({ path, old_text, new_text }) {
        const fullPath = resolve(root, path);
        if (old_text === "") {
          if (await Bun.file(fullPath).exists()) {
            return { ok: false, output: "The file already exists. Set old_text to edit it." };
          }
          await Bun.write(fullPath, new_text);
          return { ok: true, output: `Created ${path}.` };
        }

        const text = await readText(fullPath);
        const first = text.indexOf(old_text);
        if (first === -1) return { ok: false, output: "old_text was not found in the file." };
        if (text.indexOf(old_text, first + 1) !== -1) {
          return {
            ok: false,
            output: "old_text appears more than once. Include more surrounding text.",
          };
        }
        await Bun.write(
          fullPath,
          text.slice(0, first) + new_text + text.slice(first + old_text.length),
        );
        return { ok: true, output: `Edited ${path}.` };
      },
    }),

    defineTool({
      name: "ripgrep",
      description: "Search file contents with a regular expression. Skips ignored files.",
      schema: z.strictObject({
        pattern: z.string(),
        path: z.string().default(".").describe("File or folder to search"),
        glob: z.string().optional().describe('Only search matching files, such as "*.ts"'),
      }),
      async run({ pattern, path, glob }, signal) {
        const args = ["--line-number", "--no-heading", "--sort=path"];
        args.push("--max-columns=300", "--max-count=50", "--hidden", "--glob=!.git");
        if (glob !== undefined) args.push(`--glob=${glob}`);
        const result = await runCommand(["rg", ...args, "--", pattern, path], {
          cwd: root,
          signal,
          timeoutMs: 60_000,
        });
        // rg exits with 1 when nothing matches, which is a valid answer.
        if (result.exitCode === 1) return { ok: true, output: "No matches." };
        return { ok: result.exitCode === 0, output: result.output };
      },
    }),

    defineTool({
      name: "run_shell",
      description:
        "Run a bash command in the repo root. There is no internet access. Processes " +
        "left in the background are stopped when the command ends.",
      schema: z.strictObject({
        command: z.string(),
        timeout_seconds: z.int().min(1).max(600).default(120),
      }),
      async run({ command, timeout_seconds }, signal) {
        const result = await runCommand(["bash", "-c", command], {
          cwd: root,
          signal,
          timeoutMs: timeout_seconds * 1000,
        });
        const ending =
          result.stopped === "timeout"
            ? `[stopped after ${timeout_seconds} seconds]`
            : result.stopped === "cancelled"
              ? "[stopped by the user]"
              : `[exit code ${result.exitCode}]`;
        return { ok: result.exitCode === 0, output: `${result.output}\n${ending}` };
      },
    }),

    defineTool({
      name: "git",
      description:
        "Show the working tree status, or the changes since the last commit. " +
        "Your changes are committed for you after every turn.",
      schema: z.strictObject({
        operation: z.enum(["status", "diff"]),
        path: z.string().optional().describe("Only this file or folder"),
      }),
      async run({ operation, path }, signal) {
        const args = operation === "status" ? ["status", "--short"] : ["diff", "HEAD"];
        const result = await runCommand(
          ["git", "--no-pager", ...args, "--", ...(path === undefined ? [] : [path])],
          { cwd: root, signal, timeoutMs: 60_000 },
        );
        return { ok: result.exitCode === 0, output: result.output || "No changes." };
      },
    }),
  ];
}

/** Checks the model's input against the schema before running the tool. */
function defineTool<Schema extends z.ZodType>(tool: {
  name: string;
  description: string;
  schema: Schema;
  run: Tool<z.output<Schema>>["run"];
}): Tool<unknown> {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.schema, { io: "input" }),
    async run(input, signal) {
      const parsed = tool.schema.safeParse(input);
      if (!parsed.success) {
        return { ok: false, output: `Invalid input:\n${z.prettifyError(parsed.error)}` };
      }
      try {
        return await tool.run(parsed.data, signal);
      } catch (error) {
        return { ok: false, output: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

async function readText(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error("File not found.");
  if (file.size > MAX_FILE_BYTES) throw new Error("The file is too large to read (over 10 MB).");
  const text = await file.text();
  if (text.includes("\0")) throw new Error("This is a binary file.");
  return text;
}
