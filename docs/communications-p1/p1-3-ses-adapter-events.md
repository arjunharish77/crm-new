# P1 — Section 3: SES adapter, SNS→SQS event intake, CRM projection and simulator tests

> Plan only (13 December 2026). Nothing here is built, and engineering creates no AWS resource. Start only after the [P1 entry criteria](P1_PLAN.md#3-entry-criteria-p1-implementation-may-start-only-when-all-hold). Real-AWS steps need the owner's account work in [p1-5](p1-5-aws-runbook.md).

## Section summary

- **Send:** an SES v2 adapter in the service (`SendEmail`, simple content), correlation tags, the platform configuration sets, a bounded failure taxonomy that separates "rejected before transmission", "transient before transmission" and "may have been transmitted" (`UNKNOWN_ACCEPTANCE`). A **send-mode guard** refuses any non-simulator recipient until SES production access is on (exit evidence 3).
- **Events:** the service long-polls the SES event SQS queue (SNS envelope kept, raw delivery off), validates topic/account/region and the SNS signature, normalizes per recipient, and inserts into `comm.provider_event_inbox` with a transport key and a canonical event fingerprint. It deletes the SQS message only after the insert commits.
- **Projection:** a CRM worker job reads new inbox rows, correlates them to the intent by provider message id scoped by account/region/configuration set (or by tag when the event arrives before the acceptance commit), updates delivery state monotonically, applies platform suppression (never for simulator traffic), resolves `UNKNOWN_ACCEPTANCE`, and quarantines what it cannot match.
- **Simulator acceptance:** a scripted, controlled run in the real account while still in the sandbox (T06).

Requirements: D02, D03 (platform-only identities), D09 (bounce/complaint suppression), D11 (redacted payloads); T05 (platform part), T06, T07, T08, T25.

**What existing users will notice:** nothing until the cutover in p1-4.

**Migrations used:** none new (uses M-A, M-C, M-D).

**Order:** 3.0 → 3.1 → 3.2; 3.4 → 3.3; 3.5 after 3.3 and p1-2.2; 3.6 last (needs WP-11 resources).

**Task list**
- P1-3.0 Dependencies: `@aws-sdk/client-sesv2`, `@aws-sdk/client-sqs`
- P1-3.1 SES adapter, failure taxonomy, send-mode guard, account/quota read
- P1-3.2 SDK smoke against a local stand-in SES/SQS server
- P1-3.3 SQS intake into `comm.provider_event_inbox` (dedupe, ack after commit, visibility, DLQ)
- P1-3.4 SES event normalization and fingerprints (pure functions, fixtures)
- P1-3.5 CRM projection job (correlation, monotonic state, platform suppression, unknown reconciliation, quarantine)
- P1-3.6 Simulator acceptance run in the real account (T06 evidence)

---

### Task P1-3.0: Dependencies `@aws-sdk/client-sesv2` and `@aws-sdk/client-sqs` (spec §7 Step 5)

**Why:** Spec §7 Step 5 requires AWS SDK v3 for SESv2 and SQS. The repo already pins `@aws-sdk/client-s3` at `3.1179.0` (P0-36), so the shared SDK core is already in the lockfile.

**Files:**
- Modify: `package.json` dependencies: `"@aws-sdk/client-sesv2": "<exact>"`, `"@aws-sdk/client-sqs": "<exact>"`
- Modify: `package-lock.json` only through `npm run lockfile:update`

**Interfaces:** none.

- [ ] **Step 1:** choose exact versions, preferably the same release as `@aws-sdk/client-s3` (`3.1179.0`) to share `@smithy/*` and `@aws-sdk/core`, published at least two weeks before the change. Confirm in that version's model that `SendEmailCommand` input has `ConfigurationSetName`, `EmailTags` and (for E16) `TenantName`, and that `GetAccountCommand` returns `ProductionAccessEnabled`, `SendingEnabled` and `SendQuota`. If `TenantName` is missing, pick the earliest release that has it and is two weeks old, and bump `client-s3` to the same release in the same change (re-run `scripts/s3-storage-smoke.ts`).
- [ ] **Step 2:** edit `package.json`; run `npm run lockfile:update` (it regenerates the lock outside the outer `crm-saas` workspace with npm 11 and runs the lockfile check).
- [ ] **Step 3:** **the owner runs the safe install** (the move-aside `npm ci` routine from P0-36). Engineering does not run `npm install`/`npm ci`.
- [ ] **Step 4: Verify.** `npm run lockfile:check` → pass; `node -e "console.log(require('@aws-sdk/client-sesv2/package.json').version)"` prints the pinned version; `npm test` unchanged.
- **Manual check:** `git diff package-lock.json` (read-only) shows only the two clients and their direct `@aws-sdk/*`/`@smithy/*` entries.

---

### Task P1-3.1: SES adapter, failure taxonomy, send-mode guard, account/quota read (spec §7 Step 6, §8 "SES send implementation"; D02, D03; T08)

**Why:** The adapter is the only code that talks to SES. It must never send business mail from platform identities (D03), never send to a real recipient before production access, and classify errors so `UNKNOWN_ACCEPTANCE` is used whenever transmission may have happened (SES has no general idempotency token, spec §3).

**Files:**
- Create: `apps/communications/src/adapters/ses.ts`
- Create: `apps/communications/src/adapters/ses-errors.ts` (taxonomy)
- Create: `apps/communications/src/adapters/send-guard.ts`
- Create: `packages/communication-contracts/src/provider.ts` (the spec's `ProviderAdapter` shape, P1 subset: `send`, `accountStatus`)
- Test (create): `tests/communications-service/ses-adapter.test.ts`, `ses-errors.test.ts`, `send-guard.test.ts`

**Interfaces:**
- `createSesAdapter({ client, region, account, configSets, platformIdentities, mode, testRecipients, clock })` where `client` has a single `send(command)` method (the real `SESv2Client` in production, a fake in tests).
- `send(resolved)` with `resolved = { scope, intentRef, attemptId, from, replyTo?, to, subject, html, text, category }`:
  - `ConfigurationSetName`: `SES_CONFIGURATION_SET_AUTH` for `AUTHENTICATION`, `SES_CONFIGURATION_SET_SYSTEM` for `SYSTEM` (both created without open/click tracking, p1-5 Step 6).
  - `EmailTags`: `crm_scope` (`P`/`T`), `crm_intent` (opaque ref), `crm_attempt` (attempt id), `crm_env`. No email address, token, tenant name or raw tenant id.
  - `FromEmailAddress` must be on one of the verified platform identities from config (`auth.`/`notify.` per Q4) **and** the scope must be `PLATFORM`; a `TENANT` scope with a platform identity throws `DOMAIN_UNVERIFIED` (D03: never route business email to the platform domain).
  - Simple content with `Charset: 'UTF-8'` for subject, HTML and text; headers built by the SDK only (no string-concatenated headers). Subject and display name checked for CR/LF.
  - Request timeout 10 s via the SDK's request handler; no SDK automatic retries for `SendEmail` (`maxAttempts: 1`): retries belong to the CRM's backoff, so an SDK retry can never silently duplicate a send.
  - Returns `{ outcome: "ACCEPTED", providerMessageId }` or a classified failure.
- Taxonomy (`ses-errors.ts`):
  - **As implemented (WP-7 + coordinator decisions 2026-12-13; `apps/communications/src/ses/errors.ts` is authoritative):**
  - `REJECTED` (permanent, nothing sent): `MessageRejected`, `BadRequestException`/`ValidationException`/`InvalidParameterValue`/`SerializationException`.
  - `TRANSIENT` **held** (nothing accepted; pause latch + alert; codes are in the CRM's `COMM_HOLD_ERROR_CODES`, so no attempt budget is spent): configuration failures (`AccessDenied*`, auth/signature/credential errors, `NotFoundException`, `MailFromDomainNotVerifiedException`, a tenant/configuration-set `BadRequestException`, account or region mismatch) and account-level `SendingPausedException`/`AccountSuspendedException` (alert `SES_ACCOUNT_PAUSED`). Later sends are refused locally (`SES_SENDER_PAUSED`) until `resume()` or a restart.
  - `TRANSIENT` retryable (nothing sent): `TooManyRequestsException`/throttling, `LimitExceededException` (rate), DNS/connection refused/connect timeout/TLS failure before the request body was written.
  - `UNKNOWN_ACCEPTANCE`: request timeout or socket reset **after** the request was written, **any 5xx including the modelled `InternalServiceErrorException`/`InternalFailure`/`ServiceUnavailable`** (no retry, no SMTP fallback), an unparseable response after a 200, or a process crash between call and result write (handled by the open-attempt rule in p1-2.4).
  - Anything unclassified defaults to `UNKNOWN_ACCEPTANCE`, never to retry.
- Send-mode guard (`send-guard.ts`), checked on every send:
  - `simulator`: recipient must end with `@simulator.amazonses.com`.
  - `allowlist`: simulator or an exact match in `COMM_SES_TEST_RECIPIENTS`.
  - `live`: requires the cached `GetAccount` result to show `ProductionAccessEnabled=true` and `SendingEnabled=true` for the configured account and region; otherwise every non-simulator send is refused with `PROVIDER_UNSUPPORTED` and readiness reports `ses_live_blocked`.
  - Every send also verifies the configured account id and region match the `GetAccount`/STS identity read at boot (spec §7 Step 6: "verify AWS account/region … on every send").
- `accountStatus()`: `GetAccount` → `{ productionAccessEnabled, sendingEnabled, maxSendRate, max24HourSend, sentLast24Hours }` for p1-2.8 and health.

- [ ] **Step 1: failing tests.**
  - `ses-adapter.test.ts` (fake client records commands): correct configuration set per category; tags contain no `@` and no tenant id; `TENANT` scope with a platform From → `DOMAIN_UNVERIFIED` and no command sent; CR/LF in subject → refused; `maxAttempts` is 1.
  - `ses-errors.test.ts`: each named error maps as above; a fake that hangs past the timeout after "write" → `UNKNOWN_ACCEPTANCE`; connection refused → `TRANSIENT`; an unknown error name → `UNKNOWN_ACCEPTANCE`.
  - `send-guard.test.ts`: simulator mode refuses `person@example.com`; allowlist allows only exact entries; live with `ProductionAccessEnabled=false` refuses real recipients but allows simulator; account id mismatch refuses everything.
- [ ] **Step 2: run and see them fail.** `npx vitest run tests/communications-service/ses-adapter.test.ts tests/communications-service/ses-errors.test.ts tests/communications-service/send-guard.test.ts`.
- [ ] **Step 3: implementation.** As specified; wire into `send-pipeline.ts` (p1-2.7).
- [ ] **Step 4: run and see them pass.**
- [ ] **Step 5: Verify.** `npm run typecheck:comm`; `npm run lint:crm`.
- **Manual check:** none without AWS (see 3.2 and 3.6).

---

### Task P1-3.2: SDK smoke against a local stand-in SES/SQS server (E11)

**Why:** Unit tests use a fake client. The real SDK's wiring (SigV4 for ap-south-1, endpoint, JSON protocol, timeouts) must be proven without AWS or Docker, as P0-36 did for S3 with `scripts/s3-storage-smoke.ts`.

**Files:**
- Create: `scripts/comm-ses-sqs-smoke.ts` (starts a loopback HTTP server that answers the SESv2 `SendEmail`/`GetAccount` REST-JSON calls and the SQS JSON-protocol `ReceiveMessage`/`DeleteMessage`/`ChangeMessageVisibility` calls; points the real clients at it with an endpoint override and fake static credentials)

**Interfaces:** checks printed as `PASS <name>`; exit 0/1. Endpoint override is accepted **only** when `COMM_ENV` is not `production` (the adapter refuses an override in production).

- [ ] **Step 1:** write the smoke with checks: SigV4 credential scope `ap-south-1/ses` and `ap-south-1/sqs`; `SendEmail` body has `ConfigurationSetName`, tags, UTF-8 content and no extra headers; a delayed response past 10 s → classified `UNKNOWN_ACCEPTANCE`; HTTP 429 → `TRANSIENT`; `GetAccount` parsed; SQS long poll with `WaitTimeSeconds=20`, `MaxNumberOfMessages=10`; delete called only after the injected "commit" callback resolves; visibility extended for a slow message; endpoint override refused with `COMM_ENV=production`.
- [ ] **Step 2: run.** `COMM_ENV=test node_modules/.bin/tsx scripts/comm-ses-sqs-smoke.ts` → all PASS.
- [ ] **Step 3: Verify.** `npm run lint:crm`.
- **Manual check:** none.

---

### Task P1-3.3: SQS intake into `comm.provider_event_inbox` (spec §7 Step 4, §10; T07, T25)

**Why:** Events must be durably persisted and deduplicated before the SQS message is deleted; a crash before commit means SQS redelivers; a transport duplicate must be a no-op; poison messages go to the worker DLQ after 5 receives; nothing unauthenticated or unmapped is trusted.

**Files:**
- Create: `apps/communications/src/events/sqs-intake.ts` (loop: `ReceiveMessage` long poll → per message: parse SNS envelope → validate → normalize (3.4) → insert rows → commit → `DeleteMessage`)
- Create: `apps/communications/src/events/sns-envelope.ts` (envelope parsing, `TopicArn`/account/region checks, SNS signature v2 verification with certificate URL host pinned to `sns.ap-south-1.amazonaws.com`, certificate cache)
- Create: `apps/communications/src/events/inbox.ts` (insert as `comm_service`: `insert … on conflict do nothing` on both unique keys; returns inserted/duplicate counts)
- Test (create): `tests/communications-service/sqs-intake.test.ts`, `sns-envelope.test.ts`; native `scripts/lib/comm-inbox-check.ts`

**Interfaces:**
- Runs only when `COMM_EVENTS_ENABLED=true`. Visibility timeout 120 s on the queue (runbook); the loop extends visibility for messages still processing after 60 s.
- Validation failures (wrong topic, wrong account/region, bad signature, schema invalid): **do not delete**; log a redacted reason; SQS redrives to `unnatify-ses-events-dlq` after 5 receives (runbook Step 4.2) and the DLQ alarm fires.
- **Not every SNS notification is an SES event** (owner finding, 2026-12-13, production test): SES also publishes a plain-text notification `Successfully validated SNS topic for Amazon SES event publishing.` when an event destination is created/validated. Order per message: (1) parse the SNS envelope; (2) validate `TopicArn` = configured topic, account, region and the signature; (3) classify `Type` and `Message`: a known AWS infrastructure notification (this validation text, matched exactly) → record a sanitised diagnostic (type + topic + MessageId, no body beyond the known text) and **delete**; `SubscriptionConfirmation`/`UnsubscribeConfirmation` → record and delete, **never** visit `SubscribeURL`; otherwise `Message` must parse as SES event JSON and pass schema validation → normalize (3.4); (4) anything unknown or malformed → no crash, redacted diagnostic, **not deleted** (retries, then `unnatify-ses-events-dlq` after 5 receives, DLQ alarm). Fixture: `tests/fixtures/communications/sns-ses-topic-validation-notification.json`.
- **Never follow URLs from messages.** The only outbound request is the signing-certificate fetch, from the pinned SNS host, cached.
- Duplicate and out-of-order events are idempotent (transport key + event fingerprint, 3.4); a later event never regresses a final state (3.5). Business events are deleted only after the inbox insert commits.
- Valid SES events for unknown messages are **inserted** (projection quarantines them, 3.5) and the SQS message is deleted: they are authenticated, just unmatched.
- `redactedPayload` keeps only: event type, timestamps, bounce type/subtype, complaint feedback type, diagnostic code truncated, link **label/host** for clicks (no query string), configuration set, tags, and the recipient as a SHA-256 hash of the normalized address plus its domain. The inbox never stores a plaintext address: the CRM already holds the recipient on the matched intent and checks it against the hash (3.5).
- `isSimulator` is set when the recipient ends with `@simulator.amazonses.com`.

- [ ] **Step 1: failing tests.**
  - `sns-envelope.test.ts`: wrong `TopicArn` → reject; certificate URL on another host → reject; tampered `Message` → signature fails; valid fixture passes.
  - Classification: the validation-notification fixture → acknowledged (deleted), diagnostic recorded, no inbox row, no SES parse attempted; a `SubscriptionConfirmation` → deleted, `SubscribeURL` never fetched (fetch spy); non-JSON unknown text and malformed SES JSON → not deleted, worker keeps running.
  - `sqs-intake.test.ts` (fake SQS + fake inbox): delete only after insert resolves; insert throws → no delete; the same SNS `MessageId` twice → one row, both SQS copies deleted; two genuine opens (different timestamps) → two rows; a 25-recipient bounce → one row per recipient; a poison message is never deleted.
  - Native `comm-inbox-check.ts` (real PG16 as `comm_service`): concurrent inserts of the same transport key → one row; an update attempt is denied.
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npx vitest run tests/communications-service`; `npm run typecheck:comm`; focused harness → 0; `scripts/comm-ses-sqs-smoke.ts` still passes.
- **Manual check:** covered by 3.6.

---

### Task P1-3.4: SES event normalization and fingerprints (spec §10; T07)

**Why:** Transport retries and duplicate publishes must collapse, but genuine repeated opens/clicks must stay countable; "do not dedupe legitimate repeated opens/clicks by message ID alone" (spec §10).

**Files:**
- Create: `packages/communication-contracts/src/ses-events.ts` (normalized event type and envelope, spec §6 fields: tenant/scope ref, message ref, provider/account/region/configuration set, event id, type, occurredAt, receivedAt, provenance, external message id, event data, trace id, schema version)
- Create: `apps/communications/src/events/ses-normalize.ts`
- Create: `tests/fixtures/ses-events/*.json` (send, delivery, bounce permanent/transient, complaint, reject, delivery delay, rendering failure, subscription, open, click; one simulator example of each of success/bounce/complaint/suppressionlist; all with fake ids)
- Test (create): `tests/communications-service/ses-normalize.test.ts`

**Interfaces:**
- `normalizeSesEvent(snsMessage, { account, region, receivedAt })` → `NormalizedEvent[]` (one per affected recipient).
- Type mapping: `Send`→`SEND`, `Delivery`→`DELIVERY`, `Bounce`→`BOUNCE_PERMANENT|BOUNCE_TRANSIENT`, `Complaint`→`COMPLAINT`, `Reject`→`REJECT`, `DeliveryDelay`→`DELIVERY_DELAY`, `Rendering Failure`→`RENDERING_FAILURE`, `Subscription`→`SUBSCRIPTION`, `Open`→`OPEN`, `Click`→`CLICK`. Unknown type → `UNKNOWN` (kept, quarantined by projection, never mapped to a default).
- `occurredAt` = the provider's event timestamp (for example `delivery.timestamp`, `bounce.timestamp`), never ingestion time; `receivedAt` separate.
- Fingerprint = SHA-256 over `type | mail.messageId | recipient | event timestamp | type-specific fields` (bounce `feedbackId`, complaint `feedbackId`, click `link` + timestamp, open timestamp + user agent hash, delivery `smtpResponse` hash).

- [ ] **Step 1: failing tests.** Every fixture normalizes to the expected type and occurredAt; the same event re-published with a different SNS `MessageId` gives the same fingerprint; two opens one second apart give different fingerprints; click fingerprint ignores the link's query string only for redaction, not for identity (two different links → different fingerprints); no normalized field contains a full email address (only the hash and domain).
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npx vitest run tests/communications-service/ses-normalize.test.ts`.
- **Manual check:** none.

---

### Task P1-3.5: CRM projection job (spec §3 "Provider events …", §10; D09; T06, T07, T08)

**Why:** The service's inbox rows are untrusted until the CRM projects them (G2 principle 4). Projection must be idempotent, never regress delivered state or the latest timestamp, keep simulator traffic out of real suppression and reports, resolve `UNKNOWN_ACCEPTANCE` from evidence, and never assign an unmatched event to an arbitrary record.

**Files:**
- Create: `src/lib/server/comm-event-projection.ts`
- Modify: `src/lib/server/job-registry.ts`, `scripts/worker.ts`: recurring `communications.projectProviderEvents` (realtime class, 5 s, bounded 100 inbox rows, lease and generation on `CommunicationEventProjection` like the A03 consumer)
- Test (create): `tests/comm-event-projection.test.ts`; native `scripts/lib/comm-projection-check.ts`

**Interfaces:**
- Discovery: inbox rows without a `CommunicationEventProjection` row or with `PENDING`/retryable `FAILED` past their lease, ordered by `receivedAt`, bounded.
- Correlation, in order: (1) `providerMessageId` + account + region + configuration set → the intent (platform) or outbox row (tenant, P2); (2) if not found, the `crm_intent`/`crm_attempt` tags → the intent whose `comm.attempt` id matches (events that arrive before the acceptance commit); (3) otherwise `QUARANTINED` with a retry schedule (an acceptance may still commit), and after `COMM_UNMATCHED_QUARANTINE_AFTER` (default 24 h) left quarantined for manual review. Payload tenant/ids are never used to authorize.
- Effects, in one CRM transaction with the projection row update:
  - `SEND`/`DELIVERY`/`DELIVERY_DELAY`/`BOUNCE_*`/`COMPLAINT`/`REJECT`/`RENDERING_FAILURE` update `deliveryState` by precedence: `DELIVERED` is never replaced by `DELAYED`; a later `BOUNCE_PERMANENT` after `DELIVERED` is recorded as an event but leaves delivery as `DELIVERED` (spec: do not erase delivered status); `latestEventAt`/`latestEventType` change only when `occurredAt` is newer (stable tie-break by fingerprint).
  - An intent in `UNKNOWN_ACCEPTANCE` that gets a `SEND`/`DELIVERY`/`BOUNCE`/`COMPLAINT` matched by its attempt tag moves to `SENT` with `acceptedAt` = the event's send time (evidence of acceptance) and records `providerMessageId`. A `REJECT` moves it to `FAILED`. Nothing ever re-queues it.
  - `BOUNCE_PERMANENT` / `COMPLAINT` on a **platform** intent, non-simulator: if the inbox's recipient hash equals the hash of the intent's recipient, insert `PlatformEmailSuppression` for that address (idempotent); a mismatch is quarantined, never suppressed. Tenant suppression is P2.
  - Simulator rows: projection status `IGNORED_SIMULATOR` for suppression and reporting purposes, but the intent's own delivery state still updates (so the simulator test can observe it).
  - `OPEN`/`CLICK` on platform intents should never happen (no tracking); if one arrives, record it, set nothing, and log an alarm-worthy line (it means a configuration set gained tracking).
  - No activity, notification or workflow for platform intents (spec §9). Tenant effects (activity sort, notifications) are P2 and go through existing writers after commit.
- Replays: reprocessing a `PROJECTED` row is a no-op; credit settlement (P2) and suppression inserts are idempotent.

- [ ] **Step 1: failing tests.** Unit (SQL mocked) and native (real PG16, both RLS modes where tenant rows are involved):
  - out-of-order: `DELIVERY` (t2) then `DELIVERY_DELAY` (t1) → state `DELIVERED`, `latestEventAt` = t2;
  - duplicate inbox rows with the same fingerprint cannot exist (unique), and reprojecting a row does nothing;
  - event before acceptance: inbox row with tags only, intent still `SENDING` → quarantined, then projected after `outcome` commits;
  - unknown acceptance resolved by a `DELIVERY` carrying the attempt tag → `SENT`, never re-queued;
  - simulator bounce → no `PlatformEmailSuppression` row; real bounce → one row, second identical event → still one;
  - unmatched event → `QUARANTINED`, no intent touched;
  - an `OPEN` on a platform intent → recorded, alarm log line, no state change.
- [ ] **Step 2–4:** implement, run, pass.
- [ ] **Step 5: Verify.** `npm test`; focused harness → 0; extend `tests/job-registry.test.ts` for the new job.
- **Manual check (local):** with the stand-in SQS from 3.2 delivering fixture events into a disposable DB, watch a platform intent move `SENT` → delivery `DELIVERED`, and a simulator bounce leave no suppression row.

---

### Task P1-3.6: Simulator acceptance run in the real account (T06 evidence; spec §7 Step 6)

**Why:** T06 needs the actual route: correct configuration set → SNS → SQS → durable event → projection, proven with the SES mailbox simulator, before production access and before any real recipient.

**Files:**
- Create: `scripts/comm-simulator-acceptance.ts` (a CRM-side script, run in the CRM image because it writes intents; creates four platform intents addressed to `success@`, `bounce@`, `complaint@` and `suppressionlist@simulator.amazonses.com`; waits for projection; prints a redacted report)
- Evidence: the operator records results in [LEDGER](LEDGER.md) at run time; this plan writes no evidence

**Interfaces:** No new HTTP entry point. The script calls `createPlatformMessageIntent` (p1-2.3) directly with purpose `SYSTEM_SECURITY_NOTICE`, the operator's own platform-admin user as the subject, and refuses in code any recipient not in its fixed simulator list. It adds no route bypass: the operator sets `systemEmailRoute=SES_CANARY` with only their own user in the canary list for the duration of the run, so real users stay on SMTP. Run it against the dev/test account first (Q2), then the production account while it is still in the sandbox.

- [ ] **Step 1: preconditions (operator).** Runbook Steps 1, 2, 4, 5 and 6 done for the target account; service deployed dark; `COMM_EVENTS_ENABLED=true`; `COMM_DISPATCH_WORKLOADS=transactional`; `COMM_SES_SEND_MODE=simulator`; `systemEmailRoute=SES_CANARY` with only the operator's user in `canaryUserIds` (set back afterwards; both changes audited).
- [ ] **Step 2: run.** `docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts` (exact command confirmed against the deployed Compose project at the time; never on the website service).
- [ ] **Step 3: expected results.** success → `SENT` + delivery `DELIVERED`; bounce → `SENT` + `BOUNCED`, projection `IGNORED_SIMULATOR` for suppression, **no** `PlatformEmailSuppression`; complaint → `COMPLAINED`, no suppression row; suppressionlist → `BOUNCED` (account suppression-list bounce) handled the same. Each within the agreed window (initial target: event-to-projection p95 < 10 s after ingestion, spec §21, measured not promised). SNS envelope `TopicArn` and the configuration set match. No open/click events.
- [ ] **Step 4: record evidence** (redacted): date, account id (last 4), region, configuration sets, SES message ids, inbox ids, projection results, timings, image digests, migration ids. Update [LEDGER](LEDGER.md) and the P0 TRACEABILITY T06 row as "P1 simulator evidence", not full T06 (tenant paths are P2).
- [ ] **Step 5: negative checks.** With `COMM_SES_SEND_MODE=simulator`, an intent to a real address is refused by the guard and ends `FAILED` with `PROVIDER_UNSUPPORTED`; the DLQ alarm fires for a hand-crafted poison message sent to the queue **by the owner from the console in the dev/test account only** (never on the production queue while the worker is active, spec §7 Step 6).
- **Manual check (owner):** CloudWatch shows the main queue's oldest-message age back under 120 s and both DLQs empty after the run; SES console account dashboard still shows sandbox (until Step 3 of the runbook).
