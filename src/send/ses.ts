import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { Sender, SendInput } from "./types.js";

/** Amazon SES v2 sender using raw MIME (supports attachments + custom headers). */
export class SesSender implements Sender {
  private readonly client: SESv2Client;
  constructor(region: string) {
    this.client = new SESv2Client({ region });
  }
  async send(input: SendInput): Promise<{ messageId: string }> {
    const out = await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: input.from,
        Destination: { ToAddresses: input.recipients },
        Content: { Raw: { Data: input.raw } },
        ...(input.configurationSet ? { ConfigurationSetName: input.configurationSet } : {}),
      }),
    );
    if (!out.MessageId) throw new Error("SES returned no MessageId");
    return { messageId: out.MessageId };
  }
}
