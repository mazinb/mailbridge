import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const When = z
  .object({
    /** Recipient globs, matched against to+cc of the event payload. */
    to: z.array(z.string()).optional(),
    /** Sender globs, matched against the bare from address. */
    from: z.array(z.string()).optional(),
    /** Case-insensitive regex on the subject. */
    subject: z.string().optional(),
    has_attachment: z.boolean().optional(),
    /** Any attachment's content_type must be in this list (exact, case-insensitive). */
    attachment_mime: z.array(z.string()).optional(),
    /** Any attachment filename must end with one of these extensions (`.pdf`). */
    attachment_ext: z.array(z.string()).optional(),
    size_min: z.number().int().optional(),
    size_max: z.number().int().optional(),
  })
  .default({});

const Action = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("webhook"),
    url: z.string().url(),
    /** Env var holding the Bearer token (optional). */
    secret_env: z.string().optional(),
    /** Body template; `{{event.a.b}}` paths. Default: the ingest payload shape. */
    template: z.string().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    retries: z.number().int().min(0).max(10).default(2),
    backoff_ms: z.number().int().min(0).default(500),
    timeout_ms: z.number().int().min(100).default(15000),
  }),
  z.object({
    type: z.literal("command"),
    script: z.string(),
    /** JSON `{event, workflow}` piped to stdin; stdout captured. */
    retries: z.number().int().min(0).max(10).default(2),
    backoff_ms: z.number().int().min(0).default(500),
    timeout_ms: z.number().int().min(100).default(30000),
  }),
  z.object({
    type: z.literal("a2a"),
    /** Env var with the agent URL. */
    url_env: z.string(),
    /** Env var whose value is a path to a file with the bearer token. */
    token_file_env: z.string().optional(),
    message: z.string(),
    /** Dry run = log instead of POST. Default true. */
    dry_run: z.boolean().default(true),
    retries: z.number().int().min(0).max(10).default(2),
    backoff_ms: z.number().int().min(0).default(500),
    timeout_ms: z.number().int().min(100).default(15000),
  }),
  z.object({
    type: z.literal("send"),
    to: z.string(),
    /** Restricted to @getzoro.com (incl. subdomains) and mazin.biviji1@gmail.com. */
    subject: z.string(),
    text: z.string().optional(),
    html: z.string().optional(),
    from: z.string().optional(),
    retries: z.number().int().min(0).max(10).default(0),
    backoff_ms: z.number().int().min(0).default(500),
  }),
  z.object({
    type: z.literal("tag"),
    tag: z.string().min(1),
  }),
]);

export const WorkflowSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Event types that trigger this workflow. */
  on: z.array(z.string()).min(1),
  when: When,
  actions: z.array(Action).min(1),
});

export type WhenFilter = z.infer<typeof When>;
export type WorkflowAction = z.infer<typeof Action>;
export type Workflow = z.infer<typeof WorkflowSchema>;

/** Parse one workflow YAML document. Throws with the file name for context. */
export function parseWorkflow(text: string, source = "inline"): Workflow {
  try {
    return WorkflowSchema.parse(parseYaml(text) ?? {});
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(`workflow "${source}: ${detail}`);
  }
}

/** Load every *.yaml/*.yml in `dir`; names must be unique. Missing dir = []. */
export function loadWorkflows(dir: string): Workflow[] {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: Workflow[] = [];
  for (const f of files) {
    const wf = parseWorkflow(readFileSync(join(dir, f), "utf8"), f);
    if (seen.has(wf.name)) throw new Error(`duplicate workflow name "${wf.name}" in ${dir}`);
    seen.add(wf.name);
    out.push(wf);
  }
  return out;
}
