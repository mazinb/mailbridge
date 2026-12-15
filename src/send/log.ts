import { randomUUID } from "node:crypto";
import type { Sender } from "./types.js";

/** Dev/test sender: records instead of sending. */
export class LogSender implements Sender {
  readonly sent: { from: string; recipients: string[]; bytes: number; raw: Buffer }[] = [];
  async send(input: Parameters<Sender["send"]>[0]): Promise<{ messageId: string }> {
    this.sent.push({ from: input.from, recipients: input.recipients, bytes: input.raw.length, raw: input.raw });
    return { messageId: "log-" + randomUUID() };
  }
}
