export type CommandResult = {
  /** Standard output and errors together, in the order they arrived. */
  output: string;
  /** null if the command was stopped. */
  exitCode: number | null;
  stopped?: "timeout" | "cancelled";
};

/** Bytes kept from the start and from the end of very long output. */
const KEEP_BYTES = 500_000;

/** Runs a command, and returns only once it and its child processes have stopped. */
export async function runCommand(
  command: string[],
  options: { cwd: string; signal: AbortSignal; timeoutMs: number },
): Promise<CommandResult> {
  options.signal.throwIfAborted();
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Gives the command its own process group, so its children can be stopped too.
    detached: true,
  });
  const killGroup = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Everything in the group has already exited.
    }
  };

  let stopped: CommandResult["stopped"];
  const stop = (reason: "timeout" | "cancelled") => {
    stopped ??= reason;
    killGroup();
  };
  const onAbort = () => stop("cancelled");
  options.signal.addEventListener("abort", onAbort);
  const timer = setTimeout(() => stop("timeout"), options.timeoutMs);

  const output = new OutputBuffer();
  const reading = Promise.all([output.readFrom(child.stdout), output.readFrom(child.stderr)]);
  try {
    const exitCode = await child.exited;
    // Background processes keep the output open, so stop them before waiting for it.
    killGroup();
    // A process that left the group could still hold it open, so don't wait forever.
    await Promise.race([reading, Bun.sleep(1_000)]);
    return { output: output.toString(), exitCode: stopped ? null : exitCode, stopped };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
  }
}

/** Keeps the start and end of the output, so a flood can't use up the memory. */
class OutputBuffer {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private dropped = 0;

  async readFrom(stream: ReadableStream<Uint8Array>): Promise<void> {
    for await (const bytes of stream) this.add(Buffer.from(bytes));
  }

  private add(bytes: Buffer): void {
    const room = KEEP_BYTES - this.head.length;
    if (room > 0) {
      this.head = Buffer.concat([this.head, bytes.subarray(0, room)]);
      bytes = bytes.subarray(room);
    }
    this.tail = Buffer.concat([this.tail, bytes]);
    // Trimmed only at double size, so most chunks don't copy the whole buffer.
    if (this.tail.length > KEEP_BYTES * 2) this.trim();
  }

  private trim(): void {
    const extra = this.tail.length - KEEP_BYTES;
    if (extra <= 0) return;
    this.dropped += extra;
    this.tail = Buffer.from(this.tail.subarray(extra));
  }

  toString(): string {
    this.trim();
    const gap = this.dropped > 0 ? `\n[... ${this.dropped} bytes dropped ...]\n` : "";
    return this.head.toString() + gap + this.tail.toString();
  }
}
