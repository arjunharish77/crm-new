# FIX-B report

Status: DONE_WITH_CONCERNS. Two sub-items (security M5; the marketing-campaign and automation halves of messaging I-1) are in files owned by parallel agents and were not touched (NEEDS_CONTEXT, details below).

All paths are under /Users/arjunh/Documents/crm/crm.

## Findings fixed

### Security I1 - partner roles with Admin=Full
- Fix: every direct `modules.admin === "full"` check replaced by `isTenantAdminPermissions`; the two SQL lookups use `TENANT_ADMIN_ROLE_SQL`. The role save refuses a partner role with Admin & Settings other than none (400, "A partner role cannot have Admin & Settings access...") via `assertPartnerRoleNotAdmin` in admin.ts; both role routes map `PARTNER_ROLE_CANNOT_BE_ADMIN` to 400.
- Files: src/app/api/disposition-groups/{route,reorder/route,[groupId]/route,[groupId]/outcomes/route,[groupId]/outcomes/reorder/route}.ts, src/app/api/disposition-outcomes/[id]/route.ts, src/lib/server/{call-recordings,call-center,call-scripts,agent-availability,call-campaigns,call-queues,crm(normalizeDashboardPersona),voice-providers,voice-bot-calls,admin}.ts, src/lib/application-access.ts, src/app/api/roles/route.ts, src/app/api/roles/[id]/route.ts.
- Tests: tests/partner-admin-checks.test.ts (source scan: no `admin === "full"` outside tenant-admin.ts; SQL lookups use TENANT_ADMIN_ROLE_SQL), tests/partner-role-admin-save.test.ts.

### Security I2 - marketplace apps of a suspended workspace
- Fix: tenant status joined into the TenantAppSecret lookup; after the secret matches, non-ACTIVE throws `WORKSPACE_SUSPENDED`, mapped to 403 in http.ts.
- Files: src/lib/server/marketplace-inbound.ts, src/lib/server/http.ts.
- Tests: tests/marketplace-suspended-workspace.test.ts (new); `tenantStatus: "ACTIVE"` added to the secret-row mocks in tests/marketplace-inbound.test.ts and tests/marketplace-module-gate.test.ts.

### Security M9 - sealSecret
- Fix: a value counts as already sealed only if it decrypts with the current key; otherwise it is encrypted.
- File: src/lib/server/secret-encryption.ts. Test: tests/secret-at-rest-helpers.test.ts.

### Security M6 - provider webhook route
- Fix: rate limit per connector (600/min, key `provider-webhook:<configId>`, 429), declared content-length check, and a streamed read that stops at 64 KB (413).
- File: src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts. Tests: tests/communications-provider-webhook-route.test.ts (3 new).

### Sealed secrets
- WebhookSubscription.secret: sealed on create and on a changed secret (an unchanged one is left as stored); signing (delivery and test delivery) uses `readStoredSecret`. Files: src/lib/server/crm.ts (secret lines only), src/lib/server/webhook-outbox.ts. Tests: tests/webhook-subscription-crud.test.ts, tests/webhook-outbox.test.ts.
- CommunicationProviderConfig.webhookToken: the route already looked up by connector id from the URL. A new connector is inserted with a sealed random 64-hex token (so the DB plain default is not used), rotation writes a sealed token, the webhook URL uses the opened token, and the compare opens the stored token and keeps the constant-time compare. URL format is unchanged. Legacy plaintext rows still read (readStoredSecret falls back). File: src/lib/server/communications.ts. Tests: tests/communications-provider-webhook.test.ts (3 new).
- Backfill: `providerWebhookTokens` and `webhookSubscriptions` counts added to src/lib/server/secret-backfill.ts; scripts/secrets-at-rest-smoke.ts extended (dry run counts, sealed read-back, no re-encrypt). No migration.

### Messaging I-1 - merged values in email bodies (PARTIAL)
- Done: template bodies in queueCommunicationForTenant (src/lib/server/communications.ts) now render with "none"; subject keeps "header". tests/communications.test.ts updated.
- NOT done (files owned by parallel agents): src/lib/server/marketing-communications.ts:576 (campaign step body still `stepChannel === "EMAIL" ? "html" : "none"` - change to "none") and src/lib/repositories/automations-postgres.ts:929 and :947 (`merge`/`mergeFallback` use "html" for EMAIL - change to "none"; update the comment at :896 and tests/automation-phone-tokens.test.ts:83). The campaign test send already renders with "none", so it matches once the real send is fixed.

### Messaging I-2 - quiet hours
- Fix: the claim query returns the previous status, assignee, last-attempt and next-eligible values. On QUIET_HOURS the claim is restored (status back, attempts - 1, previous values) and the function returns null ("nothing to call now") without trying more members. SUPPRESSED/OPTED_OUT still go to DO_NOT_CALL.
- File: src/lib/server/call-campaigns.ts. Test: tests/call-campaigns.test.ts ("quiet hours").
- Note: it returns null; no "calling resumes at" message was added.

### Messaging I-3 - provider suppression events
- Fix: in recordProviderWebhookForConfig, STOP/STOPPED, UNSUBSCRIBE(D), OPTED_OUT/OPT_OUT, COMPLAINED/COMPLAINT/SPAM_COMPLAINT/SPAM_REPORT, HARD_BOUNCE(D) add a CommunicationSuppression (on conflict do nothing, reason `PROVIDER_<EVENT>`) for the connector's channel in that workspace. BOUNCED/BOUNCE count only if the payload bounceType/bounce_type/type is hard or permanent; soft bounces and plain delivery events do nothing. Inbound reply events (and PROVIDER_EVENT) with a body of STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT also suppress. The address is the outbox row's recipient when matched, else the payload's from (stop) or recipient/email/to (bounce, complaint); email lowercased, phones to E.164.
- File: src/lib/server/communications.ts. Tests: tests/communications-provider-webhook.test.ts ("provider events that must stop future sends").
- Not done: an OPTED_OUT consent row for the linked record (the brief asked for suppression only).

### Messaging I-4 - unsubscribe
- Fix: the unsubscribe POST also inserts a CommunicationSuppression (reason UNSUBSCRIBE_LINK) for the outbox recipient on the outbox channel. For scope ALL only that known address is suppressed.
- File: src/app/api/public/unsubscribe/[outboxId]/route.ts. Tests: tests/unsubscribe-one-click.test.ts; scripts/unsubscribe-smoke.ts extended.

### Messaging I-5 - partner cycle finance export
- Fix: partners are refused (EXPORT_NOT_ALLOWED) for PAYOUTS with exportScope CYCLE_FINANCE at request time, at worker re-check and in fetchExportContent; generateCycleFinanceCsv also refuses partners (FORBIDDEN). Admins unchanged.
- Files: src/lib/server/exports.ts, src/lib/server/partner-invoices.ts. Tests: tests/export-access.test.ts (2 new), tests/partner-invoices.test.ts (1 new).

### Messaging I-6 - export CSV headers
- Fix: toCsv headers go through the same `csvValue` quoting and formula neutralising as cells. File: src/lib/server/exports.ts. Test: tests/export-formats.test.ts.

## NEEDS_CONTEXT
- Security M5 (public form submit utm_* cap): the code is in src/lib/repositories/forms-postgres.ts:694 (also :921), which a parallel agent is editing. Suggested change: keep only the five standard keys (utm_source, utm_medium, utm_campaign, utm_term, utm_content) or at most 10 `utm_*` keys, each value `.slice(0, 200)`.
- Messaging I-1: the two files listed above.

## Gate
- `npx tsc --noEmit -p . --incremental false`: clean.
- eslint on changed files and `npm run lint:crm`: clean.
- Full `npx vitest run`: 322 files / 3830 tests passed.
- Smokes (each run alone, all pass): secrets-at-rest (20 checks), unsubscribe (8), call-queue-access (12), my-call-campaigns (7), payout-queues (11), phone-standardization (49), custom-fields (26), tenant-admin-roles (9), app-signing-rotation (7), system-activity (27), campaign-drafts (7). demo-seed-smoke was not run.

## What's left
- The NEEDS_CONTEXT items above. Not done by design: messaging I-7 and I-8, and the UI review.

Commits created: none (owner commits at the end)
