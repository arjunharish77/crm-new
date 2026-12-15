# P2 WP-I: communications credit ledger (report)

**Date:** 14 December 2026. **State:** implemented locally and tested locally: unit tests, plus a native check on a disposable PostgreSQL 16.14 cluster, which was removed afterwards. **Not** applied to the normal dev database. Not deployed. Not production-activated. No git, npm install, AWS, VPS or Docker action. Nothing sends.

**Authority:** P2_PLAN §5 WP-I, §7.5, §8 (M2-5), §9, §10, §12 (E11); owner decisions Q9–Q12 (LEDGER, 2026-12-13); spec §15 and §21 (T08 ledger part, T13 non-BYO, T30 price part); audit decision A01 (a credit ledger with manual settlement, separate from partner invoices, with no payment gateway).

## 1. What was built

| Area | What it does |
|---|---|
| Migration **0182** | Adds price versions, accounts, buckets, reservations and allocations, the append-only journal, the reconciliation run and mismatch tables, and the platform usage rollup. It also adds row security, triggers and explicit grants. It is additive only. |
| Pure rules | Q10 bucket order, reservation planning, capture planning, and the state machine for every operation. It also covers expiry, adjustments, money handled as BigInt minor units, and tenant time-zone periods. |
| Transactional operations (WP-J API) | `reserveCredits`, `captureCredits`, `releaseCredits`, `holdCredits`, `resolveHold`, plus `getIncludedQuotaStatus` (the Q11 read side). |
| Super Admin settlement | Account settings (included quota, postpaid switch and cap, currency), prepaid grants, adjustments, manual settlements and price versions. Every one needs a reason and is audited. |
| Tenant Admin view | Balance and usage only. |
| Daily reconciliation job | `communications.reconcileCredits`. It journals prepaid expiry, flags mismatches and updates the metered platform mail rollup. |
| Platform metering | Daily rollup of accepted platform authentication and system intents. Counted, never billed (`billable` is always false). |

### Files

**New**
- `migrations/0182_communication_credit_ledger.sql`
- `src/lib/communication-credits/rules.ts`: pure rules and stable codes.
- `src/lib/server/comm-credits.ts`: the WP-J operations.
- `src/lib/server/comm-credit-admin.ts`: Super Admin writes, platform reads and the tenant read view.
- `src/lib/server/comm-credit-reconcile.ts`: the daily job.
- `src/lib/server/comm-credit-http.ts`: error mapping and request context.
- Routes:
  - `src/app/api/platform-admin/communications/credits/route.ts`: GET overview, POST price version.
  - `src/app/api/platform-admin/communications/credits/[tenantId]/route.ts`: GET detail; POST with action `ACCOUNT`, `GRANT`, `ADJUST` or `SETTLE`.
  - `src/app/api/communications/credits/route.ts`: Tenant Admin, GET only.
- Pages:
  - `src/app/platform-admin/communications/credits/page.tsx`
  - `src/app/dashboard/settings/messaging/email-credits/page.tsx`
- Components: `src/components/communications/credits/format.ts` and `platform-credit-workspace.tsx`.
- Tests: `tests/comm-credit-rules.test.ts` (20 tests) and `tests/comm-credit-routes.test.ts` (7 tests).
- Native check: `scripts/comm-credit-ledger-smoke.ts`.

**Edited (only my entries)**

| File | Change |
|---|---|
| `src/lib/server/job-registry.ts` | `communications.reconcileCredits`. Also `communications.snapshotRetention` for WP-K, added on the coordinator's instruction so only one agent edits the file. |
| `scripts/worker.ts` | The two processors and their imports. |
| `tests/job-registry.test.ts` | 29 operational jobs; 48 in total (44 recurring and 4 dynamic). |
| `src/lib/server/platform-audit.ts` | Five actions: `COMMUNICATION_CREDIT_ACCOUNT_CHANGED`, `_GRANTED`, `_ADJUSTED`, `_SETTLEMENT_RECORDED` (each needs a reason) and `COMMUNICATION_PRICE_VERSION_CREATED`. |
| `src/lib/settings-pages.ts` | "Email credits" entry with the `Coins` icon, gated by module `COMMUNICATIONS_EMAIL`. |
| `src/app/platform-admin/layout.tsx` | "Email credits" nav item. |
| Append-only table lists | Added `CommunicationCreditEntry` to: `APPEND_ONLY_TABLES` in `scripts/db-migrate-local.js`, `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql` and the set in `scripts/db-restricted-login-smoke.ts`. |
| `scripts/db-setup-tenant-role-local.js` | Revokes UPDATE, DELETE and TRUNCATE on the append-only tables after its blanket grant. |

No off-limits file was touched. `usage-limits.ts` (legacy B10) is unchanged. Partner invoices are not touched.

## 2. The contract WP-J must use

```ts
import { reserveCredits, captureCredits, releaseCredits, holdCredits, resolveHold, getIncludedQuotaStatus } from "@/lib/server/comm-credits";
import { CreditLedgerError } from "@/lib/communication-credits/rules";

reserveCredits(tx, { tenantId, intentRef, recipients, category, isTest? })
  // -> { ok: true, reservationId, intentRef, state, requestedCredits, capturedCredits, releasedCredits, priceVersionId, allocations[], replay }
  // |  { ok: false, code: "INSUFFICIENT_CREDITS" | "POSTPAID_CAP_REACHED" | "QUOTA_EXCEEDED" | "PRICE_NOT_CONFIGURED", available, requested }
captureCredits(tx, { tenantId, intentRef, acceptedCount })                      // -> ReservationView
releaseCredits(tx, { tenantId, intentRef })                                     // -> ReservationView
holdCredits(tx, { tenantId, intentRef })                                        // -> ReservationView
resolveHold(tx, { tenantId, intentRef, outcome: "accepted" | "failed", acceptedCount? }) // -> ReservationView
getIncludedQuotaStatus(client, tenantId)                                        // Q11 read side
```

### Transaction rules
1. **Pass the client of WP-J's own open transaction.** This is the one that writes the outbox intent: `withRestrictedTenantTransaction`, or `withTransaction` under `ENFORCE_TENANT_RLS` with `app.tenant_id = tenantId`. The owner pool also works.
   - A rolled-back intent never keeps a reservation.
   - A call in autocommit throws `TRANSACTION_REQUIRED` before writing anything. This is checked by confirming the transaction-level advisory lock is still held.
2. **`intentRef` must be the `CommunicationOutbox.id`.** The reconciler matches it with `comm.attempt` rows (`scope = 'TENANT'`, `outboxId`). It is unique per workspace. The allowed pattern is `^[A-Za-z0-9._:-]{1,128}$`.
3. **`recipients`** is the number of To, CC and BCC addresses (Q9).
4. **`category`** is one of `TRANSACTIONAL`, `BUSINESS_COMMUNICATION` or `MARKETING`.
   - `AUTHENTICATION` or `SYSTEM` throws `NOT_BILLABLE_CATEGORY`: platform mail is never reserved.
   - Pass `isTest: true` for a business test send. Test sends are billable (Q9).
5. **Locking:** every call takes the workspace's ledger lock first (`pg_advisory_xact_lock(727218200, hashtext(tenantId))`). Super Admin writes and the expiry job take the same lock.
   - Expect READ COMMITTED. A REPEATABLE READ or SERIALIZABLE caller must retry SQLSTATE 40001.
   - Take the ledger lock before other row locks the claim holds, or keep a consistent order.
6. **Refusals:** a refusal is returned, never thrown, and reserves nothing. Misuse and impossible transitions throw `CreditLedgerError` with one of these codes:
   - `INVALID_ARGUMENT`, `NOT_BILLABLE_CATEGORY`, `TRANSACTION_REQUIRED`
   - `RESERVATION_NOT_FOUND`, `RESERVATION_CONFLICT`, `CAPTURE_CONFLICT`
   - `RESERVATION_FINAL`, `RESERVATION_HELD`, `RESERVATION_NOT_HELD`
   - `HOLD_CONFLICT`, `CONCURRENT_MODIFICATION`

   No SQL error is raised on these paths, so WP-J's transaction stays usable.
7. **Idempotency per intent:** repeating a call with the same arguments returns `replay: true` and writes nothing. Different arguments throw `RESERVATION_CONFLICT` or `CAPTURE_CONFLICT`.
8. **Which call to make when:**

   | Situation | Call |
   |---|---|
   | Intent written | `reserveCredits` |
   | SES accepted the message | `captureCredits(acceptedCount)`. It captures in the order the credits were reserved and releases the rest. |
   | Known failure before acceptance, or cancellation | `releaseCredits` |
   | `UNKNOWN_ACCEPTANCE` | `holdCredits`. A held reservation cannot be released blindly (`RESERVATION_HELD`). |
   | Reconciliation knows the outcome of a hold | `resolveHold("accepted" \| "failed")` |

   After capture there is no refund: `RESERVATION_FINAL`. A correction is a Super Admin `ADJUST`.
9. **Q11:** on the new path, call `reserveCredits` and **never** `reserveMonthlyMessage`. Legacy B10 sends keep `maxMonthlyMessages` until their workspace moves (WP-N).
10. **Codes WP-J should surface:**
    - `QUOTA_EXCEEDED` and `INSUFFICIENT_CREDITS` (spec §7.6), plus `POSTPAID_CAP_REACHED`.
    - `PRICE_NOT_CONFIGURED`: suggested mapping is "sending not available yet", or `FEATURE_DISABLED`. WP-J decides.
11. **Bulk sends:** reserve one reservation per outbox row inside the chunk's transaction. The lock is re-entrant within a transaction.

## 3. Design notes

- **Q10 order.**
  - The included bucket for the current period comes first.
  - Then prepaid grants, soonest expiry first. Grants with no expiry come last; ties go to the oldest grant.
  - Then the period's postpaid bucket, only if postpaid is enabled. It is sized to the cap.
  - A reservation is all or nothing.
  - The refusal code names the limit that stopped it: the postpaid cap if postpaid is enabled; otherwise insufficient credits if a prepaid grant has ever existed; otherwise the exceeded quota if included quota is configured.
- **No overspend, three layers:**
  1. The per-workspace advisory lock.
  2. A conditional `UPDATE … WHERE available >= n`.
  3. The bucket CHECK `reserved + captured + expired <= granted`.

  The journal is the source of truth. Buckets keep a running total, and the daily job checks it against the journal.
- **Period reset is computed on read, not by a job.** The period is the calendar month in the workspace's time zone (`TenantConfig.featureFlags.generalSettings.timezone`). The first reserve in a new month opens that month's INCLUDED and POSTPAID buckets.
  - A late or missed job can never delay or skip a reset.
  - Unused quota simply isn't drawn from in the next month (no carryover).
  - Reservations held on an old month's bucket still capture or release against it (spec: a refresh doesn't erase reserved liabilities).
  - Changing the time zone mid-month moves the boundary for later reserves only.
- **Mid-period changes:** when a Super Admin changes the quota or cap, this month's buckets are resized at once, with an `ADJUST` entry, and never below what is already used.
- **Prices (input I3 is open):** no price is seeded, so every billable reserve returns `PRICE_NOT_CONFIGURED` (fail closed).
  - The Super Admin screen creates price versions. A version is either a platform default or for one workspace, and the workspace's own version wins.
  - A price has a currency, an integer `unitPriceMinor` and `unitCredits` (for example 3500 paise per 1000 credits), and is effective-dated.
  - Price versions are never updated. They can be deleted only while unused (trigger). They can't be backdated by more than 5 minutes.
  - Each reservation records the `priceVersionId` it used, so history is unchanged when prices change (T30).
  - Postpaid charges are rounded half up once per price version, in BigInt.
- **Statement for manual settlement:** what is owed is prepaid pack prices plus postpaid charges. Recorded settlements are subtracted from it to give the outstanding balance. There is one currency per account, and it is fixed once the account has history. There is no gateway, and partner invoices are separate (A01).
- **Q12:** no BYO SES fields or rules at all.

## 4. Row security and grants (restricted-login model)

| Table | Row security | Restricted runtime login (no BYPASSRLS) |
|---|---|---|
| `CommunicationCreditAccount` | enabled + FORCED | SELECT only. Only the owner path changes it. |
| `CommunicationCreditBucket` | enabled + FORCED | SELECT; INSERT of INCLUDED/POSTPAID buckets only; UPDATE of running totals only. A trigger checks role attributes (`rolsuper`/`rolbypassrls`), so this can't be spoofed by a setting. No DELETE policy. |
| `CommunicationCreditReservation` | enabled + FORCED | SELECT, INSERT, UPDATE |
| `CommunicationCreditAllocation` | enabled + FORCED | SELECT, INSERT, UPDATE |
| `CommunicationCreditEntry` (journal) | enabled + FORCED | SELECT; INSERT of GRANT, RESERVE, CAPTURE, RELEASE and HOLD with `actorType = SEND_PATH`. UPDATE, DELETE and TRUNCATE are refused by `ENABLE ALWAYS` triggers for every role, including a superuser. A DELETE cascading from workspace removal is allowed. These privileges are also revoked from every grantee. |
| `CommunicationPriceVersion` | enabled | SELECT of platform rows and the workspace's own rows. No write policy. |
| `CommunicationCreditReconciliationRun`, `CommunicationCreditMismatch`, `CommunicationPlatformUsageDaily` | enabled, no policy | Nothing. Owner path only. |

**For the restricted-login release (B2-6):** the runtime login needs:
- SELECT, INSERT and UPDATE on the account, bucket, reservation and allocation tables. Row security narrows these.
- SELECT and INSERT on the journal.
- SELECT on price versions.
- Nothing on the three platform tables.

The app login (BYPASSRLS until phase F) keeps DML on everything except the journal, which is insert and select only. The functions are SECURITY INVOKER with EXECUTE revoked from PUBLIC, so the B06 callable-definer guard is unaffected.

## 5. Evidence

| Check | Result |
|---|---|
| `scripts/comm-credit-ledger-smoke.ts` on disposable **PostgreSQL 16.14** | **PASS**, all 15 `ok` lines. Details below. Generated DB/role count after cleanup 0:0; no secret in the log. |
| Unit and route tests | `tests/comm-credit-rules.test.ts` and `tests/comm-credit-routes.test.ts` **pass** |
| Related tests | **95/95 pass**. Includes `tests/job-registry.test.ts`, `tests/log-redaction-guard.test.ts`, `db-migrate-runner`, `harden-db-roles-script`, `settings-pages-keywords`, `command-permissions` and `legacy-routes`. `platform-audit`, `platform-audit-route` and `communication-worker-context`: 25/25. |
| `npx tsc --noEmit -p .` | **exit 2, from other agents' files only.** In-progress syntax errors in `src/lib/communication-templates/{block-document,content,variables}.ts` (not WP-I). These make tsc skip semantic checks project-wide, so I also typechecked every WP-I file, `worker.ts`, the registries and the tests through a scoped tsconfig: **exit 0**. |
| eslint on every changed file | **exit 0** |
| `npm run lint:crm` | **exit 0** |
| `npm run env:check` | **exit 0**. No new environment variable. |

**Native check details.** The cluster was at `scratchpad/wpi-pg`, port 55561, loopback with `unix_socket_directories=''`, SCRAM auth. It was stopped and deleted afterwards.

1. **Migration:**
   - Migrations up to 0181 were bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`. Both URLs were printed (without passwords) and asserted to be the generated database on the disposable cluster.
   - `harden-db-roles.sql` reported HARDENED.
   - 0182 was applied with `--upgrade` by the **non-superuser owner** (NOSUPERUSER, NOCREATEROLE, NOBYPASSRLS).
   - A runner rerun skipped 0182, and running the file directly a second time was a no-op (**idempotent**).
2. **Schema:** the owner owns the new tables; the app login has insert and select only on the journal; FORCE RLS is on; no price is seeded.
3. **Guards:**
   - Autocommit refused (`TRANSACTION_REQUIRED`).
   - `AUTHENTICATION` refused (`NOT_BILLABLE_CATEGORY`).
   - No account gives `INSUFFICIENT_CREDITS`; no price gives `PRICE_NOT_CONFIGURED`.
   - Refusals write nothing.
4. **Q10 order and caps:** included 10, then the 5-credit prepaid pack expiring soonest, then the no-expiry pack, then postpaid. All or nothing. `POSTPAID_CAP_REACHED`. Raising the cap resized the current postpaid bucket at once.
5. **No overspend:** 20 parallel reserves of 3 recipients against 50 credits: exactly 16 succeeded (48 credits). Then 20 parallel reserves of 1 against the last 2: exactly 2 succeeded. The journal sum equals the bucket totals.
6. **Idempotency:**
   - Reserve, capture and release replays wrote nothing. Conflicting arguments were refused.
   - **10 parallel duplicate reserves of one intent** produced 1 reservation and 1 set of entries.
   - Partial capture (16 of 18) captured in order and released the rest.
   - No release after capture.
7. **Hold resolution:**
   - Held credits stay reserved and cannot be re-spent; releasing a hold is refused.
   - `resolveHold("failed")` gave RELEASED; `resolveHold("accepted")` gave CAPTURED. Both replay.
   - `resolveHold` without a hold gives `RESERVATION_NOT_HELD`.
8. **Period reset (Asia/Kolkata):** 23:30 local on 31 January used the January bucket. 00:30 local on 1 February opened a new February bucket at full quota, starting at `2027-01-31T18:30Z`. January's unused credits did not carry over. `getIncludedQuotaStatus` agrees.
9. **Super Admin:**
   - An adjustment can never take a grant below what is used; manual credit added; settlement recorded.
   - Currency mismatch and currency lock are enforced. Non-platform admins are refused.
   - `PlatformAuditLog`: 3 account, 2 grant, 1 adjust, 1 settle and 1 price rows, all with reasons, plus 7 copies in the workspace's `AuditLog`.
   - Statement: 25000 + 11 − 20000 = 5011 (minor units).
   - A used price can't be deleted.
10. **Append-only:**
    - UPDATE, DELETE and TRUNCATE on the journal are refused by trigger, even for a superuser.
    - The app login gets `permission denied`.
    - The bucket CHECK refuses an overspend.
11. **Reconciliation:**
    - A clean ledger had no bucket or reservation total mismatches.
    - Injected faults were flagged: a bucket changed outside the ledger (`BUCKET_TOTAL_MISMATCH`) and an accepted `comm.attempt` for a released reservation (`RELEASED_BUT_ACCEPTED`). Also flagged: `CAPTURE_WITHOUT_ACCEPTANCE` and `STALE_RESERVATION`.
    - Prepaid expiry was journaled once.
    - A platform authentication intent was metered with `billable = false`.
    - Only one scheduled run per day.
12. **Isolation:**
    - Raw SQL as a generated **non-bypass runtime login**: only its own workspace is visible; the account is read-only; no prepaid grant, ADJUST, resize, journal edit or write for another workspace.
    - The ledger operations ran on that login in **both `ENFORCE_TENANT_RLS=true` (`withTransaction`) and `=false` (`withRestrictedTenantTransaction`)**. In each mode, a workspace's own reserve and capture work, including opening the month bucket. Workspace B can't see or spend A's credits and can't capture A's reservation.
    - The Tenant Admin view is scoped correctly in both modes.

Logs are only in `wpi-`-prefixed scratchpad files: `wpi-smoke.log`, `wpi-tsc.log`, `wpi-tsc-mine.log`, `wpi-eslint.log`, `wpi-lint-crm.log`, `wpi-env.log`, `wpi-vitest*.log`, `wpi-initdb.log`, `wpi-pg-server.log`, and the scoped `wpi-tsconfig.json`. The password file was deleted with the cluster.

## 6. Findings for the coordinator and limits

1. **Append-only list drift (other agents).**
   - What happened: `APPEND_ONLY_TABLES` in `scripts/db-migrate-local.js` now also lists `CommunicationConsentEvent`, `CommunicationPurposeBasisChange` (WP-H, 0181), `MarketingCampaignVersion` and `MarketingCampaignVariant` (P3). These four are **not** in `deploy/vps/sql/check-db-roles.sql` or `harden-db-roles.sql`.
   - Effect: after any migration run, check 14 of `check-db-roles.sql` fails for those tables, so `harden-db-roles.sh --check` would report NOT HARDENED.
   - What I did: I didn't edit their table names. The smoke tolerates exactly this drift, prints it, and asserts that every other check passes and that `CommunicationCreditEntry` is listed and correct.
   - Fix: add the four names to both SQL lists, and to the set in `db-restricted-login-smoke.ts`.
2. **Full `tsc` is blocked by another agent's in-progress syntax errors** in `src/lib/communication-templates/*`. Rerun the full `tsc` when that work lands.
3. **Not wired into WP-J yet.** No code path calls `reserveCredits` until WP-J. The dark launch is safe: the module is inert without callers, and with no price every billable send would be refused anyway.
4. **Reconciliation coverage:**
   - Attempts are matched at the presence level: an accepted attempt against the reservation state. `comm.attempt_result` has no recipient count, so a capture count is not compared with per-recipient acceptance. WP-J/WP-K could add that if they store the count.
   - The attempt checks need the CRM login to read `comm` (`comm_admin_grant_crm_reader`). Without it the run records `attemptChecks = UNAVAILABLE` instead of failing.
5. **Not built:**
   - Low-balance notifications: spec §10 lists them, and they belong to WP-L notification rules. The data is here (`getIncludedQuotaStatus`, available balances).
   - Reports datasets (WP-M).
   - Refund policy configuration beyond a manual ADJUST.
   - A delete control in the UI for unused price versions (the database allows it).
6. **Defence in depth, residual risk:** the runtime login can open a month bucket. Its size always comes from the account (trigger), and it can append send-path entries for its own workspace. Arbitrary SQL as that login could still write fake RESERVE or CAPTURE rows for its own workspace. The daily reconciliation would then flag reservation or bucket drift. Cross-workspace access is impossible (FORCE RLS).
7. **Not done:** the P2 LEDGER and HANDOFF were not updated (off-limits for this task), and neither were the P0 traceability rows. The coordinator should record: WP-I implemented and locally tested (PG16 fixture-applied); not normal-dev-applied, deployed or activated; input I3 (prices) still open.
