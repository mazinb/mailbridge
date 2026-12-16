import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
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

export async function createSecret(ctx: Ctx, userId: string, name: string, value: string, kind = "pdf_password"): Promise<SecretMeta> {
  const key = secretsKey(ctx);
  if (!key) throw new Error("secrets_disabled");
  await ensureRulesSchema(ctx);
  const e = enc(key, value);
  const id = "sec_" + randomBytes(8).toString("hex");
  const created_at = new Date().toISOString();
  await dbx(ctx).query("INSERT INTO secrets (id, user_id, name, kind, ciphertext, iv, tag, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [id, userId, name, kind, e.ciphertext, e.iv, e.tag, created_at]);
  return { id, name, kind, created_at };
}

export async function listSecrets(ctx: Ctx, userId: string | null): Promise<(SecretMeta & { user_id: string })[]> {
  await ensureRulesSchema(ctx);
  const sql = "SELECT id, user_id, name, kind, created_at FROM secrets WHERE deleted_at IS NULL" + (userId ? " AND user_id = $1" : "") + " ORDER BY created_at DESC";
  return (await dbx(ctx).query(sql, userId ? [userId] : [])) as unknown as (SecretMeta & { user_id: string })[];
}

export async function deleteSecret(ctx: Ctx, userId: string | null, id: string): Promise<boolean> {
  await ensureRulesSchema(ctx);
  const now = new Date().toISOString();
  const rows = userId
    ? await dbx(ctx).query("UPDATE secrets SET deleted_at = $1 WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL RETURNING id", [now, id, userId])
    : await dbx(ctx).query("UPDATE secrets SET deleted_at = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id", [now, id]);
  return rows.length > 0;
}

/** Engine only: decrypt a secret owned by userId. Never exposed via API. */
export async function readSecretValue(ctx: Ctx, userId: string, id: string): Promise<string | undefined> {
  const key = secretsKey(ctx);
  if (!key) return undefined;
  await ensureRulesSchema(ctx);
  const row = (await dbx(ctx).one("SELECT ciphertext, iv, tag FROM secrets WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, userId])) as
    | { ciphertext: string; iv: string; tag: string }
    | undefined;
  if (!row) return undefined;
  try {
    return dec(key, row);
  } catch {
    return undefined;
  }
}

export async function secretOwnedBy(ctx: Ctx, userId: string, id: string): Promise<boolean> {
  await ensureRulesSchema(ctx);
  return !!(await dbx(ctx).one("SELECT 1 AS x FROM secrets WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, userId]));
}
