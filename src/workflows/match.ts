import { anyMatch, extractAddress } from "../match.js";
import type { EventRecord } from "../events/bus.js";
import type { WhenFilter } from "./schema.js";

interface AttachmentMeta {
  filename?: string | null;
  content_type?: string | null;
  size?: number | null;
}

const attachmentsOf = (e: EventRecord): AttachmentMeta[] =>
  Array.isArray((e.data as { attachments?: unknown }).attachments) ? ((e.data.attachments as AttachmentMeta[]) ?? []) : [];

const sizeOf = (e: EventRecord): number | null => {
  const n = (e.data as { size?: unknown }).size;
  return typeof n === "number" ? n : null;
};

/** Evaluate the `when` filter against an event. Empty filter matches everything. */
export function matchesWhen(w: WhenFilter, e: EventRecord): boolean {
  if (w.to?.length) {
    const rcpts = [...((e.data.to as string[]) ?? []), ...((e.data.cc as string[]) ?? [])].map((a) => extractAddress(String(a)));
    if (!rcpts.some((r) => w.to!.some((p) => anyMatch([p], r)))) return false;
  }
  if (w.from?.length) {
    const from = extractAddress(String(e.data.from ?? ""));
    if (!from || !w.from.some((p) => anyMatch([p], from))) return false;
  }
  if (w.subject !== undefined && !new RegExp(w.subject, "i").test(e.subject ?? "")) return false;
  if (w.has_attachment !== undefined && attachmentsOf(e).length > 0 !== w.has_attachment) return false;
  const atts = attachmentsOf(e);
  if (w.attachment_mime?.length && !atts.some((a) => w.attachment_mime!.includes((a.content_type ?? "").toLowerCase()))) return false;
  if (w.attachment_ext?.length) {
    const exts = w.attachment_ext.map((x) => (x.startsWith(".") ? x.toLowerCase() : "." + x.toLowerCase()));
    if (!atts.some((a) => exts.some((x) => (a.filename ?? "").toLowerCase().endsWith(x)))) return false;
  }
  const size = sizeOf(e);
  if (w.size_min !== undefined && (size === null || size < w.size_min)) return false;
  if (w.size_max !== undefined && (size === null || size > w.size_max)) return false;
  return true;
}
