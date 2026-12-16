import type { Db } from "../db/types.js";

/** Extracted attachment metadata (bytes live in the object store, keyed by object_key). */
export interface NewAttachment {
  id: string;
  email_id: string;
  filename: string;
  content_type: string;
  disposition: string | null;
  content_id: string | null;
  size: number;
  sha256: string;
  object_key: string;
}

export async function insertAttachment(db: Db, a: NewAttachment): Promise<void> {
  await db.query(
    `INSERT INTO attachments
       (id, email_id, filename, content_type, disposition, content_id, size, sha256, object_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [a.id, a.email_id, a.filename, a.content_type, a.disposition, a.content_id, a.size, a.sha256, a.object_key],
  );
}
