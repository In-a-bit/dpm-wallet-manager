import readline from "node:readline/promises";
import { Writable } from "node:stream";

import { SetupError } from "./platform-config";

/** Questions asked in a terminal, shared by setup and the password reset command. */
export function openPrompt(): readline.Interface {
  const io = readline.createInterface({
    input: process.stdin,
    output: terminal,
    terminal: Boolean(process.stdout.isTTY),
  });
  answers(io); // Listening from the start, so no piped line is lost.
  return io;
}

/**
 * Where readline writes: the terminal, with a switch that swallows readline's echo while a hidden
 * answer is typed. readline has no such switch of its own.
 */
class Terminal extends Writable {
  muted = false;

  get columns(): number | undefined {
    return process.stdout.columns;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    if (!this.muted) process.stdout.write(chunk);
    done();
  }
}

const terminal = new Terminal();

/**
 * Answers in arrival order. readline's own question() drops a line that arrives before it is
 * asked, which is every line when the answers are piped in at once, as a script does.
 */
const pending = new WeakMap<
  readline.Interface,
  { lines: string[]; closed: boolean; wake?: () => void }
>();

function answers(io: readline.Interface) {
  let queue = pending.get(io);
  if (!queue) {
    const created: { lines: string[]; closed: boolean; wake?: () => void } = {
      lines: [],
      closed: false,
    };
    io.on("line", (line) => {
      created.lines.push(line);
      created.wake?.();
    });
    io.on("close", () => {
      created.closed = true;
      created.wake?.();
    });
    pending.set(io, created);
    queue = created;
  }
  return queue;
}

export async function ask(io: readline.Interface, prompt: string): Promise<string> {
  const queue = answers(io);
  if (prompt) process.stdout.write(prompt);
  for (;;) {
    const line = queue.lines.shift();
    if (line !== undefined) return line;
    if (queue.closed) throw new SetupError("No answer was given (the input ended).");
    await new Promise<void>((resolve) => (queue.wake = resolve));
  }
}

/** A question whose answer is not echoed: the prompt is written first, then the echo is muted. */
export async function askHidden(io: readline.Interface, prompt: string): Promise<string> {
  process.stdout.write(prompt);
  terminal.muted = true;
  try {
    return await ask(io, "");
  } finally {
    terminal.muted = false;
    process.stdout.write("\n");
  }
}
