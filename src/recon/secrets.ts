import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import { insertSecret, listSecrets as listSecretRows, secretCipher, secretExists, softDeleteSecret } from "../store/repos/rules.js";
import { ensureRulesSchema } from "./rules-schema.js";

/** Per-user secrets (PDF passwords). AES-256-GCM with MAILBRIDGE_SECRETS_KEY (32 bytes, base64 or hex). Values are write-only. */

export interface SecretMeta { id: string; name: string; kind: string; created_at: string }

export function secretsKey(ctx: Ctx): Buffer | undefined {
  const raw = (ctx.env["MAILBRIDGE_SECRETS_KEY"] ?? "").trim();
  if (!raw) return undefined;
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return buf.length === 32 ? buf : undefined;
}

function enc(key: Buffer, plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return { ciphertext: ct.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64") };
}

function dec(key: Buffer, row: { ciphertext: string; iv: string; tag: string }): string {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
  d.setAuthTag(Buffer.from(row.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(row.ciphertext, "base64")), d.final()]).toString("utf8");
}

/** AEAD primitives shared with the per-user webhooks store (T13): same key, same format. */
export const encryptWithSecretsKey = enc;
export const decryptWithSecretsKey = dec;

export async function createSecret(ctx: Ctx, userId: string, name: string, value: string, kind = "pdf_password"): Promise<SecretMeta> {
  const key = secretsKey(ctx);
  if (!key) throw new Error("secrets_disabled");
  await ensureRulesSchema(ctx);
  const e = enc(key, value);
  const id = "sec_" + randomBytes(8).toString("hex");
  const created_at = new Date().toISOString();
  await insertSecret(dbx(ctx), { id, user_id: userId, name, kind, ...e, created_at });
  return { id, name, kind, created_at };
}

export async function listSecrets(ctx: Ctx, userId: string | null): Promise<(SecretMeta & { user_id: string })[]> {
  await ensureRulesSchema(ctx);
  return (await listSecretRows(dbx(ctx), userId)) as unknown as (SecretMeta & { user_id: string })[];
}

export async function deleteSecret(ctx: Ctx, userId: string | null, id: string): Promise<boolean> {
  await ensureRulesSchema(ctx);
  return softDeleteSecret(dbx(ctx), id, new Date().toISOString(), userId);
}

/** Engine only: decrypt a secret owned by userId. Never exposed via API. */
export async function readSecretValue(ctx: Ctx, userId: string, id: string): Promise<string | undefined> {
  const key = secretsKey(ctx);
  if (!key) return undefined;
  await ensureRulesSchema(ctx);
  const row = await secretCipher(dbx(ctx), id, userId);
  if (!row) return undefined;
  try {
    return dec(key, row);
  } catch {
    return undefined;
  }
}

export async function secretOwnedBy(ctx: Ctx, userId: string, id: string): Promise<boolean> {
  await ensureRulesSchema(ctx);
  return secretExists(dbx(ctx), id, userId);
}
