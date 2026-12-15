# WP-8 report: SQS event intake and SES event normalization (P1-3.3, P1-3.4, database-free part)

**Date:** 13 December 2026. **State:** implemented locally and tested locally. Not reviewed, committed, wired, deployed or integration-tested. No AWS call, no network call, no npm install, no git write, nothing on the VPS. Nothing calls this code yet: `service.ts` is not wired (coordinator, see §7). The real `InboxWriter` against `comm.provider_event_inbox` is not built (coordinator, after WP-2).

## 1. Files (all new)

`apps/communications/src/events/`:
- `sns-envelope.ts`: parses and authenticates the SNS envelope. Checks the structure per `Type`, that `TopicArn` equals the configured topic, the certificate URL pin, and the signature. It also builds the canonical string.
- `signing-certificate.ts`: certificate URL check, `CertificateFetcher` type, certificate cache, production HTTPS fetcher, PEM and validity checks.
- `classify.ts`: sorts each message into `ack_infrastructure`, `ack_subscription`, `ses_event` or `reject_retry`.
- `normalize.ts`: turns each SES event into one row per recipient. It also holds the transport key, the event fingerprint, address normalization and hashing, and diagnostic sanitising.
- `inbox-writer.ts`: the `InboxWriter` interface, the `InboxRow` type (one field per column of migration 0172) and `newInboxRowId()`.
- `sqs-intake.ts`: the long-poll loop, the `SqsPort` interface, visibility extension, delete-after-insert, diagnostics, heartbeat callback and stop.
- `sqs-client.ts`: the real `SQSClient`, built with `createAwsCredentials("events")`, plus `createSqsPort` (Receive, Delete and ChangeMessageVisibility only).
- `settings.ts`: `parseEventIntakeSettings`. It takes typed input and never reads the environment.

`tests/communications-service/events/` (5 test files, 79 tests):
- `helpers.ts`: builds a self-signed RSA X.509 test certificate with a small DER encoder. It also has an independent SNS signer written from the AWS documentation, SES event builders for all 7 types, an in-memory SQS (receive counts, redrive to a DLQ after 5 receives) and an in-memory inbox with both unique keys.
- `sns-envelope.test.ts` (16 tests)
- `classify.test.ts` (6)
- `normalize.test.ts` (27)
- `sqs-intake.test.ts` (24)
- `settings-client.test.ts` (6)

I added no new fixtures. The tests sign the existing `sns-ses-topic-validation-notification.json` at run time, and build SES events in code. Redacted real production samples (SEND, DELIVERY, permanent BOUNCE, abuse COMPLAINT) are still owed, as the fixtures README says.

## 2. Processing order (per SQS message)

1. **Envelope** (`parseSnsEnvelope`). Every failure here keeps the message (not deleted).
   - The body is at most 300 KiB of JSON and is an object.
   - `Type` is one of Notification, SubscriptionConfirmation or UnsubscribeConfirmation.
   - Required fields are present: `MessageId` (`[A-Za-z0-9-]`), `TopicArn`, `Message` (non-empty string), `Timestamp` (parseable), `Signature` (base64), `SigningCertURL`, plus `Token`/`SubscribeURL` for subscription types.
   - **`TopicArn` must equal the configured topic exactly**, which also fixes the account and region.
   - `SignatureVersion` must be "1" or "2" and in the accepted set.
   - **`SigningCertURL` must pass the pin**: https, host exactly `sns.<region>.amazonaws.com`, no port, user info, query or fragment, and path `/SimpleNotificationService-<alnum>.pem`.
2. **Signature** (`verifySnsSignature`).
   - Gets the certificate from the cache, which fetches it only from the checked, pinned URL.
   - Verifies the canonical string with RSA-SHA1 (v1) or RSA-SHA256 (v2).
3. **Classify.**
   - The exact text `Successfully validated SNS topic for Amazon SES event publishing.` becomes `ack_infrastructure` (`SES_EVENT_DESTINATION_VALIDATED`).
   - Subscription types become `ack_subscription`.
   - A JSON object with a string `eventType` and a `mail` object becomes `ses_event`.
   - Anything else becomes `reject_retry`.
4. **Acknowledged notices:** `DiagnosticSink(diagnostic)` runs first, then `DeleteMessage`. If the sink throws, the message is kept.
5. **SES events:** `normalizeSesEvent` produces rows. A failure keeps the message.
6. **`InboxWriter.insert(rows)`**, one call per SNS message. If it throws, the message is kept.
7. **`DeleteMessage` only after `insert` has resolved.** If the delete fails, that is logged and harmless: the redelivery is a duplicate and gets deleted then.

The whole of `processMessage` is wrapped. An unexpected exception keeps the message with `INTAKE_INTERNAL_ERROR`, and the loop continues.

## 3. What is deleted and what is retried

| Outcome | SQS message | Inbox |
|---|---|---|
| Valid SES event, rows inserted (or all duplicates) | deleted after insert resolves | rows (or none if duplicates) |
| SES validation notice (exact text), valid signature | deleted after the diagnostic is recorded | none |
| SubscriptionConfirmation / UnsubscribeConfirmation, valid signature | deleted after the diagnostic is recorded; `SubscribeURL` never visited | none |
| Bad JSON, bad envelope, wrong topic, unpinned certificate URL, certificate unavailable/invalid, bad signature, unsupported signature version | **kept** | none |
| Unknown text, non-SES JSON, `notificationType` feedback, unknown or unpublished SES type (Open/Click/Subscription/…), schema invalid, account or region mismatch, bad timestamp, no/too many/invalid recipients | **kept** | none |
| Insert throws, or the diagnostic sink throws | **kept** | none |

Kept messages reappear after the 120 s visibility timeout. After 5 receives SQS redrives them to `unnatify-ses-events-dlq` and the DLQ alarm fires. The log line `sqs_message_retained` carries:
- the stage and a stable code;
- the SQS and SNS message ids;
- `receiveCount` and `dlqAfterReceives: 5`.

It never includes the body. A test confirms that no address, subject or body text reaches the log.

## 4. The `InboxWriter` interface (inbox-writer.ts)

```ts
export interface InboxWriter {
  /** Inserts the rows of one SNS message atomically; resolves only after the commit. */
  insert(rows: readonly InboxRow[]): Promise<InboxInsertResult>; // { inserted, duplicates }
}
```

`InboxRow` matches `comm.provider_event_inbox` in 0172 one field per column:
- `id`
- `source` (`"SES_SQS"`)
- `transportKey`
- `eventFingerprint`
- `providerAccount`
- `providerRegion`
- `configurationSet | null`
- `providerMessageId`
- `eventType` (the 7 types)
- `bounceType` (PERMANENT, TRANSIENT or UNDETERMINED; present exactly when the type is BOUNCE)
- `occurredAt: Date`
- `receivedAt: Date`
- `recipientHash`
- `recipientDomain`
- `isSimulator`
- `tags`
- `redactedPayload`
- `schemaVersion: 1`

`recordedAt` and `dbRole` are left to the trigger.

The tests check every produced row against the table's CHECK constraints: id pattern, 64-hex fingerprint and hash, domain pattern, bounce iff BOUNCE, `isSimulator = (domain = 'simulator.amazonses.com')`, and the size caps.

**What the implementation must do:**
- open one transaction per call;
- run `insert … on conflict do nothing` with **no conflict target**, so both unique keys dedupe;
- count inserted rows (`returning id`) and treat the rest as duplicates;
- resolve only after the commit, and reject on any other error;
- run as `comm_service`.

## 5. Idempotency keys

- **Transport key** = `<SNS MessageId>:<index>`. The index is the row's position after in-event duplicates are removed, so it is deterministic. Redelivery of the same SNS message (an SQS duplicate, or a retry after a lost delete) collapses on `(source, transportKey)`.
- **Event fingerprint** = SHA-256 of `JSON.stringify(["ses-event-v1", account, region, eventType, mail.messageId, recipientHash, occurredAt ISO, …type identity])`. The type identity is:

| Type | Identity fields |
|---|---|
| Delivery | SHA-256 of `smtpResponse` |
| Bounce | `feedbackId`, bounce type, subtype |
| Complaint | `feedbackId`, feedback type |
| Reject | sanitised reason |
| DeliveryDelay | `delayType`, `expirationTime` |
| Rendering Failure | template name, SHA-256 of the error message |
| Send | (none) |

  The same SES event published again under a new SNS MessageId collapses on `(source, eventFingerprint)`. Genuinely different events stay separate (tested): another timestamp, another `feedbackId`, another type or another message id. The fingerprint never depends on ingestion time or on the row id.
- **Out of order:** every event is recorded with the provider's `occurredAt`. Ordering and "never regress" belong to the projection (P1-3.5).

## 6. Signature verification details

- **Canonical string**: `Name\nvalue\n` in this order.
  - Notification: `Message`, `MessageId`, `Subject` (only when present and not null), `Timestamp`, `TopicArn`, `Type`.
  - Subscription types: `Message`, `MessageId`, `SubscribeURL`, `Timestamp`, `Token`, `TopicArn`, `Type`.
  - The `Message` string is used exactly as received.
- **Algorithms:** v1 uses `RSA-SHA1`, v2 uses `RSA-SHA256` (`crypto.createVerify`). Both are accepted by default. `acceptedSignatureVersions: ["2"]` narrows this (§9 Q1).
- **Certificate:**
  - It must parse as an RSA X.509 certificate, be at most 16 KiB, and be inside its validity period at use.
  - Trust comes from TLS to the pinned AWS host plus the host and path pin. There is no offline CA chain check, because SNS publishes no chain to check. The subject CN is not checked.
- **Cache:**
  - Keyed per URL, because SNS rotates by publishing a new URL.
  - TTL 24 h, at most 16 entries.
  - Concurrent requests share one fetch.
  - Failures are not cached.
  - The cache itself refuses any URL that is not checked and pinned (defence in depth).
- **Production fetcher** (`createHttpsCertificateFetcher`): GET with `redirect: "error"`, a 5 s timeout and a 16 KiB cap, and it re-checks the pin. Tests inject a local fetcher.
- **The only URL ever requested is the signing certificate.** `SubscribeURL`, `UnsubscribeURL` and URLs inside SES payloads are never requested. Tests spy on `globalThis.fetch` and confirm the certificate fetcher only ever sees the pinned certificate URL.

## 7. Wiring the coordinator must add (files I was not allowed to edit)

1. **`tests/communications-service/import-boundary.test.ts`:** add `"@aws-sdk/client-sqs"` to `ALLOWED_PACKAGES`. Today this is the one failing test, failing on `events/sqs-client.ts`. WP-7's `ses/sdk-client.ts` needs `@aws-sdk/client-sesv2` and `@aws-sdk/client-sts` added too. The test title "(no SES/SQS SDK yet)" should change.
2. **`config.ts`:** add three settings to `EventsSettings`, all read only for the events role. Pass them with `awsRegion` and `commEnv` to `parseEventIntakeSettings`, and only when `COMM_EVENTS_ENABLED=true`, so a dark deploy needs none of them.

   | Setting | Value |
   |---|---|
   | `COMM_SES_EVENTS_TOPIC_ARN` | required |
   | `COMM_SES_EVENTS_QUEUE_URL` | required |
   | `COMM_SQS_ENDPOINT` | optional; refused in production |

3. **`service.ts`** (events role, when `serviceEnabled && events.eventsEnabled`):
   ```ts
   const settings = parseEventIntakeSettings({ ... });
   const sqs = createSqsPort(createSqsClient({ settings, commEnv, secretsDir }), settings.queueUrl);
   const certificates = createCertificateCache({ fetcher: createHttpsCertificateFetcher({ pinnedHost: settings.pinnedCertHost }), pinnedHost: settings.pinnedCertHost });
   const intake = createSqsIntake({ sqs, inbox: <PG InboxWriter>, certificates, settings, log,
     diagnostics: <optional durable sink; default logs>, onPoll: <heartbeat/queue-age sink>, track: w => shutdown.track(w) });
   shutdown.onStopIntake("sqs-intake", () => intake.stop());   // stop() returns at once; the batch is tracked
   void intake.start();
   ```
   `stop()` deliberately does not wait for the batch. The batch is passed to `shutdown.track`, so the existing drain timeout of 20 s for events applies. Work abandoned at the timeout simply reappears after its visibility timeout.
4. **`InboxWriter` on pg:** see §4.
5. **Readiness (optional):** report `events_intake_receiving` from the last `onPoll` (`ok` within, say, 2 × 20 s). A durable `comm.service_heartbeat` upsert can come from `onPoll`.
6. **Compose:** the events container reaches AWS through the non-internal `data-pg` network today. It needs egress on 443 to `sqs.ap-south-1.amazonaws.com` and `sns.ap-south-1.amazonaws.com`. A dedicated egress network (like `backup-egress`) would be cleaner than relying on `data-pg`.
7. **`deploy/vps/communications.env.example`:** document the three settings, with the production values from `settings.ts`.
8. **Shared helper:** move `normalizeEmailAddress` and `recipientHash` (normalize.ts) into `packages/communication-contracts`. The CRM projection (P1-3.5) must hash the intent's recipient with the identical function: trim, strip any `Name <…>` wrapper, lower-case the whole address, ASCII (punycode) domain, drop a trailing dot.

## 8. Results (exact)

Run with Node 24 (`export PATH=/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin:$PATH`):

| Check | Result |
|---|---|
| `npx vitest run tests/communications-service/events/` | 5 files, **79 passed** |
| `npm run typecheck:comm` | pass (no output) |
| `npx tsc --noEmit -p tsconfig.json` (root) | pass (no output) |
| `npx eslint apps/communications/src/events tests/communications-service/events` | pass (no output) |
| `npm run lint:crm` | pass (no output) |
| `npm run test:comm` | 24 files: 23 passed, 1 failed. **278 passed, 1 failed.** The failure is `import-boundary.test.ts`, "bare imports are … allowlisted": `events/sqs-client.ts -> @aws-sdk/client-sqs`. This needs the allowlist change in §7.1; WP-7's SDK imports are in the same position. |
| Full `npx vitest run` (once) | 418 files: 417 passed, 1 failed. **5,233 passed, 1 failed.** Same single failure. |
| `node scripts/check-env-documented.js` (not required) | Fails only on WP-7's `ses/settings.ts` settings. Nothing is flagged from `events/`, which reads no environment. |

Not run or not validated:
- a real AWS SNS certificate or signature (no network);
- the P1-3.2 stand-in smoke (`scripts/comm-ses-sqs-smoke.ts`, not in this WP);
- the pg `InboxWriter` and the native `comm-inbox-check.ts` (DB agent / coordinator);
- Docker.

## 9. Open questions

1. **Signature version.** Accepting v1 (SHA1) is the default because the topic's `SignatureVersion` attribute is unverified (the fixture says "2"). Owner: confirm the topic attribute is 2 (read-only `aws sns get-topic-attributes`). If so, set `acceptedSignatureVersions: ["2"]` in the wiring. Changing the topic itself is an AWS change and needs approval.
2. **Unsalted recipient hash.** SHA-256 of an address, as the plan specifies and as the 64-hex column requires, can be reversed by guessing likely addresses. A keyed HMAC would need a shared key between the events service and the CRM. Keep the plan's SHA-256 for P1?
3. **Split database role now?** The WP-4/WP-2 report recommended a single `comm_service` role "until the event intake runs in its own process or container". With the approved two-container runtime that condition now holds: the separate `comm_events` grants on inbox and heartbeat only.
4. **Unknown or unpublished SES types** (Open, Click, Subscription, a future type) are retained and go to the DLQ, never inserted, because the table's `eventType` check allows only the 7 published types. That makes a configuration-set change that adds tracking visible through the DLQ alarm, but it also means such events are lost to the inbox until replayed. Confirm this is wanted (the plan's 3.4 text said "UNKNOWN kept"; the migration does not allow it).
5. **Rendering-failure text** is not stored, only the template name, because the error message can quote template data. P1 sends simple content, so these should not occur.
6. **Delivery `remoteMtaIp`** (the recipient server's IP) is kept in the payload for diagnosis. Drop it if it is not wanted.
7. **Durable diagnostics.** Acknowledged notices are only logged by default (`sns_notice_acknowledged`). Should they also go into a table? There is none in 0172.

Shared records (LEDGER, HANDOFF, PROGRESS, TRACEABILITY) are not updated by this WP; the coordinator should add the entry.
