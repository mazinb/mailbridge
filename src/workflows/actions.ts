import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Ctx } from "../context.js";
import { buildMime } from "../send/mime.js";
import type { EventRecord } from "../events/bus.js";
import { render } from "./render.js";
import type { Workflow, WorkflowAction } from "./schema.js";
import { dbx } from "../store/repos/dbx.js";
import { addEmailTag } from "../store/repos/tags.js";

const execFileP = (script: string, input: string, timeoutMs: number): Promise<{ stdout: string }> =>
  new Promise((res, rej) => {
    const child = execFile(script, [], { timeout: timeoutMs, encoding: "utf8" }, (err, stdout) => (err ? rej(err) : res({ stdout: String(stdout) })));
    child.stdin?.end(input);
  });

/** Send-action recipients are restricted to these (spec: @getzoro.com or mazin.biviji1@gmail.com). */
export const isAllowedRecipient = (addr: string): boolean => {
  const a = addr.trim().toLowerCase();
  return /^[^@\s]+@((?:[a-z0-9-]+\.)?)getzoro\.com$/.test(a) || /^mazin\.biviji1@gmail\.com$/.test(a);
};

export interface ActionResult {
  ok: boolean;
  dry?: boolean;
  error?: string;
  detail?: Record<string, unknown>;
}

export type ExecImpl = (script: string, input: string, timeoutMs: number) => Promise<{ stdout: string }>;

const defaultExec: ExecImpl = async (script, input, timeoutMs) => execFileP(script, input, timeoutMs);

/** The normalized ingest payload (same shape as the `ingest` target in dispatch). */
export function ingestPayload(e: EventRecord): Record<string, unknown> {
  return {
    emailId: e.email_id,
    from: e.data.from ?? null,
    to: e.data.to ?? [],
    cc: e.data.cc ?? [],
    received_for: e.data.received_for ?? e.data.to ?? [],
    subject: e.subject,
    attachments: e.data.attachments ?? [],
  };
}

function withinAllowedRoots(script: string, roots: string[]): boolean {
  if (roots.length === 0) return true;
  const abs = resolve(script);
  return roots.some((r) => abs === resolve(r) || abs.startsWith(resolve(r) + "/"));
}

/** Execute one action. `dryRun` skips side effects (webhook/a2a/command/send) but validates config. */
export async function runAction(ctx: Ctx, wf: Workflow, action: WorkflowAction, event: EventRecord, dryRun: boolean, exec: ExecImpl = defaultExec): Promise<ActionResult> {
  switch (action.type) {
    case "webhook": {
      const body = action.template
        ? (() => {
            const s = render(action.template!, event);
            try {
              JSON.parse(s);
              return s;
            } catch {
              return JSON.stringify({ text: s });
            }
          })()
        : JSON.stringify(ingestPayload(event));
      if (dryRun) return { ok: true, dry: true, detail: { url: action.url, body } };
      const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "mailbridge-workflows/0.1", ...action.headers };
      const secret = action.secret_env ? ctx.env[action.secret_env] : undefined;
      if (secret) headers.authorization = `Bearer ${secret}`;
      try {
        const res = await ctx.fetch(action.url, { method: "POST", headers, body, signal: AbortSignal.timeout(action.timeout_ms) });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, detail: { status: res.status } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case "command": {
      const script = isAbsolute(action.script) ? action.script : resolve(process.cwd(), action.script);
      if (!withinAllowedRoots(script, ctx.cfg.workflows.command_allowlist)) {
        return { ok: false, error: `script "${action.script}" is not within workflows.command_allowlist` };
      }
      const input = JSON.stringify({ event, workflow: wf.name });
      if (dryRun) return { ok: true, dry: true, detail: { script, input } };
      try {
        const { stdout } = await exec(script, input, action.timeout_ms);
        return { ok: true, detail: { stdout: stdout.slice(0, 2048) } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case "a2a": {
      const url = ctx.env[action.url_env];
      const message = render(action.message, event);
      let token: string | undefined;
      if (action.token_file_env) {
        const path = ctx.env[action.token_file_env];
        if (path) token = readFileSync(path, "utf8").trim();
      }
      if (!url) return { ok: false, error: `env ${action.url_env} is not set` };
      if (action.dry_run || dryRun) return { ok: true, dry: true, detail: { url, message, token: token ? "***" : undefined } };
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await ctx.fetch(url, { method: "POST", headers, body: JSON.stringify({ message }), signal: AbortSignal.timeout(action.timeout_ms) });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        return { ok: true, detail: { status: res.status } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case "send": {
      const to = render(action.to, event)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (to.length === 0) return { ok: false, error: "send action produced no recipient" };
      const bad = to.find((t) => !isAllowedRecipient(t));
      if (bad) return { ok: false, error: `recipient "${bad}" is outside the allowed send domains` };
      const from = action.from ?? `mailbridge@${ctx.cfg.send.allowed_from_domains[0] ?? "localhost"}`;
      if (dryRun) return { ok: true, dry: true, detail: { from, to, subject: render(action.subject, event) } };
      try {
        const raw = await buildMime({ from, to, subject: render(action.subject, event), text: action.text ? render(action.text, event) : undefined, html: action.html ? render(action.html, event) : undefined });
        await ctx.sender.send({ raw, from, recipients: to, configurationSet: ctx.cfg.aws.ses_configuration_set });
        return { ok: true, detail: { to } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    case "tag": {
      const tag = render(action.tag, event).trim();
      if (!tag) return { ok: false, error: "empty tag" };
      if (!event.email_id) return { ok: false, error: "event has no email_id to tag" };
      if (dryRun) return { ok: true, dry: true, detail: { email_id: event.email_id, tag } };
      try {
        await addEmailTag(dbx(ctx), event.email_id, tag, new Date().toISOString());
        return { ok: true, detail: { tag } };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run one action with per-action retries/exponential backoff. Returns the final result and attempts used. */
export async function runActionWithRetry(ctx: Ctx, wf: Workflow, action: WorkflowAction, event: EventRecord, dryRun = false, exec?: ExecImpl): Promise<{ result: ActionResult; attempts: number }> {
    const max = "retries" in action ? action.retries : 0;
    const base = "backoff_ms" in action ? action.backoff_ms : 0;
    let result: ActionResult = { ok: false, error: "not run" };
    let attempts = 0;
    for (;;) {
      attempts++;
      result = await runAction(ctx, wf, action, event, dryRun, exec);
      if (result.ok || result.dry || attempts > max) break;
      if (base > 0) await sleep(base * 2 ** (attempts - 1));
    }
    return { result, attempts };
  }
