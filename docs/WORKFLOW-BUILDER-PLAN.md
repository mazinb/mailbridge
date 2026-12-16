# recon rule & workflow builder: research and plan (HC-19)

Status: **APPROVED by Mazin (t273u, 16 Dec 2026, 9:52 PM UTC+7)** with the decisions in section 0. Plan only so far; nothing built. Written 16 Dec 2026, ~9:40 PM (UTC+7); revised ~10:00 PM (UTC+7) with the decisions.
Mazin's ask (t272u): "research the rule and workflow creation. What tools are out there how can we make it AI powered? We have diffy installed how does compare to n8n can we use it for visualization built into recon? Lets do edit on desktop only with LLm on mobile and view only to make it fit. Just rewatch and plan for now"

---

## 0. Mazin's decisions (t273u, 16 Dec 2026)

1. **Build recon's own editor:** Drawflow over recon's rule JSON. Not Dify, not n8n.
2. **Mobile:** view-only, plus "describe a change" through the LLM, plus **one-tap enable/disable**. No full editing on mobile.
3. **AI changes to workflows need approval everywhere, desktop included.**
4. **Hermes proposes rule changes through the same proposal and approval API.** The goal is self-learning.
5. **Multi-user eventually:** users belong to one company (org) tied to a recon key. Users in the org can view and edit workflows and chats. Every change records who made it: rule_revisions and proposals carry the actor (user or hermes), a timestamp and a diff, plus an org-scoped audit log.

---

## TL;DR

- **Recommendation:** build recon's own visual view and editor on top of recon's own rule JSON, stored in recon-pg and checked by recon's own validator. Use a small MIT canvas library: Drawflow (plain JS, fits the current htmx pages) or React Flow if we add a tiny front-end build. Add an AI layer that turns plain-English requests into proposed rule changes with the local Qwen brain. Every proposal is schema-checked, dry-run against past mail, shown as a diff, and applied only after the user approves.
- **Dify vs n8n:** don't use either as the visual editor inside recon. **Dify** can't be embedded cleanly. Its canvas lives inside its own React app and login, and its modified Apache license requires keeping its logo and forbids multi-tenant use without a commercial license. Its workflow model (LLM/chatflow graphs) also doesn't match recon's mail rules. **n8n** is worse on licensing for this: its Sustainable Use License bars letting outside end users build or configure their workflows through our product, "whether via a custom UI, our API, MCP, or an AI agent acting on the user's behalf". Embedding its UI needs a paid OEM agreement. At most, either could later serve as a hidden execution backend for heavy steps, and the current design docs already list a future "dify {workflow_id}" action.
- **UX split (decided):** desktop gets the full visual editor (Drawflow), plus the AI assist. Mobile web and the iOS app get a read-only diagram, a "Describe a change" box and a one-tap enable/disable toggle. Every AI change, from desktop, mobile or Hermes, becomes a proposal that a person approves or rejects. The server enforces this, not just the UI.
- **Org + audit (decided):** workflows belong to a company (org) tied to a recon key. Org members can view and edit them and see the related chats. Every change writes a revision with actor, timestamp and diff, and an entry in an org-scoped audit log.

---

## 1. What recon has today (read on the head, read-only)

Repo ~/projects/mailbridge on the head, main at fe9a16f (T13 per-user webhooks). Container mailbridge-mailbridge-dev-1 on 127.0.0.1:8790, Postgres in recon-pg (database "mailbridge").

**Two rule systems exist side by side:**
1. **Admin/system YAML workflows** (src/workflows/{schema,match,actions,engine}.ts, loaded from files). They use a zod schema: on[events], when{to globs, from globs, subject regex, has_attachment, attachment_mime/ext, size_min/max}, and actions webhook (with template, retries, secret_env), command (script), a2a (dry_run by default), send (restricted recipients) and tag. API: GET /v1/workflows, POST /v1/workflows/:name/test, GET /v1/workflow-runs.
2. **Per-user rules = the "Workflows" screens in recon** (T12). These are what this plan is about.
   - Table "rules": id (rul_…), user_id, mailbox_id (NULL = all of the user's mailboxes), name (max 80), enabled, priority (default 100), trigger (always 'email.received'), match_json, actions_json, created_at, updated_at, deleted_at (soft delete).
   - Match: { from?: substring, subject_contains?: substring, has_attachment?: bool, has_pdf?: bool }. All conditions are ANDed. An empty match means any email. (docs/RECON.md also lists filename_glob, but it isn't implemented.)
   - Actions (1–10, run in order, linear, no branching): pdf_unlock {secret_id} (real, qpdf, writes a derived_attachments copy), parse {parser} (stub), webhook {url} (unsigned POST of {event, rule_id, email_id, from, subject}), forward {to} (sends the original .eml), label {tag}.
   - Every matching rule runs. There is no "stop after match". Runs are logged in rule_runs (rule_id, email_id, action, status ok|error|stub, detail) and folded into inbound.processing_status.
   - Related: secrets (per-user AES-GCM PDF passwords), derived_attachments, and T13 per-user webhooks (/v1/webhooks, Svix-signed).
   - API: GET/POST /v1/rules, GET/PATCH/DELETE /v1/rules/:id, POST /v1/rules/:id/test {message_id}, GET /v1/rule-runs, /v1/secrets.
   - **Gap:** POST /v1/rules/:id/test is documented as a "dry run … writes nothing", but the code calls runRulesForEmail(emailId). That runs **all** of the owner's matching rules **for real**, including forward (sends mail), webhook (POSTs) and pdf_unlock, and writes rule_runs. A true dry-run has to be built before any AI preview or "test" button can rely on it.
   - Validation lives in validateRuleInput() in src/recon/rules.ts. It already checks ownership of mailbox and secret_id, action types, URL and email formats. It is the natural place to reuse for AI output.
   - No version or history column on rules, so there is no undo or audit of edits yet.
- **UI** (src/recon/ui/workflows.ts, server-rendered HTML + a little vanilla JS, htmx loaded globally, session cookie + CSRF):
  - /workflows: list grouped by mailbox, with Edit/Delete and "New workflow".
  - /workflows/new and /workflows/:id: a form builder with three cards: Trigger (mailbox, name, priority, enabled), Conditions (from, subject, has attachment, has PDF), and Actions (5 fixed rows, each a type select plus its field).
  - /workflows/runs: run history. /secrets: PDF passwords.
  - There is no diagram, no JSON view, no dry-run button and no AI.
- **Stack constraints that shape the choice:** no front-end bundler (only vendored src/ui/static/htmx.min.js), no React, no CSP header seen, MIT license. mailbridge has no LLM client today.
- **Data today:** 2 users, 29 inbound messages, 1 active rule ("SBI": subject contains "SBI Mutual Funds", has_pdf → pdf_unlock), 0 rule_runs.
- **iOS app (mazinb/mesher-tob):** the Events tab reads recon.getzoro.com/events-api and shows each event's workflow status chip. "Manage workflows & mailboxes" opens recon.getzoro.com in the browser. The app has no native workflow screens, so mobile = mobile web for now, or a later native screen over the same API.

**Implication:** the current model is a flat, linear "trigger → AND conditions → ordered actions". A diagram of it is a straight vertical chain. A graph canvas only earns its keep once we add branching (if/else), multiple triggers, or steps that pass outputs to later steps (e.g. parse → extract fields → route). The plan keeps the JSON backward compatible and lets the model grow into a graph later.

## 2. Dify on the Sparks (read-only check)

- **Head (edgexpert-3b5a):** Dify **1.17.1** is running as a docker compose stack from ~/projects/dify/docker (repo checkout last commit 17 Oct 2026). Containers: api, worker, worker_beat, web, agent_backend, local_sandbox, sandbox 0.2.15, plugin_daemon 0.6.10, nginx, redis, weaviate, ssrf_proxy, and its own Postgres (docker-db_postgres-1). Started 23 Nov 2026, 00:32 (UTC+7). It is served on port 80 and publicly at https://dify.getzoro.com. The health-ops coach calls its Service API.
- **Usage:** 1 workspace (tenant). 3 apps: "Health Check-in" (chat), "Smoke Chat" (chat), "Personalized Memory Assistant" (advanced-chat). 0 published workflows, 0 workflow runs ever, 145 conversations, the last on 21 Oct 2026. Models configured: OpenAI-compatible "brain" (LLM) and "embed".
- **Footprint:** about 840 MiB of RAM across the Dify containers (worker ~396 MiB, sandbox ~139 MiB). The head had about 10 GB available when checked.
- **Worker (gx10-dac6):** no Dify or other workflow tool containers. Only glm53-flash-tf.
- No n8n, Activepieces, Windmill, Node-RED, Flowise or Langflow containers on either node.

## 3. Landscape of tools

| Tool | License | Self-host | Embeddable in recon? | AI features | Fit for recon |
|---|---|---|---|---|---|
| **Dify** (installed, 1.17.1) | Modified Apache 2.0: commercial use OK, but **no multi-tenant service** without written authorization (1 tenant = 1 workspace), and **must not remove or modify the Dify logo/copyright in its frontend** (web/) | Yes, already running | Poor. The canvas is part of Dify's React console with its own login. Iframing shows Dify branding. No official embeddable canvas package | LLM apps, chatflows, workflows, agents, RAG. AI workflow generator (⌘K /create, /refine: plan → build → validate), behind a feature preview flag | Good as an LLM/agent **backend** for heavy steps (parse/extract with LLM). Not as recon's editor |
| **n8n** | Sustainable Use License (fair-code). Free only for internal business or non-commercial use. **Not allowed:** letting external end users build or configure workflows through your product, "whether via a custom UI, our API, MCP, or an AI agent acting on the user's behalf". Embedding the editor needs a paid **OEM agreement** | Yes (not installed) | Only with OEM license if users see or configure it. Backend-only use is allowed | n8n Assistant (chat agent that creates, edits, tests and debugs workflows; available on self-hosted Community), AI Agent nodes, 400+ integrations | Strong automation engine, but a license problem for a multi-user recon. Its node model is far broader than mail rules |
| **Activepieces** | MIT core; ee/ folders commercial | Yes | Embed builder exists but is **enterprise plan only** (iframe SDK) | AI pieces, copilot | MIT core is fine to self-host, but embedding is paid, and it adds a second app and DB |
| **Windmill** | AGPLv3 (backend) + Apache parts; enterprise proprietary | Yes | Apps can be embedded; white-labeling is enterprise | AI flow generation, scripts in many languages | Code-first flows, AGPL obligations if modified and served. Overkill |
| **Node-RED** | Apache 2.0 | Yes, light | Editor is a standalone app; embedding means iframing it | Community LLM nodes | IoT-style flows, dated UI, separate runtime |
| **Flowise** | Apache 2.0 core; enterprise dirs commercial | Yes | Standalone | LLM chains/agents visual builder | LLM-app builder like Dify; duplicates Dify |
| **Langflow** | MIT | Yes | Standalone | LLM/agent graphs | Same as Flowise |
| **Zapier Copilot / Make Maia** | SaaS only | No | No | Natural-language Zap/scenario building, AI agents | Cloud SaaS. Mail would leave our servers. Not suitable for self-hosted recon |

**Embeddable canvas libraries (build our own editor):**

| Library | License | Notes |
|---|---|---|
| **React Flow / xyflow** (@xyflow/react 13.1) | MIT | Most mature node editor. Dify's own canvas is built on reactflow. Needs React + a bundler, so a small front-end build step |
| **Svelte Flow** (@xyflow/svelte) | MIT | Same engine, needs Svelte + build |
| **Drawflow** (0.0.60) | MIT | Plain JS, no dependencies, ~65 KB, works from a <script> tag. Fits the current htmx/no-bundler setup. Less polished, fine for linear/small graphs |
| **Rete.js** (2.0.6) | MIT | Framework-agnostic core with plugins. More setup |
| **LiteGraph.js** | MIT | Canvas-based, game-oriented |
| **Mermaid** (12.4) | MIT | Text → diagram, good for **read-only** views, but a heavy bundle (pulls d3 etc.). Server-rendered HTML/SVG or Drawflow in non-interactive mode is lighter |
| Plain server-rendered HTML/CSS step list | none | Zero JS dependency. Enough for the current linear model, and the safest mobile read-only view |

## 4. Dify vs n8n for this use

| | Dify 1.17.1 (installed) | n8n |
|---|---|---|
| Already running | Yes, on the head, ~840 MiB | No, would be a new install |
| Main strength | LLM apps, chatflows, agents, RAG, AI workflow generation | General automation, many integrations, branching, retries, n8n Assistant |
| Model fit with recon rules | Weak: LLM-centric graphs | Medium: trigger → steps, but generic |
| Embed its editor in recon | No official embed. Iframe = Dify login + Dify branding (logo must stay) | OEM agreement + n8n branding required |
| Multi-user hosted product where users build workflows | License forbids multi-tenant without written authorization | SUL forbids end users configuring workflows, even via our own UI or an AI agent |
| Use as hidden backend | OK for a single workspace (recon calls Dify workflow API) | OK if only recon's backend talks to it and users never configure n8n workflows |
| Ops cost | Already paid for | New service, memory on a tight head |

**Verdict:** neither should be the visualization built into recon. Build recon's own canvas over recon's own rule JSON. Reasons:
1. **Licensing:** recon is meant to be multi-user with Google sign-in, where each user builds their own rules. That is exactly the case both licenses restrict.
2. **Fit:** recon's rules are small mail rules tied to recon concepts (mailboxes, stored PDF passwords, derived attachments, processing status, per-user webhooks). A generic engine would need a mapping layer in both directions, and users would face a second login and UI.
3. **Control:** AI edits need validation, dry-run, diff and approval against recon's own data. That is simplest when recon owns the JSON.
4. **Weight:** no extra service on a memory-tight head.

Dify stays useful as an optional **execution backend**: a future action "dify {workflow_id}" (already in docs/RECON.md) where recon POSTs a message or attachment to a Dify workflow for LLM extraction or classification and stores the result. Keep that as a later, optional phase.

## 5. Making it AI-powered

**Principle:** the AI never writes rules directly. It proposes a change. The proposal goes through the same validator as the form, a dry run, and a diff, and is applied only on explicit approval.

Flow:
1. **Input:** the user's text ("unlock SBI and HDFC statements with my SBI password and label them statements"), plus context: the current rule JSON (when editing), the user's mailbox list, secret **names** only (never values), existing labels, and a sample of recent sender/subject patterns.
2. **LLM call:** the local brain (Qwen on tabbyAPI :8888), OpenAI-compatible, with **schema-constrained output** (JSON schema / guided decoding) so it returns only valid shapes. Low temperature. Output is a **patch**, not a whole rule: ops like add_rule, update_rule, delete_rule, enable/disable, with the target rule id and base version.
3. **Validate:** run the proposed result through validateRuleInput() plus extra AI guards:
   - secret_id must be owned by the user, resolved from the secret name
   - webhook URLs must be https and pass an SSRF allow/deny check
   - forward recipients must be confirmed by the user
   - limits on actions and length
   - reject unknown fields
   If invalid, retry once with the error message fed back. Otherwise return "couldn't build that" plus the reason.
4. **Clarify:** if the request is ambiguous (which password? which mailbox?), return a question with choices instead of a guess.
5. **Dry run:** evaluate the proposed rule against the user's past N messages (e.g. last 200 or 90 days). Show "would match 12 of 29 messages" with a sample list, and compare with the current rule (newly matched / no longer matched). **This needs a real dry-run mode** that only evaluates matches and simulates actions without sending, POSTing, unlocking or writing runs.
6. **Diff preview:** a human-readable diff ("Conditions: + from contains hdfc", "Actions: + label statements") plus a highlighted diagram (added = green, removed = red, changed = amber).
7. **Approve / reject:** on approve, apply through the normal create/update path with an optimistic-lock check on the rule version. Record the actor (the user who approved, and who proposed), the proposal id, source device, timestamp and diff in rule_revisions and the audit log, so it can be undone. **Approval is required for every AI change, on desktop, mobile and iOS alike (decided).**

**Hermes as a proposer (decided):**
- Hermes uses the same proposal API with its own credential that maps to an org and an actor of type `hermes`. It can create proposals but **cannot approve** them. Approval is always a human org member.
- Proposals record `proposed_by_actor = hermes` plus an optional reason and evidence (e.g. "3 SBI statements arrived locked and no rule matched").
- Self-learning loop: Hermes (or a recon job) watches rule_runs, unprocessed/error messages and user corrections, and proposes rules or fixes. People approve or reject; rejections with reasons feed back as context for later proposals, so Hermes learns the org's preferences. Nothing is applied without approval.
- Rate limits and de-duplication so Hermes can't flood the queue with repeated proposals.

**Rule suggestions from inbox patterns (later):**
- Cluster recent mail by sender domain + subject keywords + attachment type. For example, "statements@uob… with encrypted PDF, monthly".
- Propose rules: "You get monthly locked PDFs from UOB. Unlock with a stored password?" Suggestions appear on /workflows as cards, and accepting one opens the same diff/approve step.
- Start with deterministic heuristics (sender frequency, has encrypted PDF) and use the LLM only to name and phrase the suggestion. This keeps it cheap and predictable.

**Safety:**
- Email content is untrusted. Never let text inside an email trigger rule changes. Suggestions are only applied by a user action.
- Rate-limit AI calls per user. The brain is shared with Hermes.
- Timeouts and a fallback message when the LLM is down.
- Log prompts and outputs without secret values.

## 6. UX split: desktop edit, mobile view + LLM edit

**Desktop (≥ ~900 px, recon web):**
- /workflows: list as today, plus a small diagram thumbnail per rule and suggestion cards.
- /workflows/:id: visual editor. A vertical chain of nodes: Trigger (mailbox) → Conditions → Action 1 → Action 2 → …
  - Click a node to edit it in a side panel.
  - Add, remove and reorder actions.
  - Toggle enabled.
  - "Test on past mail" (dry run).
  - Optional JSON view for power users.
  - Keep the existing form as a fallback or "simple view".
- AI assist panel: "Describe a change", which produces the same diff/approve card as mobile.
- Save writes the same JSON through the existing validation.

**Mobile web and iOS (narrow screens):**
- Read-only diagram of each workflow: the vertical chain rendered server-side (HTML/CSS or static SVG), with run status badges from rule_runs.
- No drag, no node editing, no form fields for rules.
- "Describe a change" box (text, later voice): sends to the AI proposal endpoint, then shows the diff + dry-run result + Approve / Reject / "Ask differently".
- **One-tap enable/disable (decided):** allowed on mobile. It is a direct change, not an AI change, and is recorded in rule_revisions + audit log with the actor. Delete and any other edit stay off mobile.
- The server enforces the split: rule-mutating form POSTs and PATCH /v1/rules from mobile are refused, except the enable/disable toggle and applying an approved proposal. Detection uses viewport hints plus a client flag. It isn't a security boundary, just UX, but proposals always need approval anyway.
- iOS: phase 1 is mobile web through the existing "Manage workflows & mailboxes" link. Later, a native read-only list/diagram + describe-change screen using the same proposal API with the recon key.

## 7. Data model changes (additive, compatible with current per-user data)

**Org scaffolding (minimal):**
- `orgs`: id (org_…), name, created_at.
- `org_members`: org_id, user_id, role (owner|member), created_at. Unique (org_id, user_id).
- Link the recon key to the org: add nullable `org_id` to `api_keys_user` (and later to the app-connect recon keys), so a key resolves to an org.
- Add nullable `org_id` to `rules` (and to mailboxes later if org-shared mailboxes are wanted).
- Backfill: create one personal org per existing user ("<email>'s org"), make that user its owner, and set rules.org_id from rules.user_id. Keep `rules.user_id` as the creator/owner for backward compatibility; reads become "rules whose org_id is one of my orgs" (falling back to user_id when org_id is NULL).
- Result: today's 2 users behave exactly as before (each sees only their own rules) until someone is added to an org.

**Versioning and audit:**
- `rules`: add `version INT NOT NULL DEFAULT 1` (optimistic lock), `updated_by_actor_type`, `updated_by_actor_id`.
- `rule_revisions`: id, rule_id, org_id, version, snapshot_json (rule after the change), diff_json (field-level before/after), actor_type (user|hermes|system), actor_id, source (form|canvas|toggle|ai_proposal|api), proposal_id (nullable), ts.
- `rule_proposals` (P4): id, org_id, rule_id (nullable for new), base_version, prompt, proposed_patch_json, proposed_rule_json, diff_json, validation_json, dry_run_json, status (pending|approved|rejected|expired|failed|stale), proposed_by_actor_type (user|hermes), proposed_by_actor_id, source (desktop|mobile|ios|hermes), reason/evidence, decided_by_user_id, decision_note, created_at, decided_at.
- `audit_log` (org-scoped, append-only): id, org_id, ts, actor_type (user|hermes|system), actor_id, action (rule.create|rule.update|rule.enable|rule.disable|rule.delete|proposal.create|proposal.approve|proposal.reject|…), target_type, target_id, diff_json, source, proposal_id, optional request ip/user-agent. Covers workflows now; chats later.
- Optional later: graph_json for branching, with match/actions kept as a projection for backward compatibility.
- Keep actions_json/match_json as they are, so existing rules and the runner keep working.

## 8. Phased plan (each phase small and verifiable)

- **P0: Decisions.** Done (t273u, section 0).
- **P1: True dry-run + rule versioning + revisions/audit with actor + org scaffolding.**
  - Dry run: a pure evaluator that checks matches and simulates actions. It writes nothing (no rule_runs, derived_attachments, tags, processing_status changes) and sends nothing (no forward, no webhook POST, no pdf_unlock).
  - Fix POST /v1/rules/:id/test to be a real dry run, and add POST /v1/rules/dry-run for an unsaved rule body.
  - rules.version (starts at 1, +1 on every change) with optimistic-lock checks on update.
  - rule_revisions with actor_type/actor_id, timestamp, snapshot and diff, written on every create/update/delete (and enable/disable).
  - audit_log (org-scoped, append-only) written alongside revisions.
  - Org scaffolding: orgs, org_members, nullable org_id on rules and api_keys_user, personal-org backfill. No UI change; behaviour for existing users unchanged.
  - Also commit docs/WORKFLOW-BUILDER-PLAN.md (this plan) in the P1 commit.
  - Verify: dry-run tests prove nothing is written or sent; revisions/audit rows carry the right actor; backfill gives each user one org; existing tests pass on SQLite and Postgres; tsc clean; :8790 healthy.
- **P2: Read-only diagram (all devices) + mobile one-tap enable/disable.**
  - Render each rule as a vertical chain (server-side HTML/SVG, no new dependency) on /workflows/:id and as thumbnails in the list, with last-run status per action.
  - One-tap enable/disable toggle on mobile (and desktop list), recorded with actor in revisions + audit log.
  - Simple "History" view per workflow from rule_revisions (who changed what, when).
  - Verify: desktop and mobile screenshots; toggle works and is audited; no other behavior change.
- **P3: Desktop visual editor (Drawflow).**
  - Drawflow vendored like htmx. Node side panel edits, add/remove/reorder actions, save through existing validation with version check.
  - Desktop only; on mobile the diagram is read-only apart from the toggle.
  - Keep the form as fallback.
  - Verify: create and edit the SBI rule via the canvas and get identical JSON to the form; every save creates a revision with actor; mobile shows no edit controls.
- **P4: AI proposals + approval (desktop + mobile) and the proposal API for Hermes.**
  - rule_proposals table and API: create proposal (user session, or Hermes credential, which maps to actor hermes), list, get diff/dry-run, approve, reject. Hermes can create but never approve.
  - LLM call to the local brain with JSON-schema output; validation with one repair retry; clarifying questions; dry-run preview; diff card; approve/reject. Approval required everywhere.
  - Org scoping: org members can see and decide proposals for the org's workflows.
  - Verify: a fixed prompt set (~20 prompts) produces valid proposals; invalid outputs are caught; nothing is applied without approval; Hermes credential cannot approve; LLM-down path handled; audit log shows proposer and approver.
- **P5: Mobile/iOS polish + org audit view.**
  - Mobile read-only + "Describe a change" + toggle; server-side refusal of other direct mobile edits.
  - Org-scoped audit log page (filter by actor, workflow, date).
  - iOS: link to mobile web first; native screen later if wanted.
  - Verify: phone screenshots; mobile edit attempt refused; audit page lists changes by actor.
- **P6: Self-learning suggestions.**
  - Heuristic clustering of inbox patterns + LLM phrasing; Hermes watches misses/errors and proposes rules through the proposal API; rejections with reasons fed back as context.
  - Verify: suggestions on real mail are sensible; dismiss/reject works and is audited; no repeated duplicate proposals.
- **P7 (optional): Richer workflows and org sharing of chats.** Branching/if-else, stop-after-match, more conditions (filename_glob, attachment type, size), "dify {workflow_id}" or Hermes actions for LLM steps, graph_json model, org-shared chats. Only if needed.

## 9. Risks

- **The current "test" endpoint runs rules for real.** If reused for previews it could forward mail or fire webhooks. Fix in P1 first.
- **LLM mistakes:** wrong secret, wrong sender match, or invented actions. Mitigated by schema constraints, validation, dry-run counts, diff and approval.
- **Prompt injection** through email content used in suggestions. Email text is treated as data only, and suggestions need a click.
- **Shared brain load:** AI calls compete with Hermes on :8888. Keep prompts small, add timeouts and per-user rate limits, and don't restart or reconfigure the model.
- **Head memory:** about 10 GB available. Serve canvas JS as static files; don't add n8n or another service.
- **Licensing:** embedding Dify or n8n UI in a multi-user recon conflicts with their licenses. Avoided by building our own.
- **Front-end complexity:** React Flow needs a build step in a no-bundler repo. Drawflow or server-rendered HTML avoids that.
- **Concurrent edits:** desktop edit vs mobile AI approval vs Hermes proposals. Solved with version checks (stale proposals are marked stale and must be regenerated) and revisions.
- **Org scoping bugs** could leak one company's workflows to another. Keep the backfill 1:1 with users, and add tests that a user outside the org gets 404.
- **Hermes over-proposing:** rate limits, de-duplication, and Hermes can never approve.
- **Mobile detection** is imperfect. Treat the split as UX; approval is the real safeguard.

## 10. Open questions for Mazin

Answered in t273u: Q1 (own editor, Drawflow), Q3 (mobile one-tap on/off, no full editing), Q4 (AI changes always need approval), Q6 (multi-user within one company tied to a recon key, with change tracking), Q8 (Hermes proposes through the same API).

Still open (not blocking P1):
1. Should Dify be used later as an execution backend for LLM steps (parse/extract statements), or should those call the local brain or Hermes directly?
2. Which actions matter next: real parse of statements, branching, filename/attachment-type conditions, signed webhooks (T13) as a rule action?
3. Native iOS workflow screen, or is mobile web via the existing "Manage workflows & mailboxes" link enough?
4. Org roles: can every member approve AI proposals, or only owners? Can a proposer approve their own proposal (e.g. a user approving their own desktop AI change)?
5. Should org members share chats as well as workflows from the start, or workflows first?
