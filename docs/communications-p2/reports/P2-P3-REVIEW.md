# Communications P2 and P3 (plus later P1 changes): independent review

**Date:** 14 December 2026. **Reviewer:** independent agent, read-only. **State of what was reviewed:** implemented locally, locally tested, not committed, not deployed. This review changed nothing; the only file written is this report.

## Scope and method

**Reviewed, as on disk on 14 December 2026:**

- **P1 changes made after the first review:**
  - `comm-claims.ts`, the full rewrite, read line by line against its header contract, `comm-rows.ts` and the contracts;
  - the release operation and M-10;
  - migration `0183` and the M-3 fence readiness;
  - the review fixes in `comm-projection.ts`, `comm-intent-jobs.ts`, `comm-outcomes.ts` and the nonce purge;
  - `platform-comm-resolution.ts`, the console resolution action. I only skimmed this one.
- **P2:**
  - `comm-send-intent.ts`, `comm-credits.ts`, `comm-preferences.ts`, `contact-flags*.ts`, `comm-sent-snapshots.ts`, `comm-email-routing-send.ts`;
  - the routed path in `communications.ts`, plus `comm-domain-provisioning.ts`, `comm-reputation.ts`, `comm-credit-reconcile.ts`, `comm-timeline.ts`, `comm-message-history.ts` and `comm-email-reports.ts`;
  - migrations `0179`–`0197`.
- **P3:**
  - `communication-campaign-execution.ts`, `-run-control.ts`, `-followups.ts`, `communication-campaigns/execution.ts`;
  - the tracking token and endpoints (`comm-tracking*.ts`, `/t/c`, `/t/o`), the link catalogue, the sanitizer and the two preview builders;
  - `automation-engagement.ts` (the fallback), `contact-flag-intake.ts`, the analytics CSV and the import report;
  - migrations `0199`–`0203`.
- **Skipped as instructed:**
  - the WP-3O pages, the tenant-branding slice (`0198`, except that it re-applies cleanly) and `apps/unnatividya`;
  - `apps/communications/**`, except for the From-name encoding and the `fromName` pipe.

**Checks run:**

| Check | Result |
|---|---|
| `npx vitest run comm- dnc- automation-engagement communication-html wp3m platform-comm marketing-campaign-launch marketing-campaign-trans` | **105 files, 1,522 passed, 23 skipped** (the skipped tests are the native tests that need PostgreSQL), 0 failed |
| `npx tsc --noEmit -p .` | **Source clean.** 30 errors, all in stale `.next/types` / `.next/dev/types` for moved pages: this is known gap G-W14 |

**Disposable PostgreSQL 16.14 cluster:**

- port 55831, loopback only, `unix_socket_directories=''`, under the scratchpad;
- the target URL was asserted before use;
- stopped and deleted afterwards, port checked free;
- the dev database was never touched.

On that cluster:

- **Full chain:** base schema plus 202 migration files applied with `db-migrate-local.js`. 182 were applied, the rest were in the bootstrap manifest.
- **Idempotency:** each of `0179`–`0203` re-applied once more in its own transaction. All were no-ops without error.
- **Probes behind findings I-1 and I-3:** a login with no `comm` USAGE, and a NOBYPASSRLS login.

**Labels:**

- **CONFIRMED:** reproduced, or proven from the code path.
- **PLAUSIBLE:** reasoned, not reproduced.

I did not repeat P1-CRM-REVIEW findings that have since been fixed. I checked their fixes where they touch this scope (see "Verified OK").

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| Important | 4 |
| Minor | 10 |

**No Critical issue was found.** I found:

- no path that retries or re-queues `UNKNOWN_ACCEPTANCE`;
- no double send in campaign chunks, resends, remainders, workflow triggers or fallbacks while the code runs as designed;
- no open redirect and no token forgery in tracking;
- no sanitizer or preview escape;
- no snapshot AAD misuse;
- no CSV-injection gap;
- no secret or address in logs.

The `comm-claims.ts` rewrite matches its contract and its tests (details under Verified OK).

The four Important findings:

1. The tenant claim path reads `comm.attempt` on the restricted tenant login, which the G-W1 ruling says must never get the comm reader grant. Every "both RLS modes" end-to-end run passed only because it granted exactly that.
2. A send-intent recipient address is not bound to the record it names. Attaching any visible record bypasses a manual **Do not Email** on the lead that really owns the address. An API key can also email any lead's template fields to any address.
3. The routed legacy path, used when a workspace is moved to SES, ignores `scheduledAt` and runs outside the caller's transaction. Legacy drip steps and delayed fallbacks go out at once, and a rolled-back caller still sends.
4. The two "can this login read `comm`?" probes start with `to_regclass('comm.…')`, which raises instead of returning false. A missing grant then stops reputation evaluation (the main P3 safety guard) completely, instead of degrading it as the code intends.

---

## Important

### I-1. Tenant claim, eligibility, payload, release and outcome read `comm.attempt` on the restricted tenant runtime login. Under the G-W1 ruling that login has no comm access, so all tenant sending fails once `ENFORCE_TENANT_RLS=true`. The only way the tests got around it was the forbidden grant. (CONFIRMED: code path, plus a native probe)

**Where:**

- `src/lib/server/comm-operation-support.ts:356-362`: `withTenantWorkerTransaction` calls `withTransaction`. With `ENFORCE_TENANT_RLS=true` that runs on `getRuntimePool()`, the `TENANT_DATABASE_URL` login (`src/lib/db/transaction.ts:30-32`).
- `comm-operation-support.ts:395-403`: `attemptEvidenceForRow` selects from `comm.attempt` / `comm.attempt_result` on that client.
- It is called from:
  - `comm-claims.ts:251` (`claimTenant`), `:330` (`withFencedRow` → eligibility, payload, release);
  - `comm-outcomes.ts:115-120` (tenant outcome);
  - `comm-outcomes.ts:132-137` (reconcile).
- The tests:
  - `scripts/comm-wpj-send-intent-e2e.ts:175-181`;
  - `scripts/comm-campaign-execution-e2e.ts:237`;
  - `scripts/comm-campaign-ab-resend-e2e.ts:246`;
  - `scripts/automation-engagement-e2e.ts:246`.

  Each runs `comm_admin_grant_crm_reader(<runtime login>)` before its `ENFORCE_TENANT_RLS=true` pass.
- The ruling: P2 LEDGER WP-O entry, G-W1. The restricted tenant login must **not** receive the comm reader grant, and "any tenant-path read of `comm.*` found later is a bug". `comm.attempt` has the policy `comm_read … using (true)`.

**Reproduced on the disposable cluster:**

- A NOBYPASSRLS login with public SELECT and `app.tenant_id` set reads `"CommunicationOutbox"` normally.
- `select … from comm.attempt where "tenantId" = 't1'` on that login fails with `ERROR: permission denied for schema comm`.
- `pg_policy` on `comm.attempt` shows `comm_read | r | true`.

**Failure scenario:**

1. Phase F turns on `ENFORCE_TENANT_RLS=true` with the runbook's B2-6 grants. The comm reader is withheld from the tenant login, per G-W1.
2. With `COMM_TENANT_DISPATCH_ENABLED=true`, every `claimTenant` throws 42501. The service's claim call fails, and no tenant email is ever claimed.
3. QUEUED tenant rows age out, and their credits stay RESERVED until expiry.
4. The tempting operator fix is to grant the reader role. That reopens G-W1: any tenant-context code path can read every workspace's `comm.attempt` rows, which hold recipients and provider ids.

It fails closed (no double send). But the evidence recorded as "both RLS modes PASS" for WP-J, WP-3F, WP-3I and WP-3N does not hold under the ruled configuration.

**Suggested fix:**

- Read attempt evidence for TENANT rows on the owner pool. Options:
  - a small `comm` SECURITY DEFINER function `comm.attempt_evidence(tenant_id, outbox_id)` that returns only that message's rows; or
  - the projection's pattern: an owner connection plus `set_config('app.tenant_id')`, as `decideTenant` already does.
- **Or** add real tenant policies on `comm.attempt` and `comm.attempt_result` (`"tenantId" = current_setting('app.tenant_id', true)` for TENANT scope, no PLATFORM rows) and grant only those. This is the phase F item already noted.
- Then rerun the four end-to-end scripts **without** granting the reader role to the runtime login, and add an assertion that it has no `comm` USAGE.

### I-2. A send-intent recipient address is not tied to the record it names. That gives a Do-not-Email bypass for manual flags, an API-key data disclosure and wrong timeline attribution. (CONFIRMED from the code path)

**Where:**

- `src/lib/server/comm-send-intent.ts:187`: each recipient is `{ to, record? }` with no relation enforced between them.
- `comm-send-intent.ts:411-427`: `loadRecord` loads the record through the actor's scope, or workspace-wide for WORKFLOW, API_KEY and CAMPAIGN.
- `comm-send-intent.ts:640` and `:740`: eligibility is evaluated with `entity: record`.
- `src/lib/server/contact-flags.ts:88-94`, `doNotEmailFact`:
  - when a record is given, only **that record's lead** flag is read;
  - the address-wide lead lookup (line 92) runs only when there is **no** record (`!flags && …`);
  - `recipientOptedOut` covers only preference-link unsubscribes.

  Manual Do not Email set by a user, and the auto flags from unsubscribe, bounce and complaint, live on `Lead.doNotEmail`. Bounces and complaints are also suppressions, so they stay blocked. Manual flags are not.
- The same `doNotEmailFact` serves the legacy B10 enqueue and claim (`communications.ts:1197`, `:1624`), so the routed and legacy paths behave the same way.

**Failure scenarios:**

1. **Manual Do not Email bypass:**
   - Lead A (`ravi@x.com`) has Do not Email set manually after a phone request.
   - A user sends `POST /api/communications/messages` with `{to: "ravi@x.com", record: {LEAD, <lead B>}}`, where lead B is any lead they can see without the flag.
   - The flags of B are read (false), the address check is skipped, and the email to Ravi is accepted at intent and at claim.
   - The same happens without intent whenever duplicate leads share an address and the campaign or automation targets the unflagged duplicate. The coordinator's "manual flags per lead" ruling covers duplicates, but not an **arbitrary** pairing of `to` and `record`.
2. **API key scope escalation:**
   - An API key with only `communications.send` posts to `/api/v1/communications/messages` with `to: attacker@…`, `record: {LEAD, <id>}` and an approved template that prints lead fields.
   - System actors render every standard field (no field permissions, `variableValues` line 445). The lead's data is emailed to the attacker.
   - The key needs no `leads.read`. It does need lead ids and a suitable approved template.
3. The timeline then files an email to a stranger's address on lead B's history, and attribution and engagement triggers act on lead B.

**Suggested fix:**

- When `record` is present, require `normalize(to)` to equal the normalised email of the record's lead (an opportunity reads its linked lead), or fill `to` from the record server-side. Refuse a mismatch with `RECIPIENT_RECORD_MISMATCH`. Apply this in WP-J and in the legacy enqueue.
- Independently, make `doNotEmailFact` also check address-wide manual flags when a record is given: `flags?.doNotEmail || leadsWithAddress(…, onlyFlag doNotEmail)`. Do this if the owner wants "Do not Email blocks this person" rather than "this lead row". It matches WP-3D's stricter audience rule ("one opted-out record blocks the whole address").

### I-3. The routed legacy path (workspaces moved to SES by WP-N) ignores `scheduledAt` and commits outside the caller's transaction. Legacy drip steps and delayed fallbacks are sent immediately, and a rolled-back caller still sends, or sends twice on retry. (CONFIRMED for `scheduledAt` from the code path; PLAUSIBLE for the rollback double send)

**Where:**

- `src/lib/server/communications.ts:1211-1250` (`queueRoutedEmail`): `input.scheduledAt` is never read. `LegacyEmailForIntent` has no such field (`comm-email-routing-send.ts:114-137`), and WP-J has no "not before". The LEGACY insert, by contrast, uses `input.scheduledAt || now` as `nextAttemptAt` (`communications.ts:1055`).
- `createSendIntent` opens its own `withTransaction` connections. The caller's `client` (`queueRoutedEmail(..., client)`) is used only for fatigue and deferral reads.
- Callers that pass a delay or a transaction:
  - `marketing-communications.ts:651-690`, the legacy campaign launch: DRIP steps with `scheduledAt = now + delayMinutes`, inside a per-recipient transaction, no idempotency key;
  - `communications.ts:1797-1803`, the B10 final-failure fallback with `delayMinutes`.

**Failure scenario:**

1. A workspace on `SES` routing launches a legacy EMAIL drip campaign. Steps at +0, +2 days and +5 days are all accepted as intents now and sent within seconds. This is allowed while `COMMUNICATIONS_EMAIL_CAMPAIGNS` is off; `marketing-communications.ts:85` refuses only when it is on.
2. In the same launch transaction, a later statement fails, for example the recipient-row update or a step on another channel.
   - The transaction rolls back the `MarketingCampaignRecipient` slot.
   - The already-committed intents stay QUEUED and are sent.
   - The next launch pass finds no slot, queues the person again with no idempotency key, and the person gets duplicates.
3. Pool pressure: each routed call needs a second pool connection while the caller holds one. Under concurrency this is the classic pool self-deadlock (PLAUSIBLE).

**Suggested fix:**

- Carry `scheduledAt` into the intent, as an optional `notBefore` that becomes `nextAttemptAt` and is bounded by the TTL. Until then, refuse routed messages with a future `scheduledAt` (`DEFERRED`, as `routedStepDeferral` does).
- Give routed legacy producers a deterministic idempotency key, for example `mc:<campaign>:<entity>:<step>` or the fallback's source outbox id.
- Document, or enforce, that the routed path must not be called inside a transaction that can still roll back afterwards. Alternatively, write the intent through the caller's client.

### I-4. The comm readability probes in reputation and credit reconciliation raise instead of returning false. A missing comm grant takes the whole reputation guard down rather than degrading it. (CONFIRMED: native probe plus code path)

**Where:**

- `src/lib/server/comm-reputation.ts:242-246` (`inboxReadable`), called first in `ingestProjectedEvents` (`:254`), which `evaluateCommunicationReputation` awaits before any tenant is evaluated (`:656-658`).
- `src/lib/server/comm-credit-reconcile.ts:138-140`.

Both start with `to_regclass('comm.…') is not null and has_schema_privilege(…)`. The coordinator's CASE fix (`comm-reputation.ts:780-789`) checks USAGE before `to_regclass`, so it is safe; these two are not.

**Reproduced:**

- A login with no USAGE on an existing schema `comm`.
- `select to_regclass('comm.provider_event_inbox') is not null and has_schema_privilege(...) and has_table_privilege(...)` fails with `ERROR: permission denied for schema comm`.
- `to_regclass` itself raises, because `LookupExplicitNamespace` checks the ACL even with `missing_ok`.

**Failure scenario:**

1. The runbook says hardening must be followed by re-running `comm_admin_grant_crm_reader('crm_app')` (B2-6). Hardening therefore removes it.
2. If that step is missed, or `harden-db-roles.sh` is re-run later, `communications.evaluateReputation` throws every 5 minutes before evaluating any tenant.
3. As a result there is no warn, restrict or pause, and no warm-up doubling.
4. The intended path, `eventsRead === null` → warn and "rates use accepted volume only", is dead code. P3-01 records WP-3K as the remaining guard for the shared SES account.
5. The daily credit reconciliation throws the same way instead of skipping the attempt comparison.

**Suggested fix:**

- Use the same CASE form in both places:
  1. `pg_namespace` row exists;
  2. `has_schema_privilege(…'USAGE')`;
  3. only then `to_regclass`;
  4. then `has_table_privilege`.
- Add a unit test with a login lacking USAGE, like the WP-M fix.
- Consider surfacing "reputation inputs incomplete" on Email health.

---

## Minor

### M-1. Tenant `release` is allowed after the payload was handed out (M-10 is platform only). (CONFIRMED from code; mitigated by 0183)

**Where:** `comm-claims.ts:483`. `PAYLOAD_CONSUMED` is checked only for `row.scope === "PLATFORM"`. Tenant payloads can be fetched any number of times per claim; they are refused only once an attempt exists (`:409`).

**Scenario:** a buggy or duplicated sender fetches the tenant snapshot, releases, and still calls SES without first inserting its attempt. A new claim then sends the same message again.

With the service writing its attempt before the provider call, the 0183 fence refuses the stale attempt, so this needs a second bug to cause harm.

**Fix:** record a `payloadHandedOutAt` (or reuse a claim-scoped marker) on tenant rows too, and refuse release after it, as for platform rows.

### M-2. Late acceptance on an expired `UNKNOWN_ACCEPTANCE` tenant message clears the manual flag but leaves the credits HELD for good. Tenant rows have no console resolution. (CONFIRMED from code)

**Where:**

- `comm-projection.ts:499-510`: `answered` → `needsManualDecision = false`, with no `settleTenantCredits` or `resolveHold`;
- `platform-comm-resolution.ts:214`: `TENANT_SCOPE_NOT_SUPPORTED`;
- `comm-rows.ts:282-285`: a HELD reservation leaves only through `MANUAL_TREATED_AS_FAILED`.

**Scenario:**

1. An UNKNOWN tenant message expires: EXPIRED, HELD, flagged.
2. A delivery event then arrives. The row records `acceptedAt` and the flag is cleared.
3. The reservation stays HELD forever:
   - the customer's balance is reduced;
   - the accepted message is never captured, so it is never billed;
   - nothing surfaces it except the reconciler's `AGED_HOLD`.

**Fix:**

- In the late-evidence branch, when the reservation is HELD, call `resolveHold(accepted)` in the same transaction.
- Schedule the tenant P1-4.7 action (already listed in the WP-J and WP-L reports).

### M-3. Intents are accepted and credits reserved while `COMM_TENANT_DISPATCH_ENABLED=false`. Such rows never expire, because tenant expiry is gated by the same flag. (CONFIRMED from code)

**Where:**

- `comm-send-intent.ts` has no dispatch-flag check;
- `comm-intent-jobs.ts:113`: tenant expiry runs only `if (settings.tenantDispatchEnabled)`.

**Scenario:** during the dark deploy or a rollout, a workspace gets `COMMUNICATIONS_EMAIL` before the dispatch flag is on. Users get 202 responses, their credits are RESERVED, and the rows sit QUEUED forever with credits locked.

**Fix:** either expire tenant rows regardless of the dispatch flag, or refuse at intent with a stable code (`TENANT_SEND_DISABLED`) while dispatch is off. Add the dispatch flag to WP-N's readiness list.

### M-4. One idempotency-key namespace for every entry point. (PLAUSIBLE)

**Where:**

- `CommunicationOutbox` unique (`tenantId`, `idempotencyKey`);
- campaign keys `cr:<runId>:<chunk>:<i>` (`communication-campaigns/execution.ts:142-153`);
- `classifyIntentRefusal("IDEMPOTENCY_KEY_REUSED") = RECONCILE` (`:129`);
- `linkChunk` links any row found by key (`communication-campaign-execution.ts:558-573`).

**Scenario:** a holder of an API key for the same workspace, who has learned a run id, pre-creates `cr:<run>:<n>:<i>` through `/api/v1/communications/messages`. The campaign chunk then gets `IDEMPOTENCY_KEY_REUSED`, RECONCILEs, and records the attacker's message as that recipient's campaign send. A real recipient is silently skipped.

**Fix:** prefix stored keys with the entry point (`API:`, `CAMPAIGN:`…) or refuse caller-supplied keys that start with reserved prefixes. In `linkChunk`, accept only rows whose `campaignRunId` matches or is null.

### M-5. The append-only lists are still not in sync. (CONFIRMED by grep)

**Where:**

- `scripts/db-setup-tenant-role-local.js:63` revokes UPDATE/DELETE on 3 of the 15 `APPEND_ONLY_TABLES` (G-W2, still open).
- `"CommunicationDomainCheck"` (0173:310-313, an append-only trigger) is in none of the five lists, so the app login keeps UPDATE, DELETE and TRUNCATE privileges on it. The trigger refuses them anyway.

**Fix:**

- Drive the tenant-role script from `APPEND_ONLY_TABLES`, as already planned.
- Add `CommunicationDomainCheck` to `db-migrate-local.js`, `harden-db-roles.sql`, `check-db-roles.sql` and `db-restricted-login-smoke.ts`.

### M-6. "I unsubscribed by mistake" can lift UNSUBSCRIBE suppressions the person did not create. (PLAUSIBLE)

**Where:** `comm-preferences.ts:606-607` and `:705-709`.

- `canUndo` is true when the only evidence is an `UNSUBSCRIBE` suppression (`ownOnly` is `every` over an empty list).
- The undo then revokes **every** active `UNSUBSCRIBE` suppression for the address hash. That includes rows the 0181 migration converted from legacy free-text reasons matching `UNSUBSCRIBE|OPT_?OUT|STOP` (0181:465/492), which may have been entered by staff.

**Fix:** lift only suppressions whose source is the recipient (`source in ('LEGACY_LINK', 'PREFERENCE')` or created by this token's opt-out event), and compute `canUndo` from those.

### M-7. Reply-To confirmations can be cycled to send platform-domain mail to arbitrary addresses. (PLAUSIBLE)

**Where:** `comm-senders.ts:950-952`. The cap counts only live (PENDING or CONFIRMED) rows, and `revokeReplyTo` frees the slot. Throttling is per address (`replyToResendSeconds`), not per workspace per day.

**Scenario:** a Tenant Admin requests, revokes and re-requests with new addresses. Each request sends a system email from Unnatify's platform identity to the address.

**Fix:** add a per-workspace daily cap on confirmation sends (and an audit-based alert).

### M-8. Clock use in leases. (CONFIRMED from code; no double send because idempotency keys hold)

**Where:**

- `communication-campaign-execution.ts:361`: lease liveness `leaseUntil > Date.now()` compares the DB-set lease (`now() + …`) with the app clock;
- `comm-domain-provisioning.ts:304`: the provisioning claim fence uses the app clock (`new Date()`), where P1 fences use the database clock.

**Scenario:** with app-to-DB clock skew, a second worker takes over a run while the first is still inside `createSendIntent`. Fixed chunk keys and the concurrent-duplicate path prevent a second send, but the result is a spurious RECOVERED chunk and wasted work.

**Fix:** compare against `clock_timestamp()` in SQL, as WP-5 does.

### M-9. The budget cap is checked only when a chunk is sized, never inside the intent transaction. (PLAUSIBLE)

**Where:**

- `communication-campaign-execution.ts:456` (`runBudgetRemaining` in `prepareChunk`);
- `communication-campaign-followups.ts:75`;
- each run is locked separately, and `comm-send-intent.ts` does not recheck the budget.

**Scenario:** two runs of one budget family (for example a remainder and a resend, or two workers on different runs of the family) size chunks concurrently. Their combined spend can exceed the per-run budget (P3-12) by up to one chunk (100 credits).

**Fix:** take a family-level advisory lock while sizing and dispatching, or recheck the family spend inside transaction C (pass the budget root through the `campaign` field).

### M-10. A later LINK_BURST cannot undo engagement triggers that already fired. (CONFIRMED from code; accuracy only)

**Where:** `comm-tracking.ts:230-240` flags earlier clicks as automated and deletes their attribution touches. `automation-engagement.ts` may already have processed the first click as human-like and started the "clicked" automation.

**Fix:** delay click triggers by the burst window (a few seconds past `recordedAt`) in the engagement cursor's settle window, or document it next to the "opens are estimates" caveat.

---

## Verified OK

**`comm-claims.ts` rewrite**, checked against its header contract, `comm-rows.ts`, the contracts and its tests:

- **Discovery:** owner-pool ids only, bounded (pool = batch × factor; at most 25 per tenant and 200 tenants), with fair interleaving.
- **Per-candidate claim:** a short transaction with `for no key update skip locked` and the exact due predicate.
- **`settleBeforeClaim`:**
  - open attempt → `UNKNOWN_ACCEPTANCE`;
  - the current claim's recorded result is applied;
  - acceptance from any generation → SENT;
  - a recorded UNKNOWN from any generation → `UNKNOWN_ACCEPTANCE` (RELEASE-1).
- **Order after settling:** eligibility, then budget, then claim, with the lease set from the database clock.
- **Fence:**
  - `withFencedRow` checks the fence on `row.dbNow`;
  - an earlier generation's unresolved attempt → `UNKNOWN_ACCEPTANCE_OPEN` for eligibility, payload and release;
  - the tenant lookup requires SENDING plus the claim id.
- **Platform payload:** once per claim (`payloadConsumedAt`), refused after any attempt for this claim, expired → EXPIRED.
- **Tenant payload:**
  - the snapshot is read through `readSentSnapshotForDispatch`;
  - snapshot id and SHA-256 must equal the row's;
  - the From address must equal the stored SES sender's;
  - there must be exactly one To, equal to the row's recipient.
- **Release:**
  - refused for any attempt of this generation (`UNKNOWN_ACCEPTANCE_OPEN` / `ATTEMPT_RECORDED`) and for a consumed platform payload (M-10);
  - an expired row → EXPIRED;
  - otherwise QUEUED with claim and lease cleared, the attempt given back and a short delay.
- **Tests:** the release, WP-5, review-fixes and route tests pass.

**0183 fence:**

- SECURITY DEFINER in schema `comm` with a fixed `search_path`, EXECUTE revoked from PUBLIC, ENABLE ALWAYS;
- `FOR SHARE` on the message row, the DB clock, and TENANT rows required to be COMM_SERVICE;
- an install guard refuses an owner that can't read past row security;
- re-applying it is a no-op.

**Migrations:**

- the full chain applies on PG16;
- every one of `0179`–`0203` re-applies cleanly in a single transaction;
- new tables are granted to `crm_app` only, with no PUBLIC grant and no `ALL`.

**`UNKNOWN_ACCEPTANCE`:**

- never re-queued by claim, eligibility, outcome, release, reconcile or the campaign pause/cancel paths, which cancel only QUEUED rows under a skip-locked row lock;
- automation fallbacks skip it (`SKIPPED_UNCERTAIN`, re-checked at fire time).

**Send intent (WP-J):**

- three phases; phase C re-checks the gate, the sender (including the routing-rule version), the configuration set, eligibility, then allowance, then the bulk reservation, then the insert, all or nothing;
- snapshots are expired on any failure;
- ad-hoc HTML is refused;
- List-Unsubscribe plus a visible footer for marketing;
- Do not Email is checked at intent (phases A and C) and at claim, and on the legacy enqueue and claim (subject to I-2).

**Credits:**

- the ledger lock comes first, with a lock-held proof;
- the bulk reservation is all or nothing with replay idempotency;
- a bucket CHECK backstop and an append-only journal;
- `settleTenantCredits` maps SENT → capture, UNKNOWN → hold, a pre-acceptance failure → release; HELD is never released blindly.
- **Lock order:**
  - intent: allowance lock, then ledger lock, then new rows;
  - claim, outcome and cancel: row lock, then ledger lock;
  - pause/park: the bulk UPDATE runs before any ledger lock.

  No cycle found.

**Campaign execution:**

- chunk membership and order are frozen before the intent, with fixed per-recipient keys;
- crash recovery records what exists and never re-picks;
- a concurrent duplicate falls back to `existingByKey`;
- the SPLIT path uses the exact per-recipient keys;
- pause parks rows, then cancels them through the claim-safe writer; resume rechecks approval;
- remainders draw only from HELD rows, and resends are new runs.

**Tracking:**

- AES-256-GCM tokens with an AAD that binds kind and key id, under their own derived key;
- the redirect happens only for that tenant's COMM_SERVICE MARKETING message, and only to a catalogued, TRACKED, scheme/host/port/path match; anything else is a 404 page;
- HEAD records nothing; logs carry fixed codes only;
- `COMM_CLICK_TRACKING` defaults to `off`.

**Preference tokens and unsubscribe:**

- encrypted, rotatable, expired tokens can only opt out, two-year hard maximum;
- GET never changes anything;
- one-click is idempotent under a per-subject advisory lock;
- Do not Email is set on every lead with that address;
- undo affects only RECIPIENT opt-outs (but see M-6).

**Sanitizer and previews:**

- strict tag, attribute and scheme allowlists, https-only images, a CSS deny list, two passes;
- the builder preview uses `sandbox=""`, a CSP meta, inert links and blocked images;
- the history modal removes token links and URL attributes and loads nothing remote.

**Snapshots:**

- G5 v2 envelope with an AAD that binds the tenant and the messageRef;
- the hash is over the plaintext canonical JSON;
- any mismatch fails closed.

**From display name:** the DB refuses control characters and `<>"\@`; the tenant adapter RFC-2047-encodes non-ASCII names.

**CSV:**

- `csvQuotedCell` and `datasetCsv` in the analytics export (rate-limited, audited), the WP-M email reports and the import row report;
- aggregates only, with no addresses.

**Dark by default:** `COMM_TENANT_DISPATCH_ENABLED` and `COMM_TENANT_SEND_ENABLED` are false, `COMM_REPUTATION_ENFORCE=observe`, `COMM_CLICK_TRACKING=off`.

**DNC routes:**

- module write level enforced by the path-prefix rule in `auth.ts`;
- field permission checked per flag;
- record scope applied;
- batches of 200 with history and audit.

**P1 review fixes in scope:**

- I-1: a late hard bounce or complaint on a closed message suppresses, platform and tenant. The tenant path also sets Do not Email, inside a savepoint.
- M-2, M-4, M-5 and M-9 are as described in the P1 LEDGER.
- The console refuses tenant rows, live leases and recorded acceptance.
