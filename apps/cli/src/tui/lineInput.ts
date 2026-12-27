// Lines typed or piped into the line console. Nothing that arrives early is lost.

import type { Interface } from "node:readline/promises";

export class LineInput {
  private readonly queue: string[] = [];
  private closed = false;
  private wake: (() => void) | null = null;
  private readonly rl: Interface;
  private readonly tty: boolean;

  constructor(rl: Interface, tty: boolean) {
    this.rl = rl;
    this.tty = tty;
    rl.on("line", (line) => {
      this.queue.push(line);
      this.wake?.();
    });
    rl.on("close", () => {
      this.closed = true;
      this.wake?.();
    });
  }

  private async arrived(): Promise<void> {
    while (this.queue.length === 0 && !this.closed) {
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }

  private show(prompt: string): void {
    if (!this.closed && this.queue.length === 0) {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    } else process.stdout.write(prompt);
  }

  /** The next message, or null at the end of input. Lines pasted together at a terminal are one message. */
  async message(prompt: string): Promise<string | null> {
    this.show(prompt);
    await this.arrived();
    let text = this.queue.shift();
    if (text === undefined) return null;
    if (this.tty && !text.startsWith("/")) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      while (this.queue.length && !this.queue[0].startsWith("/")) text += `\n${this.queue.shift()}`;
    }
    return text;
  }

  /** An answer to something just shown: what was typed before it appeared does not count. */
  async answer(prompt: string): Promise<string | null> {
    this.queue.length = 0;
    this.show(prompt);
    await this.arrived();
    return this.queue.shift() ?? null;
  }
}
