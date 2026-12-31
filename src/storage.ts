import { mkdir, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { EventLog } from "./agent";
import type { SavedEvent } from "./events";
import type { SavedState, StateStore } from "./state";

// Each session has a folder with two append-only files, one JSON value per line:
//   events.jsonl   every saved event
//   state.jsonl    one full state per save; the last line is the current one
// and, once a trace was sent:
//   traces.jsonl   which runs are already in Langfuse

export type SessionStorage = {
  log: EventLog;
  state: StateStore;
  close(): Promise<void>;
};

export type LoadedSession = { events: SavedEvent[]; state: SavedState | null };

/** Opens a session's files for appending, creating them if needed. */
export async function openSessionStorage(
  root: string,
  sessionId: string,
): Promise<SessionStorage> {
  const folder = sessionFolder(root, sessionId);
  // Readable only by this user, because the log holds code and command output.
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Keeps git from ever picking up the logs, whatever the repo's own .gitignore says.
  await Bun.write(join(root, ".agent", ".gitignore"), "*\n");

  const events = await JsonlFile.open(join(folder, "events.jsonl"));
  const states = await JsonlFile.open(join(folder, "state.jsonl"));
  return {
    log: { append: (event) => events.append({ ...event, time: new Date().toISOString() }) },
    state: { save: (state) => states.append(state) },
    close: async () => {
      await events.close();
      await states.close();
    },
  };
}

/** Reads a session back. A missing session has no events and no state. */
export async function loadSession(root: string, sessionId: string): Promise<LoadedSession> {
  const folder = sessionFolder(root, sessionId);
  const events = await readJsonl<SavedEvent>(join(folder, "events.jsonl"));
  const states = await readJsonl<SavedState>(join(folder, "state.jsonl"));
  return { events, state: states.at(-1) ?? null };
}

type SentRun = { run: number };

/** The numbers of the runs whose traces were already sent. */
export async function loadSentRuns(root: string, sessionId: string): Promise<Set<number>> {
  const sent = await readJsonl<SentRun>(join(sessionFolder(root, sessionId), "traces.jsonl"));
  return new Set(sent.map(({ run }) => run));
}

export async function saveSentRun(root: string, sessionId: string, run: number): Promise<void> {
  const file = await JsonlFile.open(join(sessionFolder(root, sessionId), "traces.jsonl"));
  try {
    await file.append({ run } satisfies SentRun);
  } finally {
    await file.close();
  }
}

/** The IDs of all saved sessions, oldest first. */
export async function listSessionIds(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, ".agent"), { withFileTypes: true });
    return entries.flatMap((entry) => (entry.isDirectory() ? [entry.name] : [])).sort();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

export function sessionFolder(root: string, sessionId: string): string {
  // The ID becomes a folder name, so it must not be able to point elsewhere.
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    throw new Error(`Invalid session ID: ${sessionId}`);
  }
  return join(root, ".agent", sessionId);
}

export class JsonlFile {
  private constructor(
    private readonly handle: FileHandle,
    /** Bytes of complete lines written so far. */
    private size: number,
  ) {}

  static async open(path: string): Promise<JsonlFile> {
    const handle = await open(path, "a", 0o600);
    // A crash can leave half a line at the end. Remove it, or the next line would
    // be joined to it and both would be unreadable.
    const bytes = await Bun.file(path).bytes();
    const size = bytes.lastIndexOf(NEWLINE) + 1;
    if (size < bytes.length) await handle.truncate(size);
    return new JsonlFile(handle, size);
  }

  async append(value: unknown): Promise<void> {
    const line = `${JSON.stringify(value)}\n`;
    try {
      await this.handle.appendFile(line);
      // Wait for the disk, so a saved tool_start survives even a power cut.
      await this.handle.datasync();
    } catch (error) {
      // For example, a full disk. Drop whatever part of the line was written.
      await this.handle.truncate(this.size).catch(() => {});
      throw error;
    }
    this.size += Buffer.byteLength(line);
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

const NEWLINE = 0x0a;

export async function readJsonl<T>(path: string): Promise<T[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];

  const lines = (await file.text()).split("\n");
  // Empty after a complete line, or a half-written line after a crash.
  lines.pop();
  // Damage anywhere else is not from a crash, so report it instead of skipping it.
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as T;
    } catch {
      throw new Error(`${path}: line ${index + 1} is not valid JSON`);
    }
  });
}
