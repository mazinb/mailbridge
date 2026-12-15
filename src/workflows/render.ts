import type { EventRecord } from "../events/bus.js";

/**
 * Render `{{path}}` placeholders against `{ event, now }`. Unknown paths render
 * as empty strings; the event is available under `event.*`.
 */
export function render(template: string, event: EventRecord, now = new Date().toISOString()): string {
  const root = { event, now };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, path: string) => {
    let cur: unknown = root;
    for (const part of path.split(".")) {
      if (cur === null || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      cur = (cur as Record<string, unknown>)[part];
    }
    if (cur === undefined || cur === null) return "";
    return typeof cur === "object" ? JSON.stringify(cur) : String(cur);
  });
}

/** Dot-path lookup over `{ event }` (used for structured fields like `to`). */
export function lookup(path: string, event: EventRecord): unknown {
  const rendered = render(`{{${path}}}`, event);
  if (rendered.startsWith("[") || rendered.startsWith("\"")) {
    try {
      return JSON.parse(rendered);
    } catch {
      // fall through to string
    }
  }
  return rendered;
}
