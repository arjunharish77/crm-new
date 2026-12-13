# A4-5 / A4-6 report

Status: DONE (with one noted deviation, below)

## Files
A4-5
- migrations/0158_messaging_webhook_tokens.sql (new; applied locally)
- src/lib/server/communications.ts: redactProvider drops webhookToken; providerWebhookUrl/toAdminProvider; list/upsert return webhookUrl; SENT write-back (lease guard kept) stores "providerMessageId" = $4; sendMessage reads messageId/message_id/sid/messages[0].id; new exports normalizeWebhookEventType, ProviderWebhookResult, recordProviderWebhookForConfig, rotateCommunicationProviderWebhookTokenForTenant
- tests/communications-provider-webhook.test.ts (new, 9 tests, incl. an added one proving the outbox lookup is keyed by the connector's tenant)
- tests/communications-outbox-lease.test.ts (+1 test)
A4-6
- src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts (new)
- src/app/api/communications/providers/[id]/webhook-token/route.ts (new, requireTenantAdmin)
- src/app/api/communications/webhooks/[channel]/route.ts: now 410
- recordProviderWebhookEvent deleted
- src/app/dashboard/settings/integrations/integrations-shared.tsx (webhookUrl), section-messaging.tsx (URL row, Copy, New URL, sentence)
- scripts/api-regression-smoke.js (410 + unknown-connector 404 checks; valid-secret block removed)
- deploy/vps/.env.example and .env.example (COMMUNICATIONS_WEBHOOK_SECRET removed), docs/VPS_DEPLOYMENT.md
- tests/communications-provider-webhook-route.test.ts (new)
- Unplanned callers of the deleted export, migrated: tests/event-bus-domain-extension.test.ts (3 communication tests now go through recordProviderWebhookForConfig) and scripts/system-activity-smoke.ts (creates a connector, sets outbox providerMessageId, calls recordProviderWebhookForConfig)

## Migration
0158 applied via npm run db:migrate:local. Check: missing = 0 (no connectors locally, min null); CommunicationOutbox.providerMessageId text + partial index present.

## Tests and smokes
- Targeted: webhook, route, lease, event-bus: 29 pass; communications.test.ts also passed earlier (63 across 4 files).
- tsc --noEmit (incremental false) exit 0; eslint changed files exit 0; npm run lint:crm clean.
- Full vitest: 285 files / 3,548 tests, all pass (baseline 283 / 3,532).
- Smokes (one at a time, nothing in background): campaign-drafts 7, module-health 18, system-activity 27, unsubscribe 7, demo-seed 55, all passed.
- api-regression-smoke NOT run: it needs a running dev server. Its script was edited and passes node --check.

## Findings
1. Isolation: the connector row gives tenantId and channel; the outbox lookup is `where "tenantId" = <connector tenant> and "providerMessageId" = $2`, and the duplicate check is tenant-keyed too. Body tenantId/entityType/entityId are ignored. Tests: another workspace's message id (with body tenantId "tenant-2") produces a lookup with params ["tenant-1", id]; an unknown id inserts an event with null outbox/entity and fires no automations; a body naming victim entity is ignored.
2. Constant time: crypto.timingSafeEqual on equal-length buffers (length mismatch returns false early; length is not secret since all tokens are 64 hex). Tokens are two gen_random_uuid() values = 64 hex, about 244 random bits. Wrong/short tokens tested.
3. Retirement: immediate, per the brief (no grace period). Old route always answers 410 whatever secret/tenantId is sent.
4. Settings UI: the list endpoint and rotate endpoint are requireTenantAdmin, so only admins ever receive webhookUrl; webhookToken is stripped from redactProvider output and the audit log. UI (not viewed in a browser): inside each saved-connector card, below the existing row button, a bordered footer row reads "Delivery webhook", the URL in a truncated monospace code element (full URL in title tooltip), then "Copy" and "New URL" ghost buttons; wraps on narrow widths (flex-wrap, min-w-0, no horizontal overflow at 390px). New URL uses the app's shared useConfirm dialog (not window.confirm), then updates the row from the API response. Colours use muted-foreground/border tokens so light/dark follow the theme. Card description gained the one sentence about pasting the webhook.

## DEPLOY NOTE
Every workspace that put `/api/communications/webhooks/<channel>?tenantId=...&secret=...` (or the x-communications-webhook-secret header) in a provider dashboard must replace it with the connector's own URL from Settings > Integrations > Email, SMS & WhatsApp (shape: /api/communications/webhooks/provider/<connectorId>/<64 hex>). Until then delivery/read/reply events from that provider are not recorded (sending is unaffected). Events only link to a message if the provider's callback carries the same message id the provider returned when sending (messageId, message_id, sid, messages[0].id, or MessageSid). Messages sent before this deploy have no stored id, so their events are recorded unlinked. COMMUNICATIONS_WEBHOOK_SECRET can be removed from the VPS .env after deploy.

## Deviations
- Brief said to delete recordProviderWebhookEvent; two other callers existed (event-bus test, system-activity smoke) and were migrated as above.
- Brief's window.confirm replaced by the shared useConfirm dialog (the brief allowed this if present).
- Webhook token is stored in plain text, as the brief specifies (it must be re-displayable as a URL); no sealSecret.
- Removed COMMUNICATIONS_WEBHOOK_SECRET also from the root .env.example and its comment line.
- The SMTP path also stores nodemailer's message id as providerMessageId (it flows through the same write-back).

Commits created: none (owner commits at the end)
