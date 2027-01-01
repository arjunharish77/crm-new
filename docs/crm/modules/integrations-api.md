# Integrations and API

Public API v1 and API keys, SCIM, webhooks (outbound subscriptions and inbound), lead capture forms (public and contextual), external push (e.g. LeadSquared), the marketplace/app framework, and the Unnati Vidya website → CRM lead push. Module keys DATA_PLATFORM, FORMS, MARKETPLACE.

## What it is

- **API v1** (`/api/v1/*`, API-key only): `POST /api/v1/leads`, `GET /api/v1/leads`, `POST /api/v1/opportunities`, `POST /api/v1/leads-with-opportunity`, `GET /api/v1/opportunity-types`, `POST /api/v1/communications/messages` (email send intent), `/api/v1/apps` (marketplace). Production base `https://api.unnatify.com` (also served on `app.unnatify.com`).
- **API keys** (Settings › Security › API keys; module "API Access" must be on): own module permissions, expiry, IP allowlist, per-minute limit; created by an active workspace admin (writes need that creator to stay active); secret shown once; rotation with previous/current overlap; approval-gated rotation completed by the requester (A04).
- **SCIM** Users/Groups for identity providers (B12/B13).
- **Webhooks:** outbound subscriptions (signed, outbox with retries and circuit-safe delivery, samples + curl, E.164 phone default for new subscriptions, secret sealed); inbound webhooks with exact HMAC credential and scope (B11).
- **Forms:** form builder (admins only), public forms at `/f/{slug}` (old `/public-form/{id}` redirects), contextual forms on records (they save and pre-fill custom fields since 26 Dec 2026, local); dependent questions offer only the choices of the earlier answer, in published forms, embeds and forms inside the CRM (25–26 Dec 2026, local; rules in [core-records](core-records.md)); server-side validation (required, conditional, Min/Max/Pattern with safe patterns), honeypot + configured spam check, rate limit 10/hour per IP and 2,000/hour per form, redirects to any `https://`, duplicates via workspace dedupe rules (Create always creates and marks duplicate; Skip skips lead changes but saves and links the submission and still creates the opportunity and task; timeline note for Skip and Update), `LEAD_CREATED` webhooks for form leads, branded with the tenant logo.
- **External push** (Settings › Integrations › External push, `ExternalIntegration`): push leads/opportunities to another CRM (LeadSquared); endpoint URL **sealed** at rest and masked everywhere (`src/lib/url-masking.ts`, `SENSITIVE_URL_PARAMS`), re-entry required to change; push opens the real URL server-side.
- **Marketplace** (`MarketplaceApp`, `TenantAppInstall`, `TenantAppSecret`): app credentials, signing secret rotation with a 24 h overlap, app actions in automations (act as the install owner, source APP), suspended workspaces refused.
- **Lead sources** (Settings › Integrations › Lead sources; 31 Dec 2026, local): instant forms of Facebook and Instagram through the workspace's own Meta app, Google Ads lead forms, and agencies (their system with a key, their own upload page, or a file uploaded by staff). Each source has a log, field matching, own field rules, costs, and who gets its leads.
- **Capture rules** (Settings › Integrations › Capture rules; 31 Dec 2026, local): one set of rules for everything that sends a lead or an opportunity in; see below.
- **Unnati Vidya website → CRM:** signed inbound webhook / API push of enquiries (website setting "Send leads to the CRM": Off / when saved / after email verified, default after email verified); accepts the four contact flags.

## How it works

- API key auth: `Authorization: Bearer <key-id>.<secret>` or signed headers `x-api-key-id`, `x-api-timestamp`, `x-api-signature` = hex HMAC-SHA256 of `<timestamp>.<METHOD>.<path>.<raw body>` (5-minute skew). `Idempotency-Key` (1–200 printable ASCII) on creates: same key + same body returns the stored 201; same key + different body 409; separate namespaces per operation. Errors 400/401/403/409 (`DUPLICATE_RULE_BLOCK`)/429 (`Retry-After`)/500; duplicate warnings returned as `duplicateWarnings` (rule ids/names only).
- Duplicate rules (Settings › Duplicate rules): block or warn; lead fields name, email, phone, company, source, status; opportunity fields title, leadId, opportunityTypeId, stageId, priority; trimmed, case-insensitive, phones normalised; ≤ 50 rules × 5 fields; enforced on inserts/updates from every writer; no custom fields/fuzzy matching in rules.
- **Dependent dropdowns** (25–26 Dec 2026, local). A change by an API key, a connected app or the inbound webhook that sets a parent dropdown without its dependent one, where the record's stored choice wouldn't belong to the new value, answers 400 with `code: "USER_MESSAGE"`, `message` and `fieldErrors` keyed by the parent field. Send the dependent field in the same request, with a choice that fits or empty. A form submission that answers a dependent question while its parent's question is shown and empty answers 400 with `fieldErrors` keyed by the child question. Compulsory custom fields are not demanded from the API (owner, 26 Dec 2026).
- API keys have tenant-wide record scope under their permissions; contact flags via `"contactFlags"` scope (`false` withholds) with `contactFlagResults` in responses; a send naming a record must go to that record's email.
- Phone in API responses: the stored value (E.164, `+919876543210`). The old API guide's note that migration 0148 returns `+countrycode-number` is stale (superseded by A9 phone v2, 0149).

- **One way in: the capture step** (31 Dec 2026, local; `src/lib/server/capture/capture.ts`). API, apps, inbound webhook, forms, website, lead sources, portals, WhatsApp, calls, voice bots and AI apps all go through it. It finds the person (duplicate rules, else phone or email), makes the lead or updates it by the rule of each field (update if empty, overwrite, do not update), does the same for the opportunity by the rules of its type, and adds the system activities "Lead capture" and "Opportunity capture" with what was sent. Each record is saved with its activity or not at all; when the opportunity can't be made, the unattended ways (lead sources, forms, webhook) keep the lead and say so, and the combined API keeps nothing. The add windows of the CRM and staff imports don't use it.
  - The answer to a sender for somebody who is there already is a setting: updated, exists already (success), or an error. For the API that means **200 with the existing record instead of 409**, unless the setting says error. A key that may only create gets just the id.
  - A public form never changes the phone number or email of a lead that exists. "Do not contact" and consent are never loosened.
- **Lead sources, how leads arrive:** a public address (`/api/public/capture/…`) checks the signature or key, stores what came (`CaptureEvent`, WAITING) and answers; the worker takes it in, usually within seconds, and tries again when it fails. Meta leads that were missed are fetched every hour. The same message sent twice counts once. Keys and tokens are sealed; the agency's key is sent in the header `X-Capture-Key`, never in the address.
- **The agency's page** (`/agency/{source}`): sign-in by an emailed link that works once, for 30 minutes; no user of the CRM. It shows what the agency sent and, only for leads it brought, what the admin chose. For somebody who was here before it says "Already with us" and nothing more.
- **Results back to Meta and Google** (31 Dec 2026, local; migration 0235): tab Results of a lead source — [first-contact.md](first-contact.md#results-for-meta-and-google). Existing Google connections need a new refresh token with the Data Manager right.
- **Costs** (`CaptureSpend`): read from Meta or Google four times a day, typed in, or a fixed price per new lead. Used in the reports "Lead sources" and "Return by lead source".

## Owner decisions

- Phase A: **2** forms managed by admins only; **5** assignment rules apply to form leads; **9** public "update existing lead" changes safe fields only; **10** form redirects any `https://` now, own domains in phase C; **11** 10/hour per IP (configurable), 2,000/hour per form; **18** old global provider-webhook URL off immediately; **31** hide the form notification-emails field (U07); **32** duplicate modes as above (U05); **33** enforce Min/Max/Pattern; **34** form duplicate matching uses the workspace's dedupe rules (none → email then phone); **35** timeline note for both Skip and Update.
- A04 (12 Dec 2026): approved API-key rotation is completed by the original requester, who receives the secret once.
- Round-1 (3 Oct 2026): stop returning the app signing secret; rotate-signing-secret with a 24 h overlap; remove 3 direct-export routes.
- Round-2 (4 Oct 2026) Q15–Q16: all connector categories in scope, **lead sources first** (Meta, Google and LinkedIn lead forms; IndiaMART, JustDial, Sulekha; education portals; form tools); Q12 G7 API reference page in scope; Q7 S1 shared webhook secret off now.
- 25 and 26 Dec 2026, forms: published forms filter dependent choices ("A"); so does the Forms panel; the server refuses a dependent choice without its parent's answer; a compulsory question with nothing to choose is skipped and the form builder warns the admin.
- 16 Dec 2026 (Piece 1): mask sensitive URL query values everywhere, store the endpoint URL sealed and require re-entry, wrap long URLs, replace the stale "stored in plaintext" banner.

## Done

| Item | Status | Release |
|---|---|---|
| **Size limits and dates on the API:** 256 KB for one record, 1 MB for a message or SCIM, 30 MB for incoming case messages; over it `413`. Dates are read year first or day first; anything else is a `400` that names the field | locally tested, 1 Jan 2027 (release A of the audit) | not released |
| **Lead sources and capture rules (31 Dec 2026):** see above and [LEAD_SOURCES_PLAN](../LEAD_SOURCES_PLAN.md). Migration 0230. `scripts/capture-rules-smoke.ts` (64 checks), `lead-sources-smoke.ts` (46), `lead-sources-connected-smoke.ts` (82), `lead-source-reports-smoke.ts` (26), `tests/capture-rules.test.ts`, `tests/capture-sources.test.ts`, `tests/capture-values.test.ts` | locally tested | not released |
| **A group of slow addresses can't use up the whole run (27 Dec 2026, after a review):** messages, webhooks and app events give each workspace or address at most 10 s in a turn, then the next one goes; what is left comes in a later turn. `src/lib/server/in-groups.ts`, `tests/in-groups.test.ts` | locally tested | not released |
| **API reference (G7, part of MH-20) (27 Dec 2026):** help page [API reference for developers](../../../src/help/articles/connect/api-reference.md) and an OpenAPI 3.1 document at `/api/v1/openapi.json` (public, holds nothing of any workspace), built from the schemas the routes check with (`src/lib/server/api-reference.ts`); `tests/api-reference.test.ts` fails when a route, field or parameter is missing on the page. New on the lists: leads by `email` or `phone`, opportunities by `leadId` and page after page, both by `updatedSince` (oldest change first) — `src/lib/server/api-list-query.ts`. `status` accepts any of the workspace's own lead statuses, by key or name (only five fixed ones before). `scripts/api-lists-smoke.ts`, 32 checks | locally tested | not released |
| **Form answers show which advert they came from (part of MH-6) (27 Dec 2026):** UTM tags, and the kind of click (Google, Bing, Facebook, TikTok, LinkedIn) when an address has no tags. **The click id itself is never kept** (owner, 23 Dec 2026: nothing that identifies the visitor). The first source stays on the lead; later ones are added to its marketing history, which marks the first. Submissions have a column “Came from” and two more columns in the file; hidden for people who can't see the lead's Source. The JavaScript and WordPress codes pass on the page's tags; the plain iframe code can't always (Safari). `src/lib/form-utm.ts`, `scripts/form-submit-side-effects-smoke.ts` | locally tested | not released |
| **Webhooks: one slow address no longer holds up the others (27 Dec 2026):** addresses take turns, five at once; one that doesn't answer waits for the next run. `drainWebhookOutbox` in `src/lib/server/webhook-outbox.ts` | locally tested | not released |
| **Connection health in plain words (27 Dec 2026):** no server folders, settings or product names; each line says what the part does and what to do. The technical reason goes to the server log. `src/lib/server/connector-health.ts` | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| **Lead capture shows the whole address (27 Dec 2026)** of this workspace, ready to copy, instead of `YOUR_TENANT_ID` | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| **Form submissions: Processed and Needs review count all answers (27 Dec 2026)**, not only those on the page | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| **Dependent questions in forms, and pairs that don't fit refused from outside (25–26 Dec 2026):** see above. `scripts/field-rules-smoke.ts` (145 checks), `scripts/form-on-record-smoke.ts` (67) | deployed 27 Dec 2026 (`sha-9b80988`) | — |
| Lead+opportunity form creation and external push (LeadSquared) | deployed | Aug 2026 |
| Duplicate rules, lead/opportunity create APIs, idempotency | deployed | Sep 2026 |
| Marketplace framework (Module 16), signing rotation | deployed | Sep–Oct 2026 |
| Phase A A2 public forms (validation, spam, limits, dedupe, redirects 0153), webhook tokens, SSRF/DNS pinning | deployed | `c606f5e` |
| B11–B15 inbound HMAC, delegated API keys, SCIM mutations, key rotation and administration | deployed | `c606f5e` |
| Contact flags on import, lead API and website push (0203) | deployed | `sha-7eafaae` |
| External push URL sealing + masking; Integrations UI follow-up (webhook URLs wrap, labelled delete, Active/Paused badges, event names in words, health statuses) | deployed | `sha-1a09c6a` |
| **Integrations settings rebuilt (24 Dec 2026):** webhooks as a table with "Sample payloads" in a window; External push add and edit in a window; lead capture address and test console side by side; Marketplace app actions in a row menu, states in plain words | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |

## Pending

- **Lead sources:** try them with a real Meta app, a real Google form and each agency's system (needs the owner); a "Connect with Facebook" button later — [LEAD_SOURCES_PLAN](../LEAD_SOURCES_PLAN.md).
- **Marketplace connectors (round-2 wave 8; MH-3 phase C):** lead-source connectors first (Shiksha, CollegeDunia, CollegeDekho, Careers360, Meta and Google lead ads, LinkedIn, IndiaMART, JustDial, Sulekha, email-parser inbox; source/sub-source/publisher stamping; per-source health tile), then email/calendar/meetings, native telephony, chat and automation platforms (Zapier, Make, Pabbly, n8n public apps), accounting and e-sign, KYC/storage/data quality, conversions and audiences, SSO/BI/education systems/help desk. Needs developer apps per provider (Google Cloud, Microsoft Entra, Meta, LinkedIn, Slack, Zoom, Zoho, Intuit…) and test accounts (round-2 §9; setup guide §9.5).
- Connector framework (OAuth, registry, sync engine v2, per-install webhooks) — round-2 wave 5 phase 1 (planned).
- ~~BE-15 marketplace sync only looked at the 200 newest records (audit §4.1).~~ Built 25 Dec 2026 (deployed 27 Dec 2026, `sha-9b80988`; owner: "A"). A sync sends every record changed since the app last had everything, oldest first, 200 at a time, and stops at 1,000 per part of the CRM per run (never between records changed at the same moment); the next run, a minute later, carries on. `lastSyncedAt` now says how far the app has everything: a failed run leaves it where it was, waits a cadence and sends the same records again. A newly connected app starts from the moment it was connected. Older records go only through "Send everything" in the app's sync settings, which shows the count, asks to confirm and is written to the audit log (`SYNC_EVERYTHING`). `src/lib/server/marketplace-sync.ts`, `/api/marketplace/installs/[id]/sync-everything`, `scripts/app-sync-smoke.ts` (18 checks).
  - No migration: "more to send" is kept as the text `MORE_TO_SEND` beside an OK status, because the status column only allows OK and FAILED. Give it a status of its own when a migration is next made. `Lead` and `Opportunity` have no index on `updatedAt` (BE-20); fine at today's sizes.
  - Fixed with it: the sync read as nobody in particular, so an app was sent more than it could ask for through its own API calls. It now reads as the app does (`buildAppScopedActor`): only the parts of the CRM it was granted, only the records its install may see (all, a team's, one person's), and without the fields hidden from it. Previews and the "Send everything" count use the same reader. An app whose install has no read grant for leads or opportunities is no longer sent them by the sync.
- MH-20: Zapier, Pabbly and Make apps (audit §7.2; the reference itself is built, see Done). Email by API (`/api/v1/communications/messages`) can't be given to a key on the API keys screen, so it is left out of the reference.
- MH-6 form builder upgrade: file upload, OTP-verified phone, CAPTCHA, versioned consent notice (with phase B B4-4), catalogue-driven dependent pickers (phase C). ~~UTM/gclid/fbclid capture~~ (27 Dec 2026, see Done; the click id itself isn't kept, as the owner decided on 23 Dec 2026, so admissions can't be reported back to Google or Facebook).
- Form notification emails (hidden now) — later (phase A §7); re2 linear-time regex for patterns — phase C option.
- Form builder and marketplace app endpoints don't map the contact flags; API-keys page has no `contactFlags` switch (WP-3M).
- Security M5: public form submit `utm_*` cap (phase A NEEDS_CONTEXT; unverified).
- Old push-history rows hold raw URLs (owner's call on cleanup) (Piece 1).
- Form submission operations (review queue, approval before record creation, correction/resubmit) — LeadSquared checklist, not built; dynamic field components (lookup search, ~~dependent dropdowns~~ (26 Dec 2026, local), file upload, computed fields) (checklist "Forms and CRM Placement").
- MH-17 partner lead registration (G6) and partner performance (see [rewards.md](rewards.md)).
- Old checklist (verified 22 Dec 2026): Module 9 — 3 done (dedupe centre, backup runbook, tests), 11 partly done; Module 16 — event bus done, quotas/permission diff/uninstall scan left; MCP server (Module 22) not built — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- API keys act with tenant-wide scope: issue keys with the narrowest module permissions.
- External push and webhook URLs may carry secrets under parameter names not in `SENSITIVE_URL_PARAMS`.
- Fixed locally, 25 Dec 2026: "Webhook delivery failing", "App delivery failing" and the automation webhook notice come once a day per address, app or automation, not once per event. An app delivery left half sent by a worker that stopped is taken up again. A failed app sync tells once and the next one sends what it held; removed or switched-off apps don't take the place of others.

## Where the code is

`src/app/api/v1/`, `src/lib/server/{api-keys,api-key-*,scim*,webhook-outbox,webhook-samples,inbound-webhooks,form-fills,public-form-context,marketplace*,app-signing,create-records}.ts`, `src/lib/repositories/{forms,external-integrations,marketplace,api-keys}-postgres.ts`, `src/lib/url-masking.ts`, `src/app/dashboard/forms/`, `src/app/dashboard/settings/integrations/`, `src/app/f/`, `src/app/public-form/`. Migrations 0023, 0153, 0158, 0203.

## API quick reference (from the archived guide)

```bash
CRM_URL=https://api.unnatify.com
read -rsp 'API key ID.secret: ' CRM_API_TOKEN; printf '\n'
curl --fail-with-body -sS "$CRM_URL/api/v1/leads" -H "Authorization: Bearer $CRM_API_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: website-enquiry-1001' \
  --data '{"name":"Sample Applicant","email":"applicant@example.com","phone":"+91-9876543210","company":"Example Ltd","source":"Website","status":"NEW"}'
```

Required key permissions: leads POST `leads.create`; opportunities POST `opportunities.create`; leads-with-opportunity both; opportunity-types GET `opportunities.read` or `.create`. Full guide with opportunity and combined examples: `docs-archive/crm-repo/docs/CRM_CREATE_API.md`.

## Older sources

`CRM_CREATE_API.md`, `phase-a/a2-forms.md`, `communications-phase-0/B11`–`B15` contracts, `ui-work-2026-12-16/PIECE-1-EXTERNAL-PUSH-REPORT.md`, `UI_UX_ROUND_2_PLAN.md` §9, `SETUP_REQUIREMENTS_GUIDE.md` (connector set-up items), `LEADSQUARED_GAP_CHECKLIST.md`.
