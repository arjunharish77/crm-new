# P2 WP-J: guarded send intent for client-domain email (report)

**Date:** 14 December 2026. **Scope:** P2_PLAN §5 WP-J, §7.6, §8 (M2-6), §9, §10, §12 (E9, E15); every "WP-J must…" item in the P2 LEDGER and in the WP-A, WP-F, WP-G, WP-H, WP-I and WP-K reports; the P1 follow-ups (WP-5 open questions 5 and 6, P1-4.7 late ACCEPTED); the coordinator's two WP-3B items (14 Dec).

**State:**
- **Implemented locally and tested locally**: unit and route tests, the WP-5 operations check, and a new end-to-end native check on a disposable PostgreSQL 16.14 cluster (127.0.0.1:55641, `unix_socket_directories=''`) and a throwaway Redis (127.0.0.1:6397), with the real communications service and a loopback SES stand-in. The cluster, Redis, migration trees and storage folder were removed afterwards (generated DB/role count 0:0).
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- No git write, no npm install, no AWS, VPS or Docker. **Nothing reached SES**: every SendEmail went to the loopback stand-in. `apps/unnatividya` and the P3 files were not touched. The LEDGER and HANDOFF were not edited.
- **Dark by default**: `COMM_TENANT_DISPATCH_ENABLED` stays **false** (CRM), `COMM_TENANT_SEND_ENABLED` stays **false** (service), every Communications feature key is off for every workspace, and no price is seeded (every billable reserve fails closed `PRICE_NOT_CONFIGURED`).

## 1. What was built

### 1.1 Intent API: one policy path (E15)

`createSendIntent(entryPoint, actor, body)` in `src/lib/server/comm-send-intent.ts` serves all four callers.

| Caller | Entry point | Where |
|---|---|---|
| Individual send (UI) | `INDIVIDUAL` | `POST /api/communications/messages` (session user; 120 per minute per user) |
| Basic bulk | `BULK` | `POST /api/communications/messages/bulk` (at most 100 recipients; workspace admins only, per WP-A `communication.bulk_send`; 10 per minute per user) |
| Workflow / automation | `WORKFLOW` | `enqueueWorkflowSendIntent(tenantId, body)`, a system actor. **Not yet called by the automation engine** (see WP-N below) |
| Authorised API key | `API` | `POST /api/v1/communications/messages` (key permission `communications.send`, the workspace's `apiAccessEnabled`, `COMMUNICATIONS_EMAIL_API`) |
| P3 hook | `CAMPAIGN` | same function, system actor (WP-3F) |

**Entry points:**
- Every request names one. An unknown one is refused with `ENTRY_POINT_UNKNOWN`.
- Every row stores it (`"entryPoint"`), so the claim re-checks the same features.
- At claim, an unknown or missing entry point **fails closed** (CANCELLED). It is never treated as INDIVIDUAL.

**The body** is a strict zod object. It never carries a tenant, an actor or a sender address. The sender is chosen by id (WP-G), or the permitted default is used.

**Order of the work:**

- **A. Pre-flight**, one tenant transaction:
  1. WP-A: action and features. The action covers permission, emergency stop, tenant active, entry point features and inline trial. System actors are checked against the entry point's features.
  2. Idempotency.
  3. WP-G `resolveSenderForSendNow`.
  4. WP-F: the workspace's own configuration set for the profile must be READY (marketing uses `-mkt`, everything else `-tx`).
  5. The template (see 1.6).
  6. Per recipient:
     - the record is read through the actor's record scope;
     - WP-H `evaluateRecipientEligibility` for the purpose;
     - WP-H `issueRecipientToken`, then `buildPreferenceLinks`;
     - the content is rendered with permitted fields only;
     - **marketing**: `List-Unsubscribe` (one-click HTTPS URI) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, plus a visible preference link in the text (and in the HTML when there is HTML) unless the content already has one.
- **B. WP-K `writeSentSnapshot`**, one per message, **outside any transaction**. WP-K's contract requires this: it does storage I/O and opens its own two short transactions. The snapshot is G5-sealed, and `messageRef` is the outbox id chosen in A.
- **C. One tenant transaction:**
  1. Re-check the gate, the sender (same id, address, name and Reply-To) and the configuration set, and re-check recipient eligibility per message. This closes the race with A.
  2. WP-I `reserveCredits` (intentRef = `CommunicationOutbox.id`, 1 recipient, the category).
  3. Insert the outbox row with `dispatcher='COMM_SERVICE'` and every 0188 link.
  4. WP-3B `markTemplateVersionUsed`.
  5. Commit and answer **202**.

**No half-write.** If C does not commit (a refusal, a concurrent duplicate or an error), the snapshots written in B are expired at once. `expiresAt` moves to now, which WP-K allows only in that direction, and the WP-K retention job deletes the objects. So no message, no reservation and no live snapshot remain without each other.

The only write that can outlive a refused request is WP-H's recipient registry row (`ensureRecipient` inside `issueRecipientToken`). It holds no message data.

**Stable refusal codes** are in `SEND_INTENT_STATUS`, each with an HTTP status:

| Layer | Codes |
|---|---|
| Request | `INVALID_REQUEST`, `ENTRY_POINT_UNKNOWN`, `RECIPIENT_COUNT_INVALID`, `ATTACHMENTS_DISABLED`, `HTML_NOT_SUPPORTED`, `TENANT_CONTEXT_REQUIRED` |
| WP-A | `FORBIDDEN`, `FEATURE_DISABLED`, `TRIAL_EXPIRED`, `TENANT_INACTIVE`, `ACTION_UNAVAILABLE`, `COMMUNICATIONS_PAUSED` |
| Records and content | `RECORD_NOT_FOUND`, `TEMPLATE_NOT_FOUND`, `TEMPLATE_NOT_SENDABLE`, `TEMPLATE_PURPOSE_MISMATCH`, `APPROVAL_REQUIRED`, `TEMPLATE_VARIABLE_INVALID` |
| WP-G | Every refusal code in `SENDER_REFUSAL_MESSAGES` |
| WP-F | `CONFIGURATION_SET_NOT_READY` |
| WP-H | `RECIPIENT_INVALID`, `SUPPRESSED`, `PURPOSE_*`, `OPTED_OUT`, `CONSENT_REQUIRED`, `NO_ELIGIBLE_RECIPIENTS` |
| WP-I | `INSUFFICIENT_CREDITS`, `POSTPAID_CAP_REACHED`, `QUOTA_EXCEEDED`, `PRICE_NOT_CONFIGURED` |
| Writes | `IDEMPOTENCY_KEY_REUSED`, `SNAPSHOT_STORAGE_FAILED`, `LINKS_UNAVAILABLE` |

Bulk recipients refused by eligibility come back as `{index, code}` only. The other recipients are queued. Credits are all-or-nothing for the request.

**Idempotency:** `idempotencyKey` (per recipient `key:index` in bulk) with a request hash. A repeat answers the existing message (`duplicate: true`). A different request with the same key gets `IDEMPOTENCY_KEY_REUSED`. A concurrent duplicate rolls C back and answers the winner.

**The outbox row stores no content.** `subject` and `body` are `''`. The content exists only in the sealed snapshot (the plaintext outbox columns would bypass the WP-K encryption). WP-L reads the snapshot.

### 1.2 Migration 0188 (`migrations/0188_communication_send_intent_links.sql`)

The migration is additive and idempotent, with `lock_timeout` 5 s and `statement_timeout` 60 s.

**New `CommunicationOutbox` columns:**
- `"entryPoint"`, `"actorKind"` (USER/WORKFLOW/API, the actor the sender is re-resolved for);
- `"snapshotId"`, `"contentSha256"`;
- `"sendingDomainId"`;
- `"consentPurposeKey"`, `"consentBasis"`;
- `"creditReservationId"`;
- **`"needsManualDecision"`** (default false), for tenant UNKNOWN ageing.

**Check `CommunicationOutbox_send_intent_check`:** a row that names an entry point must be COMM_SERVICE, EMAIL, a business category, with every link present (and `createdBy` for USER actors). Only COMM_SERVICE rows may be flagged.

**Indexes:**
- unique `(tenantId, snapshotId)`;
- `CommunicationOutbox_comm_tenant_due_idx` `(tenantId, nextAttemptAt, id)` for COMM_SERVICE QUEUED/SENDING rows (per-tenant discovery);
- `CommunicationOutbox_comm_unknown_ageing_idx`.

There is no FK to the snapshot table, because WP-K keeps snapshots without one so retention works after a workspace is removed. The previous CRM image ignores the new columns, and the legacy B10 worker never writes them.

### 1.3 CRM claim, payload and outcome for tenant rows

**`comm-rows.ts` `tenantEligibility`** runs at claim **and** at the service's recheck. Spec §4 order:
1. **WP-A `checkTenantCommunicationGate` first**, on the database clock, with `entryPointOf(row)`.
2. EMAIL, and the 0188 links present.
3. Template approval still holds (existing `MessagingSettings.requireTemplateApproval`, REJECTED or archived; D12).
4. **WP-G `resolveSenderForSendNow`** for the same actor. The admin and partner status of a USER actor is re-read from `Role`, never taken from the intent. It must still be the stored sender:
   - `DOMAIN_UNVERIFIED` (drift, removal, SES pause) is **held**;
   - a revoked Reply-To is held (`FORBIDDEN`);
   - any other sender refusal is CANCELLED.
5. **WP-F**: the workspace's own configuration set for the profile must be **READY**; otherwise held (`CONNECTOR_UNHEALTHY`).
6. **WP-H `evaluateRecipientEligibility`**:
   - `SUPPRESSED` gives SUPPRESSED;
   - opt-out, revoked consent or a purpose problem gives CANCELLED `CONSENT_REQUIRED`.
7. Expiry.

These replace P1's direct reads of the legacy suppression and consent tables. WP-H's tables are the source of truth, and the legacy writers mirror into them.

**Held QUEUED tenant rows** are pushed back 60 s with the code recorded. Before, a held row was re-locked on every claim tick.

**The claim** (`comm-claims.ts`) carries:
- the re-resolved sender (bare address and Reply-To);
- the workspace's **own READY set name**;
- `hasSealedPayload: true` with no content;
- **`tenant: { tenantId, sesTenantRef, sesTenantName, verifiedDomains: [the sender's domain] }`**.

All of it comes from CRM rows. `COMM_TENANT_CONFIGURATION_SET` is no longer used; it is parsed for compatibility only.

**Tenant discovery is bounded per tenant** (WP-5 open question 6):
1. Due ACTIVE tenants, oldest first, at most 200.
2. A LATERAL read of at most 25 due rows per tenant through the new index.
3. Interleaved by rank as before.

**`payload` for tenant rows** returns the stored snapshot via **`readSentSnapshotForDispatch`**, never a re-render. It checks:
- the snapshot id and SHA-256 must equal the row's links;
- `To` must be the row's recipient;
- the From address must be the stored sender's;
- no attempt may exist for this claim.

It returns subject, html and text plus `headers: { from (display form), replyTo?, listUnsubscribe?, listUnsubscribePost? }`.

**Credits follow the status** (`settleTenantCredits`, called inside `writeRow` for every tenant transition, and by the projection). It runs in the same transaction, with the ledger lock after the row lock everywhere:

| Transition | Credits |
|---|---|
| → SENT | `captureCredits(1)`, or `resolveHold(accepted)` when HELD |
| → UNKNOWN_ACCEPTANCE | `holdCredits` |
| → FAILED, SUPPRESSED, CANCELLED or EXPIRED before acceptance | `releaseCredits` |
| UNKNOWN → EXPIRED | stays HELD (flagged) |
| Manual `TREAT_AS_FAILED` | `resolveHold(failed)` |

A late acceptance after a release is left to WP-I's daily reconciliation (`RELEASED_BUT_ACCEPTED`). The ledger is never rewritten. Rows without a reservation are left alone.

**Tenant UNKNOWN ageing:**
- `reconcileCommAttempts` flags tenant UNKNOWN_ACCEPTANCE rows with the same rule as platform intents: aged `COMM_UNKNOWN_MANUAL_AFTER`, or within 15 min of expiry, with no verified provider evidence.
- A tenant UNKNOWN row that expires is flagged.
- A later event clears the flag.
- This needed a small edit to `comm-intent-jobs.ts`, which was not on the shared-file list; it is where the platform ageing lives.

**P1-4.7 follow-up:** `signalContradictingEvidence` now flags `needsManualDecision` when an ACCEPTED result arrives for a row a person treated as failed (`MANUAL_TREATED_AS_FAILED`). It also flags tenant rows now that they have the column.

**Hold code:** `TENANT_SEND_DISABLED` was added to `COMM_HOLD_ERROR_CODES`.

### 1.4 Contracts (`packages/communication-contracts/src/envelopes.ts`)

All schemas stay strict, and **requests still never carry a tenant id**.

- `ClaimRequest.includeTenant?: boolean`. The service sets it only while its tenant adapter is usable; absent means false.
- `ClaimedTenant` (strict). `ClaimedMessage.tenant` is **required iff `scope === "TENANT"`** (refinement), so a PLATFORM claim can't carry one.
- `PayloadHeaders` (strict):
  - `from` without CR, LF or NUL;
  - `listUnsubscribe` exactly one `<https://…>`;
  - `listUnsubscribePost` exactly `List-Unsubscribe=One-Click`.
- `PayloadResponse.headers?`.

This changes the WP-5 rule "no raw tenant id in any claim field". `comm.attempt` TENANT rows need the CRM tenant id (the 0172 composite key and the 0183 fence), and the brief asked for it. The id is never sent to SES: the tags carry `crm_scope=T`, the intent and the attempt only. The WP-5 operations check now asserts that a claim names **its own** workspace and never the other one.

### 1.5 Service (`apps/communications`)

- **`service.ts`:** the tenant adapter is built only when `COMM_TENANT_SEND_ENABLED=true` **and** `checkTenantSenderCredentialsFile` passes (`createTenantSesApi` + `createTenantSesAdapter`, with the platform adapter's last GetAccount for live mode).
  - A readiness check `tenant_sender` is added when enabled: the file code, or the adapter's paused reason.
  - `RunningService.tenantSes` is exposed.
- **`crm-client/operations.ts`:** sends `includeTenant: true` only while the tenant adapter exists and is not paused. Otherwise the CRM never hands this sender a tenant claim.
- **`sender-dispatch.ts`:** `createScopedDispatchSender` sends PLATFORM requests to the **unchanged** P1 platform sender and TENANT requests to `createTenantDispatchSender`. With no tenant adapter, the latter answers TRANSIENT `TENANT_SEND_DISABLED` (a CRM hold code) with no network call.
- **`dispatch/pipeline.ts`:** the P1 skip `TENANT_SCOPE_UNSUPPORTED` is replaced by the tenant path. The payload's From must equal the claimed sender (`PAYLOAD_SENDER_MISMATCH` otherwise, with no attempt row). Then:
  - the **comm.attempt is TENANT-scoped with the claim's tenant id**, so the 0183 fence admits it only while the COMM_SERVICE row is SENDING under that claim;
  - the send carries the claim binding, the display name and the List-Unsubscribe pair;
  - the category comes from the workload.
- **`ses/tenant-adapter.ts`:**
  - optional `listUnsubscribe` and `listUnsubscribePost` are validated and sent as `Content.Simple.Headers`; anything else gives REJECTED `SES_HEADER_INVALID`;
  - the From display name follows WP-G's rules. Plain names go as they are; punctuation and non-ASCII are sent as one RFC 2047 encoded word (`encodeTenantDisplayName`). The P1 adapter would have refused WP-G names with punctuation.
- **`ses/adapter.ts`:** only the `SesSendEmailInput` type gained the optional `Headers` field. The platform adapter never sets it.

### 1.6 Projection and events (`comm-projection.ts`)

Tenant events are projected now; P1 had `TENANT_SCOPE_DEFERRED`.

1. Correlation and `verifyCandidate` are unchanged.
2. WP-F **`eventSetOwnership`** against the message workspace's `CommunicationSesTenant.opaqueId` (same account and region) must be `OWN_TENANT`. Anything else is quarantined `PROVIDER_CONTEXT_MISMATCH`.
3. The recipient hash must match.
4. `projectProviderEvent` sets status, delivery and latest event on the outbox row. An acceptance the event proves moves the credits.
5. A matched **hard bounce or complaint adds a WP-H tenant suppression** (`addTenantSuppression`, source `PROVIDER_EVENT`, sourceRef = inbox id) **whatever the message status**. A closed message records the late evidence without reopening; this is the same rule as P1 I-1.

The transaction is scoped to the message's workspace (`app.tenant_id`), and the log line is `comm_projection_tenant_suppression`. Simulator events never suppress (WP-9 rule).

### 1.7 Legacy safety

- **SES senders are excluded** (`"kind" is null`) from:
  - the legacy list, the existing-row lookup, the default reset and the upsert's conflict update in `communications.ts` (which also covers the legacy `/api/communications/senders` GET/PUT route);
  - the enqueue sender check;
  - `getSenderForMessage` (by id and by default);
  - `marketing-communications.ts` `assertCampaignReferences`.

  B10 can no longer send a Communications sender through tenant SMTP.
- **Coordinator item 1 (WP-3B):**
  - The legacy `queueCommunicationForTenant` refuses a template whose `editorType` is not `plain`, or that declares variables, with the stable code **`TEMPLATE_REQUIRES_COMMUNICATIONS_PATH`**.
  - On the WP-J path, templates render with WP-3B's **`renderTemplateVariables`**: subject in `header`, text in `text`, HTML in `html` context, and `system.*` placeholders filled with the preference links. Values come from the CRM rows through the WP-3B field catalogue and the actor's field permissions; a hidden field gets the declared default or is refused.
  - `templateVersionSendBlockers` (with the workspace's approval setting) and a purpose match are enforced.
  - Ad-hoc content uses the same renderer with an optional declared `variables` list. **Ad-hoc HTML is refused** (`HTML_NOT_SUPPORTED`) because it would bypass the template sanitizer.
- **Coordinator item 2:** `markTemplateVersionUsed` is called in transaction C for every send that uses a template version.
- **Not done (listed for WP-N): the WP-H claim-time check on the legacy B10 claim path.** B10's worker unit tests mock its exact query sequence, so the change is not "small". `legacyPreferenceBlock` still runs at enqueue only.

### 1.8 Reply-To confirmation (WP-G `setReplyToConfirmationHook`)

`src/lib/server/comm-reply-to-confirmation.ts` registers the hook when it is imported. The WP-G Reply-To route imports it (one side-effect import line).

**Path chosen: a PLATFORM SYSTEM message** from `Unnatify <notifications@notify.unnatify.com>`. It is one `PlatformMessageIntent`, purpose `SYSTEM_SECURITY_NOTICE`, template `system.reply_to_confirm` v1, subject user = the requesting admin, expiry at most 24 h (the SYSTEM limit). It is not sent from the tenant's sender, for three reasons:
1. The link is a one-time security token. A tenant send is sealed into a WP-K snapshot that the workspace's admins can open later; the viewer hides only unsubscribe links. The requesting admin could then confirm a mailbox they don't own, which is exactly what WP-G forbids. A platform intent's payload is sealed with platform scope, never readable by a tenant, and cleared at acceptance.
2. It works during setup, before a sender, a READY configuration set or credits exist. Platform system mail is metered, not billed (Q9).
3. It follows the platform route chosen once per intent (SMTP today, SES when switched), with platform suppression.

**Dark-safe:** the hook runs only after WP-G committed a PENDING row, which needs `COMMUNICATIONS_EMAIL` and a workspace admin. That is off for every workspace today. No address or link is logged.

**Choice for the owner:** with the platform route on SMTP, a confirmation would go through the live system SMTP account, like password resets. If that is unwanted before go-live, the hook can refuse non-SES routes in one line.

## 2. Files

### New
- `migrations/0188_communication_send_intent_links.sql`
- `src/lib/server/comm-send-intent.ts`
- `src/lib/server/comm-send-intent-http.ts`
- `src/lib/server/comm-reply-to-confirmation.ts`
- `src/app/api/communications/messages/route.ts`
- `src/app/api/communications/messages/bulk/route.ts`
- `src/app/api/v1/communications/messages/route.ts`
- `scripts/comm-wpj-send-intent-e2e.ts`
- `scripts/lib/comm-tenant-send-fixture.ts`
- `tests/comm-wpj-send-intent.test.ts`
- `tests/comm-wpj-routes.test.ts`
- `tests/comm-wpj-reply-to-hook.test.ts`
- `tests/communications-service/dispatch/tenant-dispatch.test.ts`

### Changed
- **CRM:**
  - `src/lib/server/comm-rows.ts`
  - `src/lib/server/comm-claims.ts`. This file was accidentally truncated by an edit script during this work. It was rewritten in full from the version read at the start, with only the WP-J changes, and the WP-5 operations check (60/60) and `comm-wp5-operations.test.ts` pass on it.
  - `src/lib/server/comm-operation-support.ts` (hold code, comment)
  - `src/lib/server/comm-intent-jobs.ts` (tenant ageing and expiry flag)
  - `src/lib/server/comm-projection.ts`
  - `src/lib/server/communications.ts`
  - `src/lib/server/marketing-communications.ts`
  - `src/app/api/communications/email-senders/reply-to/route.ts` (one import)
- **Contracts:** `packages/communication-contracts/src/envelopes.ts`
- **Service:**
  - `apps/communications/src/service.ts`
  - `apps/communications/src/sender-dispatch.ts`
  - `apps/communications/src/dispatch/pipeline.ts`
  - `apps/communications/src/dispatch/types.ts`
  - `apps/communications/src/crm-client/operations.ts`
  - `apps/communications/src/ses/tenant-adapter.ts`
  - `apps/communications/src/ses/adapter.ts` (type only)
- **Checks:**
  - `scripts/lib/comm-operations-check.ts`: tenant fixtures now carry every 0188 link and a real reservation on a seeded sendable workspace. The claim asserts its own binding and no content.
  - `scripts/comm-operations-check.ts`: runtime grants follow the restricted-login model's blanket DML.
  - `tests/communications-service/dispatch/pipeline.test.ts`: a TENANT claim without a binding now gives `TENANT_BINDING_MISSING`.
- `deploy/vps/.env.example` and `communications.env.example` are unchanged. WP-J adds no setting; `env:check` passes.

## 3. Restricted-login release (B2-6)

The tenant runtime login now does the following on the send path:
- reads the gate tables, senders, domains, SES tenants, configuration sets, consent/recipient/suppression tables, templates and `MessagingSettings`;
- writes `CommunicationOutbox`, `CommunicationRecipient(Link)`, the credit tables (WP-I list) and `CommunicationSentSnapshot` (`expiresAt`);
- reads `comm.attempt` and `comm.attempt_result` (`comm_admin_grant_crm_reader`).

The native checks used the blanket grant of `scripts/db-setup-tenant-role-local.js`. The hardening release must grant all of these. The projection still runs on the owner pool, with the transaction scoped to the message's workspace for tenant writes.

## 4. Evidence (Node 24; logs `wpj-*.log` in the session scratchpad)

| Check | Result |
|---|---|
| **`scripts/comm-wpj-send-intent-e2e.ts`** (new), disposable PG16.14 :55641 + Redis :6397 | **PASS, 24 checks, both `ENFORCE_TENANT_RLS` modes**; generated DB/role count after cleanup 0:0; no password or key in any log. Details below |
| WP-5 operations check (`scripts/comm-operations-check.ts --run`) | **PASS, 60 scenarios, both modes**, tenant scenarios through the new gate, sender, set, eligibility and credits |
| Projection native (`tests/comm-projection-native.test.ts` + `comm-projection.test.ts`, database `comm_projection_wpj`, removed) | **47/47** |
| M-3 roles smoke (`comm-p1-migration-roles-smoke.ts`), tree with 0171–0180 + 0183 + **0188** | **PASS** (worlds A, B2, B1). See §5 for the pre-existing failure with 0181 |
| `npm run test:comm` with `COMM_TEST_PG_ADMIN_URL` + `COMM_TEST_REDIS_URL` (attempts-pg, attempt-fence-pg, **dispatch-service-e2e**, runtime-redis, performance) | **48 files passed, 1 skipped; 552 tests passed, 8 skipped** |
| WP-F `comm-config-sets-smoke.ts` | **PASS** |
| WP-J unit/route tests (`comm-wpj-send-intent`, `comm-wpj-routes`, `comm-wpj-reply-to-hook`) | 23/23 |
| Service tenant tests (`tenant-dispatch.test.ts` + `pipeline.test.ts`) | 32/32 |
| Related CRM suites (`comm-*`, `communication*`, `communications*`, `job-registry`, `legacy-routes`, `log-redaction-guard`) | 1124 passed, **2 failed, both P3** (see §5) |
| `npx tsc --noEmit -p .` | exit 2, **only P3 in-progress files**: `scripts/comm-campaign-schedule-smoke.ts`, `tests/comm-audience-service.test.ts`, `tests/comm-campaign-routes.test.ts`, `tests/comm-campaign-scheduler.test.ts` (earlier also `src/lib/communication-html/sanitizer.ts`). Stale `.next/types` errors from someone's dev build are ignored |
| `npm run typecheck:comm` | exit 0 |
| eslint on the 32 changed or new files | exit 0 |
| `npm run lint:crm` | exit 1, **only** `src/lib/server/communication-audience-records.ts:88` (P3 WP-3x, `no-assign-module-variable`) |
| `npm run env:check` | exit 0 (65 CRM + 30 service settings documented) |
| `tests/log-redaction-guard.test.ts` | fails **only** on `src/lib/server/communication-audience-expansion.ts:71` (P3). WP-J's console line uses `redactForLog` |

**What the e2e proves (each mode, fresh workspaces A, B, C):**
- **Setup:**
  - full chain through 0188 as a generated superuser; logins are the CRM app login (NOSUPERUSER, BYPASSRLS, like production crm_app), a non-bypass runtime login and a service login via 0172's grant function;
  - all URLs asserted;
  - in mode `true`, a **revoke probe** proves the intent's tenant transaction runs on the non-bypass runtime login.
- **Intent refusals, each leaving no outbox row, no reservation and no live snapshot:** unknown entry point, strict body (tenant override), recipient count, attachments, ad-hoc HTML, unknown field token, another workspace's record and sender, unknown purpose, marketing without consent, suppressed recipient, bulk by a non-admin, API entry point for a user, API key without API access, campaign feature off, workflow feature off, trial ended, emergency stop, suspended workspace, configuration set not READY, drifted domain, no permitted default sender, snapshot storage failure.
- **Credits:** `QUOTA_EXCEEDED` in transaction C rolls back the row and the reservation and **expires the sealed phase-B snapshot**.
- **Idempotency:** a repeat answers the same message; a different request with the same key gets `IDEMPOTENCY_KEY_REUSED`.
- **Template:** permitted fields are rendered from the lead into the snapshot ("Welcome Asha Rao"); `usedAt` is set; a field the user can't read with no default is refused.
- **Consent revoked between intent and claim:** not claimed, CANCELLED `CONSENT_REQUIRED`, **credits RELEASED**.
- **Drifted domain at claim:** held (QUEUED `DOMAIN_UNVERIFIED`, pushed back a minute, credits still RESERVED), claimed after repair.
- **UNKNOWN_ACCEPTANCE:** credits **HELD**, aged into `needsManualDecision`; a provider DELIVERY event resolves it (SENT, DELIVERED, flag cleared, credits **CAPTURED**).
- **Happy path through the real communications service** (sender role, `COMM_TENANT_SEND_ENABLED=true`, tenant credential file, allowlist mode):
  1. intent 202, with the row carrying the 0188 links;
  2. the snapshot is STORED as `G5_V2` and the object on disk is a `v2:` envelope with no plaintext;
  3. credits RESERVED;
  4. claim, eligibility, **payload (the snapshot)**;
  5. a **TENANT comm.attempt written by the service login through the 0183 fence**;
  6. **exactly one stand-in SendEmail per message**, with the workspace's own `-mkt` set, `TenantName`, From on its own verified domain, the `List-Unsubscribe` and `List-Unsubscribe-Post` headers, a visible preference link, and no CRM tenant id in the request;
  7. result, outcome SENT, credits **CAPTURED**;
  8. **two workspaces at once**, each with only its own binding.
- **Events:**
  - DELIVERY is projected (`deliveryState` DELIVERED);
  - an event on another workspace's set is quarantined `PROVIDER_CONTEXT_MISMATCH`;
  - **a hard bounce creates a WP-H tenant suppression (HARD_BOUNCE, PROVIDER_EVENT) in A only**, and the next intent to that address in A gets `SUPPRESSED` while B is unaffected.
- **Isolation:** B's runtime context sees none of A's messages or reservations.

**Migration tree used by the e2e and the final ops check:** base schema + migrations **below 0192**. 0189–0191 are needed because P3 WP-3K's in-progress edit of the shared `comm-gates.ts` now reads `CommunicationSendingState` (0191). The in-progress 0193 does not apply (`CommunicationApprovalRequest_level_check already exists`).

## 5. Not run, not validated, failures that are not WP-J

- **WP-G, WP-H, WP-I and WP-K native scripts were not run.** Their port guards (55540–49, 55550–59, 55560–69, 55600–09) refuse the assigned WP-J range. Their behaviour on the WP-J path is covered by the e2e and their unit suites (in the related-suites run).
- **WP-A `comm-gates-smoke.ts` fails, and not because of WP-J.** P3 WP-3K's in-progress `comm-gates.ts` reads `CommunicationSendingState`, which the smoke's 0179 world never creates (`relation "CommunicationSendingState" does not exist`).
- **M-3 roles smoke with 0181 present fails before and after WP-J** (`permission denied for table CommunicationPurposeBasisChange`). It was confirmed with a tree without 0188. This is the WP-H append-only drift in world A; the same kind of drift exists for P3's `MarketingCampaignVersion`. It passes with 0188 when 0181–0185 are left out.
- **P3 failures, not fixed (off-limits):** `communication-template-catalogue.test.ts` (1 test), the log-redaction guard on `communication-audience-expansion.ts:71`, lint on `communication-audience-records.ts:88`, and the tsc errors listed in §4.
- **Not validated:** real SES, including:
  - SESv2 `Content.Simple.Headers` acceptance of `List-Unsubscribe` / `List-Unsubscribe-Post` and the RFC 2047 display name with `TenantName`;
  - AWS approvals A1, A2 amendment and A3;
  - real event shapes for tenant sets;
  - Docker/Compose;
  - a browser (no UI was built);
  - p95 intent latency against the proposed 500 ms (not measured);
  - the full vitest suite (other agents are mid-edit).
- **`http.ts` was not edited**, so the legacy `TEMPLATE_REQUIRES_COMMUNICATIONS_PATH` refusal currently reaches callers as a generic 500. It is a one-line mapping in `src/lib/server/http.ts` (shared file, not on WP-J's list).
- **Custom record fields are not read on the WP-J path.** They render as hidden (default or refusal) until WP-3C/WP-3F wire `listCustomFieldDefinitions` and values. Block and rich-text templates send only once WP-3C has stored a sanitized `htmlBody`; `templateVersionSendBlockers` refuses them before that.
- **The service re-reports recent results at start.** In the e2e it re-sent a manually inserted UNKNOWN_ACCEPTANCE report for a message already SENT, which was correctly refused (`comm_outcome_conflict`, no change). This is expected; it is noted here so the log line isn't misread.

## 6. What remains for other packages

### WP-L (timeline)
- Read message content **only** from the snapshot: `readSentSnapshot(user, { messageRef: outboxId })`. The outbox `subject` and `body` are empty for WP-J rows.
- Project the tenant outcome columns WP-J now maintains (`status`, `deliveryState`, `latestEventAt`, `latestEventType`, `acceptedAt`, `providerMessageId`, `needsManualDecision`) into Activity, `activitySortAt` and nested history.
- Create one activity per message per linked record (`entityType` / `entityId` on the row) at intent or at acceptance.
- Notification rules: failures, bounces, `needsManualDecision` and low credits (`getIncludedQuotaStatus`). The realtime invalidation is keyed by the record.
- A tenant console action for `needsManualDecision` rows. P1-4.7 refuses tenant rows; `settleTenantCredits` already resolves a hold for `MANUAL_TREATED_AS_FAILED`.

### WP-M (reports)
Datasets from:
- `CommunicationOutbox` where `dispatcher='COMM_SERVICE'` (accepted, delivered, bounced, complained, failed, blocked by `error`, by `entryPoint` and category);
- `CommunicationCreditReservation` and the journal (reserved, captured, released, held);
- `CommunicationEventProjection` (quarantine reasons, including `PROVIDER_CONTEXT_MISMATCH`).

Treat `MANUAL_TREATED_AS_*` as manual outcomes. Show freshness, and N/A rather than zero.

### WP-N (legacy cutover)
1. The per-tenant route: `TenantCommunicationSettings.emailDispatcher` (LEGACY → COMM_SERVICE_CANARY → COMM_SERVICE). The existing UI, case, report, journey and automation producers must call `createSendIntent` / `enqueueWorkflowSendIntent` for routed tenants instead of `queueCommunicationForTenant`.
2. **Wire the automation engine's `send_email` node to `enqueueWorkflowSendIntent`.** Workflow sends need an `AUTOMATION:WORKFLOW` sender permission.
3. **The WP-H claim-time check on the B10 legacy claim path** (`legacyPreferenceBlock` in the worker's prepared transaction).
4. Map `TEMPLATE_REQUIRES_COMMUNICATIONS_PATH` in `http.ts`.
5. Block new legacy email after the Q14 window.
6. T29 rollback tests.

### P3 WP-3F (campaign execution) must call
- `createSendIntent("CAMPAIGN", { kind: "WORKFLOW", tenantId }, body)` per chunk (≤ 100 recipients, `category: "MARKETING"`, the campaign's `purposeKey`, `templateId` of the bound version, `senderId`, `idempotencyKey` per run and chunk). Alternatively add a dedicated campaign actor, which needs a small change to `checkGate`/`actorKindFor`.
- The gate needs `COMMUNICATIONS_EMAIL_CAMPAIGNS` on; otherwise `FEATURE_DISABLED` (verified).
- WP-J writes the snapshot, the reservation, the row and `markTemplateVersionUsed`.
- WP-3F fills the 0186 campaign run and variant columns. Either pass them through (a small addition to the insert in transaction C), or update the returned `messageRef`s in the same run transaction.
- Per-recipient refusals come back as `{index, code}`; `NO_ELIGIBLE_RECIPIENTS` means the chunk wrote nothing.
- Campaign sends use the `-mkt` configuration set and the `campaign` workload automatically (category MARKETING).

## 7. D/T mapping (this package only; nothing is marked passed beyond local scope)

| ID | WP-J part |
|---|---|
| D03 | Verified tenant domains only; platform identities never used for tenant scope |
| D08 | Individual, basic bulk, workflow and API on one path |
| D09 | Consent, suppression and the stop at intent and at claim; late evidence suppresses |
| D11 | The snapshot is the payload |
| D12 | Existing template approval enforced at intent and at claim |
| T01 | Two-tenant isolation in the e2e |
| T02, T26 | Entitlement and stop at claim (held or cancelled per WP-A) |
| T03 / T08 | UNKNOWN_ACCEPTANCE hold and credits held |
| T10 | Snapshot, not re-render |
| T11 | Hidden fields and another workspace's sender or record refused |
| T12 | Consent revoked between intent and claim |
| T21 (email part) | No fallback after a refused explicit sender; nothing re-sent after unknown acceptance |

## 8. Follow-up, 14 December 2026: P3 WP-3K reputation and P3 WP-3C template pipeline

**State:** implemented locally and tested locally. As before, nothing is reviewed, committed or deployed, and nothing reached SES. `communications.ts` and `communication-campaigns.ts` were not touched.

### 8.1 WP-3K: reputation and warm-up (contract: `docs/communications-p3/reports/WP-3K-REPORT.md` §4)

**Claim side.** In `comm-rows.ts`, `tenantEligibility` now passes `{ category: row.category, domainId: row.sendingDomainId }` to `checkTenantCommunicationGate`. The effect, at claim and at the service's pre-send recheck:
- a RESTRICTED workspace or domain still lets transactional and business rows through;
- a PAUSED one holds every row;
- the domain state is exact.

**Intent side** (`comm-send-intent.ts`):
- `checkGate` passes `category` and the sender's `domainId` to `evaluateCommunicationAction` and `decideTenantCommunicationGate`.
- In the pre-flight, the first gate call runs before the sender is resolved. It passes the category only and defers the domain-scoped refusals (`DOMAIN_REPUTATION_*`). A second call after `resolveSenderForSendNow` uses the exact domain. This way, the strictest-domain rule never refuses a sender whose own domain is fine.
- The write transaction re-checks with the exact domain.

**Warm-up allowance.** In the write transaction, recipient eligibility is now checked first for all messages. Then, **before `reserveCredits`**:

```
checkSendingAllowance(tx, { tenantId, category, count: <rows about to be written>, domainId: sender.domainId, lock: true })
```

- On a refusal the transaction rolls back. No row and no reservation are written, and the phase-B snapshots are expired.
- The allowance lock is taken before the ledger lock, which is the same order as WP-3F's chunks.

**New stable codes in `SEND_INTENT_STATUS`:**

| Code | HTTP |
|---|---|
| `REPUTATION_PAUSED`, `REPUTATION_RESTRICTED`, `DOMAIN_REPUTATION_PAUSED`, `DOMAIN_REPUTATION_RESTRICTED` | 409 |
| `DAILY_CAP_EXCEEDED`, `DOMAIN_DAILY_CAP_EXCEEDED` | 429 |

The allowance's `INVALID_REQUEST` maps to 400.

### 8.2 WP-3C: HTML pipeline (contract: `docs/communications-p3/reports/WP-3C-REPORT.md` §6)

**New-model templates** (blocks, rich text, custom HTML):
- They are loaded through `templateHtmlForDelivery`, which returns the stored approved HTML; custom HTML is sanitized again.
- They are rendered with `prepareEmailForDelivery`, which applies the link policy for the category (no-track on the unsubscribe/preference links and on non-marketing links, plus UTM) and then fills the variables in send mode. The `system` values are WP-H's `buildPreferenceLinks` URLs plus the postal address.
- **WP-J adds no footer to them**, because their own footer carries the links.
- Plain templates and ad-hoc content keep WP-J's footer link for marketing.
- The List-Unsubscribe and List-Unsubscribe-Post **headers** still apply to every marketing message.

**New code `POSTAL_ADDRESS_REQUIRED` (409).** No CRM setting holds a workspace postal address yet. WP-H's preference settings (I6) have none, and the partner-invoice company address is a different domain. So a new-model template whose footer prints `{{system.postal_address}}` is refused rather than sent without it.
- Every block footer prints it (`showAddress` is always true), so **block templates can't be sent until a postal-address source exists**.
- The source is injectable (`SendIntentDeps.postalAddress`). **This is an owner input:** add a per-workspace postal address, for example as an I6 field on `CommunicationPreferenceSettings` (the WP-H owner). Wiring it into `defaultDeps` is then one line.
- The snapshot's `compliance.postalAddress` records the address used.

### 8.3 Evidence (logs `wpj-*-3k.log` and `wpj-*-3c.log` in the session scratchpad)

The checks ran on a freshly created disposable PG16.14 cluster (127.0.0.1:55641, `unix_socket_directories=''`) and Redis on 6397. Migrations below 0192 were used, so 0191 (WP-3K) is included and the in-progress 0193+ are left out. Both were removed afterwards, with 0:0 generated databases and roles left.

| Check | Result |
|---|---|
| `scripts/comm-wpj-send-intent-e2e.ts` | **PASS, 28 checks, both `ENFORCE_TENANT_RLS` modes** (details below) |
| WP-5 operations check | 60/60, both modes |
| `npm run test:comm` with PG and Redis | 48 files passed, 1 skipped; 552 tests passed, 8 skipped |
| WP-J unit/route tests + `log-redaction-guard` | 27/27 (now include: every WP-3K allowance code is in `SEND_INTENT_STATUS` with 409/429) |
| `npx tsc --noEmit -p .` | **exit 0** apart from stale `.next/types`. An intermediate run showed WP-N's in-progress `marketing-communications.ts`; it was clean on the final run |
| `npm run typecheck:comm` | exit 0 |
| eslint on the changed files | exit 0 |
| `npm run lint:crm` | **exit 0** |

**What the e2e proves for WP-3K:**
- A RESTRICTED workspace accepts business mail at intent and its row is claimed (the category reaches the claim gate), while marketing is refused `REPUTATION_RESTRICTED`.
- A PAUSED workspace refuses business, marketing and transactional mail (`REPUTATION_PAUSED`), and a row queued before the pause is held at claim (QUEUED, not claimed).
- A RESTRICTED sending domain accepts business mail and refuses marketing (`DOMAIN_REPUTATION_RESTRICTED`); a PAUSED domain refuses business mail (`DOMAIN_REPUTATION_PAUSED`).
- A warm-up cap of 1: the first marketing send is accepted and the second is refused `DAILY_CAP_EXCEEDED` with **no outbox row, no credit reservation and no live snapshot**. Business mail is not counted. A domain cap gives `DOMAIN_DAILY_CAP_EXCEEDED`.

**What the e2e proves for WP-3C**, with a block template validated by WP-3B and rendered for storage by WP-3C:
- Without a postal address it is refused `POSTAL_ADDRESS_REQUIRED` with nothing written.
- With one (injected), the snapshot HTML has **exactly one** unsubscribe link, one preference link and one postal address, and the text part has exactly one unsubscribe link. **No WP-J footer** is present (`compliance.footerHtml` and `footerText` are null).
- `ses:no-track` is on the compliance links, the variables are filled ("Hi Asha Rao", subject "Hello Asha Rao"), and the List-Unsubscribe header is still set.

### 8.4 Still open

- The postal-address source (owner input, §8.2).
- Optional WP-3K §4.4: skip PAUSED workspaces in `tenantCandidates`. Not done; held rows are pushed back 60 s by WP-J's QUEUED-hold rule anyway.
- **WP-3F** must pass its campaign tracking choice and UTM. `createSendIntent` uses the WP-3C defaults: the Q7 default for marketing, no UTM. A small addition to the intent body or the deps would let WP-3F pass a campaign's `tracking` and `utmDefaults` through to `prepareEmailForDelivery`.
