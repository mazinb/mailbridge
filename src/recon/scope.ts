import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import * as messagesRepo from "../store/repos/messages.js";
import * as mailboxesRepo from "../store/repos/mailboxes.js";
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
 * (default `m`). It keeps the legacy `?` placeholders: repos/message re-numbers
 * them into the $n sequence at composition time (numbered()); the sync UI
 * fragments use them directly against the sqlite driver.
 *
 * The db-touching helpers below run on the shared data layer (dbx) — P8 port;
 * the fragment builder itself stays pure so both consumers keep working.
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
export function messageVisible(ctx: Ctx, p: Principal, id: string, scopeParam?: string): Promise<boolean> {
  return messagesRepo.messageVisible(dbx(ctx), id, scopeSql(p, "m", scopeParam));
}

/** True when the principal may address this mailbox at all (own, or admin). */
export async function mailboxVisible(ctx: Ctx, p: Principal, mailboxId: string): Promise<boolean> {
  const db = dbx(ctx);
  if (p.kind === "system" || p.isAdmin) return mailboxesRepo.mailboxExists(db, mailboxId);
  return mailboxesRepo.mailboxOwnedBy(db, mailboxId, p.userId ?? "");
}

/** All mailbox ids a message is linked to (regardless of caller; the response field). */
export function mailboxIdsFor(ctx: Ctx, emailId: string): Promise<string[]> {
  return messagesRepo.mailboxIdsFor(dbx(ctx), emailId);
}
