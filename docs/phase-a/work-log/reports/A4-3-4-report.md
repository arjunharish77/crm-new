# A4-3 + A4-4 report

Status: DONE_WITH_CONCERNS (concerns: see Findings and Deviations)

## Files
A4-3
- NEW src/lib/server/smtp-sender.ts (nodemailer pooled transport, strict recipient check, error mapping)
- src/lib/server/communications.ts: removed net/tls and the raw-socket sendSmtpEmail; imports smtp-sender; "updatedAt" added to both getProviderForMessage selects (withOpenProviderSecrets wrapper kept); sendMessage rewritten; failure branch uses isPermanentSendError(error) || attempts >= 5. The save-time guard call in upsertCommunicationProviderForTenant is unchanged.
- NEW tests/smtp-sender.test.ts; tests/communications-outbox-lease.test.ts (+permanent-error test); tests/communications.test.ts (guard mock now has assertSafeSmtpDestination)
- tests/communications-smtp-guard.test.ts (A4-2 test) rewritten for nodemailer: it now mocks nodemailer instead of net.connect, and a disallowed destination ends FAILED at once (was QUEUED/retry).
A4-4
- src/lib/server/communications.ts: marketingUnsubscribe, sendMessage footer/headers, {{unsubscribeUrl}} token in replacePayloadTokens, import of appBaseUrlString
- NEW tests/communications-unsubscribe.test.ts, tests/unsubscribe-one-click.test.ts (one-line type fix: executeMock takes ...args)

## Dependency change
package.json: nodemailer ^10.0.13 -> ^10.6.3. Ran `npm run lockfile:update`.
Lockfile diff: 2 hunks only. The root dependency range, and the nodemailer entry 10.2.1 -> 10.6.4 (resolved URL + integrity). Nothing else changed.
Installed version: node_modules/nodemailer was still 10.2.1, so I unpacked the 10.6.4 tarball (npm pack) into node_modules/nodemailer by hand (no npm install/ci). `require('nodemailer/package.json').version` -> 10.6.4. Run `npm ci` (after moving the outer workspace aside) to make node_modules match the lockfile cleanly.

## Tests / build / smokes
- Task gates: tsc clean, eslint clean on changed files, task tests pass (65 across the 5 touched files).
- Full `npx vitest run`: 283 files / 3,532 tests, all pass (baseline 280 / 3,513).
- `npm run lint:crm`: clean. `npm run build`: exit 0 (nodemailer bundles server-side).
- Smokes, run one at a time, nothing left running: campaign-drafts 7 checks, module-health 18, system-activity 27, demo-seed 55, unsubscribe-smoke 7. All passed. No suppression smoke exists.
- grep of communications.ts for net.connect / tls.connect / AUTH PLAIN: none.

## Findings
1. Transport: createTransport gets host = the checked IP, top-level `servername` = original host (nodemailer reads options.servername; types accept it; it feeds SNI/cert verification for both implicit TLS and STARTTLS), port 25/465/587/2525 only (guard), requireTLS when not implicit TLS, tls.minVersion TLSv1.2. The guard runs inside getTransport right before the transport is created; the save-time guard is kept. The pool is keyed by provider id + updatedAt and rebuilt after 10 min (DNS is re-checked then), closed on connection/TLS/auth errors. Timeouts: connection 10s, greeting 10s, socket 30s, DNS 5s. Limits: 2 connections, 100 messages each. File/URL access disabled. Note: inside the 10-minute window pooled reconnects go to the same checked IP, so there is no rebinding gap.
2. Unsubscribe: headers List-Unsubscribe and List-Unsubscribe-Post are added only when sourceType is MARKETING_CAMPAIGN or AUTOMATION, channel EMAIL, and the message is linked to a LEAD/OPPORTUNITY; transactional mail is verified untouched (test). The footer is added at send time only, never stored. Link security: the link carries the outbox row id (crypto randomUUID, unguessable capability) - there is no HMAC. That is the existing design of the unsubscribe API (stated in the route and brief). Clicking records OPTED_OUT consent + history for that record (entityType/entityId) and the channel (or all channels for scope ALL) under the outbox row's own tenantId only, so it cannot affect another workspace. It is keyed to the CRM record, not to the raw address (a different record with the same email is not suppressed). A form-encoded one-click POST falls back to CHANNEL scope (tested).

## Deviations / concerns
- Implemented A4-3 and A4-4 in one pass on sendMessage; gates were run for both together, then in full.
- The A4-2 test tests/communications-smtp-guard.test.ts had to change (it spied on net.connect). Behaviour change by design: an internal address or wrong port now fails the message permanently instead of retrying. A host that cannot be resolved still retries.
- The unsubscribe link uses a bare outbox UUID, not a signed token; if the owner wants HMAC, that is a separate change.
- Production needs APP_URL as public https for Gmail to honour the header.

Commits created: none (owner commits at the end)
