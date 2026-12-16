import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";

/** Built-in reserved local parts (RECON.md §2); config `recon.reserved_local_parts` is added on top. */
export const RESERVED_LOCAL_PARTS = [
  "admin", "administrator", "postmaster", "abuse", "hostmaster", "webmaster", "root", "support",
  "security", "noreply", "no-reply", "mailer-daemon", "info", "billing", "x", "hermes", "recon",
  "mailbridge",
];

/** Config reserved list merged with the built-ins (case-insensitive). */
export const reservedFor = (ctx: Ctx): Set<string> =>
  new Set([...RESERVED_LOCAL_PARTS, ...ctx.cfg.recon.reserved_local_parts].map((s) => s.toLowerCase()));

/** Address release hold: a released address cannot be claimed by a DIFFERENT user for this long. */
const RELEASE_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

const LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]*$/;

export type MailboxRow = {
  id: string;
  user_id: string;
  local_part: string;
  domain: string;
  address: string;
  display_name: string | null;
  created_at: string;
  released_at: string | null;
};

export type MailboxView = MailboxRow & { message_count: number };

export type ClaimOutcome =
  | { ok: true; view: MailboxView }
  | { ok: false; status: 403 | 409 | 422; code: string; message: string };

/**
 * Shared claim core (JSON API + claim-screen UI): validates the local part,
 * enforces the reserved list and per-user limit, then inserts — or revives /
 * hands over — the mailbox row. Success is always a fresh `MailboxView`.
 */
export function claimMailbox(
  ctx: Ctx,
  opts: { domain: string; reserved: Set<string>; maxPerUser: number },
  actor: { userId?: string; isAdmin: boolean },
  rawLocalPart: unknown,
  rawDisplayName: unknown,
): ClaimOutcome {
  if (!actor.userId) return { ok: false, status: 403, code: "system_principal", message: "Mailboxes belong to user principals; sign in as a user" };
  const lp = normalizeLocalPart(rawLocalPart);
  if (!isValidLocalPart(lp)) return { ok: false, status: 422, code: "invalid_local_part", message: "local_part must be 3-32 chars of a-z 0-9 . _ - starting with a-z0-9" };
  if (opts.reserved.has(lp)) return { ok: false, status: 422, code: "reserved_local_part", message: `"${lp}" is a reserved local part` };
  if (!actor.isAdmin) {
    const n = (ctx.db.prepare("SELECT COUNT(*) AS n FROM mailboxes WHERE user_id = ? AND released_at IS NULL").get(actor.userId) as { n: number }).n;
    if (n >= opts.maxPerUser) return { ok: false, status: 403, code: "mailbox_limit", message: `At most ${opts.maxPerUser} active mailboxes per user` };
  }

  const address = `${lp}@${opts.domain}`;
  const displayName = typeof rawDisplayName === "string" && rawDisplayName.trim() ? rawDisplayName.trim().slice(0, 100) : null;
  const now = nowIso();

    const existing = ctx.db.prepare("SELECT id, user_id, released_at FROM mailboxes WHERE address = ?").get(address) as
      | { id: string; user_id: string; released_at: string | null }
      | undefined;
    if (existing && !existing.released_at) return { ok: false, status: 409, code: "address_taken", message: `${address} is already claimed` };
    if (existing && existing.user_id !== actor.userId) {
      const held = new Date(existing.released_at!).getTime() + RELEASE_HOLD_MS > Date.now();
      if (held) return { ok: false, status: 409, code: "address_taken", message: `${address} was released less than 30 days ago` };
      // Hold expired: hand the released row over to the new owner.
      ctx.db
        .prepare("UPDATE mailboxes SET user_id = ?, display_name = ?, created_at = ?, released_at = NULL WHERE id = ?")
        .run(actor.userId, displayName, now, existing.id);
      return { ok: true, view: mailboxView(ctx, existing.id) };
    }
    if (existing) {
      // Same owner re-claims a released address: revive the row, never duplicate it.
      ctx.db.prepare("UPDATE mailboxes SET display_name = ?, released_at = NULL WHERE id = ?").run(displayName, existing.id);
      return { ok: true, view: mailboxView(ctx, existing.id) };
    }

    const id = `mbx_${randomBytes(8).toString("hex")}`;
    ctx.db
      .prepare("INSERT INTO mailboxes (id, user_id, local_part, domain, address, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, actor.userId, lp, opts.domain, address, displayName, now);
    return { ok: true, view: mailboxView(ctx, id) };
}

const MESSAGE_COUNT_SQL = `(SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id)`;

export const mailboxView = (ctx: Ctx, id: string): MailboxView =>
  ctx.db.prepare(`SELECT m.*, ${MESSAGE_COUNT_SQL} AS message_count FROM mailboxes m WHERE m.id = ?`).get(id) as MailboxView;

/** Normalize user input to the stored form: trimmed + lower-cased (RECON.md §2). */
export function normalizeLocalPart(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

export function isValidLocalPart(lp: string): boolean {
  return lp.length >= 3 && lp.length <= 32 && LOCAL_PART_RE.test(lp);
}

/**
 * Mailbox claims (RECON.md §3 Mailboxes, T05): availability, claim, list, get,
 * patch, release. Addresses are unique among active mailboxes; a released
 * address is held for its previous owner (re-claim anytime) and frozen for
 * other users for 30 days.
 */
export function mailboxesRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const domain = ctx.cfg.recon.domain;
  const reserved = reservedFor(ctx);
  const maxPerUser = ctx.cfg.recon.max_mailboxes_per_user;

  const byAddress = ctx.db.prepare("SELECT id, user_id, released_at FROM mailboxes WHERE address = ?");

  // Registered before `/v1/mailboxes/:id` so `availability` is not eaten as an id.
  app.get("/v1/mailboxes/availability", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    const lp = normalizeLocalPart(c.req.query("local_part"));
    const address = `${lp}@${domain}`;
    if (!isValidLocalPart(lp)) return c.json({ address, available: false, reason: "invalid_local_part" });
    if (reserved.has(lp)) return c.json({ address, available: false, reason: "reserved_local_part" });
    const row = byAddress.get(address) as { user_id: string; released_at: string | null } | undefined;
    if (row && !row.released_at) return c.json({ address, available: false, reason: "address_taken" });
    if (row && row.user_id !== p.userId) {
      const held = new Date(row.released_at!).getTime() + RELEASE_HOLD_MS > Date.now();
      if (held) return c.json({ address, available: false, reason: "recently_released" });
    }
    return c.json({ address, available: true });
  });

  app.post("/v1/mailboxes", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const result = claimMailbox(ctx, { domain, reserved, maxPerUser }, p, (body as { local_part?: unknown })?.local_part, (body as { display_name?: unknown })?.display_name);
    if (!result.ok) return apiError(result.status, result.code, result.message);
    return c.json(result.view, 201);
  });

  const loadOwned = (id: string, p: { userId?: string; isAdmin: boolean }): MailboxRow | undefined => {
    const row = ctx.db.prepare("SELECT * FROM mailboxes WHERE id = ?").get(id) as MailboxRow | undefined;
    if (!row) return undefined;
    if (!p.isAdmin && row.user_id !== p.userId) return undefined; // not-found, not forbidden: no existence leak
    return row;
  };

  app.get("/v1/mailboxes", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    // `?all=1` for admins; a system principal (no user id) only ever sees all.
    const ownerFilter: string | null = p.isAdmin && c.req.query("all") === "1" || !p.userId ? null : p.userId;
    const rows = (
      ownerFilter === null
        ? ctx.db
            .prepare(`SELECT m.*, ${MESSAGE_COUNT_SQL} AS message_count FROM mailboxes m WHERE m.released_at IS NULL ORDER BY m.created_at DESC, m.id DESC`)
            .all()
        : ctx.db
            .prepare(
              `SELECT m.*, ${MESSAGE_COUNT_SQL} AS message_count FROM mailboxes m
               WHERE m.user_id = ? AND m.released_at IS NULL ORDER BY m.created_at DESC, m.id DESC`,
            )
            .all(ownerFilter)
    ) as MailboxView[];
    return c.json({ data: rows, has_more: false });
  });

  app.get("/v1/mailboxes/:id", requirePrincipal(ctx), (c) => {
    const row = loadOwned(c.req.param("id"), c.get("principal"));
    if (!row) return apiError(404, "not_found", "Mailbox not found");
    return c.json(mailboxView(ctx, row.id));
  });

  app.patch("/v1/mailboxes/:id", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    const row = loadOwned(c.req.param("id"), p);
    if (!row) return apiError(404, "not_found", "Mailbox not found");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const raw = (body as { display_name?: unknown })?.display_name;
    if (raw !== undefined && typeof raw !== "string") return apiError(422, "invalid_display_name", "display_name must be a string");
    const displayName = typeof raw === "string" ? raw.trim().slice(0, 100) || null : null;
    ctx.db.prepare("UPDATE mailboxes SET display_name = ? WHERE id = ?").run(displayName, row.id);
    return c.json(mailboxView(ctx, row.id));
  });

  app.delete("/v1/mailboxes/:id", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    const row = loadOwned(c.req.param("id"), p);
    if (!row) return apiError(404, "not_found", "Mailbox not found");
    if (row.released_at) return c.json({ ok: true }); // already released; idempotent
    ctx.db.prepare("UPDATE mailboxes SET released_at = ? WHERE id = ?").run(nowIso(), row.id);
    return c.json({ ok: true });
  });

  return app;
}
