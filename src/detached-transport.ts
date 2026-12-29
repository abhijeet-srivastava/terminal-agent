import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/**
 * MCP over a child process, like the SDK's StdioClientTransport, but in its own
 * process group. Ctrl-C in a terminal reaches the whole group of the agent, so the
 * SDK's version would lose the connection just when it is needed to stop cleanly.
 */
export class DetachedTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child?: Bun.Subprocess<"pipe", "pipe", "ignore">;

  constructor(private readonly command: string[]) {}

  async start(): Promise<void> {
    this.child = Bun.spawn(this.command, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    });
    void this.read(this.child.stdout);
  }

  private async read(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const buffer = new ReadBuffer();
    try {
      for await (const bytes of stdout) {
        buffer.append(Buffer.from(bytes));
        for (let message; (message = buffer.readMessage()) !== null; ) this.onmessage?.(message);
      }
    } catch (error) {
      // Not a valid message, so nothing after it can be trusted either.
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      this.child?.kill();
    } finally {
      this.onclose?.();
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.child || this.child.exitCode !== null) throw new Error("Not connected");
    this.child.stdin.write(serializeMessage(message));
    await this.child.stdin.flush();
  }

  async close(): Promise<void> {
    const { child } = this;
    if (!child || child.exitCode !== null) return;
    // The server exits when its input ends. Force it if it doesn't.
    await child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(2_000)]);
    child.kill();
  }
}
