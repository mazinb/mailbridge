import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";
import { requirePrincipal, sha256hex, type PrincipalVars } from "./principal.js";

/** Rows returned by the list endpoint: prefix only, never the key or its hash. */
export type ApiKeyView = { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null };

/**
 * Per-user API keys (RECON.md §3, T04). The plaintext `mbk_` key exists only in
 * the create response; the DB keeps its sha256. Lists carry the prefix only.
 */
export function apiKeysRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();

  app.post("/v1/api-keys", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    if (!p.userId) return apiError(403, "system_principal", "API keys belong to user principals; sign in as a user");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const raw = (body as { name?: unknown })?.name;
    const name = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 100) : "default";
    const now = nowIso();
    const id = `key_${randomBytes(8).toString("hex")}`;
    const key = `mbk_${randomBytes(32).toString("base64url")}`;
    const prefix = key.slice(0, 12); // mbk_ + 8 chars, enough to tell keys apart
    ctx.db
      .prepare("INSERT INTO api_keys_user (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, p.userId, name, prefix, sha256hex(key), now);
    // The only response that ever contains the full key.
    return c.json({ id, name, prefix, key, created_at: now }, 201);
  });

  app.get("/v1/api-keys", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    if (!p.userId) return apiError(403, "system_principal", "API keys belong to user principals; sign in as a user");
    const data = ctx.db
      .prepare(
        "SELECT id, name, prefix, created_at, last_used_at FROM api_keys_user WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC",
      )
      .all(p.userId) as ApiKeyView[];
    return c.json({ data, has_more: false });
  });

  app.delete("/v1/api-keys/:id", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    if (!p.userId) return apiError(403, "system_principal", "API keys belong to user principals; sign in as a user");
    const id = c.req.param("id");
    const row = ctx.db.prepare("SELECT id FROM api_keys_user WHERE id = ? AND user_id = ? AND revoked_at IS NULL").get(id, p.userId) as
      | { id: string }
      | undefined;
    if (!row) return apiError(404, "not_found", "API key not found");
    ctx.db.prepare("UPDATE api_keys_user SET revoked_at = ? WHERE id = ?").run(nowIso(), id);
    return c.json({ ok: true });
  });

  return app;
}
