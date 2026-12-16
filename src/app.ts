import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Ctx } from "./context.js";
import { adminRoutes } from "./api/admin.js";
import { emailsRoutes } from "./api/emails.js";
import { eventsRoutes } from "./api/events.js";
import { messagesRoutes } from "./api/messages.js";
import { receivingRoutes } from "./api/receiving.js";
import { ingestRoutes } from "./ingest/routes.js";
import { reconAuthRoutes } from "./recon/auth.js";
import { googleAuthRoutes } from "./recon/google.js";
import { rulesApiRoutes } from "./recon/rules-api.js";
import { startRuleRunner } from "./recon/rule-runner.js";
import { watchWebhookEvents } from "./recon/webhooks.js";
import { webhooksApiRoutes } from "./recon/webhooks-api.js";
import { workflowUiRoutes } from "./recon/ui/workflows.js";
import { apiKeysRoutes } from "./recon/apikeys.js";
import { appConnectRoutes } from "./recon/app-connect.js";
import { mailboxesRoutes } from "./recon/mailboxes.js";
import { messageExtrasRoutes } from "./recon/messages-extra.js";
import { statsRoutes } from "./recon/stats.js";
import { reconUiRoutes } from "./recon/ui/ui.js";
import { mailboxesUiRoutes } from "./recon/ui/mailboxes.js";
import { messagesUiRoutes } from "./recon/ui/messages.js";
import { uiRoutes } from "./ui/ui.js";
import { workflowRoutes } from "./api/workflows.js";
import { dbx } from "./store/repos/dbx.js";
import { deliveryStatusCounts } from "./store/repos/deliveries.js";

/** Route order matters: `/emails/receiving` must be registered before `/emails/:id`. */
export function createApp(ctx: Ctx): Hono {
  const app = new Hono();
  app.get("/health", async (c) => {
    const { pending, failed } = await deliveryStatusCounts(dbx(ctx));
    return c.json({ ok: true, version: "0.1.0", send_provider: ctx.cfg.send.provider, deliveries: { pending, failed } });
  });
  app.use("/emails*", bodyLimit({ maxSize: 56 * 1024 * 1024, onError: (c) => c.json({ statusCode: 413, name: "payload_too_large", message: "Body too large" }, 413) }));
  if (ctx.cfg.inbound.sources.includes("http-ingest")) app.route("/", ingestRoutes(ctx));
  app.route("/", receivingRoutes(ctx));
  app.route("/", emailsRoutes(ctx));
  app.route("/", messagesRoutes(ctx));
  app.route("/", messageExtrasRoutes(ctx));
  app.route("/", adminRoutes(ctx));
  app.route("/", eventsRoutes(ctx));
  app.route("/", workflowRoutes(ctx));
  app.route("/", reconAuthRoutes(ctx));
  app.route("/", googleAuthRoutes(ctx));
  app.route("/", rulesApiRoutes(ctx));
  app.route("/", webhooksApiRoutes(ctx));
  startRuleRunner(ctx);
  watchWebhookEvents(ctx);
  app.route("/", workflowUiRoutes(ctx));
  app.route("/", apiKeysRoutes(ctx));
  app.route("/", appConnectRoutes(ctx));
  app.route("/", mailboxesRoutes(ctx));
  app.route("/", statsRoutes(ctx));
  app.route("/", reconUiRoutes(ctx));
  app.route("/", mailboxesUiRoutes(ctx));
  app.route("/", messagesUiRoutes(ctx));
  app.route("/", uiRoutes(ctx));
  app.onError((err, c) => {
    ctx.log("unhandled error", { error: err.message });
    return c.json({ statusCode: 500, name: "application_error", message: "Internal error" }, 500);
  });
  return app;
}
