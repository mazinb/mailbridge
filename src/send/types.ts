export interface SendInput {
  raw: Buffer;
  from: string;
  /** Envelope recipients (to + cc + bcc). */
  recipients: string[];
  configurationSet?: string | undefined;
}

export interface Sender {
  send(input: SendInput): Promise<{ messageId: string }>;
}
