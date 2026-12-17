import type { Rule } from "./rules.js";

/**
 * P3.5: structured read-only diagram data for a PROPOSED rule — the same node
 * shapes/wording as the P2 rule diagram in ui/workflows.ts (trigger,
 * conditions, one node per action), emitted as JSON so the web proposal card
 * and the iOS suggestion sheet render it identically. Pure: no db, no io.
 */

const ACTION_LABEL: Record<string, string> = {
  pdf_unlock: "Unlock PDF with stored password",
  parse: "Parse attachment (stub)",
  webhook: "Send to webhook",
  forward: "Forward to address",
  label: "Add label",
};

function describeMatch(m: Rule["match"]): string {
  const parts: string[] = [];
  if (m.from) parts.push("from contains " + m.from);
  if (m.subject_contains) parts.push("subject contains “" + m.subject_contains + "”");
  if (m.has_attachment) parts.push("has attachment");
  if (m.has_pdf) parts.push("has PDF");
  return parts.length ? parts.join(", ") : "any email";
}

function actionParam(a: Record<string, unknown>, secretName?: string): string {
  if (a.type === "webhook") return String(a.url ?? "");
  if (a.type === "forward") return "to " + String(a.to ?? "");
  if (a.type === "label") return "“" + String(a.tag ?? "") + "”";
  if (a.type === "pdf_unlock") return "with “" + (secretName ?? "a stored password") + "”";
  return "";
}

export interface DiagramNode {
  kind: string;
  title: string;
  sub: string;
}

/** nodes for the proposed rule; secretNames maps secret_id -> NAME for pdf_unlock subs. */
export function ruleDiagramData(proposed: Record<string, unknown>, secretNames?: Map<string, string>, mailboxAddress?: string | null): DiagramNode[] {
  const match = (proposed.match ?? {}) as Rule["match"];
  const actions = Array.isArray(proposed.actions) ? (proposed.actions as Record<string, unknown>[]) : [];
  const nodes: DiagramNode[] = [
    { kind: "trigger", title: "email.received", sub: mailboxAddress ?? "all my mailboxes" },
    { kind: "conditions", title: describeMatch(match), sub: "all must match" },
  ];
  actions.forEach((a, i) => {
    const secret = a.type === "pdf_unlock" && secretNames ? secretNames.get(String(a.secret_id ?? "")) : undefined;
    nodes.push({ kind: "action " + (i + 1), title: ACTION_LABEL[String(a.type)] ?? String(a.type), sub: actionParam(a, secret) });
  });
  return nodes;
}
