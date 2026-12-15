# Communications P1: WP-5 (CRM operations, service layer): report

**Date:** 13 December 2026. **Scope:** p1-2 tasks P1-2.3 to P1-2.6: the platform intent producer, `claim`, `eligibility`, `payload`, `outcome`, and the expiry/reconcile jobs. This is the service layer only. Routes come later through WP-3's signed wrapper.

**State:** implemented locally and locally tested on a disposable PostgreSQL 16.14 cluster (port 55440, loopback only, SCRAM). The cluster was removed afterwards.

It is **not** reviewed, committed, normal-dev-applied, deployed or production-activated. There were no git writes, no npm install, no migration, and no AWS, VPS or apps/unnatividya change.

## 1. Files

**New:**

| File | Purpose |
|---|---|
| `src/lib/server/comm-operation-support.ts` | Settings, error codes and HTTP mapping, `commOperationReply`, claim ids, `intentRef`, workload mapping, fair interleaving, backoff, the owner and tenant transactions, the attempt-evidence reader, and the `CommOutcomeResponse` envelope |
| `src/lib/server/comm-intents.ts` | P1-2.3 producer: `createPlatformMessageIntent`, `markPlatformIntentSmtpResult`, sealing, route choice, platform suppression |
| `src/lib/server/comm-rows.ts` | Locks (`for no key update [skip locked]`), the compare-and-swap writer, eligibility (spec §4 order), and `decideFromEvidence` / `applyEvidence` |
| `src/lib/server/comm-claims.ts` | P1-2.4/2.5: `claimCommWork`, `checkCommEligibility`, `fetchCommPayload` |
| `src/lib/server/comm-outcomes.ts` | P1-2.5: `reportCommOutcome`, `applyRecordedOutcome` |
| `src/lib/server/comm-intent-jobs.ts` | P1-2.6: `expireCommIntents`, `reconcileCommAttempts` |
| `tests/comm-wp5-operations.test.ts` | 32 unit tests |
| `scripts/lib/comm-operations-check.ts` | Native PG16 scenarios. Same signature as the P0 harness checks |
| `scripts/comm-operations-check.ts` | Standalone runner: creates a database and roles, migrates, runs both `ENFORCE_TENANT_RLS` modes, then drops everything |

**Pre-existing file modified (only one):** `src/lib/server/secret-locations.ts`.
- It adds the purpose `platform_message.payload`.
- It adds the location `platform_message_intent`: `PlatformMessageIntent.sealedPayload`, scalar, platform scope (`tenantColumn: null`), `reveal: "never"`, and rewrapped like every other value so a key can still be retired.

**Not touched:**
- `scripts/worker.ts`, `job-registry.ts`, any route file, `packages/communication-contracts`;
- `.env.example`;
- other WPs' files.

**No migration** was needed. 0176 is unused.

## 2. Operation contracts

Every operation returns `CommOperationResult<T>`, which is `{ok:true,value}` or `{ok:false,code,httpStatus}`. Requests are re-parsed with the contracts' zod schemas, so direct callers are validated too.

`commOperationReply(result)` turns the result into what `commInternalRoute` expects:
- on success, the value;
- on failure, `Response.json({error: code}, {status})` with no-store. Only the code is sent, never row data.

| Operation | Input | Output | Errors (HTTP) |
|---|---|---|---|
| `claimCommWork` | contracts `ClaimRequest` | contracts `ClaimResponse` (an empty list when nothing is due) | none for "nothing due" |
| `checkCommEligibility` | `EligibilityRequest` | `EligibilityResponse` `{ok, errorCode?}`. Fence failures (`CLAIM_NOT_FOUND`/`SUPERSEDED`/`EXPIRED`), `UNKNOWN_ACCEPTANCE_OPEN` and ineligibility (`EXPIRED`, `SUPPRESSED`, `FEATURE_DISABLED`, `FORBIDDEN`, `CONNECTOR_UNHEALTHY`, `CONSENT_REQUIRED`, `PROVIDER_UNSUPPORTED`) come back as `ok:false` answers, not errors | `TENANT_DISPATCH_DISABLED` (409) |
| `fetchCommPayload` | `PayloadRequest` | `PayloadResponse` `{subject, html, text}`. Must be sent with no-store and never logged | `CLAIM_*`, `EXPIRED`, `PAYLOAD_CONSUMED`, `UNKNOWN_ACCEPTANCE_OPEN`, `PAYLOAD_NOT_AVAILABLE` (409) |
| `reportCommOutcome` | `OutcomeReport` | **new** `CommOutcomeResponse` `{contractVersion, status, applied, duplicate}` | `OUTCOME_EVIDENCE_MISSING`, `OUTCOME_EVIDENCE_MISMATCH` (422); `OUTCOME_CONFLICT`, `CLAIM_NOT_FOUND`, `CLAIM_SUPERSEDED`, `TENANT_DISPATCH_DISABLED` (409) |

**Producer (in-process, not a route):**
- `createPlatformMessageIntent(input, client, now?) → {id, route, status, duplicate, smtp}`.
- The input is the plan's shape plus **`tokenExpiresAt`**, which is required for `AUTH_*` purposes.
- It throws `PLATFORM_INTENT_INVALID`, `PLATFORM_INTENT_EXPIRY_INVALID` or `IDEMPOTENCY_KEY_REUSED`.
- `markPlatformIntentSmtpResult(id, accepted, client?)` records the result of the SMTP path.

**Jobs:**
- `expireCommIntents({limit≤200, now?, settings?}) → {expiredQueued, expiredUnknown, expiredStale, tenantExpired}`.
- `reconcileCommAttempts({limit≤200, now?, settings?}) → {applied, duplicates, skipped, flaggedForManualDecision}`.

**Contract changes proposed for `packages/communication-contracts`** (defined in my module until then):
1. Add `CommOutcomeResponse` (shape above).
2. Add these error codes to `COMM_ERROR_CODES`: `OUTCOME_EVIDENCE_MISSING`, `OUTCOME_EVIDENCE_MISMATCH`, `OUTCOME_CONFLICT`, `PAYLOAD_NOT_AVAILABLE`, `TENANT_DISPATCH_DISABLED`.
3. Optionally tighten `opaqueId` for `intentRef`/`attemptId` to `[A-Za-z0-9_-]{1,128}`, matching the WP-7 tag rule.

## 3. Claim and fence design

**Claim ids:** `pc_` (platform) or `tc_` (tenant) followed by 24 base64url characters. They fit the 0171 check, and the prefix sends a fenced lookup straight to the right table.

**`intentRef` is the row id itself**, as the coordinator asked:
- for platform intents, `PlatformMessageIntent.id` (a random UUID);
- it is checked against `[A-Za-z0-9_-]{1,128}`, so it is safe as an SES tag;
- tenant rows use the outbox id, and the scope travels separately;
- it is never a tenant id.

The reconcile ageing check matches `tags->>'crm_intent' = PlatformMessageIntent.id`.

**Discovery** reads ids only, through the owner pool:
- **Platform intents:** the due SES intents of the workload's category (`auth` → AUTHENTICATION, `transactional` → SYSTEM). The pool is bounded to 4 × the batch size and ranked per subject user.
- **Tenant rows:** only with the flag on. These are COMM_SERVICE rows of ACTIVE tenants, ranked per tenant.
- **Merging:** `interleaveFairly` takes rank 1 of every bucket, then rank 2, and so on. The platform counts as one bucket.

**Per row, in one short transaction:**
1. Lock `for no key update skip locked` with the exact due predicate: QUEUED and due, or SENDING with an expired lease.
2. Apply the open-attempt rule (§4).
3. If a lease-expired row's current claim already has a recorded result, apply that result and don't claim.
4. If any attempt has ACCEPTED evidence, the message becomes SENT.
5. Run eligibility.
6. Check the attempt budget (5).
7. Claim: new claim id, generation + 1, SENDING, lease = database `clock_timestamp()` + 5 minutes, attempts + 1, and the payload marker reset.

The transaction is:
- for platform rows, a CRM owner transaction (`getPool()`), because the table has row security with no policy;
- for tenant rows, the B10 exact-tenant worker transaction.

**Eligibility:**
- **Platform**, in order:
  1. Platform safety: the route is still SES, the setting is not SMTP, and a canary subject is still allowlisted or an active platform admin. Otherwise the intent is CANCELLED with `FEATURE_DISABLED`. It is never re-sent via SMTP.
  2. The subject user still exists, otherwise CANCELLED with `FORBIDDEN`.
  3. Platform suppression, otherwise SUPPRESSED.
  4. Expiry, otherwise EXPIRED.

  No tenant state is read (D23).
- **Tenant** (dark), in order:
  1. Tenant ACTIVE, otherwise hold.
  2. EMAIL channel.
  3. A configuration set and a sender exist, otherwise hold.
  4. Suppression.
  5. Marketing consent.
  6. Expiry.

**Fence:**
- `checkCommClaimFence` from the contracts runs against the row read under the lock, using the **database clock**.
- After a reclaim, the old claim id no longer exists, so a stale holder gets `CLAIM_NOT_FOUND`. A matching id with the wrong generation gets `CLAIM_SUPERSEDED`.
- Every fenced operation also checks for an earlier generation's open attempt.
- The outcome uses the attempt's own claim and generation. A SENDING row with an expired lease but the same generation still takes its recorded result, because nobody reclaimed it.

**Payload:**
- Platform only. It needs a valid fence, the row SENDING, not expired, and no attempt yet for this claim.
- It is handed out **once per claim**: `payloadConsumedAt` marks it, a new claim resets the marker, and acceptance overwrites it and clears the payload.
- The sealed JSON contains the intent id, and opening refuses a payload copied onto another row.

**Locks:**
- Every lock is `for no key update`, which is compatible with the FOR KEY SHARE that the service's attempt insert takes through its foreign key. A source test guards this.
- Tenant `select … for share` on `Tenant` needs UPDATE on that table for the restricted role, the same as B10.

## 4. UNKNOWN_ACCEPTANCE handling

- **At claim:** if any `comm.attempt` for the message has no `comm.attempt_result`, the message becomes `UNKNOWN_ACCEPTANCE` with error code `UNKNOWN_ACCEPTANCE_OPEN`. It is not claimed, and it is never claimed again. The sealed payload is kept only until expiry.
- **At eligibility or payload:** an earlier generation's open attempt (a stalled worker that wrote its attempt after a reclaim) has the same effect.
- **From outcomes:**
  - an `UNKNOWN_ACCEPTANCE` result holds the message (WP-7 reports SES 5xx this way);
  - a non-acceptance result while *another* attempt is open also becomes UNKNOWN.
- **Resolution:** UNKNOWN is resolved only by ACCEPTED evidence (it becomes SENT), a provider event (WP-9), a manual decision (p1-4.7), or expiry. Expiry sets EXPIRED with error code `UNKNOWN_ACCEPTANCE_EXPIRED` and clears the payload.
- **Ageing:** after `COMM_UNKNOWN_MANUAL_AFTER` (default 24 h) with no event in the inbox (matched by the `crm_intent` tag or the provider message id), the row gets `needsManualDecision = true`.
- Nothing re-queues an UNKNOWN message, and no code path falls back to SMTP.

**Coordinator constraints, applied and tested:**
- **WP-9:** for a message already SENT, an ACCEPTED report with the same provider message id (or none recorded yet) is a no-op (`duplicate: true`). Any later UNKNOWN_ACCEPTANCE, TRANSIENT or REJECTED report, or an ACCEPTED report with another provider id, is refused with `OUTCOME_CONFLICT` and changes nothing.
- **WP-7:** a TRANSIENT whose error code is in `COMM_HOLD_ERROR_CODES` holds the message. Those codes are the WP-7 configuration and pause codes: `SES_ACCESS_DENIED`, `SES_AUTH_FAILED`, `SES_SENDING_PAUSED`, `SES_SEND_MODE_OFF`, `SENDER_PAUSED` and others. A held message is re-queued with backoff and **gives back its attempt**, so a pause never exhausts the budget. It expires per the intent. **WP-7 must report configuration failures as TRANSIENT with one of these codes.** Today its `errors.ts` still maps CONFIGURATION to REJECTED.

**Deliberate deviation from the plan text, flagged for review:** ACCEPTED evidence from a **superseded** claim is still captured (the message becomes SENT, with `applied` and `stale`), so a message the provider accepted is never sent again. A non-acceptance report from a superseded claim is refused with `CLAIM_SUPERSEDED` and changes nothing, as planned.

## 5. Job registration needed (coordinator)

| Job | Class / interval | Call |
|---|---|---|
| `communications.expirePlatformIntents` | realtime, 30 s | `expireCommIntents({ limit: 200 })` |
| `communications.reconcileAttempts` | operational, 60 s | `reconcileCommAttempts({ limit: 200 })` |

Also extend `tests/job-registry.test.ts`.

The reconcile job leaves the service a 30-second grace (`COMM_RECONCILE_GRACE_SECONDS`) to report a recorded result itself.

**Settings to add to `deploy/vps/.env.example`.** These are read through an injected env record, so `env:check` does not see them. They must still be documented:

| Setting | Default and note |
|---|---|
| `COMM_TENANT_DISPATCH_ENABLED` | false. **Must stay false in P1** |
| `COMM_TENANT_CONFIGURATION_SET` | unset |
| `COMM_UNKNOWN_MANUAL_AFTER` | `24h` |
| `COMM_PLATFORM_FROM_AUTH` | `Unnatify <no-reply@auth.unnatify.com>` |
| `COMM_PLATFORM_FROM_SYSTEM` | `Unnatify <notifications@notify.unnatify.com>` |
| `COMM_PLATFORM_CONFIGURATION_SET_AUTH`, `_SYSTEM`, `_TEST` | the verified `unnatify-prod-platform-*` names |
| `COMM_PLATFORM_REPLY_TO` | unset (input I4) |

Simulator recipients use the test configuration set.

## 6. Routes WP-3's wrapper must mount

All of these are POST under `/api/internal/communications/`, each `commInternalRoute(request, Schema, async body => commOperationReply(await op(body)))`:

| Path | Schema | Operation |
|---|---|---|
| `claim` | `ClaimRequest` | `claimCommWork` |
| `eligibility` | `EligibilityRequest` | `checkCommEligibility` |
| `payload` | `PayloadRequest` | `fetchCommPayload` (no-store; never log the body) |
| `outcome` | `OutcomeReport` | `reportCommOutcome` |

## 7. Tenant rows and the B10 rule

- No WP-5 code writes or creates a `dispatcher='COMM_SERVICE'` row. A source test guards this.
- Tenant claiming, outcome, eligibility and expiry exist only behind `COMM_TENANT_DISPATCH_ENABLED` (default **off**, tested). With the flag off:
  - `claim` reads no outbox rows;
  - tenant claim ids return `TENANT_DISPATCH_DISABLED`.
- The tests that exercise tenant rows insert raw COMM_SERVICE fixtures and pass the flag explicitly. They say so in comments.
- **Before the flag may be set:**
  - the B10 `LEGACY` filter must land;
  - P2 must add entitlement and trial checks, approval, sender ownership, credits and per-tenant configuration sets;
  - the hardening grant list must give the restricted tenant role SELECT on `comm.attempt` and `comm.attempt_result` (`comm_admin_grant_crm_reader`), plus SELECT/UPDATE on `CommunicationOutbox` and `Tenant`.

## 8. Test results (exact)

**Native check: `scripts/comm-operations-check.ts --run` on PG16** → exit 0, "PASS: comm operations check, **32 scenarios across both runtime modes**" (16 with `ENFORCE_TENANT_RLS=false` and SECRET_WRITE_FORMAT v1; 16 with `=true` and v2).

The scenarios covered:
- the producer: SMTP default and SMTP result, idempotency, key reuse refused, SES ciphertext with no plaintext, suppression, canary, rollback with the caller's transaction, concurrent duplicate keys giving one row, expiry rules;
- two concurrent claimers over 12 rows: each row claimed exactly once, workloads separated, no content, no tenant id;
- the fence: superseded, expired and unknown claims, and a reclaim giving generation 2;
- the payload once, then `PAYLOAD_CONSUMED`;
- outcome evidence missing or mismatched, and concurrent duplicate ACCEPTED reports giving one transition and a null payload;
- **a crash between send and outcome leading to UNKNOWN_ACCEPTANCE, never claimed again, then EXPIRED with history**;
- an earlier generation's open attempt blocking eligibility;
- TRANSIENT backoff and retry-after, stale TRANSIENT refused, TRANSIENT capped by expiry, and late ACCEPTED from a stale claim captured;
- the WP-9 SENT-first conflicts;
- the configuration hold (7 rounds, attempts stay 0, then expiry), and SES 5xx as UNKNOWN held;
- eligibility at claim: suppression, route rollback, expiry;
- the bounded expiry job;
- reconcile: the grace period, applied once, ageing flag;
- tenant rows: dark by default, fair (A has 30 due, B has 1, and B is in a batch of 5), outcome under the tenant transaction, LEGACY never read, and a suspended tenant held while that tenant's user's platform intent is still claimed.

**Mutation proof:** disabling the open-attempt rule made the check fail (`1 !== 0`). The file was restored and confirmed byte-identical with `cmp`.

**P0 harness with my registry entry** (`scripts/communications-p0-isolation-check.ts --run`, PG16 binaries on PATH) → exit 0, 27 PASS lines, including G5 rewrap and dump.
- An earlier run without PG16 on PATH failed at the G5 `pg_dump` step (`1 !== 0`).
- The same run with my entry removed failed identically. That was the environment, not the code.

**Other checks:**

| Check | Result |
|---|---|
| Unit tests: `tests/comm-wp5-operations.test.ts` + `secret-locations-registry` | 36/36 pass |
| `npx tsc --noEmit -p .` | exit 0 |
| `eslint` on the 10 files I changed | exit 0 |
| `npm run lint:crm` | exit 0, 0 errors, 1 pre-existing warning (`src/lib/api.ts:127`) |
| Full `npx vitest run` | 439 files passed, 1 failed, 4 skipped; 5,488 tests passed, 1 failed, 34 skipped |

The single vitest failure is `tests/log-redaction-guard.test.ts`: "src/lib/server/platform-email-dispatch.ts:76 logs `request` without redactForLog". That file belongs to another WP (WP-10, in progress) and is not mine.

**Not run:**
- an `explain` of my discovery queries (the WP-4 check already proves the 0171 claim index is used);
- `env:check`, because these settings are not visible to it;
- load or performance tests.

## 9. Open questions

1. **Stale acceptance:** capturing ACCEPTED from a superseded claim, against the plan text's "stale report refused". Recommendation: keep it.
2. **Payload once per claim (G2):** if the service loses the payload response, it must wait for the lease to expire (up to 5 minutes for that auth email). Alternative: allow a re-fetch while no attempt exists for the claim.
3. **Route rollback:** an SES intent whose route is switched back to SMTP, or whose subject is removed from the canary, is CANCELLED, not held. The person must ask again.
4. **Hold codes:** the list must match WP-7's final codes, and WP-7 must send configuration failures as TRANSIENT.
5. **Tenant UNKNOWN ageing:** `CommunicationOutbox` has no `needsManualDecision` column. P2 needs a migration for it.
6. **Tenant discovery:** it scans all due COMM_SERVICE rows. That is fine while the path is dark, but P2 may need a per-tenant LATERAL bound.
7. **Shared records not updated by me:** HANDOFF, LEDGER, TRACEABILITY (T01/T03/T08/T25/T26 partial).
