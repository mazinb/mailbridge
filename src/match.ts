import type { Config } from "./config.js";

/** Case-insensitive glob where only `*` is special. */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp("^" + pattern.toLowerCase().split("*").map((s) => s.replace(/[.+?^$|(){}[\]\\]/g, "\\$&")).join(".*") + "$");
  return re.test(value.toLowerCase());
}

export const anyMatch = (patterns: string[], value: string): boolean => patterns.some((p) => globMatch(p, value));

/** Bare lower-case address from "Name <a@b>" or "a@b". */
export function extractAddress(raw: string): string {
  const m = /<([^>]+)>/.exec(raw);
  return (m?.[1] ?? raw).trim().toLowerCase();
}

export function acceptedRecipients(cfg: Config, recipients: string[]): string[] {
  return recipients.filter((r) => anyMatch(cfg.inbound.accept, r));
}

/** Names of the targets an inbound message should be delivered to (deduplicated, route order). */
export function resolveTargets(cfg: Config, recipients: string[], from: string): string[] {
  const out: string[] = [];
  const sender = extractAddress(from);
  for (const route of cfg.routes) {
    const toHit = recipients.some((r) => anyMatch(route.match.to, r) && !anyMatch(route.match.not_to, r));
    if (!toHit || !anyMatch(route.match.from, sender)) continue;
    for (const t of route.targets) if (!out.includes(t)) out.push(t);
    if (route.stop) break;
  }
  return out;
}
