import { Database } from "bun:sqlite";
import { join } from "node:path";
import { sessionFolder } from "./storage";

/**
 * Marks a session as running, or returns null if another process is running it.
 * The session's folder must exist. Call the returned function to release the lock.
 *
 * SQLite is used only for its file lock: the system drops it when the process ends,
 * however it ends. A saved process ID could be left behind by a crash and then match
 * an unrelated process.
 */
export function lockSession(root: string, sessionId: string): (() => void) | null {
  const db = new Database(join(sessionFolder(root, sessionId), "lock"));
  try {
    db.run("PRAGMA busy_timeout = 0");
    db.run("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") return null;
    throw error;
  }
  return () => db.close();
}
