import type { Ctx } from "../context.js";

/**
 * Minimal OpenAI-compatible chat client for the local brain (P3.5). The base
 * URL / model come from cfg.brain (config zod, mirrored in
 * config/mailbridge.dev.yaml) with MAILBRIDGE_BRAIN_URL / MAILBRIDGE_BRAIN_MODEL
 * env overrides; tests fake the transport via ctx.fetch. Server-side thinking is
 * disabled per request (chat_template_kwargs.thinking=false) so `content` is the
 * clean answer.
 */

export interface BrainConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
}

export function brainConfig(ctx: Ctx): BrainConfig {
  const b = ctx.cfg.brain;
  return {
    baseUrl: (ctx.env["MAILBRIDGE_BRAIN_URL"] || b?.base_url || "http://127.0.0.1:8888/v1").replace(/\/+$/, ""),
    model: ctx.env["MAILBRIDGE_BRAIN_MODEL"] || b?.model || "GLM-5.3-Flash-EXL3",
    apiKey: (b?.api_key_env ? ctx.env[b.api_key_env] : undefined) || undefined,
    timeoutMs: b?.timeout_ms ?? 30000,
    temperature: b?.temperature ?? 0.2,
    maxTokens: b?.max_tokens ?? 800,
  };
}

export class LlmError extends Error {}

/** One chat completion; resolves the assistant `content` string. */
export async function chatCompletion(ctx: Ctx, system: string, user: string): Promise<string> {
  const cfg = brainConfig(ctx);
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = (await Promise.race([
      ctx.fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: cfg.temperature,
          max_tokens: cfg.maxTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          chat_template_kwargs: { thinking: false },
        }),
      }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          ctrl.abort();
          rej(new LlmError(`brain timeout after ${cfg.timeoutMs}ms`));
        }, cfg.timeoutMs);
      }),
    ])) as Response;
    if (!res.ok) throw new LlmError(`brain http ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new LlmError("brain returned no content");
    return content;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new LlmError(e instanceof Error && e.name === "AbortError" ? `brain timeout after ${cfg.timeoutMs}ms` : `brain unreachable: ${msg}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Parse a JSON object out of an LLM reply (tolerates fences / prose). */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    const direct = JSON.parse(trimmed);
    return direct && typeof direct === "object" && !Array.isArray(direct) ? (direct as Record<string, unknown>) : undefined;
  } catch {
    // fall through: first {...} block
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
