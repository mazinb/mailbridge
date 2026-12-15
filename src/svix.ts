import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "whsec_";
const keyOf = (secret: string): Buffer => Buffer.from(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret, "base64");

/** Svix-compatible signature: v1,base64(HMAC-SHA256(key, "${id}.${timestamp}.${body}")). Pass several secrets during rotation. */
export function signSvix(opts: { id: string; timestamp: number; body: string; secrets: string[] }): string {
  const signed = `${opts.id}.${opts.timestamp}.${opts.body}`;
  return opts.secrets.map((s) => "v1," + createHmac("sha256", keyOf(s)).update(signed).digest("base64")).join(" ");
}

export function verifySvix(opts: { id: string; timestamp: string; signature: string; body: string; secret: string; toleranceSec?: number; now?: number }): boolean {
  const ts = Number(opts.timestamp);
  if (!Number.isFinite(ts)) return false;
  const now = opts.now ?? Date.now() / 1000;
  if (Math.abs(now - ts) > (opts.toleranceSec ?? 300)) return false;
  const expected = Buffer.from(signSvix({ id: opts.id, timestamp: ts, body: opts.body, secrets: [opts.secret] }).slice(3));
  return opts.signature.split(" ").some((part) => {
    const got = Buffer.from(part.replace(/^v1,/, ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export function newWebhookSecret(): string {
  return PREFIX + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}
