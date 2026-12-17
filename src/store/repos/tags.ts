import type { Db } from "../db/types.js";

/** email_tags repository (recon P6): free-form per-message tags, written by the
 *  workflow `tag` action and the recon rule runner. The (email, tag) pair is
 *  unique; re-tags are no-ops. */

export async function addEmailTag(db: Db, emailId: string, tag: string, at: string): Promise<void> {
  await db.query("INSERT INTO email_tags (email_id, tag, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [emailId, tag, at]);
}

/** Does the message carry this tag already? (rerun-rules label skip check) */
export async function emailHasTag(db: Db, emailId: string, tag: string): Promise<boolean> {
  return !!(await db.one("SELECT 1 AS x FROM email_tags WHERE email_id = $1 AND tag = $2", [emailId, tag]));
}
