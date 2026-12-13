# T13 + T15 server report: telephony samples and Test-tab routes

Status: DONE (see "Gate" for the final numbers)

## Files (all under /Users/arjunh/Documents/crm/crm)
Created:
- src/lib/server/telephony-samples.ts
- src/lib/server/telephony-setting-errors.ts (error code -> plain message; same text the Save route shows)
- src/app/api/integrations/telephony/samples/route.ts
- src/app/api/integrations/telephony/test/preview/route.ts
- src/app/api/integrations/telephony/test/call/route.ts
- src/app/api/integrations/telephony/test/simulate-update/route.ts
- tests/telephony-samples.test.ts (6 tests), tests/telephony-test-tools.test.ts (20 tests)
Modified:
- src/lib/server/telephony-click-to-call.ts: shared private `prepareCall` (same query order as before); `buildClickToCallPayloadForTenant(user, input, options?: { test?: boolean })` (test adds `metadata.test: true` to the log row); new export `previewClickToCallRequest`.
- src/lib/server/telephony-settings.ts: the validation/normalisation body of save is now an exported `prepareTelephonySettings(user, config, existing)` that returns the merged config; `saveTelephonySettingsForTenant` calls it, so the preview validates exactly as Save does. Behaviour of save unchanged.
- src/lib/server/telephony-call-updates.ts: matching extracted to exported `findCallRowForUpdate` (same three queries, same order; `ingestCallUpdate` uses it); new read-only `simulateCallUpdate`.
Not changed: sample-payload.tsx, src/app/api/integrations/telephony/route.ts (its error map is duplicated in telephony-setting-errors.ts rather than editing a shared route).

## Exported names
- telephony-samples.ts: `TelephonySample`, `SAMPLE_CALL_UPDATE`, `callUpdateSamples({ callUpdateUrl, signedUrl, fieldMap, tenantId })`.
- telephony-click-to-call.ts: `previewClickToCallRequest(user, draftConfig, { phoneNumber, leadId?, opportunityId? })`.
- telephony-settings.ts: `prepareTelephonySettings`.
- telephony-call-updates.ts: `findCallRowForUpdate`, `simulateCallUpdate`, `CallUpdateSimulation`.
- telephony-setting-errors.ts: `telephonySettingErrorMessage(error)`.

## Routes (all need a signed-in admin: `hasIntegrationsAccess` = tenant admin, platform admin, or Integrations = full; others get 403; TELEPHONY module required; responses `Cache-Control: no-store`)

### GET /api/integrations/telephony/samples
Response `{ samples: TelephonySample[] }`, TelephonySample = `{ id: "secret-json"|"secret-form"|"secret-get"|"signed-json"; title; method: "GET"|"POST"; contentType: string|null; body: string|null; url; curl }`.
- Built from the SAVED field map with one fixed fake call (SAMPLE_CALL_UPDATE).
- Secret-URL samples appear only when the saved provider is custom and a token exists; otherwise only `signed-json`.
- Form and GET samples are left out when any mapped field name is dotted (a dotted name means "inside JSON"); the JSON sample nests it.
- signed-json `url` is `<app base>/api/integrations/telephony/webhook`; its curl computes the signature from `$WEBHOOK_SECRET`.

### POST /api/integrations/telephony/test/preview
Request `{ config: object (the unsaved settings), phoneNumber: string, leadId?: string, opportunityId?: string }`.
Response `{ request: { url, method, headers, body, unresolved[] } | null, plivo: { from, agent, customer } | null, outcomePush: <same request shape> | null, warnings: string[] }`.
- Draft merged over saved in memory. A blank API key or blank header value keeps the saved one.
- Validated by `prepareTelephonySettings` (the Save code); the first problem comes back as a warning (same text as Save) and the request is still built from the draft. Unresolved merge fields are warnings too.
- API key is masked in URL/headers/body; EVERY configured header's value is replaced by "••••••" (names stay). Outcome push (when enabled with a URL) is built by the real disposition builder in dry-run mode, headers hidden. For Plivo, `request` is null and `plivo` says who would be dialled.
- Never calls the transport, never logs. 400 for no config / no phone / unreadable phone.

### POST /api/integrations/telephony/test/call
Request `{ phoneNumber: string, leadId?: string, confirm: true }`. `confirm` must be the boolean `true`, otherwise 400 "Confirm the test call: this really dials the number."
Response: the admin click-to-call result (`provider, clickToCallUrl, executed, success, blocked, blockReason, providerResponse, callLogId, request, payload`), with the request masked.
- Uses the SAVED settings; runs the normal compliance gate (do-not-call, opt-out, quiet hours) and the real click-to-call path through the transport (safeOutboundFetch in production). A blocked number returns `blocked: true` and `blockReason` (SUPPRESSED / OPTED_OUT / QUIET_HOURS), nothing is dialled.
- The call log row carries `metadata.test: true`.
- Rate limit 5 per minute per user (429).
- Audited in every case (dialled, blocked, failed): action CREATE, entity TELEPHONY_TEST_CALL, id = call log id, diff has only the last 4 digits (`toEnding`), leadId and outcome.

### POST /api/integrations/telephony/test/simulate-update
Request `{ payload: string | object, contentType: "json" | "form" | "query" (or a MIME type), config?: { callUpdateFieldMap?, callStatusMappings?, userAgentMappings? } }`. For "query" the payload is a query string (a leading "?" or full URL is fine). The draft maps override the saved ones; missing ones use the saved ones. Payload cap 64 KB.
Response `{ normalized: NormalizedCallUpdate, unmappedStatus: string | null, wouldMatch: { matchedBy: "crm-call-id"|"provider-call-id"|"provider-and-call-id"|"new", callLogId: string|null, currentStatus: string|null }, resultingStatus: string, direction, leadId, agentUserId }`.
- Runs the real `parseCallUpdateRequest` and `normalizeCallUpdate`, then only READS (`findCallRowForUpdate`, agent mapping, lead-by-phone). It never calls `recordTelephonyCallEvent`, so no call log, activity, automation or notification.
- DEVIATION from the plan: there is no `apply` option and no `result`. The task said the simulator must write nothing, so the "also record this" checkbox has no server side. 400 when the payload is empty, too large or unreadable.

## Tests
- tests/telephony-samples.test.ts: samples use the workspace's field names and parse back (JSON, form, GET) to the same call through the real parse/normalise; dotted names nest; curl contents; signed curl computes the signature; no URL leaves only signed-json; shell quoting.
- tests/telephony-test-tools.test.ts: preview uses the draft not saved settings and never sends/logs/executes; saved vs typed API key masked; header values never appear; validation problems become warnings; unresolved merge fields; Plivo shape; outcome push masked; preview route 403/400/200; test call refuses without `confirm: true`, admin-only, places the call, `metadata.test`, compliance called, audited; blocked call (quiet hours) not dialled and audited; rate limit; a normal rep call has no test marker; simulator maps with the draft maps; unmapped status; PROOF of no writes (recordTelephonyCallEvent, execute, transport and audit not called, and every SQL statement run is a select, across JSON, form and query payloads); simulator 400s and admin-only; samples route admin-only, Plivo workspace gets only the signed sample.

## Gate
See the bottom of this file for the final results.

## Sample vs docs/TELEPHONY_CUSTOM_CONNECTOR.md section 6 (doc not edited)
- Numbers: generated samples use from 9876543210, to 8045000000, duration 95, ANSWER, started 2026-12-08 14:05:00, ended 14:06:35, call id MC-1001; the doc has to 9123456780, duration 45, started 14:30:00, ended 14:30:45.
- Generated JSON/form/GET samples use the workspace's own field names (the doc uses the default names and tells readers to substitute). The doc's form sample sends only 4 fields and its GET sample uses `direction=in`; the generated form and GET samples carry all 11 fields with direction `outbound`.
- Doc curls use `-H 'Content-Type: application/json'`; generated ones the same, plus every curl is multi-line with `\`. Form curl: both use `--data-urlencode` per field.
- Signed JSON: doc section 5 example uses `provider:"mcube"`, `toNumber`, `status:"completed"`, `duration:45`, `+91` E.164 numbers, `SECRET=...`, and `openssl dgst -sha256 -hmac "$SECRET"` without `-hex`, header names `X-Webhook-*`. The generated one sends `{tenantId, callId, direction:"INBOUND", fromNumber:"9876543210", status:"ANSWER", duration:95}`, reads the secret from `$WEBHOOK_SECRET`, adds `-hex`, and uses lower-case header names. All accepted by the real endpoint. (`ANSWER` goes through the status mapping to completed.)
- The doc says the samples "will show" in the Call updates tab; the doc also says the 200 answer of the secret URL is `{"ok":true,"callLogId":...}` which matches the real route.
- Dotted field names: the doc allows them for JSON; the generator omits the form and GET samples then (flat sends can't be read back through a dotted path). Worth one line in the doc.

## Notes for the UI tasks
- Preview/Test call/Simulate all expect the body field names above. The simulator takes `contentType` "json" | "form" | "query".
- "Add a mapping for <WORD>": use `unmappedStatus` from the simulate response.
- `outcomePush` (not in the original interface) is the second preview block.
- A test call result shows the link via `callLogId`.

Commits created: none (owner commits at the end)

## Gate results
- tsc: clean. eslint on changed files: clean. `npm run lint:crm`: clean.
- Full `npx vitest run`: first run had 8 files failing with a vitest worker-start timeout (machine load, parallel agents); the next run was 352 of 353 files, 4228 of 4229 tests passing, with one failure in tests/export-formats.test.ts (XLSX round trip), a file I did not touch, which passes alone (10/10). From a parallel task or load flakiness.
- Smokes (one at a time): plivo 17, call-queue-access 12, contextual-prefill 13, all pass.
