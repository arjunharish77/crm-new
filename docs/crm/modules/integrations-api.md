# Integrations and API

Public API v1 and API keys, SCIM, webhooks (outbound subscriptions and inbound), lead capture forms (public and contextual), external push (e.g. LeadSquared), the marketplace/app framework, and the Unnati Vidya website → CRM lead push. Module keys DATA_PLATFORM, FORMS, MARKETPLACE.

## What it is

- **API v1** (`/api/v1/*`, API-key only): `POST /api/v1/leads`, `GET /api/v1/leads`, `POST /api/v1/opportunities`, `POST /api/v1/leads-with-opportunity`, `GET /api/v1/opportunity-types`, `POST /api/v1/communications/messages` (email send intent), `/api/v1/apps` (marketplace). Production base `https://api.unnatify.com` (also served on `app.unnatify.com`).
- **API keys** (Settings › Security › API keys; module "API Access" must be on): own module permissions, expiry, IP allowlist, per-minute limit; created by an active workspace admin (writes need that creator to stay active); secret shown once; rotation with previous/current overlap; approval-gated rotation completed by the requester (A04).
- **SCIM** Users/Groups for identity providers (B12/B13).
- **Webhooks:** outbound subscriptions (signed, outbox with retries and circuit-safe delivery, samples + curl, E.164 phone default for new subscriptions, secret sealed); inbound webhooks with exact HMAC credential and scope (B11).
- **Forms:** form builder (admins only), public forms at `/f/{slug}` (old `/public-form/{id}` redirects), contextual forms on records; server-side validation (required, conditional, Min/Max/Pattern with safe patterns), honeypot + configured spam check, rate limit 10/hour per IP and 2,000/hour per form, redirects to any `https://`, duplicates via workspace dedupe rules (Create always creates and marks duplicate; Skip skips lead changes but saves and links the submission and still creates the opportunity and task; timeline note for Skip and Update), `LEAD_CREATED` webhooks for form leads, branded with the tenant logo.
- **External push** (Settings › Integrations › External push, `ExternalIntegration`): push leads/opportunities to another CRM (LeadSquared); endpoint URL **sealed** at rest and masked everywhere (`src/lib/url-masking.ts`, `SENSITIVE_URL_PARAMS`), re-entry required to change; push opens the real URL server-side.
- **Marketplace** (`MarketplaceApp`, `TenantAppInstall`, `TenantAppSecret`): app credentials, signing secret rotation with a 24 h overlap, app actions in automations (act as the install owner, source APP), suspended workspaces refused.
- **Unnati Vidya website → CRM:** signed inbound webhook / API push of enquiries (website setting "Send leads to the CRM": Off / when saved / after email verified, default after email verified); accepts the four contact flags.

## How it works

- API key auth: `Authorization: Bearer <key-id>.<secret>` or signed headers `x-api-key-id`, `x-api-timestamp`, `x-api-signature` = hex HMAC-SHA256 of `<timestamp>.<METHOD>.<path>.<raw body>` (5-minute skew). `Idempotency-Key` (1–200 printable ASCII) on creates: same key + same body returns the stored 201; same key + different body 409; separate namespaces per operation. Errors 400/401/403/409 (`DUPLICATE_RULE_BLOCK`)/429 (`Retry-After`)/500; duplicate warnings returned as `duplicateWarnings` (rule ids/names only).
- Duplicate rules (Settings › Duplicate rules): block or warn; lead fields name, email, phone, company, source, status; opportunity fields title, leadId, opportunityTypeId, stageId, priority; trimmed, case-insensitive, phones normalised; ≤ 50 rules × 5 fields; enforced on inserts/updates from every writer; no custom fields/fuzzy matching in rules.
- API keys have tenant-wide record scope under their permissions; contact flags via `"contactFlags"` scope (`false` withholds) with `contactFlagResults` in responses; a send naming a record must go to that record's email.
- Phone in API responses: the stored value (E.164, `+919876543210`). The old API guide's note that migration 0148 returns `+countrycode-number` is stale (superseded by A9 phone v2, 0149).

## Owner decisions

- Phase A: **2** forms managed by admins only; **5** assignment rules apply to form leads; **9** public "update existing lead" changes safe fields only; **10** form redirects any `https://` now, own domains in phase C; **11** 10/hour per IP (configurable), 2,000/hour per form; **18** old global provider-webhook URL off immediately; **31** hide the form notification-emails field (U07); **32** duplicate modes as above (U05); **33** enforce Min/Max/Pattern; **34** form duplicate matching uses the workspace's dedupe rules (none → email then phone); **35** timeline note for both Skip and Update.
- A04 (12 Dec 2026): approved API-key rotation is completed by the original requester, who receives the secret once.
- Round-1 (3 Oct 2026): stop returning the app signing secret; rotate-signing-secret with a 24 h overlap; remove 3 direct-export routes.
- Round-2 (4 Oct 2026) Q15–Q16: all connector categories in scope, **lead sources first** (Meta, Google and LinkedIn lead forms; IndiaMART, JustDial, Sulekha; education portals; form tools); Q12 G7 API reference page in scope; Q7 S1 shared webhook secret off now.
- 16 Dec 2026 (Piece 1): mask sensitive URL query values everywhere, store the endpoint URL sealed and require re-entry, wrap long URLs, replace the stale "stored in plaintext" banner.

## Done

| Item | Status | Release |
|---|---|---|
| Lead+opportunity form creation and external push (LeadSquared) | deployed | Aug 2026 |
| Duplicate rules, lead/opportunity create APIs, idempotency | deployed | Sep 2026 |
| Marketplace framework (Module 16), signing rotation | deployed | Sep–Oct 2026 |
| Phase A A2 public forms (validation, spam, limits, dedupe, redirects 0153), webhook tokens, SSRF/DNS pinning | deployed | `c606f5e` |
| B11–B15 inbound HMAC, delegated API keys, SCIM mutations, key rotation and administration | deployed | `c606f5e` |
| Contact flags on import, lead API and website push (0203) | deployed | `sha-7eafaae` |
| External push URL sealing + masking; Integrations UI follow-up (webhook URLs wrap, labelled delete, Active/Paused badges, event names in words, health statuses) | deployed | `sha-1a09c6a` |
| **Integrations settings rebuilt (24 Dec 2026):** webhooks as a table with "Sample payloads" in a window; External push add and edit in a window; lead capture address and test console side by side; Marketplace app actions in a row menu, states in plain words | locally tested | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |

## Pending

- **Marketplace connectors (round-2 wave 8; MH-3 phase C):** lead-source connectors first (Shiksha, CollegeDunia, CollegeDekho, Careers360, Meta and Google lead ads, LinkedIn, IndiaMART, JustDial, Sulekha, email-parser inbox; source/sub-source/publisher stamping; per-source health tile), then email/calendar/meetings, native telephony, chat and automation platforms (Zapier, Make, Pabbly, n8n public apps), accounting and e-sign, KYC/storage/data quality, conversions and audiences, SSO/BI/education systems/help desk. Needs developer apps per provider (Google Cloud, Microsoft Entra, Meta, LinkedIn, Slack, Zoom, Zoho, Intuit…) and test accounts (round-2 §9; setup guide §9.5).
- Connector framework (OAuth, registry, sync engine v2, per-install webhooks) — round-2 wave 5 phase 1 (planned).
- BE-15 marketplace sync only looks at the 200 newest records (audit §4.1).
- G7 / MH-20 OpenAPI reference page; Zapier, Pabbly and Make apps (audit §7.2).
- MH-6 form builder upgrade: file upload, OTP-verified phone, CAPTCHA, versioned consent notice (with phase B B4-4), catalogue-driven dependent pickers, UTM/gclid/fbclid capture (phase C).
- Form notification emails (hidden now) — later (phase A §7); re2 linear-time regex for patterns — phase C option.
- Form builder and marketplace app endpoints don't map the contact flags; API-keys page has no `contactFlags` switch (WP-3M).
- Security M5: public form submit `utm_*` cap (phase A NEEDS_CONTEXT; unverified).
- Old push-history rows hold raw URLs (owner's call on cleanup) (Piece 1).
- Form submission operations (review queue, approval before record creation, correction/resubmit) — LeadSquared checklist, not built; dynamic field components (lookup search, dependent dropdowns, file upload, computed fields) (checklist "Forms and CRM Placement").
- MH-17 partner lead registration (G6) and partner performance (see [rewards.md](rewards.md)).
- Old checklist (verified 22 Dec 2026): Module 9 — 3 done (dedupe centre, backup runbook, tests), 11 partly done; Module 16 — event bus done, quotas/permission diff/uninstall scan left; MCP server (Module 22) not built — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- API keys act with tenant-wide scope: issue keys with the narrowest module permissions.
- External push and webhook URLs may carry secrets under parameter names not in `SENSITIVE_URL_PARAMS`.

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
