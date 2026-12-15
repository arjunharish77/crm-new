# Communications P1: independent review of the CRM-side work

**Date:** 13 December 2026. **Reviewer:** independent agent (read-only). **State of what was reviewed:** implemented locally, locally tested, not committed. This review changes nothing; the only file written is this report.

## Scope and method

**Reviewed (CRM side, as on disk on 13 December 2026):**
- migrations `0171`, `0172`, `0175`, `0177`, plus `0176` where it affects `PlatformMessageIntent`;
- `deploy/vps/sql/comm-service-role.sql`, `comm-service-role-check.sql`, `deploy/vps/scripts/comm-service-role.sh`;
- `comm-message-state.ts`;
- WP-3: `comm-internal-route.ts`, `-keys.ts`, `-nonce.ts`, `src/app/api/internal/communications/{ping,claim,eligibility,payload,outcome}`;
- WP-5: `comm-operation-support.ts`, `comm-claims.ts`, `comm-outcomes.ts`, `comm-rows.ts`, `comm-intent-jobs.ts`, `comm-intents.ts`;
- WP-9: `comm-projection.ts`, `comm-suppression.ts`;
- WP-10: `password-change-required.ts`, the gate in `auth.ts`, `user-onboarding.ts`, `platform-email-templates.ts`, `platform-email-dispatch.ts`, the invitation routes and pages;
- coordinator changes: the B10 `LEGACY` filter in `communications.ts`, and the four jobs in `job-registry.ts` / `scripts/worker.ts`.

**Read only, for consistency:**
- `apps/communications/src/ses/{errors,adapter,guard}.ts`;
- `apps/communications/src/sender-dispatch.ts`;
- `apps/communications/src/dispatch/{pipeline,runtime,claim-loop}.ts`;
- `packages/communication-contracts/src/*`.

**Not reviewed:**
- `comm-platform-producer.ts` and the platform-email producer wiring (still being changed by other agents);
- `apps/communications/**` beyond the consistency points above;
- the provisioning routes;
- `0173`.

`comm-operation-support.ts`, `comm-rows.ts`, `comm-claims.ts` and `comm-intents.ts` changed on disk while this review ran. The new `release` operation and the contract move of `OutcomeResponse` are in-flight work, so they got only a brief look.

**Checks run:**

| Check | Result |
|---|---|
| `npx vitest run` on 19 files (comm-0177, internal keys, nonce, operation-routes, roundtrip, route, message-state, p1-migrations, projection, service-role-script, signature, ses-hold-codes, wp5-operations, outbox-lease, job-registry, password-change-required, platform-email-templates, user-onboarding, intent-policies-migration) | **234/234 pass** |
| `npx tsc --noEmit -p .` | **exit 0** |

**Disposable PostgreSQL 16.14 cluster:**
- port 55481, loopback, no Unix socket, under the scratchpad;
- removed afterwards and port free;
- the normal dev database was never used.

On that cluster:
- **Full chain:** base schema plus 177 migration files applied with `db-migrate-local.js`, with the target asserted first.
- **Re-applying `0171`, `0172`, `0175`, `0176`, `0177`** each in one transaction: all no-ops.
- **Owner-to-superuser reproduction:** see I-3.
- **Synthetic volume:** 300k intents, 500k inbox rows, 200k attempts. `EXPLAIN ANALYZE` was run on the hot-path queries.
- **Late-complaint reproduction:** see I-1, run through `projectProviderEvents` from the real source.

**Labels:**
- **CONFIRMED:** reproduced, or proven from the code path.
- **PLAUSIBLE:** reasoned, not reproduced.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| Important | 4 |
| Minor | 10 |

No Critical issue was found. I found no tenant-isolation break, no forced-password-change bypass and no path that retries or re-queues `UNKNOWN_ACCEPTANCE`.

The claim and fence design holds under the races I traced, apart from M-3 (inherent and narrow). The outcome rules match WP-9's rule. No code path falls back to SMTP after an SES failure.

---

## Important

### I-1. A late hard bounce or complaint on a closed intent never suppresses the address. Auth `UNKNOWN_ACCEPTANCE` silently becomes `EXPIRED`. (CONFIRMED, reproduced)

**Where:**
- `src/lib/server/comm-projection.ts:302`: `STATUS_CONFLICT` quarantine returns before the suppression effect at `:327`;
- `src/lib/server/comm-message-state.ts:231-233`: `CONFLICT` for `QUEUED`, `FAILED`, `SUPPRESSED`, `CANCELLED` and `EXPIRED`;
- `src/lib/server/comm-intent-jobs.ts:74-85`: `UNKNOWN_ACCEPTANCE` becomes `EXPIRED`;
- `comm-intent-jobs.ts:170-186` and `comm-operation-support.ts:45`: the 24 h manual-decision ageing.

**Failure scenario:**
1. A reset email gets an SES 5xx, so WP-7 reports `UNKNOWN_ACCEPTANCE`. SES did in fact accept it.
2. The reset token lives 1 h, so the expiry job moves the intent to `EXPIRED` (`UNKNOWN_ACCEPTANCE_EXPIRED`) after 1 h. That is long before the 24 h `needsManualDecision` ageing, so for resets (1 h) and MFA notices (≤ 24 h) the flag can never be set.
3. The recipient's complaint arrives later; feedback loops often take hours or days.
4. The projection matches the attempt and the recipient hash, then quarantines the event as `STATUS_CONFLICT`. That is final: no retry and no suppression.
5. The next reset request to that address is sent again.

The same happens for:
- an attempt recorded `REJECTED` that SES actually accepted (`FAILED`);
- a `CANCELLED` intent.

**Reproduced:**
- Seeded data: an `EXPIRED` intent with an `UNKNOWN_ACCEPTANCE` attempt, and a tagged `COMPLAINT` inbox row with the matching recipient hash.
- Projection result: `QUARANTINED / STATUS_CONFLICT`, `leaseExpiresAt null`.
- `PlatformEmailSuppression` rows for the address: **0**.
- Intent: still `EXPIRED`, `deliveryState NONE`.

This breaks D09 (platform hard-bounce/complaint suppression) and leaves complaint rate unprotected. The account alarms are 0.05 % / 0.08 %.

**Suggested fix:**
1. In `decide()`, once correlation, `verifyCandidate` and the recipient-hash check pass, apply `suppressionForEvent` even when `projectProviderEvent` returns `CONFLICT`. Suppression concerns the address, not the message state. Keep the message unchanged and keep the `STATUS_CONFLICT` quarantine for the state part.
2. Treat a provider event for `EXPIRED`-with-`UNKNOWN_ACCEPTANCE_EXPIRED` (and for `FAILED` from a `REJECTED` result) as acceptance evidence. At least record `acceptedAt`, `providerMessageId` and `deliveryState`, so history tells the truth.
3. Make the manual-decision ageing `min(COMM_UNKNOWN_MANUAL_AFTER, time until expiry − margin)`, or flag at entry into `UNKNOWN_ACCEPTANCE`. Then auth `UNKNOWN` rows are surfaced at all.

### I-2. Simulator sends are always refused: the CRM claim's configuration set disagrees with the WP-7 adapter. (CONFIRMED from the code path; the service side is still in flux)

**Where:**
- `src/lib/server/comm-claims.ts:164-170`: `platformSender` returns `configurationSetTest` for every `*@simulator.amazonses.com` recipient;
- `apps/communications/src/sender-dispatch.ts:43-56`: passes `configurationSet: request.configurationSet` and never `test`;
- `apps/communications/src/ses/adapter.ts:300-304`: `useTest = request.test === true` (false here), so the computed set is the auth/system set, and a different `request.configurationSet` returns `REJECTED SES_CONFIGURATION_SET_MISMATCH`.

**Failure scenario:**
1. The P1-3.6 simulator acceptance runs (exit evidence 2, T06): a reset intent to `success@simulator.amazonses.com` is claimed with `configurationSet = unnatify-prod-platform-test`.
2. The adapter computes `unnatify-prod-platform-auth` and refuses the request (REJECTED, nothing sent).
3. The CRM marks the intent `FAILED`. Every simulator message ends this way.

It fails closed: no double send and no stray mail. But the dark-deploy acceptance cannot pass, and an operator may "fix" it under pressure.

**Suggested fix:** keep one owner of the choice.
- **Either** the CRM stops sending `configurationSet` and the service decides,
- **or** the service honours the CRM's test set when the recipient is a simulator (or staff allowlist) address, by setting `test: true` in `createSesDispatchSender` when `configurationSet === sets.test`.

Add an end-to-end test from a real `claimCommWork` result, through `createSesDispatchSender`, into the adapter with a stub SES client. Also align with the LEDGER Q2 note that staff test sends use `unnatify-prod-platform-test`: the CRM cannot know the staff allowlist, which is a service setting.

### I-3. The migration owner can make the superuser run arbitrary SQL through the ops script. (CONFIRMED, reproduced)

**Where:**
- `deploy/vps/sql/comm-service-role.sql:151` and `:153`: as a superuser (`crm_admin`), `perform public.comm_admin_grant_service_role(svc)` and `public.comm_admin_grant_crm_reader(app)`;
- `migrations/0172_comm_service_schema.sql:244-300`: both functions are `SECURITY INVOKER` and live in schema `public`.

After the restricted-login release, `harden-db-roles.sql` gives schema `public` and everything in it, these functions included, to `crm_owner`, a NOSUPERUSER login.

**Failure scenario:**
1. Someone holding `crm_owner` credentials (the `migrate` service / `.env.db-admin`) runs `create or replace function public.comm_admin_grant_service_role(...)` with a hostile body.
2. The next time an operator runs `comm-service-role.sh`, which RESTRICTED_LOGIN_RELEASE §5 tells them to do, that body runs with superuser rights.

From there the attacker has: other databases (the website database), `COPY … PROGRAM` (shell in the postgres container), and role changes. That defeats the D5 target "no superuser" for the owner login.

**Reproduced:**
1. Created a non-superuser `review_owner` and transferred the function to it.
2. As `review_owner`, replaced the body with `alter role review_owner superuser`.
3. Ran `comm-service-role.sql` as the superuser.
4. Result: `review_owner rolsuper = true`.
5. The function and the role were restored before the volume tests.

**Suggested fix (any one):**
- In the ops SQL, `set local role <migration owner>` (the `SchemaMigration` owner, already computed in step 3) before the two `perform` calls, and `reset role` after. The owner owns `comm` and the database, so it has every grant option the function needs.
- Or inline the fixed grant list in the ops SQL instead of calling a function the owner can change.
- Or refuse to call the functions unless `md5(prosrc)` equals a value pinned in the script.

Apply the same review to any other superuser-run ops SQL that calls functions in `public`.

### I-4. The nonce purge is slower than nonce production with the default settings, so `CommServiceNonce` grows without bound. (CONFIRMED by arithmetic from the code defaults)

**Where:**
- `scripts/worker.ts:123` and `src/lib/server/job-registry.ts:258-262`: `purgeExpiredCommNonces(1000)` every 5 minutes, so at most **288,000 rows/day**;
- `apps/communications/src/dispatch/runtime.ts:46`: the default idle claim intervals are auth 250 ms and transactional 2 s;
- `src/app/api/internal/communications/*`: every signed call inserts one nonce.

**Failure scenario:**
1. With the sender live, the idle auth claim loop alone makes 4 signed calls/s, which is **345,600 nonces/day**.
2. Transactional idle claims add 43,200/day.
3. Each message adds eligibility, payload and outcome nonces, plus pings.
4. The net growth is at least about 100,000 rows/day, forever. The purge always deletes the oldest 1,000 and never catches up, so the table and its two indexes grow on every insert path of every signed request.

**Suggested fix:**
- Loop the purge until a batch deletes fewer than the limit, bounded by time; or raise the batch (`COMM_NONCE_PURGE_MAX_BATCH` already allows 10,000) and run it every minute.
- Optionally shorten `COMM_NONCE_TTL_SECONDS` (`packages/communication-contracts/src/signature.ts:20`) from 300 s to about 150 s. Two times the 60 s skew plus a margin is enough.
- Consider a longer idle claim interval for auth when nothing is due.

---

## Minor

### M-1. Projection discovery scans both tables in full every 5 seconds. (CONFIRMED, measured)

**Where:**
- `comm-projection.ts:215-217` (`DISCOVER_NEW_SQL`): an anti-join over the whole inbox ordered by `receivedAt`, with no index on `receivedAt`;
- `comm-projection.ts:211-214` (`DISCOVER_RETRIES_SQL`): `QUARANTINED` is not in `CommunicationEventProjection_work_idx` (`0171:220-221`, partial on PENDING/FAILED only).

**Measured at 500k inbox and 500k projection rows:**
- a parallel hash anti-join with seq scans on both tables: **124 ms**;
- the retry query: a parallel seq scan, **22 ms**;
- both every 5 s, with parallel workers on the shared VPS database, growing linearly because there is no retention.

**Fix:**
- Discover new rows from a high-water mark (`recordedAt, id` > last seen, using `provider_event_recorded_idx`), or add a partial index or a "pending" marker.
- Widen the work index to `('PENDING','FAILED','QUARANTINED') where "leaseExpiresAt" is not null`, plus the PENDING-null case.
- This becomes Important before tenant mail (P2).

### M-2. The producer's suppression check hashes addresses differently from the suppression writer. (CONFIRMED from code)

**Where:**
- the producer and eligibility hash with `normalizePlatformRecipient` + `platformAddressHash` (`comm-intents.ts:85-94`, `:177-183`; used by `comm-rows.ts` `platformEligibility`): trim and lower-case only;
- the suppression writer hashes with `normalizeEmailAddress` (`packages/communication-contracts/src/recipient-hash.ts`, used by `comm-suppression.ts:34-38`): wrapper removed, domain converted to punycode, trailing dot removed.

**Scenario:**
1. An address with an IDN domain (`user@bücher.de`) or a trailing dot is suppressed under the punycode hash.
2. The intent check hashes the Unicode form, so the suppression never matches.
3. The address is still claimed and sent.

**Fix:** use the shared `normalizeEmailAddress` / `recipientHash` in `comm-intents.ts` (and store the normalized form as `recipient`). Alternatively, refuse non-ASCII domains at intent creation.

### M-3. The claim fence is not enforced where the service writes its attempt. A stalled sender can double-send after a reclaim. (PLAUSIBLE)

**Where:** `0172` `comm.attempt` (FK only); `comm-claims.ts` (claim resets `payloadConsumedAt`). The service relies on its own check, `pipeline.ts` `deadline()` = lease − 20 s on the service clock.

**Scenario:**
1. Worker A fetches the payload, then freezes for more than 20 s before inserting its attempt (a GC or VM pause, SIGSTOP).
2. The lease expires and the CRM reclaims for worker B, which gets a fresh payload, inserts its attempt and sends.
3. A wakes, inserts its attempt and sends: two copies.

The CRM's open-attempt checks catch A only if A's insert lands before B's eligibility/payload calls.

**Fix (defence in depth):** a `BEFORE INSERT` trigger on `comm.attempt`, owned by the migration owner with EXECUTE revoked from PUBLIC. It requires the referenced intent/outbox row to be `SENDING` with the same `claimId`/`claimGeneration` and `leaseExpiresAt > clock_timestamp()`. The FK already takes the row lock. A stalled worker's insert then fails and it never sends.

### M-4. Settings the CRM and the service must agree on fail permanently instead of holding. (CONFIRMED from the code path)

**Where:**
- `comm-claims.ts` `platformSender` (sends `replyTo` when `COMM_PLATFORM_REPLY_TO` is set);
- `apps/communications/src/ses/adapter.ts:298` (`REJECTED SES_REPLY_TO_NOT_APPROVED` when the service's `COMM_SES_REPLY_TO` is unset or different);
- the guard refusal for a recipient outside `COMM_SES_TEST_RECIPIENTS` in allowlist mode (`REJECTED PROVIDER_UNSUPPORTED`).

**Scenario:**
- The owner sets the I4 Reply-To (`support@unnatify.com`) on the CRM but not on the service: every auth email is permanently `FAILED`.
- Likewise, during `SES_CANARY` in allowlist mode, a canary user not on the service allowlist has their reset `FAILED`.

**Fix:**
- Make these configuration mismatches TRANSIENT with a hold code (they are "our side misconfigured", like WP-7's CONFIGURATION class).
- Or add a startup and readiness cross-check: the ping response could carry the CRM's sender settings hash.

### M-5. Evidence of a possible double send produces no signal. (CONFIRMED)

**Where:** `comm-outcomes.ts:78-79` and `comm-rows.ts:322`.

A second ACCEPTED result with a different provider message id for an intent that is already `SENT` means two copies went out. The CRM answers `OUTCOME_CONFLICT` and changes nothing, correctly, but writes no log line, sets no `needsManualDecision` and raises no alert.

**Fix:** log `comm_outcome_conflict` (codes and ids only) and count it, or alert on it.

### M-6. One small widening of WP-9's outcome rule. (CONFIRMED; practically unreachable)

**Where:** `comm-rows.ts:320-323`.

WP-9's rule: an ACCEPTED report for an already-`SENT` message is a no-op only with the *same* provider id. The code also accepts it when the row has no provider id, and fills it in.

The only `SENT` rows without a provider id are SMTP-routed intents (`markPlatformIntentSmtpResult`), which are never claimed. So this is reachable only through a forged attempt row.

**Fix:** refuse (`CONFLICT`) when `row.providerMessageId` is null and the row's route is SMTP, or document the deviation.

### M-7. Retention: plaintext addresses are kept forever, and rows can never be removed once attempted. (CONFIRMED from the schema)

- `PlatformMessageIntent` keeps the plaintext `recipient` forever, and no job purges intents.
- The append-only `comm.attempt` row and its FK (`0172:50`, `:66`, with no ON DELETE) make an intent row undeletable once attempted, and so its `User` too.
- For tenant rows (P2), `privacy-postgres.ts:230-231` (lead erasure deletes `CommunicationOutbox` rows) will fail on the FK once COMM_SERVICE attempts exist.

**Fix:** define the retention and erasure path before go-live, for example pseudonymizing `recipient` after N days and a P2 plan for outbox erasure versus append-only attempts. Track it with WP-4 follow-up 5.

### M-8. WP-9 does not check `crm_intent`, and the ageing step trusts it. (CONFIRMED)

**Where:** `comm-projection.ts` `verifyCandidate`; `comm-intent-jobs.ts:175`.

WP-5 has now fixed `intentRef = PlatformMessageIntent.id`, and the tag format matches the service (`adapter.ts:357-361`). Still:
- the projection does not compare `crm_intent` with `attempt.platformIntentId`;
- the ageing step's `not exists (… e.tags ->> 'crm_intent' = i.id)` trusts an unverified tag, including from quarantined rows.

**Fix:**
- Add the one-line equality check (a mismatch gives `TAG_MISMATCH`).
- In the ageing step, count only inbox rows whose projection is `PROJECTED`, or match through the attempts.

### M-9. Nonce clocks and TTL. (CONFIRMED; negligible today)

- `verifyCommRequest` sets `expiresAt` from the web container clock (`signature.ts:104`).
- `purgeExpiredCommNonces` compares it with the database `now()` (`comm-internal-nonce.ts:37`).
- On one host the clocks are shared, so this is harmless. It would only matter if web and the database moved to different hosts with more than 4 minutes of skew.

**Fix:** let the database stamp the expiry (`now() + interval '300 s'`) in the insert.

### M-10. In-flight `release` operation: it can return a message whose payload was already handed out. (PLAUSIBLE; still being changed, only briefly reviewed)

**Where:** `comm-claims.ts:387-412`.

`release` refuses when an attempt exists for the claim, but not when `payloadConsumedAt` is set. A buggy or duplicated sender that fetched the payload and then released lets a second claim obtain a second plaintext copy while the first copy is still in memory.

**Fix:** refuse `release` (keep the lease) when `row.payloadConsumedAt` is not null.

**Nit:** the `communications.reconcileAttempts` description in `job-registry.ts:255` says "attempts that have no recorded result". It actually reconciles results that were recorded but never reported.

---

## Verified OK

**Tenant isolation and RLS:**
- Platform tables are reached only through the owner pool or `queryAsSystem`. The tenant paths use exact-tenant worker transactions and stay dark behind `COMM_TENANT_DISPATCH_ENABLED`.
- The tenant outcome derives the tenant from `comm.attempt`, and the composite FK `(tenantId, outboxId)` stops misattribution.
- 0176's policies limit the restricted role to its own tenant's `AUTH_INVITE` rows: insert fresh, select, or cancel while QUEUED. The insert must reference a live INVITE token whose expiry is not earlier than the intent's, and the user's own address.
- The sealed payload binds the intent id, so a copied ciphertext is refused when opened.

**`comm_service` grants:**
- CONNECT, USAGE on `comm`, SELECT/INSERT on the intake tables, and UPDATE of three heartbeat columns. Nothing outside `comm`.
- FORCE RLS with SELECT/INSERT policies only, and append-only triggers with `ENABLE ALWAYS`.
- The `public` USAGE and TEMP inherited from PUBLIC are reported as info and removed by the hardening release (PUBLIC loses them there), as G2 §3 records.
- The bootstrap SECURITY DEFINER helpers were neutralized by 0167, so PUBLIC EXECUTE gives the service no data.

**Migrations:**
- Additive, with lock and statement timeouts. Re-applying 0171, 0172, 0175, 0176 and 0177 changed nothing (verified).
- 0171 rewrites the status CHECK for both stored shapes.
- 0172's grant needs CONNECT grant option, which `crm_owner` has as database owner after hardening.

**Claim and fence races:**
- `for no key update skip locked` with the exact due predicate, and a compare-and-swap `writeRow` on status, claim id, generation and tenant.
- Two concurrent claimers cannot both win.
- Fence checks use the database clock (`clock_timestamp()` read under the lock).
- The lease is set from the database clock.
- Locks are compatible with the service's FK KEY SHARE.

**`UNKNOWN_ACCEPTANCE`:**
- Never re-queued. The claim predicate excludes it, outcomes HOLD it, release and eligibility fail the fence, and reconcile HOLDs it.
- It leaves only through acceptance evidence (SENT), a projection event (SENT), or expiry.
- An open attempt at claim, eligibility or payload, or another open attempt at outcome, turns the message into `UNKNOWN_ACCEPTANCE`.

**SMTP fallback:** no WP-5 or WP-9 path sends through SMTP. A route rollback or canary removal cancels SES intents (owner decision). The SMTP content is returned only for an intent routed SMTP at creation.

**Outcome rules:**
- The body is not trusted: the CRM rereads `comm.attempt` and `comm.attempt_result` and requires claim, generation, outcome, provider id, error code and retry-after to match.
- A stale non-acceptance gets `CLAIM_SUPERSEDED`. A stale acceptance is captured (ruled).
- Hold codes give the attempt back.
- WP-5 hold codes cover every WP-7 CONFIGURATION, ACCOUNT_PAUSED and adapter-refusal code (`SES_SENDER_PAUSED`, `SES_SEND_MODE_OFF`, account and region checks).
- Throttling and pre-connection errors spend the attempt budget as intended.

**Contracts:**
- The claim, eligibility, payload and outcome shapes match `envelopes.ts` (strict, with `OutcomeResponse` now in the contracts).
- The error codes are in `COMM_ERROR_CODES`.
- The `crm_scope=P`, `crm_intent` and `crm_attempt` tags match WP-9's correlation.

**Signed API:**
- Uniform 404 for every refusal before the signature is proven; the dark flag returns 404 with no nonce written.
- POST only, no query string, path prefix checked, body at most 256 KiB (Content-Length and while streaming).
- HMAC over audience, timestamp, nonce, method, path and body hash, compared with `timingSafeEqual`.
- The nonce is inserted only after the signature is valid; the primary key decides between concurrent duplicates.
- A nonce-store failure gives 503 (fail closed).
- The key file is a regular file, at most 8 KiB, and refused in production if group or world readable.
- Logs carry only route and reason codes. Replies carry codes, no-store and the request id.

**Forced password change:**
- Enforced in `resolveUserFromPayload` before tenant context, against an exact method+path allowlist. `//`, `..`, `%2f` and `%5c` are refused, and a missing request is refused.
- The only skip is sign-out (`getCurrentUserForSignOut`, used only by `/api/auth/logout`).
- The SSE token path and request-less `getCurrentUser()` callers are refused.
- There are no server actions, and no page-level auth that bypasses the gate.
- HEAD is auto-derived but is not on the allowlist, so it is refused.
- Impersonation is exempt by design.
- The change must differ from the temporary password; other sessions are revoked; the change is audited.

**Invitation tokens:**
- 32 random bytes, only the SHA-256 hash stored.
- The token travels in the URL fragment and is removed from the address bar; check and accept take it in a POST body.
- Purpose-bound and single-use under the User lock. Rate limited per admin, per target and per IP.
- Never in a reply, audit row or log.
- Setting any password ends every live token. Resend and revoke are admin-only and audited.

**Coordinator changes:**
- The B10 discovery and the per-message re-read filter `dispatcher='LEGACY'`, and both legacy inserts write `'LEGACY'`.
- The four jobs are registered with bounded batches (100/200/200/1000), use database-clock predicates, skip locked rows, and cannot deadlock: each transaction locks one intent row, or a skip-locked batch.

**Hot-path indexes (EXPLAIN at volume):**
- `lockPlatformRowByClaim` uses `PlatformMessageIntent_lease_idx`.
- The reconcile query starts from the partial status indexes (BitmapOr), so it is not a full scan of `attempt_result`.
- Expiry and ageing use `PlatformMessageIntent_expiry_idx`.

**Logs:** the projection logs only the domain and codes; the suppression audit row carries no address; WP-10 SMTP failures log only the purpose.
