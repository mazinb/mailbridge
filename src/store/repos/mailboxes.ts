import type { Db } from "../db/types.js";

/**
 * Mailbox repository (recon P8): every SQL touch for the mailboxes table —
 * the claim path (count / find-by-address / insert / hand-over / revive), the
 * /v1/mailboxes CRUD surfaces (get / view / list / patch / release) and the
 * visibility probes the scope layer uses. All SQL is dialect-neutral $1..$n;
 * pg timestamptz values are normalized to ISO strings here so callers see the
 * same shapes sqlite stores, and counts are Number()-ed (pg bigint -> string).
 */

export interface MailboxRow {
  id: string;
  user_id: string;
  local_part: string;
  domain: string;
  address: string;
  display_name: string | null;
  created_at: string;
  released_at: string | null;
}

export interface MailboxView extends MailboxRow {
  message_count: number;
}

const iso = (v: unknown): string => (v instanceof Date ? (v as Date).toISOString() : (v as string));

/** Normalize a raw row: timestamps to ISO strings, message_count to a number. */
function toRow(r: Record<string, unknown>): MailboxRow {
  return {
    id: r.id as string,
    user_id: r.user_id as string,
    local_part: r.local_part as string,
    domain: r.domain as string,
    address: r.address as string,
    display_name: (r.display_name as string | null) ?? null,
    created_at: iso(r.created_at),
    released_at: r.released_at == null ? null : iso(r.released_at),
};
}

function toView(r: Record<string, unknown>): MailboxView {
  return { ...toRow(r), message_count: Number(r.message_count ?? 0) };
}

/** Active (unreleased) mailbox count for one user — the per-user claim limit check. */
export async function countActiveForUser(db: Db, userId: string): Promise<number> {
  const row = await db.one("SELECT COUNT(*) AS n FROM mailboxes WHERE user_id = $1 AND released_at IS NULL", [userId]);
  return Number(row?.n ?? 0);
}

/** The row an address maps to, with the release state the claim/availability logic needs. */
export async function findByAddress(
  db: Db,
  address: string,
): Promise<{ id: string; user_id: string; released_at: string | null } | undefined> {
  const row = await db.one("SELECT id, user_id, released_at FROM mailboxes WHERE address = $1", [address]);
  return row ? { id: row.id as string, user_id: row.user_id as string, released_at: row.released_at == null ? null : iso(row.released_at) } : undefined;
}

export async function insertMailbox(
  db: Db,
  m: { id: string; user_id: string; local_part: string; domain: string; address: string; display_name: string | null; created_at: string },
): Promise<void> {
  await db.query(
    "INSERT INTO mailboxes (id, user_id, local_part, domain, address, display_name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [m.id, m.user_id, m.local_part, m.domain, m.address, m.display_name, m.created_at],
  );
}

/** Hold expired: hand the released row over to the new owner (fresh claim stamp). */
export async function handOver(db: Db, id: string, userId: string, displayName: string | null, now: string): Promise<void> {
  await db.query("UPDATE mailboxes SET user_id = $1, display_name = $2, created_at = $3, released_at = NULL WHERE id = $4", [
    userId,
    displayName,
    now,
    id,
  ]);
}

/** Same owner re-claims a released address: revive the row, never duplicate it. */
export async function revive(db: Db, id: string, displayName: string | null): Promise<void> {
  await db.query("UPDATE mailboxes SET display_name = $1, released_at = NULL WHERE id = $2", [displayName, id]);
}

export async function findById(db: Db, id: string): Promise<MailboxRow | undefined> {
  const row = await db.one("SELECT id, user_id, local_part, domain, address, display_name, created_at, released_at FROM mailboxes WHERE id = $1", [id]);
  return row ? toRow(row) : undefined;
}

export async function view(db: Db, id: string): Promise<MailboxView | undefined> {
  const row = await db.one(
    "SELECT m.*, (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count FROM mailboxes m WHERE m.id = $1",
    [id],
  );
  return row ? toView(row) : undefined;
}

/** Active mailboxes, newest first; `userId === null` is the admin/system all-view. */
export async function listView(db: Db, userId: string | null): Promise<MailboxView[]> {
  const rows =
    userId === null
      ? await db.query(
          "SELECT m.*, (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count FROM mailboxes m WHERE m.released_at IS NULL ORDER BY m.created_at DESC, m.id DESC",
        )
      : await db.query(
          "SELECT m.*, (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count FROM mailboxes m WHERE m.user_id = $1 AND m.released_at IS NULL ORDER BY m.created_at DESC, m.id DESC",
          [userId],
        );
  return rows.map((r) => toView(r));
}

export async function setDisplayName(db: Db, id: string, displayName: string | null): Promise<void> {
  await db.query("UPDATE mailboxes SET display_name = $1 WHERE id = $2", [displayName, id]);
}

/** Release: stamp released_at on an active row. Returns true when a row changed. */
export async function release(db: Db, id: string, releasedAt: string): Promise<boolean> {
  const rows = await db.query("UPDATE mailboxes SET released_at = $1 WHERE id = $2 AND released_at IS NULL RETURNING id", [
    releasedAt,
    id,
  ]);
  return rows.length > 0;
}

/** True when the mailbox row exists at all (admin/system visibility). */
export async function mailboxExists(db: Db, id: string): Promise<boolean> {
  const row = await db.one("SELECT 1 FROM mailboxes WHERE id = $1", [id]);
  return !!row;
}

/** True when the mailbox exists and belongs to the user (owner visibility). */
export async function mailboxOwnedBy(db: Db, id: string, userId: string): Promise<boolean> {
  const row = await db.one("SELECT 1 FROM mailboxes WHERE id = $1 AND user_id = $2", [id, userId]);
  return !!row;
}

/** The id of an ACTIVE mailbox, optionally constrained to one owner (UI focus checks). */
export async function activeMailboxId(db: Db, id: string, userId: string | null): Promise<string | undefined> {
  const row =
    userId === null
      ? await db.one("SELECT id FROM mailboxes WHERE id = $1 AND released_at IS NULL", [id])
      : await db.one("SELECT id FROM mailboxes WHERE id = $1 AND user_id = $2 AND released_at IS NULL", [id, userId]);
  return row?.id as string | undefined;
}

/** Mailbox-switcher entries: admins see every active mailbox with the owner email, users their own. */
export async function switcherList(
  db: Db,
  admin: boolean,
  userId: string,
): Promise<{ id: string; address: string; owner: string | null }[]> {
  const rows = admin
    ? await db.query(
        "SELECT mb.id, mb.address, u.email AS owner FROM mailboxes mb LEFT JOIN users u ON u.id = mb.user_id WHERE mb.released_at IS NULL ORDER BY mb.address",
      )
    : await db.query("SELECT id, address, NULL AS owner FROM mailboxes WHERE user_id = $1 AND released_at IS NULL ORDER BY created_at, id", [
        userId,
      ]);
  return rows.map((r) => ({ id: r.id as string, address: r.address as string, owner: (r.owner as string | null) ?? null }));
}

export interface MailboxListRow {
  id: string;
  address: string;
  display_name: string | null;
  created_at: string;
  message_count: number;
  owner?: string | null;
}

/** The claim-screen "my mailboxes" table: oldest first, with received-mail counts. */
export async function listOwnedWithCounts(db: Db, userId: string): Promise<MailboxListRow[]> {
  const rows = await db.query(
    `SELECT m.id, m.address, m.display_name, m.created_at,
            (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count
     FROM mailboxes m WHERE m.user_id = $1 AND m.released_at IS NULL ORDER BY m.created_at, m.id`,
    [userId],
  );
  return rows.map(toListItem);
}

/** The claim-screen admin lens: every OTHER user's active mailboxes, alphabetically, with owners. */
export async function listOthersWithCounts(db: Db, userId: string): Promise<MailboxListRow[]> {
  const rows = await db.query(
    `SELECT m.id, m.address, m.display_name, m.created_at, u.email AS owner,
            (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count
     FROM mailboxes m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.user_id <> $1 AND m.released_at IS NULL ORDER BY m.address`,
    [userId],
  );
  return rows.map(toListItem);
}

function toListItem(r: Record<string, unknown>): MailboxListRow {
  return {
    id: r.id as string,
    address: r.address as string,
    display_name: (r.display_name as string | null) ?? null,
    created_at: iso(r.created_at),
    message_count: Number(r.message_count ?? 0),
    owner: (r.owner as string | null) ?? undefined,
  };
}
