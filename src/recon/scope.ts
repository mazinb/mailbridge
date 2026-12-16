import type { Ctx } from "../context.js";
import type { Principal } from "./principal.js";

/**
 * Row-level scoping for recon /v1 endpoints (RECON.md §1, T06). Every message
 * query is filtered through scopeSql(principal) — never ad hoc WHERE clauses:
 *
 * - system / admin principals see everything; `scope=unclaimed` narrows an
 *   admin to messages linked to no ACTIVE mailbox (the pre-claim bucket).
 * - user principals see only messages linked to one of their own active
 *   mailboxes (message_mailboxes rows written at ingest; never back-filled).
 *
 * The fragment is ANDed into a query whose message table is aliased `alias`
 * (default `m`).
 */
export interface ScopeFragment {
  sql: string;
  params: (string | number)[];
}

const userScopeSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id
     WHERE mm.email_id = ${alias}.id AND mb.user_id = ? AND mb.released_at IS NULL)`;

const unclaimedScopeSql = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM message_mailboxes mm2 JOIN mailboxes mb2 ON mb2.id = mm2.mailbox_id
     WHERE mm2.email_id = ${alias}.id AND mb2.released_at IS NULL)`;

export function scopeSql(p: Principal, alias = "m", scopeParam?: string): ScopeFragment {
  if (p.kind === "system" || p.isAdmin) {
    // `scope=unclaimed` is an admin-only lens; any other value (or a user
    // principal passing it) is ignored and the ordinary scope applies.
    if (scopeParam === "unclaimed") return { sql: unclaimedScopeSql(alias), params: [] };
    return { sql: "", params: [] };
  }
  return { sql: userScopeSql(alias), params: [p.userId ?? ""] };
}

/** True when the message exists and is in the principal's scope. */ 
export function messageVisible(ctx: Ctx, p: Principal, id: string, scopeParam?: string): boolean {
  const frag = scopeSql(p, "m", scopeParam);
  const params: (string | number)[] = [id, ...frag.params];
  const row = ctx.db.prepare(`SELECT 1 FROM inbound m WHERE m.id = ? ${frag.sql ? `AND ${frag.sql}` : ""}`).get(...params);
  return !!row;
}

/** True when the principal may address this mailbox at all (own, or admin). */
export function mailboxVisible(ctx: Ctx, p: Principal, mailboxId: string): boolean {
  if (p.kind === "system" || p.isAdmin) {
    return !!ctx.db.prepare("SELECT 1 FROM mailboxes WHERE id = ?").get(mailboxId);
  }
  return !!ctx.db.prepare("SELECT 1 FROM mailboxes WHERE id = ? AND user_id = ?").get(mailboxId, p.userId ?? "");
}

/** All mailbox ids a message is linked to (regardless of caller; the response field). */
export function mailboxIdsFor(ctx: Ctx, emailId: string): string[] {
  return (
    ctx.db.prepare("SELECT mailbox_id FROM message_mailboxes WHERE email_id = ? ORDER BY mailbox_id").all(emailId) as {
      mailbox_id: string;
    }[]
  ).map((r) => r.mailbox_id);
}
