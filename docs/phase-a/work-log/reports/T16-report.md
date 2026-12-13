# T16 report: sample payloads for webhook subscriptions and the automation webhook step; E164 default

Status: DONE_WITH_CONCERNS (concerns: SamplePayload did not exist; two small extras, see Deviations)

## Files changed
Created:
- src/lib/server/webhook-samples.ts (WEBHOOK_SAMPLE_RECORDS, subscriptionWebhookSamples, buildSampleCurl)
- src/app/api/integrations/webhooks/samples/route.ts (GET ?phoneFormat=, integrations admins, DATA_PLATFORM)
- src/app/api/automations/webhook-sample/route.ts (POST {url, method, phoneFormat, entityType} -> {method, url, headers, body, curl})
- src/components/common/sample-payload.tsx (SamplePayload: headers, body, curl, each with a copy button)
- tests/webhook-samples.test.ts
Modified:
- src/lib/server/webhook-outbox.ts (buildSubscriptionWebhookBody and subscriptionWebhookHeaders extracted; deliverOne and sendTestWebhookDelivery use them)
- src/lib/server/automation-webhook.ts (automationWebhookHeaders extracted; callAutomationWebhook uses it)
- src/lib/repositories/automations-postgres.ts (automationWebhookPayload exported as buildAutomationWebhookPayload, same body)
- src/lib/repositories/{leads,opportunities,tasks,cases}-postgres.ts (only `export` added to LEAD_/OPPORTUNITY_/TASK_/CASE_COLUMNS)
- src/lib/server/crm.ts (createWebhookForTenant default E164; the update fallback too)
- src/lib/module-access.ts (/api/automations added to the automations module prefixes, so the sample route needs Automations write)
- src/app/dashboard/settings/integrations/section-webhooks.tsx (Sample payloads disclosure; wh.phoneFormat ?? "E164")
- src/app/dashboard/automations-v2/[id]/step-settings-dialog.tsx (WebhookStepSample under the webhook fields)
- tests/webhook-subscription-crud.test.ts (E164 default test; update fallback expectation)

## UI description (no browser)
- Webhooks settings: a native details disclosure above the list, "Sample payloads — what each event sends", 44px-high summary. Inside: event SelectField and PhoneFormatSelect (default E164) in two columns from sm, stacked at 390px. Then a note on replacing YOUR_WEBHOOK_SECRET, and the SamplePayload blocks (Headers, Body, curl; each with an outline Copy button that flips to "Copied"). Pre blocks wrap and scroll (max-h-72), muted background, so no horizontal page scroll. Uses semantic tokens only, so light and dark follow the theme.
- Step dialog: a bordered "What is sent" block under "When it runs", note "Values come from an example lead", refreshed (300 ms debounce) when URL, method or format change. GET shows "A GET request has no body."
- The add-webhook dialog never sent phoneFormat, so the server default now gives E164 (no dialog change needed).

## Tests and smokes
- Brief verify set: 6 files, 64 tests passed.
- tsc clean. eslint clean on changed files. npm run lint:crm clean.
- Full npx vitest run: 4128/4128 passed (a first run showed 7 failures in tests/telephony-webhook, click-to-call and plivo-connector, plus a voice-bot-calls tsc error. All were from the parallel telephony task and were gone on re-run).
- Smokes passed: automation-engine (28), automation-step-handlers (29), module-switches (24), system-activity (27).

## Deviations
- SamplePayload (T13) is not on disk, so I created a minimal src/components/common/sample-payload.tsx. T13 may replace or extend it.
- Added the /api/automations prefix to src/lib/module-access.ts so "users who can edit automations" is enforced by the existing path rules.
- The update path's `?? "DASHED"` fallback also became E164 (avoids drift).
- The automation sample has no signature headers because the step does not sign; its curl is unsigned.
- Sample headers are signed with the placeholder secret; the curl computes a live timestamp and signature with openssl.

Commits created: none (owner commits at the end)
