# T10 report

Status: DONE

## Files changed (under /Users/arjunh/Documents/crm/crm)
Created:
- migrations/0168_telephony_disposition_push.sql
- src/lib/server/telephony-disposition-push.ts (TELEPHONY_DISPOSITION_EVENT, enqueueDispositionPush, deliverDispositionPush, buildDispositionRequest)
- tests/telephony-disposition-push.test.ts (12 tests)
- docs/phase-a/work-log/reports/T10-report.md
Modified:
- src/lib/server/dispositions.ts (logCallDispositionForTenant enqueues the push after the audit log; P11 call-records logic untouched)
- src/lib/server/webhook-outbox.ts (processWebhookOutboxRow dispatches TELEPHONY_DISPOSITION rows; A3-10b, A4-13, FixB, T16 code untouched)
- tests/webhook-outbox.test.ts (dispatch test + mock of the push module)
telephony-secrets.ts: not changed (callDispositionHeaders already covered).

## Migration
0168 was free; applied locally with npm run db:migrate:local (file name matches the plan, no doc rename needed). Checked against the real DB: the widened check accepts an id-bearing TELEPHONY_DISPOSITION row with no subscription, rejects one without dispositionId; the delivery UPDATE statement ran as expected.

## Behaviour
- Pushes when provider kind is custom, settings active, callDispositionEnabled, URL set, the disposition has a callLogId and the call's provider is not plivo (checked at enqueue and again at send; otherwise nothing queued / row CANCELLED).
- Outbox row stores only {dispositionId, callLogId}; URL, headers (opened at send), body rebuilt from current settings. Sent via sendTelephonyRequest (safeOutboundFetch in production: pinned DNS, no redirects), 15 s timeout, 2048-byte cap.
- 2xx = delivered; other statuses (including 3xx) and network errors retry at 1, 5, 30, 120 minutes, 5 attempts max; UnsafeDestinationError (and a missing disposition) fails at once. Each try appended to attemptLog {at, status, code, durationMs}; responseBody capped at 500.
- Call log metadata.dispositionPush = {status QUEUED|SENT|FAILED, attempts, httpStatus, at}.
- Tokens: disposition.name/notes/nextAction/callbackAt(ISO)/interestLevel/reasonLost/id, call.providerId/status/direction/duration, plus the T4 set (agent = user who logged it; caller ID = the call's CRM-side number, else team-aware default). Empty template falls back to a default JSON body. Dry run (options.dryRun) uses sample values, reads nothing, masks the API key.

## Tests and smokes
- vitest: telephony-disposition-push, webhook-outbox, call-center: 49 pass. Full run: 348 files / 4169 tests pass.
- tsc clean (one transient .next/types error from a parallel process, gone on re-run). eslint on changed files clean; npm run lint:crm clean.
- Smokes pass: automation-step-handlers (29), tenant-suspend-audit (26), plivo (17), call-queue-access (12), contextual-prefill (13), automation-engine (28) and secrets-at-rest (20).

## Deviations
- Enqueue and delivery read settings/call with the plain/system query helpers as the brief says; the failed-delivery admin notification used by subscriptions was not added (not in the brief).
- Manual request-bin check not run.

Commits created: none (owner commits at the end)
