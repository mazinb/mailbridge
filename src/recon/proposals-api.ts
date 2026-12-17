import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";
import { dbx } from "../store/repos/dbx.js";
import { getProposalById } from "../store/repos/proposals.js";
import { getProposalFor, suggestProposal, reviseProposal, approveProposal, rejectProposal, proposalVisible } from "./proposals.js";
import { ruleDiagramData } from "./propview.js";

/**
 * P3.5 JSON API for rule proposals. Auth via the shared requirePrincipal chain
 * (session cookie for the web, Bearer mbk_ recon key for iOS), org-scoped like
 * rules; outsiders get 404. Mutations require a user principal — rules belong
 * to users. Responses carry everything both the recon web UI and the iOS
 * suggestion sheet need: proposed rule, read-only diagram data, field diff, dry
 * run, clarifying question, decision state.
 */

const err = (e: unknown) => {
  const re = e as { status?: number; code?: string; message?: string };
  if (typeof re?.status === "number" && re?.code) return cJsonErr(re.status, re.code, re.message ?? "error");
  console.error("rule-proposal api:", e instanceof Error ? e.stack ?? e.message : e);
  return apiError(500, "application_error", "Internal error");
};
// apiError returns a typed response object in this codebase; mirror its shape for ad-hoc statuses
import { apiError as apiErrRaw } from "../auth.js";
function cJsonErr(status: number, code: string, message: string) {
  return apiErrRaw(status as 400, code, message);
}
const body = async (c: { req: { json(): Promise<unknown> } }) => {
  try {
    return ((await c.req.json()) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
};

export function proposalApiRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);

  // POST /v1/rule-proposals/suggest {message_id, input_kind?, instruction?}
  app.post("/v1/rule-proposals/suggest", auth, async (c) => {
    try {
      const b = await body(c);
      const messageId = String(b.message_id ?? "");
      if (!messageId) return apiError(422, "invalid_message", "message_id is required");
      const row = await suggestProposal(ctx, c.get("principal"), messageId, {
        inputKind: b.input_kind === "text" || b.input_kind === "comment" || b.input_kind === "voice" ? b.input_kind : undefined,
        instruction: b.instruction ? String(b.instruction) : undefined,
      });
      return c.json(proposalJson(row), 201);
    } catch (e) {
      return err(e);
    }
  });

  app.get("/v1/rule-proposals/:id", auth, async (c) => {
    try {
      const row = await getProposalFor(ctx, c.get("principal"), c.req.param("id"));
      return row ? c.json(proposalJson(row)) : apiError(404, "not_found", "proposal not found");
    } catch (e) {
      return err(e);
    }
  });

  // POST /v1/rule-proposals/:id/revise {instruction, input_kind: text|comment|voice}
  app.post("/v1/rule-proposals/:id/revise", auth, async (c) => {
    try {
      const b = await body(c);
      const kind = b.input_kind === "comment" || b.input_kind === "voice" ? b.input_kind : "text";
      const row = await reviseProposal(ctx, c.get("principal"), c.req.param("id"), String(b.instruction ?? ""), kind);
      return c.json(proposalJson(row));
    } catch (e) {
      return err(e);
    }
  });

  app.post("/v1/rule-proposals/:id/approve", auth, async (c) => {
    try {
      const res = await approveProposal(ctx, c.get("principal"), c.req.param("id"));
      return c.json({ ...proposalJson(res), rule: res.rule ? { id: res.rule.id, name: res.rule.name, version: res.rule.version } : null });
    } catch (e) {
      return err(e);
    }
  });

  app.post("/v1/rule-proposals/:id/reject", auth, async (c) => {
    try {
      const b = await body(c);
      const row = await rejectProposal(ctx, c.get("principal"), c.req.param("id"), b.note ? String(b.note) : undefined);
      return c.json(proposalJson(row));
    } catch (e) {
      return err(e);
    }
  });

  return app;
}

/** Client-shaped proposal payload (shared shape for web UI and the iOS app). */
export function proposalJson(row: NonNullable<Awaited<ReturnType<typeof getProposalById>>>) {
  const validation = row.validation as Record<string, unknown>;
  const upd = validation.updates_existing as { id: string; name: string } | boolean | undefined;
  return {
    id: row.id,
    org_id: row.org_id,
    rule_id: row.rule_id,
    base_version: row.base_version,
    status: row.status,
    source_email_id: row.source_email_id,
    instruction: row.instruction,
    input_kind: row.input_kind,
    created_at: row.created_at,
    decided_at: row.decided_at,
    decided_by_user_id: row.decided_by_user_id,
    decision_note: row.decision_note,
    proposed_rule: row.proposed_rule,
    validation: row.validation,
    updates_existing: upd ?? false,
    heuristic: validation.source === "heuristic",
    clarifying_question: (validation.question as string | undefined) ?? null,
    diff: row.diff,
    dry_run: row.dry_run,
    diagram: ruleDiagramData(row.proposed_rule),
  };
}

// re-exported so the UI module and tests share one visibility rule
export { proposalVisible };
