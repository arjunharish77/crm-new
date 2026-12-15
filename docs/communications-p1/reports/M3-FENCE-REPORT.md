# M-3: database claim fence on `comm.attempt` (migration 0183)

**Status:** implemented and tested locally on disposable PostgreSQL 16 and Redis. Not deployed, not applied to the dev database, not committed.
**Approval:** owner approved M-3 as a separate, tested step on 13 Dec 2026.
**Sources:** P1-CRM-REVIEW.md M-3; REVIEW-FIXES-REPORT.md "M-3" (the proposal and race analysis); G2_SERVICE_PRINCIPAL_DESIGN.md.

## 1. What it does

`comm.attempt` now accepts a row only while the message it names is **SENDING under exactly that claim**: same `claimId`, same `claimGeneration`, and a `leaseExpiresAt` later than the **database clock** (`clock_timestamp()`, the same clock the CRM's reclaim uses).
- `PLATFORM` scope checks `public."PlatformMessageIntent"` (`id = platformIntentId`).
- `TENANT` scope checks `public."CommunicationOutbox"` (`("tenantId", id)`, with `dispatcher = 'COMM_SERVICE'`).

Any other insert fails with **SQLSTATE `P0001`** and the message prefix **`COMM_ATTEMPT_FENCE`**. Every reason gets the same message, so the service learns nothing about rows it can't read.

The stalled-worker scenario from the review now ends like this:
1. Worker A fetches the payload.
2. A stalls, and its lease expires.
3. The CRM reclaims the message for generation G+1.
4. A wakes up and tries to insert its attempt. The database refuses it, so A never sends.

## 2. Migration `migrations/0183_comm_attempt_claim_fence.sql`

- **Contents:** one trigger function and one trigger. It is additive only: no table, column, grant or policy changes. It follows the house rules (lock and statement timeouts first, one transaction).
- **Function `comm.attempt_claim_fence()`:**
  - lives in schema **`comm`**, not public;
  - is `SECURITY DEFINER` and owned by the migration owner (whoever runs it);
  - has `SET search_path = pg_catalog, pg_temp`;
  - names every relation with its schema (`public."…"`, `pg_catalog.clock_timestamp()`);
  - reads only the compared columns (`select true …`) and returns `NEW` unchanged;
  - has `REVOKE ALL … FROM PUBLIC`. Firing a trigger needs no EXECUTE, and calling the function directly as the service is refused with 42501 (tested).
- **Trigger `comm_claim_fence`:** `BEFORE INSERT … FOR EACH ROW` and `ENABLE ALWAYS`, like the other comm triggers. It is idempotent (`drop trigger if exists` / `create or replace`). It fires before `comm_stamp` (alphabetical order). `dbRole` is still stamped as the inserting role (tested).
- **Install guard:** a DO block refuses to install the fence (`COMM_ATTEMPT_FENCE_OWNER`) if the installing role can't read both message tables past row security. Such a fence would refuse every attempt and stop all sending.
- **Locking: `FOR SHARE` on the message row.** This deliberately differs from the review's `FOR KEY SHARE`. FOR SHARE conflicts with the CRM's `FOR NO KEY UPDATE`, which gives two guarantees:
  - an in-flight reclaim makes the insert wait, and READ COMMITTED then re-checks the committed new version and refuses (tested);
  - a reclaim's `FOR NO KEY UPDATE SKIP LOCKED` passes over a row whose attempt insert is in flight, and its next pass sees the committed attempt (tested).

  This closes the sub-millisecond lease-boundary window that the review had left to the CRM's open-attempt check. The service's insert is a single autocommit statement, so CRM fenced operations wait at most one statement (comm-rows.ts already says "the fenced operations wait").
- **Considered, not added: `payloadConsumedAt is not null`** for PLATFORM. Claims whose content travels in the claim (`hasSealedPayload: false`) have no payload step, and the fence would then refuse all of them.

## 3. B06 guard and the owner's reads under row security (RLS)

**B06** (`src/lib/db/runtime-role.ts`) refuses a transaction when the runtime role can EXECUTE a `SECURITY DEFINER` function in schema **public**. The fence passes this guard twice over:
- it is in schema `comm`;
- EXECUTE is revoked from PUBLIC, so nobody, the runtime role included, holds EXECUTE on it.

`scripts/lib/communications-p0-boundaries.ts` (B06 audit) checks public definers only, so it is unaffected.

**Row security.** `PlatformMessageIntent` and `CommunicationOutbox` have RLS **enabled and not forced** (no migration forces RLS on public tables). A table owner therefore reads them without any policy. The fence runs as the owner of schema `comm`, which is always the migration owner, i.e. the owner of `SchemaMigration`. In every world that role also owns the public tables:

| World | Fence owner | Reads the tables because |
|---|---|---|
| A, before the restricted-login release | `crm_app` (superuser) | superuser |
| A, after `harden-db-roles.sql`, production shape | `crm_bootstrap` (the renamed superuser) until `comm-service-role.sh` runs | superuser |
| A, after `comm-service-role.sh` (realigns every comm function, the fence included) | `crm_owner`, NOBYPASSRLS | owns the tables |
| B1 / B2, migrations run as `crm_owner` | `crm_owner`, NOBYPASSRLS | owns the tables |
| Rollback (`harden-db-roles-rollback.sql`) | `crm_app` (superuser again) | `REASSIGN OWNED BY crm_owner` moves comm and the fence with the public tables |

**No narrow owner-read path is needed.** `comm_service` and the tenant role get nothing new: `comm_service` still can't name a public table, and this is tested in all three worlds.

**If ownership ever diverges** (for example a phase F change that forces RLS or moves table ownership), three checks fail closed and loudly rather than silently refusing every send:
- the install guard;
- the service readiness check (`ATTEMPT_FENCE_OWNER_CANNOT_READ`);
- ops check 19.

## 4. Service changes (`apps/communications`)

- **`dispatch/attempt-fence.ts` (new):**
  - `isAttemptFenceError` matches P0001 plus the prefix only. Other P0001 errors and FK errors are not treated as a lost claim.
  - The monitor's checks run as `comm_service` and read only the system catalogs:
    - the trigger is present, BEFORE INSERT ROW, `tgenabled = 'A'` and not internal;
    - its function is `comm.attempt_claim_fence()`, SECURITY DEFINER, with the fixed search_path;
    - PUBLIC can't execute it;
    - the function's owner can read both tables past RLS (superuser, BYPASSRLS, or table owner with RLS not forced) and holds USAGE/SELECT/UPDATE.
  - It also runs a **functional probe**, at start and then at most every 5 minutes: an attempt for a message id that cannot exist, inside a transaction that is always rolled back, must be refused with `COMM_ATTEMPT_FENCE`.
  - It returns stable codes: `ATTEMPT_FENCE_MISSING`, `…_NOT_ENABLED_ALWAYS`, `…_NOT_DEFINER`, `…_SEARCH_PATH`, `…_PUBLIC_EXECUTE`, `…_OWNER_CANNOT_READ`, `…_WRONG_TIMING`, `…_WRONG_FUNCTION`, `…_NOT_ENFORCED`, `…_CHECK_FAILED`.
  - Logging: an `error` log `attempt_fence_unavailable` on every change and at least once a minute while the fence stays broken, and an `info` log `attempt_fence_restored` when it recovers.
- **`dispatch/attempts.ts` / `types.ts`:** `insertAttempt` resolves `"CLAIM_LOST"` on the fence error, alongside `INSERTED` and `DUPLICATE`.
- **`dispatch/pipeline.ts`:**
  - **`CLAIM_LOST`** → `skip("CLAIM_LOST")` with a warn log `attempt_claim_lost`. There is no provider call, no result row, no report and no release (the attempt had started). The job completes and is dropped, and the newer claim owns the message. No attempt row exists for this generation, so UNKNOWN_ACCEPTANCE can't arise from it.
  - New optional `attemptFenceReady()`, checked at the step 1 pre-checks and again just before the insert. While it is false, the claim is released with `NOT_READY` (`ATTEMPT_FENCE_UNAVAILABLE`) and nothing is written.
- **`sender-dispatch.ts`:**
  - `start()` runs the fence check **first**, before GetAccount and before any claim. If the check fails, it throws `ATTEMPT_FENCE_UNAVAILABLE:<code>`, so dispatch never starts (`dispatch_start_failed`; readiness `dispatch: DISPATCH_START_FAILED`).
  - A new readiness check **`attempt_fence`** reports the code.
  - Once dispatch is running, the fence is re-checked every 60 s. The claim loop only claims while `fence.healthy()`, and queued jobs release as above.
  - `service.ts` is unchanged.
- **Release order:** apply 0183 **before** the image that checks it. A sender that started without 0183 does not dispatch; restart it after migrating.

## 5. CRM side and ops SQL

- **`deploy/vps/sql/comm-service-role-check.sql`, new check 19 (part of the READY verdict).** It checks:
  - the trigger shape and `ENABLE ALWAYS`;
  - DEFINER and the fixed search_path;
  - **`md5(prosrc)` pinned** to the migration's body. `tests/comm-0183-attempt-fence.test.ts` asserts the pin equals the md5 of the body in 0183. This applies the I-3 lesson: the owner could replace the function body, and a replaced body now makes the check NOT READY;
  - neither PUBLIC nor the service role can execute it;
  - the owner can read both tables past RLS.
- `comm-service-role.sql` needed no change. Its step 3 already realigns every comm function to the migration owner.
- `docs/runbooks/RESTRICTED_LOGIN_RELEASE.md` gained one sentence: the comm realignment after hardening includes the fence, which then runs as `crm_owner`.

## 6. Tests and evidence

All runs used a disposable PG 16.14 cluster under the scratchpad `m3-pg`:
- 127.0.0.1:55580, `unix_socket_directories=''`, scram-sha-256;
- generated databases only;
- a throwaway Redis on 127.0.0.1:6396.

The dev database was never used. Logs are the `m3-*` files in the session scratchpad. The cluster and Redis were stopped and removed afterwards.

| Command | Result |
|---|---|
| `scripts/comm-p1-migration-roles-smoke.ts` (worlds A, B2, B1) | **PASS**. 0183 is applied by the non-superuser owner in B; the database stays HARDENED. In each world:<br>• the fence owner is the migration owner, `rolsuper=false`, `rolbypassrls=false`, and owns both tables;<br>• the G2 probe as the service role accepts the current claim;<br>• it refuses (P0001, no row written): stale generation, another claim id, an expired lease (DB clock), an intent that isn't SENDING, outbox stale generation, outbox expired lease, an outbox row that isn't SENDING, an outbox row owned by the LEGACY dispatcher, an unknown intent or outbox, another tenant's outbox;<br>• the error text is `P0001 COMM_ATTEMPT_FENCE: …`;<br>• the function can't be executed directly;<br>• the service still gets 42501 on every probed public table;<br>• the **service's own readiness check** (catalog + probe) passes as the service role;<br>• check SQL verdict READY (check 19) |
| Mutation: lease condition removed, md5 pin left as is | Smoke **fails** at once (check 19 NOT READY); attempts-pg **fails** |
| Mutation: lease condition removed **and** md5 pin updated | Smoke **fails** in world A: "claim fence, expired lease: expected P0001, got success" and "refused inserts wrote rows". Both files were restored afterwards (`cmp` identical) |
| `scripts/comm-operations-check.ts --run` (both `ENFORCE_TENANT_RLS` modes) | **PASS, 60 scenarios** (same count as before) |
| `COMM_PROJECTION_TEST_DATABASE_URL=… vitest tests/comm-projection-native.test.ts` (fresh DB migrated through 0183) | **19/19** |
| `vitest attempts-pg.test.ts` (PG) | **7/7** (details below) |
| `vitest attempt-fence-pg.test.ts` (PG) | **9/9** (details below) |
| `vitest dispatch-service-e2e.test.ts` (PG + Redis) | **2/2** (details below) |
| `vitest usage-rebuild-pg.test.ts` | pass (fixture now leases first) |
| Hermetic `vitest attempt-fence.test.ts` | 6 tests: mapping, store mapping, codes per broken property, probe cadence and rollback, log throttling and restore |
| Hermetic `vitest pipeline.test.ts` | 3 new tests (details below) |
| `npm run test:comm` (hermetic) | **40 files passed, 6 skipped; 480 tests passed** |
| `npm run test:comm` with PG + Redis | 514 passed, 2 failed, 8 skipped. Both failures are latency-target cases in `performance.test.ts`, on a run that took 332 s on a loaded machine. **Re-run on its own with PG + Redis: 3/3 passed** |
| `npx tsc --noEmit -p .` | First run: 4 errors, none in M-3 files (`comm-preferences.ts`, `communications.ts`, both being edited by other agents at the time). **Final re-run: clean (exit 0)** |
| `npm run typecheck:comm` | pass |
| `eslint` on the 19 changed files | pass |
| `npm run lint:crm` | pass |
| Related CRM tests: `comm-p1-migrations`, `comm-0183-attempt-fence`, `comm-service-role-script`, `comm-release`, `comm-review-fixes`, `comm-0177-indexes`, `comm-0178-indexes`, `comm-wp5-operations`, `comm-platform-intent-policies-migration`, `comm-projection` | **10 files, 131 tests passed** |

**`attempts-pg.test.ts` (7 tests):**
- happy path and duplicate;
- `CLAIM_LOST` for an unknown intent, stale generation, the same claim at an older generation, an expired lease and a non-SENDING row, with no row written;
- the raw P0001 error and message;
- the current claim accepted after a restore;
- **the review's scenario:** a reclaim during the payload step gives worker A `CLAIM_LOST` (no send, no report, no row), and the newer claim sends **exactly once**;
- the in-flight reclaim wait;
- the SKIP LOCKED pass;
- the full pipeline happy path.

**`attempt-fence-pg.test.ts` (9 tests):** the monitor passes as the `comm_service`-shaped login, and the probe leaves no row. It fails closed with the right code for each break, then is reinstalled and restored:
- trigger dropped;
- trigger disabled;
- trigger set to ENABLE instead of ENABLE ALWAYS;
- SECURITY INVOKER;
- search_path reset;
- PUBLIC granted EXECUTE;
- owner changed to a NOBYPASSRLS non-owner;
- a body that returns `NEW` passes the catalog check but fails the probe (`NOT_ENFORCED`).

**`dispatch-service-e2e.test.ts` (2 tests):**
- the happy path still makes **exactly one** SendEmail, and readiness includes `attempt_fence: true`;
- **new:** with the trigger dropped, `startService` logs `attempt_fence_unavailable` (`ATTEMPT_FENCE_MISSING`) and `dispatch_start_failed`. Dispatch is not started, readiness reports `attempt_fence: ATTEMPT_FENCE_MISSING` and `dispatch: DISPATCH_START_FAILED`, and there were no claim calls, no SendEmail and no attempt row.

**`pipeline.test.ts` (3 new tests):**
- a reclaim after the payload gives `CLAIM_LOST`, and the newer claim sends once;
- stale generation, expired lease and non-SENDING are each `CLAIM_LOST`;
- with the fence unavailable, the claim is released `NOT_READY` at both gates.

`FakeCrm` now applies the fence by default (`MemoryAttemptStore.fence`), so the recovery, harness and performance simulations also run under it.

**Fixture changes:**
- `tests/communications-service/limits/pg-fixture.ts`: the stubs gained claim columns and RLS, 0183 is applied, and there is a new `lease()` helper.
- `scripts/lib/comm-service-db-probe.ts`: the fixtures are SENDING under the probe's claim, and the fence cases (5b) were added.
- `scripts/lib/comm-operations-check.ts`: scenarios that deliberately write a **late** attempt (after a reclaim, or on a SENT or SMTP row) first assert that the fence refuses it. They then write it with the trigger disabled inside one owner transaction (`lateWithoutFence`), to keep proving the CRM's own defence in depth.
- `tests/comm-projection-native.test.ts`: attempts are written under a claim, in one transaction.

## 7. Not run / limits

- **`tests/comm-simulator-acceptance-native.test.ts` was not run.** Its guard only accepts ports 55510–55519, outside this task's 55580–55589 range. Its fake service writes attempts with the real claim from `claimCommWork`, so the fence should accept them, but that is unproven here.
- **`scripts/communications-p0-isolation-check.ts`** (the P0 harness that also calls the G2 probe) was not run. The probe it calls is the one the roles smoke ran three times.
- **`performance.test.ts` with Redis:** two latency-target cases failed in the long, loaded full run. Run on its own with PG + Redis, all 3 passed. The inline cases also passed in the hermetic `test:comm` run, and the fake fence costs one map lookup per insert. Treat it as load-sensitive, not as an M-3 regression.
- Not deployed. Production needs 0183 before the new image, then `comm-service-role.sh --check` (READY, check 19).

## 8. G2 design delta (one paragraph for the coordinator to record)

**G2 §4.1 delta (M-3, owner-approved 13 Dec 2026, migration 0183).** `comm.attempt` gains a `BEFORE INSERT` claim fence, `comm.attempt_claim_fence()`:
- it is in schema `comm`, `SECURITY DEFINER`, owned by the migration owner;
- it has `search_path = pg_catalog, pg_temp`, `EXECUTE` revoked from PUBLIC, and `ENABLE ALWAYS`;
- it reads the referenced `PlatformMessageIntent` / `CommunicationOutbox` row on the service's behalf. It admits an attempt only while that row is SENDING with the same `claimId`/`claimGeneration` and a lease not passed by the database clock. Otherwise it raises `P0001 COMM_ATTEMPT_FENCE`, which the service treats as "claim lost" (no send).

This is the one owner-privileged code path that a `comm_service` action triggers. It grants `comm_service` no new privilege: no public USAGE, no table rights, no callable function. "The service needs no rights on the CRM table" (§4.1) still holds. The fence works without BYPASSRLS because its owner owns the public message tables, whose RLS is not forced. Ops check 19 pins its body by `md5(prosrc)` and verifies the owner's read path, and the sender refuses to dispatch (readiness `attempt_fence`) when the fence is missing or broken.

## 9. Files

**New:**
- `migrations/0183_comm_attempt_claim_fence.sql`
- `apps/communications/src/dispatch/attempt-fence.ts`
- `tests/comm-0183-attempt-fence.test.ts`
- `tests/communications-service/dispatch/attempt-fence.test.ts`
- `tests/communications-service/dispatch/attempt-fence-pg.test.ts`
- this report

**Changed:**
- service: `apps/communications/src/dispatch/attempts.ts`, `types.ts`, `pipeline.ts`, `index.ts`, `apps/communications/src/sender-dispatch.ts`
- ops SQL: `deploy/vps/sql/comm-service-role-check.sql` (check 19)
- scripts: `scripts/lib/comm-service-db-probe.ts`, `scripts/lib/comm-operations-check.ts`, `scripts/comm-p1-migration-roles-smoke.ts`
- tests: `tests/communications-service/limits/pg-fixture.ts`, `limits/usage-rebuild-pg.test.ts`, `dispatch/attempts-pg.test.ts`, `dispatch/pipeline.test.ts`, `dispatch/fakes.ts`, `dispatch-service-e2e.test.ts`, `tests/comm-projection-native.test.ts`
- docs: `docs/runbooks/RESTRICTED_LOGIN_RELEASE.md` (one sentence)

**Not touched:**
- console, registries, sender/consent/ledger code, `job-registry.ts`, `scripts/worker.ts`;
- LEDGER, HANDOFF, the G2 design doc;
- `apps/unnatividya`.

**Records still to update (coordinator):** LEDGER, HANDOFF, the G2 §4.1 note (§8 above), and the release notes ("0183 before the comm image; `--check` READY").
