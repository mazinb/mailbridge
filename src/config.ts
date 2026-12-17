import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const Target = z.object({
  /** webhook = Svix-signed Resend-style POST; ingest = Bearer-auth normalized body (e.g. Zoro /api/mobile/mailbox/ingest). */
  type: z.enum(["webhook", "ingest"]).default("webhook"),
  url: z.string().url(),
  /** Name of the env var holding the signing secret (`whsec_<base64>`) or bearer token. Preferred over `secret`. */
  secret_env: z.string().optional(),
  secret: z.string().optional(),
  /** Inline attachments up to this many bytes as base64 `content`. 0 = never (URLs only). Max 512 KB. */
  inline_max_bytes: z.number().int().min(0).max(524288).default(0),
});

const Route = z.object({
  name: z.string(),
  match: z
    .object({
      /** Recipient patterns (to/cc/received_for). `*` wildcards, case-insensitive. */
      to: z.array(z.string()).default(["*"]),
      not_to: z.array(z.string()).default([]),
      from: z.array(z.string()).default(["*"]),
    })
    .default({ to: ["*"], not_to: [], from: ["*"] }),
  targets: z.array(z.string()).min(1),
  /** Do not evaluate later routes after this one matches. */
  stop: z.boolean().default(false),
});

const ApiKey = z.object({
  name: z.string(),
  key_env: z.string().optional(),
  key: z.string().optional(),
  scopes: z.array(z.enum(["send", "receive-read", "admin"])).default(["send"]),
});

export const ConfigSchema = z.object({
  server: z
    .object({
      port: z.number().int().default(8787),
      /** Public base URL, used for local-store file links. */
      base_url: z.string().default("http://localhost:8787"),
    })
    .default({ port: 8787, base_url: "http://localhost:8787" }),
  database: z.string().default("./data/mailbridge.db"),
  aws: z
    .object({
      region: z.string().default("ap-northeast-1"),
      s3_bucket: z.string().optional(),
      raw_prefix: z.string().default("raw/"),
      attachment_prefix: z.string().default("att/"),
      /** SQS queue receiving S3 ObjectCreated notifications for raw mail. */
      inbound_queue_url: z.string().optional(),
      /** SQS queue receiving SES bounce/complaint/delivery events (SNS -> SQS). */
      events_queue_url: z.string().optional(),
      ses_configuration_set: z.string().optional(),
    })
    .default({ region: "ap-northeast-1", raw_prefix: "raw/", attachment_prefix: "att/" }),
  send: z
    .object({
      /** ses = Amazon SES v2; log = print only (dev/tests). */
      provider: z.enum(["ses", "log"]).default("log"),
      /** From-address domain allow-list; wildcards ok, e.g. [`getzoro.com`, `*.getzoro.com`]. */
      allowed_from_domains: z.array(z.string()).default([]),
      max_bytes: z.number().int().default(40 * 1024 * 1024),
    })
    .default({ provider: "log", allowed_from_domains: [], max_bytes: 40 * 1024 * 1024 }),
  inbound: z
    .object({
      /** Recipient patterns this instance accepts. Anything else is stored as "ignored" and not routed. Nothing hardcoded. */
      accept: z.array(z.string()).default(["*"]),
      text_max_bytes: z.number().int().default(262144),
      attachment_url_ttl_seconds: z.number().int().default(86400),
      /** "local" reads raw mail from a directory (dev); "s3" from the bucket. */
      store: z.enum(["s3", "local"]).default("s3"),
      local_dir: z.string().default("./data/objects"),
      /** HMAC secret for local-store download links (env name). */
      file_signing_secret_env: z.string().default("MAILBRIDGE_FILE_SECRET"),
      /** Quarantine mail with SES spam/virus verdict FAIL (stored, not delivered). */
      quarantine_failed_verdicts: z.boolean().default(true),
      /** Enabled inbound sources: `http-ingest` | `r2-pull` | `sqs`. */
      sources: z.array(z.string()).default(["http-ingest"]),
      /** Cloudflare R2 pull source; used only when "r2-pull" is listed in `sources`. */
      r2_pull: z
        .object({
          /** R2 S3-API endpoint, e.g. https://<account_id>.r2.cloudflarestorage.com */
          endpoint: z.string().default(""),
          bucket: z.string().default(""),
          /** Only objects under this key prefix are pulled. */
          prefix: z.string().default("raw/"),
          access_key_id_env: z.string().default("R2_ACCESS_KEY_ID"),
          secret_access_key_env: z.string().default("R2_SECRET_ACCESS_KEY"),
          interval_seconds: z.number().int().positive().default(30),
          /** Delete the R2 object after it has been processed (drain semantics). */
          delete_after_process: z.boolean().default(true),
        })
        .default({
          endpoint: "",
          bucket: "",
          prefix: "raw/",
          access_key_id_env: "R2_ACCESS_KEY_ID",
          secret_access_key_env: "R2_SECRET_ACCESS_KEY",
          interval_seconds: 30,
          delete_after_process: true,
        }),
    })
    .default({
      accept: ["*"],
      text_max_bytes: 262144,
      attachment_url_ttl_seconds: 86400,
      store: "s3",
      local_dir: "./data/objects",
      file_signing_secret_env: "MAILBRIDGE_FILE_SECRET",
      quarantine_failed_verdicts: true,
      sources: ["http-ingest"],
      r2_pull: {
        endpoint: "",
        bucket: "",
        prefix: "raw/",
        access_key_id_env: "R2_ACCESS_KEY_ID",
        secret_access_key_env: "R2_SECRET_ACCESS_KEY",
        interval_seconds: 30,
        delete_after_process: true,
      },
    }),
  /** Local LLM brain (OpenAI-compatible, P3.5 rule suggestions). */
  brain: z
    .object({
      base_url: z.string().default("http://172.17.0.1:8888/v1"),
      model: z.string().default("GLM-5.3-Flash-EXL3"),
      /** Env var holding an optional bearer key for the brain. */
      api_key_env: z.string().optional(),
      timeout_ms: z.number().int().positive().max(120000).default(30000),
      temperature: z.number().min(0).max(2).default(0.2),
      max_tokens: z.number().int().positive().default(800),
    })
    .default({ base_url: "http://172.17.0.1:8888/v1", model: "GLM-5.3-Flash-EXL3", timeout_ms: 30000, temperature: 0.2, max_tokens: 800 }),
  api_keys: z.array(ApiKey).default([]),
  /** Signed raw-MIME ingestion (`POST /ingest/raw`); the secret is shared with the signing worker. */
  ingest: z
    .object({
      /** Env var holding the shared HMAC-SHA256 ingest secret. */
      secret_env: z.string().default("INGEST_SECRET"),
      /** Reject when |now - X-Mailbridge-Timestamp| exceeds this many seconds. */
      timestamp_skew_seconds: z.number().int().positive().default(300),
      /** Maximum accepted raw body size. */
      max_body_bytes: z.number().int().positive().default(25 * 1024 * 1024),
      /** Per-client-IP fixed-window cap (requests/minute). */
      rate_limit_per_minute: z.number().int().positive().default(120),
    })
    .default({ secret_env: "INGEST_SECRET", timestamp_skew_seconds: 300, max_body_bytes: 26214400, rate_limit_per_minute: 120 }),
  targets: z.record(z.string(), Target).default({}),
  routes: z.array(Route).default([]),
  /** Rules-engine workflows (Phase C.2): YAML files loaded from `dir`, driven by the event bus. */
  workflows: z
    .object({
      /** Directory of workflow YAML files. */
      dir: z.string().default("config/workflows"),
      /** Allowed roots for `command` action scripts; empty = any path. */
      command_allowlist: z.array(z.string()).default([]),
    })
    .default({ dir: "config/workflows", command_allowlist: [] }),
  /** Recon multi-user app (docs/RECON.md §5). */
  recon: z
    .object({
      /** Public base URL used in magic links; https makes the session cookie Secure. */
      public_url: z.string().default("http://localhost:8787"),
      domain: z.string().default("getzoro.com"),
      /** Addresses allowed to log in (202 is sent to everyone, tokens only to these). */
      allowed_signups: z.array(z.string()).default([]),
      /** Members of this list get is_admin at login. */
      admins: z.array(z.string()).default([]),
      max_mailboxes_per_user: z.number().int().positive().default(5),
      /** Extra reserved local parts on top of the built-in list (RECON.md §2). */
      reserved_local_parts: z.array(z.string()).default([]),
      magic_link: z
        .object({
          /** log = write link to the container log; gateway = agent-mail-gateway (T15). */
          provider: z.enum(["log", "gateway"]).default("log"),
          /** gateway provider: env-var names holding its URL and key. */
          url_env: z.string().optional(),
          key_env: z.string().optional(),
        })
        .default({ provider: "log" }),
    })
    .default({
      public_url: "http://localhost:8787",
      domain: "getzoro.com",
      allowed_signups: [],
      admins: [],
      max_mailboxes_per_user: 5,
      reserved_local_parts: [],
      magic_link: { provider: "log" as const },
    }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type TargetConfig = z.infer<typeof Target>;

/** Replace ${VAR} in YAML text with environment values (missing -> empty string). */
export function interpolateEnv(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => env[name] ?? "");
}

export function parseConfig(yamlText: string, env: NodeJS.ProcessEnv = process.env): Config {
  const raw = parseYaml(interpolateEnv(yamlText, env)) ?? {};
  const cfg = ConfigSchema.parse(raw);
  for (const route of cfg.routes) {
    for (const t of route.targets) {
      if (!cfg.targets[t]) throw new Error(`route "${route.name}" references unknown target "${t}"`);
    }
  }
  return cfg;
}

export function loadConfig(path = process.env.MAILBRIDGE_CONFIG ?? "./config/mailbridge.yaml"): Config {
  return parseConfig(readFileSync(path, "utf8"));
}

/** Resolve a secret from `secret_env` (preferred) or inline `secret`. */
export function resolveSecret(t: { secret_env?: string | undefined; secret?: string | undefined }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (t.secret_env ? env[t.secret_env] : undefined) || t.secret || undefined;
}
