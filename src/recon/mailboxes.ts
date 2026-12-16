import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import * as repo from "../store/repos/mailboxes.js";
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

export type MailboxRow = repo.MailboxRow;
export type MailboxView = repo.MailboxView;

export type ClaimOutcome =
  | { ok: true; view: MailboxView }
  | { ok: false; status: 403 | 409 | 422; code: string; message: string };

/**
 * Shared claim core (JSON API + claim-screen UI): validates the local part,
 * enforces the reserved list and per-user limit, then inserts — or revives /
 * hands over — the mailbox row. Success is always a fresh `MailboxView`.
 * All storage goes through the shared data layer (repos/mailboxes over dbx).
 */
export async function claimMailbox(
  ctx: Ctx,
  opts: { domain: string; reserved: Set<string>; maxPerUser: number },
  actor: { userId?: string; isAdmin: boolean },
  rawLocalPart: unknown,
  rawDisplayName: unknown,
): Promise<ClaimOutcome> {
  if (!actor.userId) return { ok: false, status: 403, code: "system_principal", message: "Mailboxes belong to user principals; sign in as a user" };
  const lp = normalizeLocalPart(rawLocalPart);
  if (!isValidLocalPart(lp)) return { ok: false, status: 422, code: "invalid_local_part", message: "local_part must be 3-32 chars of a-z 0-9 . _ - starting with a-z0-9" };
  if (opts.reserved.has(lp)) return { ok: false, status: 422, code: "reserved_local_part", message: `"${lp}" is a reserved local part` };
  if (!actor.isAdmin) {
    const n = await repo.countActiveForUser(dbx(ctx), actor.userId);
    if (n >= opts.maxPerUser) return { ok: false, status: 403, code: "mailbox_limit", message: `At most ${opts.maxPerUser} active mailboxes per user` };
  }

  const address = `${lp}@${opts.domain}`;
  const displayName = typeof rawDisplayName === "string" && rawDisplayName.trim() ? rawDisplayName.trim().slice(0, 100) : null;
  const now = nowIso();
  const db = dbx(ctx);

  const existing = await repo.findByAddress(db, address);
  if (existing && !existing.released_at) return { ok: false, status: 409, code: "address_taken", message: `${address} is already claimed` };
  if (existing && existing.user_id !== actor.userId) {
    const held = new Date(existing.released_at!).getTime() + RELEASE_HOLD_MS > Date.now();
    if (held) return { ok: false, status: 409, code: "address_taken", message: `${address} was released less than 30 days ago` };
    // Hold expired: hand the released row over to the new owner.
    await repo.handOver(db, existing.id, actor.userId, displayName, now);
    return { ok: true, view: (await mailboxView(ctx, existing.id))! };
  }
  if (existing) {
    // Same owner re-claims a released address: revive the row, never duplicate it.
    await repo.revive(db, existing.id, displayName);
    return { ok: true, view: (await mailboxView(ctx, existing.id))! };
  }

  const id = `mbx_${randomBytes(8).toString("hex")}`;
  await repo.insertMailbox(db, { id, user_id: actor.userId, local_part: lp, domain: opts.domain, address, display_name: displayName, created_at: now });
  return { ok: true, view: (await mailboxView(ctx, id))! };
}

export const mailboxView = (ctx: Ctx, id: string): Promise<MailboxView | undefined> => repo.view(dbx(ctx), id);

/**
 * Shared release core (JSON API + claim-screen UI): stamps released_at on an
 * active row. Returns true when this call released it (already-released rows
 * are a no-op, mirroring the idempotent DELETE).
 */
export const releaseMailbox = (ctx: Ctx, id: string): Promise<boolean> => repo.release(dbx(ctx), id, nowIso());

/** The raw mailbox row, owner checks applied by the callers. */
export const mailboxRow = (ctx: Ctx, id: string): Promise<MailboxRow | undefined> => repo.findById(dbx(ctx), id);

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

  // Registered before `/v1/mailboxes/:id` so `availability` is not eaten as an id.
  app.get("/v1/mailboxes/availability", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    const lp = normalizeLocalPart(c.req.query("local_part"));
    const address = `${lp}@${domain}`;
    if (!isValidLocalPart(lp)) return c.json({ address, available: false, reason: "invalid_local_part" });
    if (reserved.has(lp)) return c.json({ address, available: false, reason: "reserved_local_part" });
    const row = await repo.findByAddress(dbx(ctx), address);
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
    const result = await claimMailbox(ctx, { domain, reserved, maxPerUser }, p, (body as { local_part?: unknown })?.local_part, (body as { display_name?: unknown })?.display_name);
    if (!result.ok) return apiError(result.status, result.code, result.message);
    return c.json(result.view, 201);
  });

  const loadOwned = async (id: string, p: { userId?: string; isAdmin: boolean }): Promise<MailboxRow | undefined> => {
    const row = await mailboxRow(ctx, id);
    if (!row) return undefined;
    if (!p.isAdmin && row.user_id !== p.userId) return undefined; // not-found, not forbidden: no existence leak
    return row;
  };

  app.get("/v1/mailboxes", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    // `?all=1` for admins; a system principal (no user id) only ever sees all.
    const ownerFilter: string | null = p.isAdmin && c.req.query("all") === "1" || !p.userId ? null : p.userId;
    const rows = await repo.listView(dbx(ctx), ownerFilter);
    return c.json({ data: rows, has_more: false });
  });

  app.get("/v1/mailboxes/:id", requirePrincipal(ctx), async (c) => {
    const row = await loadOwned(c.req.param("id"), c.get("principal"));
    if (!row) return apiError(404, "not_found", "Mailbox not found");
    return c.json(await mailboxView(ctx, row.id));
  });

  app.patch("/v1/mailboxes/:id", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    const row = await loadOwned(c.req.param("id"), p);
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
    await repo.setDisplayName(dbx(ctx), row.id, displayName);
    return c.json(await mailboxView(ctx, row.id));
  });

  app.delete("/v1/mailboxes/:id", requirePrincipal(ctx), async (c) => {
    const p = c.get("principal");
    const row = await loadOwned(c.req.param("id"), p);
    if (!row) return apiError(404, "not_found", "Mailbox not found");
    if (!row.released_at) await releaseMailbox(ctx, row.id); // already released -> idempotent no-op
    return c.json({ ok: true });
  });

  return app;
}
