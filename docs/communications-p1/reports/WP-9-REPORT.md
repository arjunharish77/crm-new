# Communications P1: WP-9 (CRM projection job): report

**Date:** 13 December 2026. **Scope:** WP-9 = p1-3 Task P1-3.5 (correlation, monotonic projection, platform suppression, simulator exclusion, unknown-acceptance reconciliation, quarantine), read against the P1_PLAN amendment block, LEDGER, the WP-4/WP-2 report and `src/lib/server/comm-message-state.ts`.

**State:** implemented locally and locally tested (unit + native PostgreSQL 16.14 on a disposable cluster, port 55441, loopback only, SCRAM host auth, removed afterwards). **Not** reviewed, **not** registered as a worker job, **not** normal-dev-applied, **not** deployed. No migration, no git write, no npm install, no AWS, no VPS.

## 1. Files

| File | Status | Content |
|---|---|---|
| `src/lib/server/comm-projection.ts` | new | `projectProviderEvents` (the bounded job), pure helpers (`verifyCandidate`, `unmatchedRetryAt`, `failureRetryAt`, `isProjectionDue`, `projectionErrorCode`, `correlationTag`), admin reader `listQuarantinedProviderEvents` |
| `src/lib/server/comm-suppression.ts` | new | `normalizeRecipientForHash` (CRM copy of the service's hash rule), `recordPlatformSuppression` (insert + audit), admin reader `listPlatformEmailSuppressions` + `parsePlatformSuppressionQuery` + keyset cursor |
| `tests/comm-projection.test.ts` | new | 27 unit tests (always run) |
| `tests/comm-projection-native.test.ts` | new | 13 native tests; skipped unless `COMM_PROJECTION_TEST_DATABASE_URL` is set; refuses any database whose name does not start with `wp9_` or `comm_projection_` |
| `src/lib/server/platform-audit.ts` | **modified (pre-existing, shared)** | +1 registry action `PLATFORM_EMAIL_SUPPRESSION_ADDED` (`actors: ["SYSTEM"]`, tenant forbidden, no before/after fields) and +1 system job name `communications-projection` in `PLATFORM_AUDIT_SYSTEM_JOBS`. Nothing else in the file was touched (the file also carries uncommitted G5 and P2-domain hunks from other work) |

No migration was needed. `scripts/worker.ts` and `src/lib/server/job-registry.ts` were **not** edited (see §6).

## 2. Correlation rules

Tags are lookup keys only; the authority is the service's own `comm.attempt` row (written before the provider call) and its `comm.attempt_result`. Payload tenant ids are never used.

1. **`crm_attempt` tag present and that attempt exists** → candidate = that attempt (+ result). Cross-check: if some `PlatformMessageIntent` already recorded this SES message id, it must be the attempt's intent (else `TAG_MISMATCH`; two such intents → `AMBIGUOUS_MATCH`). Covers events that arrive before the acceptance/outcome commit and attempts whose result is `UNKNOWN_ACCEPTANCE` or missing (crash).
2. **Otherwise** → the `comm.attempt_result` whose `providerMessageId` equals the event's (two → `AMBIGUOUS_MATCH`; found while a different `crm_attempt` tag was given → `TAG_MISMATCH`).
3. **Otherwise** → `QUARANTINED` / `UNMATCHED_RETRYING` with a retry time (15 s, 30 s, 1 m, 2 m, 5 m, 10 m, 30 m, then hourly, never past the window); once `receivedAt + window` (default 24 h, option `unmatchedWindowMs`) has passed → `QUARANTINED` / `UNMATCHED`, left for manual review.

Then the candidate is verified (`verifyCandidate`): same account, region and configuration set as the event (`PROVIDER_CONTEXT_MISMATCH`); `crm_scope` (`P`/`T`) agrees with the attempt scope, `crm_attempt` equals the attempt id, and a recorded provider id equals the event's (`TAG_MISMATCH`). A TENANT attempt → `TENANT_SCOPE_DEFERRED` (P2). For a platform intent, the inbox `recipientHash` must equal the SHA-256 of the intent's normalized recipient (`RECIPIENT_MISMATCH`) for **every** event type, not only suppression: an event about another address is never applied to this message.

`crm_intent` is **not** compared (see open question 2).

## 3. Projection algorithm (`projectProviderEvents`)

- **Discovery** (one owner-pool connection, `getPool()` unless a connection factory is injected): due retries first, capped at a quarter of the batch (`PENDING` with no/past lease, `FAILED`/`QUARANTINED` with a past `leaseExpiresAt`), then inbox rows with no projection row, ordered by `receivedAt, id`. Batch default 100, max 500; a run stops starting new rows after 20 s.
- **Per row, one transaction:**
  1. `begin`; transaction-local `app.tenant_id/user_id/role_id = ''` and `lock_timeout = 5s`;
  2. `pg_try_advisory_xact_lock(0x434d5052, hashtext(inboxId))`: if another runner holds it, skip (no waiting);
  3. read the inbox row; insert the projection row if missing (`on conflict do nothing`); `select … for update`; re-check it is still due (final rows never are). The row's `attempts` is the generation;
  4. correlate and verify (§2); lock the intent `for no key update`;
  5. `projectProviderEvent` from `comm-message-state.ts` (the only rule set): delivery is the lattice join, `latestEventAt/Type` never regress (fixed tie-break), every event proves acceptance (`SENDING`/`UNKNOWN_ACCEPTANCE` → `SENT`), a `QUEUED`/closed message is a `CONFLICT` → `STATUS_CONFLICT` quarantine with nothing changed;
  6. on acceptance by evidence: `acceptedAt` = the event's SES send time (`redactedPayload.sentAt`) when valid, else the model's value; `providerMessageId` set if empty (never overwritten); `sealedPayload` cleared, `payloadConsumedAt` set, `needsManualDecision` cleared;
  7. suppression effect (§4) on the same client;
  8. projection row: `PROJECTED` (real) or `IGNORED_SIMULATOR` (simulator) with `matchedScope/Id` and `projectedAt`, or `QUARANTINED` with `lastErrorCode` = reason and `leaseExpiresAt` = retry time or null; `attempts + 1`, fenced on the generation (`COMM_PROJECTION_FENCE_LOST` otherwise); `commit` checked with `assertCommitted`.
- **Failure:** rollback, then a second short transaction (same try-lock) writes `FAILED`, `attempts + 1`, a stable `lastErrorCode` (`LOCK_TIMEOUT`, `STATEMENT_TIMEOUT`, `DEADLOCK`, `SERIALIZATION_FAILURE`, `CONSTRAINT_VIOLATION`, `AUDIT_WRITE_FAILED`, `FENCE_LOST`, `PROJECTION_ERROR`) and a retry time (5 s doubling, max 10 min), fenced on the generation and never over a row another runner finished. After 50 total attempts the row stays `FAILED` with no retry (admin review). If even that write fails the run throws `COMM_PROJECTION_FAILURE_PERSIST_FAILED` and the connection is discarded.
- **Never twice:** advisory try-lock + row lock + due re-check + generation fence. A `PROJECTED`, `IGNORED_SIMULATOR` or finally-`QUARANTINED` row is never rediscovered, so replays are no-ops; the inbox's unique fingerprint makes a duplicate event impossible in the first place.
- **Logs** (`logEvent`, codes and ids only, never an address): `comm_projection_quarantined`, `comm_projection_platform_suppression` (domain only), `comm_projection_unknown_acceptance_resolved`, `comm_projection_failed`, and the warning `comm_projection_evidence_contradicts_attempt` when SES reports an attempt whose recorded result was `REJECTED`/`TRANSIENT`.
- **Platform intents:** no activity, notification or workflow (spec §9).

## 4. Suppression rules and audit

- Decision from `suppressionForEvent` only: `BOUNCE` with `PERMANENT` → `HARD_BOUNCE`; `COMPLAINT` → `COMPLAINT`; never for simulator rows; never for `TRANSIENT`/`UNDETERMINED` bounces or `DELIVERY_DELAY`.
- Applied only after the event matched a platform intent **and** the recipient hash matched (so the stored address is the intent's own recipient, normalized like the inbox writer). A mismatch is quarantined, never suppressed.
- `insert … on conflict ("addressHash", reason) where "revokedAt" is null do nothing`: one active row per address and reason; a repeated bounce or a second message to the same address adds nothing. A row revoked later can be re-created by a new event.
- A new row writes a `PlatformAuditLog` row through `writePlatformAuditRow` **in the same transaction** (a failed audit rolls back suppression and projection; the row is retried): actor `SYSTEM` / `communications-projection`, channel `JOB`, action `PLATFORM_EMAIL_SUPPRESSION_ADDED`, target `PLATFORM_EMAIL_SUPPRESSION` + id, no tenant, metadata `{reason, recipientDomain, sourceInboxId, platformIntentId, eventType, bounceType}`. The address is never in the audit row or logs (only in the suppression row, readable only through the owner path, as designed in WP-4).
- A bounce after delivery still suppresses (the event is recorded; delivery stays `DELIVERED`).
- **Admin read (no UI now).** A platform-admin route (for example `GET /api/platform/communications/suppressions`, guarded like the B21 audit route) would call `parsePlatformSuppressionQuery(searchParams)` then `listPlatformEmailSuppressions(filters)`: filters `state` (ACTIVE default / REVOKED / ALL), `reason`, exact `address` (matched by hash), `domain`, `limit` ≤ 100, keyset `cursor`; each row has the address, reason, created/revoked fields and the source event (type, bounce type, time, configuration set, sanitized diagnostic). A review screen for unmatched events would call `listQuarantinedProviderEvents({ limit, before, includeRetrying })`. Revocation (a recorded update + its own audit action) is not built here.

## 5. Quarantine reasons (`CommunicationEventProjection.lastErrorCode`)

| Code | Retried? | Meaning |
|---|---|---|
| `UNMATCHED_RETRYING` | yes, until the window | no attempt found yet |
| `UNMATCHED` | no | still no attempt after the window |
| `AMBIGUOUS_MATCH` | no | two attempts/intents claim this SES message id |
| `TAG_MISMATCH` | no | `crm_attempt` / `crm_scope` / recorded provider id disagree |
| `PROVIDER_CONTEXT_MISMATCH` | no | account, region or configuration set differs from the attempt |
| `RECIPIENT_MISMATCH` | no | the event's recipient is not the message's recipient (e.g. other recipients of a multi-recipient event) |
| `STATUS_CONFLICT` | no | the message is `QUEUED`, `FAILED`, `SUPPRESSED`, `CANCELLED` or `EXPIRED` |
| `TENANT_SCOPE_DEFERRED` | no | tenant (`CommunicationOutbox`) message; tenant projection is P2 |

`matchedScope/Id` is set only when correlation succeeded and a later check failed (`RECIPIENT_MISMATCH`, `STATUS_CONFLICT`, `TENANT_SCOPE_DEFERRED`), for review context; quarantined rows never change any message. Final quarantines keep `leaseExpiresAt` null; a reviewer can re-queue a row by setting it `PENDING` (a P1-4/P2 admin action, not built).

`OPEN`/`CLICK`/`SUBSCRIPTION`/unknown types cannot reach the projection in P1: the inbox CHECK accepts only the 7 published types and WP-8's normalizer refuses others (they stay in SQS and go to the DLQ, which alarms). The p1-3 "record an OPEN and log an alarm line" case is therefore enforced upstream; if a later migration widens the inbox, this job needs a branch for it.

## 6. Job registration needed (not done: shared files)

`src/lib/server/job-registry.ts`, in `realtimeEntries`:
```ts
"communications.projectProviderEvents": {
  name: "communications.projectProviderEvents", queueClass: "realtime", isRecurring: true,
  repeatMs: 5_000, isTenantScoped: false,
  description: "Projects committed provider events (comm.provider_event_inbox) onto platform messages: state, suppression, quarantine.",
},
```
`scripts/worker.ts`: `import { projectProviderEvents } from "@/lib/server/comm-projection";` and in `RECURRING_PROCESSORS`: `"communications.projectProviderEvents": () => projectProviderEvents({ limit: 100 }),`. Extend `tests/job-registry.test.ts` for the new name. To honour `COMM_UNMATCHED_QUARANTINE_AFTER`, read it in `worker.ts` (documented in `deploy/vps/.env.example`, which `env:check` requires) and pass `unmatchedWindowMs`; `src/` reads no new variable.

Runtime needs: the CRM worker's owner login (`DATABASE_URL`) must read schema `comm` (USAGE + SELECT, already granted by 0172's `comm_admin_grant_crm_reader` and the ops SQL) and write the platform tables + `PlatformAuditLog` (owner/BYPASSRLS path, as for A03). At the restricted-login release `crm_app` keeps that path for this job only if it stays on the owner pool.

## 7. Test results (exact)

- `npx vitest run tests/comm-projection.test.ts tests/comm-projection-native.test.ts` with `COMM_PROJECTION_TEST_DATABASE_URL` → a freshly created and migrated `wp9_final` database (migrations through 0175 present in the tree at that moment, including other agents' 0173 and 0175): **2 files, 40 passed** (27 unit + 13 native); run a second time against the same database: **40 passed** (rerun-safe). End state: 138 PROJECTED, 4 IGNORED_SIMULATOR, quarantined 4 RECIPIENT_MISMATCH / 4 TAG_MISMATCH / 2 PROVIDER_CONTEXT_MISMATCH / 2 STATUS_CONFLICT / 2 UNMATCHED, 0 FAILED; 28 suppression rows = 28 audit rows.
- Native cases: SEND→DELIVERY once; duplicate fingerprint refused (23505) and a projected row never reprocessed; DELIVERY before SEND/DELAY and BOUNCE after DELIVERY (stays DELIVERED, latestEventAt monotonic); multi-recipient (only the own recipient projects); simulator bounce/complaint → IGNORED_SIMULATOR, state moves, no suppression, no audit; UNKNOWN_ACCEPTANCE resolved by a tagged SEND (acceptedAt = send time, payload cleared, manual flag cleared) and by a DELIVERY for a crashed attempt with no result, never re-queued; event before its attempt is visible → UNMATCHED_RETRYING then PROJECTED after the retry time; unmatched → UNMATCHED after 24 h, no intent touched, listed for review; context/tag mismatch and status conflict quarantined with no change; hard bounce + complaint → one row each with a SYSTEM audit row without any address, admin list/filter/keyset; transient/undetermined bounce and delay never suppress; three concurrent runners over 50 rows → every row `attempts = 1`, one suppression and one audit per bounced address; a row whose advisory lock is held is skipped, and a 5 s message-row lock gives `FAILED`/`LOCK_TIMEOUT` with a retry, then `PROJECTED` with `attempts = 2`.
- Mutation checks (source restored byte-identical with `cmp` each time): removing the due re-check → the concurrency test fails; feeding simulator events as real → the simulator test fails; removing the recipient-hash check → the multi-recipient test fails.
- `tsc`: `npx tsc --noEmit -p .` **fails, only in `src/lib/server/platform-email-templates.ts` (WP-10, in progress: unterminated regex, 6 syntax errors)**, which stops the whole-project check. A scoped `tsc` (root config, `include` = the five WP-9 files and their imports, including `platform-audit.ts` and the service's `normalize.ts`) → **exit 0**.
- `npx eslint` on the five changed files → **0 problems**.
- `npm run lint:crm` → **exit 1: 1 error, 1 warning, neither in WP-9 files** (parse error in WP-10's `platform-email-templates.ts:70`; the existing warning in `src/lib/api.ts:127`).
- Full `npx vitest run` (once, native URL unset) → **Test Files 13 failed | 415 passed | 1 skipped (429); Tests 1 failed | 5202 passed | 13 skipped (5216)**. The 12 suite failures are transform errors from WP-10's `platform-email-templates.ts`; the 1 test failure is `tests/log-redaction-guard.test.ts` flagging WP-10's `src/lib/server/platform-email-dispatch.ts:76`. The 1 skipped file / 13 skipped tests are this WP's native file. None involve WP-9 files.
- Not run: the focused/expanded P0 isolation harness, `typecheck:comm` (no service change), `job-registry` test (no registration), tenant RLS modes (P1 projects platform tables only).

## 8. Open questions / decisions for the coordinator

1. **Divergence from the p1-3 test list, by design (state model wins):** an event tag-matched to a `SENDING` intent moves it to `SENT` immediately (the plan text says "quarantined, then projected after outcome commits"), and `REJECT` on `UNKNOWN_ACCEPTANCE` gives `SENT` + delivery `REJECTED` (the plan says `FAILED`). Both follow `comm-message-state.ts` (every SES event proves the API accepted the call) and the LEDGER follow-up "outcome accepts an early-event sent". **WP-5's outcome operation must treat `SENT` with the same `providerMessageId` as an idempotent ACCEPTED, and refuse (no change) a later `UNKNOWN_ACCEPTANCE`/`TRANSIENT`/`REJECTED` report for an intent already `SENT`.** The projection keeps `claimId`/`claimGeneration` so that report can still be matched to its claim.
2. **`crm_intent` is not checked.** The claim contract calls `intentRef` opaque and WP-5 has not fixed it; the attempt row is authoritative. If WP-5 sets `intentRef = PlatformMessageIntent.id`, adding an equality check to `verifyCandidate` is a one-line change.
3. **Indexes (candidate migration 0177, not created):** (a) `comm.attempt_result ("providerMessageId")` for the untagged fallback (today a sequential scan, rare path); (b) `comm.provider_event_inbox ("receivedAt", id)` and (c) extending `CommunicationEventProjection_work_idx` to `QUARANTINED`. Discovery of new rows is an anti-join over the whole inbox each tick: fine at P1 volume, a cost once the inbox holds millions of rows (also relevant to the inbox's missing retention path, WP-4 follow-up 5).
4. **`crm_env` is not checked.** With Q2 (test in production) all environments share one account and queue; if a non-production CRM ever sends through the same account, events from it would quarantine as `UNMATCHED`. Decide whether a foreign `crm_env` should be quarantined with its own reason instead of retrying for 24 h.
5. **Tenant scope** is matched but deferred (`TENANT_SCOPE_DEFERRED`, final). P2 needs a re-queue path for these rows plus tenant-scoped transactions, tenant suppression and the activity/credit effects.
6. **Revocation and re-queue admin actions** (suppression revoke with its own audit action; quarantine re-queue) and the admin UI are not built.
7. Records not updated by this WP: HANDOFF, LEDGER, TRACEABILITY (T06/T07/T08/D09 partial evidence) belong to the coordinator.
