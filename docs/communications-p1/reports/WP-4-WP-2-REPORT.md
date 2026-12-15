# Communications P1: WP-4 and WP-2 (database foundation): report

**Date:** 13 December 2026. **Scope:** WP-4 (p1-2 tasks P1-2.1 and P1-2.2) and WP-2 (p1-1 tasks P1-1.4 and P1-1.5) from [P1_PLAN.md](../P1_PLAN.md), with the owner decisions recorded in [LEDGER.md](../LEDGER.md).

**State:** implemented, and tested on a disposable PostgreSQL 16.14 cluster (port 55436, loopback only, SCRAM password authentication, initialised with `-U crm_app` so `crm_app` was OID 10 as on the VPS). Torn down afterwards. **Not** normal-dev-applied, **not** deployed, **not** production-activated. No git writes, no npm install, no new dependency, no VPS or AWS change.

**Not done here (deferred on purpose):**
- The B10 discovery filter in `src/lib/server/communications.ts`. See §8.
- The shared records (HANDOFF, LEDGER, TRACEABILITY, the P0 records). These belong to the coordinator.

## 1. Migrations

| File | WP | Content |
|---|---|---|
| `migrations/0171_communication_lifecycle_platform_intents.sql` | WP-4 | M-C and M-D |
| `migrations/0172_comm_service_schema.sql` | WP-2 | M-A and M-B, the foreign keys from the 0171 tables into `comm`, and the two grant functions |

Both migrations follow the 0165–0170 conventions:
- They are additive.
- They start with `set local lock_timeout = '5s'` and `statement_timeout = '60s'`.
- Re-running the runner reports `Skipped`. Re-executing either file directly is also a no-op (checked).
- No role, password or LOGIN appears anywhere in them.
- Every function is `SECURITY INVOKER` with a fixed `search_path`, and EXECUTE is revoked from PUBLIC.

### 0171: M-C, the `CommunicationOutbox` lifecycle columns

| Column | Definition |
|---|---|
| `dispatcher` | `text not null default 'LEGACY'`, check `LEGACY \| COMM_SERVICE` |
| `claimId` | text; format check `^[A-Za-z0-9_-]{16,64}$` |
| `claimGeneration` | `integer not null default 0`, must be ≥ 0 |
| `idempotencyKey`, `requestHash` | Both or neither. The key matches `^[A-Za-z0-9._:-]{8,200}$`; the hash is 64 hex characters |
| `category` | Nullable. One of the spec §9 categories: AUTHENTICATION, SYSTEM, TRANSACTIONAL, BUSINESS_COMMUNICATION, MARKETING |
| `expiresAt`, `acceptedAt` | timestamptz |
| `latestEventAt`, `latestEventType` | Both or neither. The type is one of the 7 SES event types |
| `deliveryState` | Nullable (null means the P1 projection does not track the row). One of `NONE`, `DELAYED`, `REJECTED`, `BOUNCED`, `DELIVERED`, `COMPLAINED` |

**Status check.** The check is rebuilt to keep every value it allows today (QUEUED, SENDING, SENT, FAILED, SUPPRESSED, CANCELLED) and to add UNKNOWN_ACCEPTANCE and EXPIRED.

**Bug found and fixed while building this.** The value-extraction regex copied from 0160 reads the check that 0160 itself writes (`'{QUEUED,…,CANCELLED}'::text[]`) as one value named `"{QUEUED,…}"`. That would have silently made QUEUED an invalid status. 0171 now parses both shapes and refuses anything unexpected. Both shapes were tested: the post-0160 shape on the real chain, and the bootstrap `ARRAY[...]` shape in a rolled-back transaction.

**Indexes:**
- `CommunicationOutbox_tenant_idempotency_key`: unique on (`tenantId`, `idempotencyKey`) where the key is not null.
- `CommunicationOutbox_comm_claim_idx`: on (status, `nextAttemptAt`) where `dispatcher = 'COMM_SERVICE'`.
- `CommunicationOutbox_tenant_id_key`: unique on (`tenantId`, id). This is the target of the composite foreign key from `comm.attempt`, so an attempt can never be attributed to another tenant's message.

### 0171: M-D, the platform tables

All four have row security enabled (not forced) with **no policy**. Only the owner path and BYPASSRLS logins can use them. None is granted to the service.

**`PlatformMessageIntent`**
- Columns: the plan's full list, plus `requestHash` (P0 invariant 2) and `needsManualDecision` (P1-2.6).
- `idempotencyKey` is unique and not null.
- `subjectUserId` has a foreign key to `User`. `subjectTenantId` is attribution only: nullable, no foreign key, in no policy.
- Constraints:
  - `sealedPayload` must match `^v[12]:`, so it is never plaintext.
  - A sealed payload may exist only while `route = 'SES'` and the status is QUEUED, SENDING or UNKNOWN_ACCEPTANCE. Terminal rows and SMTP-routed rows hold none.
  - Purpose and category must agree.
  - SENDING requires a claim and a lease.
  - SENT requires `acceptedAt`.
- Indexes for the claim, expiry, lease, provider-id and subject lookups.

**`PlatformEmailSuppression`**
- Holds the address hash and the normalized address.
- One active row per (hash, reason): a unique partial index where `revokedAt` is null.
- Revocation is a complete, recorded update: revoked-at, revoked-by and reason are set together.
- A MANUAL suppression needs an actor and has no inbox source.

**`PlatformCommunicationSettings`**
- A singleton: `id = 'singleton'`, with that row inserted by the migration.
- `systemEmailRoute` defaults to `SMTP`; the other values are `SES_CANARY` and `SES`.
- `canaryUserIds` is capped at 200 entries.

**`CommunicationEventProjection`**
- Keyed by `inboxId`. Status is PENDING, PROJECTED, QUARANTINED, IGNORED_SIMULATOR or FAILED.
- Lease and match columns, and a work index.

### 0172: M-A, schema `comm`

The schema is owned by the migration login. PUBLIC has no rights on it.

| Table | What it holds and its key rules |
|---|---|
| `comm.attempt` | One row **before** each provider call. Scope must agree with the target: TENANT means `tenantId` and `outboxId` are set; PLATFORM means `platformIntentId` is set and `tenantId` is null. Composite foreign key (`tenantId`, `outboxId`) to `CommunicationOutbox`; foreign key to `PlatformMessageIntent`. Unique on (claimId, generation, attemptNumber) and unique `correlationId`. |
| `comm.attempt_result` | Unique `attemptId`, with a foreign key. ACCEPTED if and only if there is a provider message id; error code if and only if the outcome is not ACCEPTED; `retryAfterSeconds` only for TRANSIENT. |
| `comm.provider_event_inbox` | Two dedupe keys: unique (source, `transportKey`) for the SNS MessageId and unique (source, `eventFingerprint`). The bounce type is present if and only if the event is a BOUNCE. **`isSimulator` must equal (`recipientDomain = 'simulator.amazonses.com'`)**, so the database, not the writer, decides what is simulator traffic. Only a recipient hash and domain are stored, never an address. tags and the redacted payload are JSON objects with size caps. |
| `comm.service_heartbeat` | worker (primary key), `seenAt`, `queueAgesMs`, version, `dbRole`. |

**Row security and triggers:**
- FORCE row security on all four tables. The policies are FOR SELECT and FOR INSERT only, plus FOR UPDATE on the heartbeat, all granted to PUBLIC; table privileges decide who can use them.
- No UPDATE, DELETE or ALL policy on the intake tables, so even the owner cannot change those rows.
- Triggers `comm_no_change` and `comm_no_truncate` refuse UPDATE, DELETE and TRUNCATE. `comm_stamp` sets the database clock and `current_user` on insert. All of them are ENABLE ALWAYS, so a superuser in replica mode is refused too.
- The heartbeat has its own stamp trigger, and its `worker` column cannot be changed.

**Foreign keys added for 0171:** `CommunicationEventProjection.inboxId` and `PlatformEmailSuppression.sourceInboxId`, both to `comm.provider_event_inbox`.

### 0172: M-B, the nonce store

`public."CommServiceNonce"`:
- Primary key (`keyId`, nonce). The formats are the ones in `comm-service-signature.ts`.
- An index on `expiresAt`.
- Row security on, with no policy.

### Grants: one source of truth, two possible orders

Two invoker functions hold the grant list. EXECUTE on both is revoked from PUBLIC.

**`public.comm_admin_grant_service_role(text)`**
1. Refuses the role if it has any of SUPERUSER, CREATEDB, CREATEROLE, BYPASSRLS, REPLICATION or INHERIT; if it has any membership, in either direction; if it owns anything; or if it is one of the CRM logins.
2. Then converges to exactly this list:
   - CONNECT on the database;
   - USAGE on `comm`;
   - SELECT and INSERT on attempt, attempt_result, provider_event_inbox and service_heartbeat;
   - UPDATE on heartbeat columns `seenAt`, `queueAgesMs` and `version` only.

   Before granting, it revokes everything the role holds in `comm`.

**`public.comm_admin_grant_crm_reader(text)`**
- Grants USAGE on `comm` and SELECT on all its tables.
- Does nothing for a superuser or for the schema owner.

**When the grants are applied:**
- 0172 calls both functions if `comm_service` or `crm_app` already exists.
- If the service role is unsafe, the migration reports a warning and skips it. Lock and other errors still fail the migration.
- `deploy/vps/sql/comm-service-role.sql` calls the same functions.
- A later migration that adds a `comm` table replaces the functions with the extended list and calls them again.

**Why not a group role:**
- The service role is NOINHERIT (G2 §3), so it could not use a group's privileges without `SET ROLE`.
- Creating the group would need CREATEROLE, which `crm_owner` doesn't have.

**What the CRM app role needs at the hardening release.** It needs USAGE on `comm` and SELECT on the `comm` tables. The new public tables get SELECT/INSERT/UPDATE/DELETE from the runner's existing grant step.

## 2. Delivery state model (WP-4 TypeScript)

The model is in `src/lib/server/comm-message-state.ts`: pure functions, no I/O.

**Lifecycle status:**
- Edges: QUEUED → SENDING, then SENT, FAILED, QUEUED (proven transient), UNKNOWN_ACCEPTANCE or EXPIRED. UNKNOWN_ACCEPTANCE can go only to SENT (evidence or manual), FAILED (manual) or EXPIRED. **It is never re-queued.**
- Terminal statuses have no exits.
- `applyAttemptOutcome`:
  - accepts a report only from SENDING;
  - TRANSIENT goes back to QUEUED only before expiry and within the attempt budget; otherwise EXPIRED or FAILED.

**Delivery state:**
- A lattice with ranks NONE < DELAYED < REJECTED < BOUNCED < DELIVERED < COMPLAINED. The projection is the join (maximum).
- The join is commutative, associative and idempotent, so duplicates and out-of-order arrival give the same result.
- A bounce after delivery never erases DELIVERED (spec §4).
- REJECT and RENDERING_FAILURE both map to REJECTED.

**`projectProviderEvent`:**
- Every SES event proves the provider accepted the message, so SENDING or UNKNOWN_ACCEPTANCE becomes SENT.
- `acceptedAt` is captured once and never moved.
- An event for a message in any other status is a CONFLICT: the caller quarantines it and nothing changes.
- `latestEventAt` never regresses. Equal timestamps are broken by a fixed event order.
- A transport duplicate (`alreadyProjected`) has no effect.

**Effects:**
- Suppression only for a permanent bounce (HARD_BOUNCE) or a COMPLAINT.
- History and analytics for real events.
- Billing only when a real event first proves acceptance.
- **Simulator events produce no suppression, history, analytics or billing effect in any status.**

**Tests.** `tests/comm-message-state.test.ts` (30 tests) covers:
- every event type against every status, and every outcome against every status;
- all 120 arrival orders of a realistic event set, and every pair of event types with equal timestamps;
- lattice laws over all pairs and triples;
- simulator isolation across every type and bounce type;
- rejection of malformed events;
- that every list equals the SQL CHECK lists parsed from 0171/0172.

## 3. Role provisioning (owner decision: not created by a migration)

**Files:**
- `deploy/vps/sql/comm-service-role.sql`: run as `crm_admin`, idempotent, one transaction.
- `deploy/vps/sql/comm-service-role-check.sql`: read-only; 18 checks, ending in `READY` or `NOT READY`.
- Wrapper `deploy/vps/scripts/comm-service-role.sh`: bash 3.2, the same env-file conventions as `harden-db-roles.sh`.

**What the ops SQL does:**
1. Creates `comm_service` with NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION.
2. If the role already exists, it re-forces those attributes, resets per-role settings and removes memberships in both directions. It **keeps** LOGIN, the password and the connection limit.
3. When `comm` exists, it makes the **migration owner** (the owner of `public."SchemaMigration"`) own `comm` and everything in it, then applies both grant functions (`app_role` defaults to `crm_app`).

It never sets LOGIN, a password or a connection limit. No secret appears in any file, argument or output.

**Operator procedure (VPS):**
```bash
cd /opt/unnatify-crm
sudo deploy/vps/scripts/comm-service-role.sh            # create/repair + check; before 0172: role only, the migration grants it
sudo deploy/vps/scripts/comm-service-role.sh --check    # exit 0 READY, 3 NOT READY
# in tmux, interactive: password typed at psql's \password prompt (sent as a SCRAM verifier), then LOGIN + limit
sudo deploy/vps/scripts/comm-service-role.sh --enable-login --connection-limit 5
sudo deploy/vps/scripts/comm-service-role.sh --disable-login   # stop switch: NOLOGIN + end its sessions; grants kept
```

**Admin login:** `POSTGRES_ADMIN_USER` from `.env.db-admin` or `.env`. Before the restricted-login release it falls back to `POSTGRES_USER`, the superuser `crm_app`.

**Release ordering:**
- Either order works: role first, then the migration grants it; or migration first, then the ops SQL grants it.
- **After the restricted-login release, run the ops SQL again.** On the production bootstrap shape, `harden-db-roles.sql` moves only `public` and `auth` (it prints a WARNING naming `comm`) and creates a new `crm_app`. Without the re-run, `comm` stays owned by `crm_bootstrap`, a later migration touching `comm` fails as `crm_owner`, and the new `crm_app` cannot read `comm`. The check reports `NOT READY` until the ops SQL has run. This was rehearsed (§5).

**Password and secret file.** The password goes into the service's database-URL secret file, `COMM_DATABASE_URL_FILE` at mode 0400 (P1-1.2/1.7). It never goes into `.env`.

## 4. Isolation proof (G2 §7, connecting AS the role with a password)

`scripts/lib/comm-service-db-probe.ts` runs the real ops SQL and then connects as the role. It is used in three places, so the same matrix ran in every world:
- the harness (migrations as a superuser);
- world A of the smoke (migrated as a superuser, then hardened);
- worlds B1 and B2 of the smoke (pre-P1 chain hardened, then 0171/0172 applied by the non-superuser owner, in both orders).

**Denied (42501):**
- **Reading any CRM table:** SELECT on `User`, `PasswordResetToken`, `ApiKey`, `CommunicationOutbox`, `SecurityPolicy`, `PlatformAdmin`, `Tenant`, `Lead`, `AuditLog`, `Notification`, `PlatformAuditLog`, `SecretAccess`, `SecretKeyCheck`, `SchemaMigration`, `DomainEventOutbox`, and all five P1 platform tables including `CommServiceNonce`.
- **Writing outside `comm`:**
  - inserts into `DomainEventOutbox`, `PlatformAuditLog`, `CommServiceNonce` and `PlatformEmailSuppression`;
  - updates of `CommunicationOutbox` and `PlatformMessageIntent`.
- **Calling code outside `comm`:**
  - `auth.jwt()`;
  - the legacy helpers;
  - both `comm_admin_*` functions;
  - sequence `nextval`.
- **DDL and server access:**
  - CREATE TABLE in `public` and in `comm`;
  - CREATE FUNCTION, VIEW or INDEX in `comm`;
  - CREATE SCHEMA;
  - ALTER, DROP or COMMENT on `comm` tables;
  - changing the owner of `comm`;
  - `pg_read_file`, `COPY TO PROGRAM`, `lo_import`, `ALTER SYSTEM`.
- **Bypassing row security or the append-only rule:**
  - disabling row security or removing FORCE;
  - DROP POLICY;
  - reading with `row_security=off`;
  - disabling a trigger;
  - `session_replication_role=replica`.
- **Changing intake rows:**
  - UPDATE, DELETE and TRUNCATE on attempt, attempt_result and provider_event_inbox;
  - DELETE of a heartbeat;
  - UPDATE of the heartbeat `worker` column.
- **Escalation:**
  - SET ROLE or SET SESSION AUTHORIZATION to the CRM login;
  - CREATE ROLE;
  - ALTER of its own SUPERUSER, CREATEROLE, CREATEDB, BYPASSRLS, REPLICATION, INHERIT or CONNECTION LIMIT;
  - granting itself a role.
- **Passing a grant on:** an attempted `GRANT ... TO PUBLIC` changed nothing.

**Allowed:**
- Platform and tenant attempt inserts. They are stamped with the database `dbRole` and time; forged values are overwritten.
- Results and provider events.
- Heartbeat insert and upsert.
- Reading its own rows.

**Constraint checks while allowed (expected codes):**

| Case | Code |
|---|---|
| Unknown intent | 23503 |
| Unknown outbox | 23503 |
| **Another tenant's message** (composite key) | 23503 |
| Platform attempt carrying a tenant id | 23514 |
| Duplicate claim, generation and attempt number | 23505 |
| A second result for the same attempt | 23505 |
| ACCEPTED without a provider message id | 23514 |
| SNS redelivery (same transport key) | 23505 |
| Duplicate publish (same fingerprint) | 23505 |
| Simulator event labelled as real, or real labelled as simulator | 23514 |

**The CRM login:**
- reads every `comm` table, here as a non-BYPASSRLS stand-in, which exercises the SELECT policy;
- writes none of them.

**Owner and superuser:** they cannot UPDATE or DELETE intake rows (`COMM_APPEND_ONLY`). Cleanup works only by disabling a trigger inside one transaction.

**Drift and repair.** CREATEDB, INHERIT, a membership, an extra UPDATE grant, or LOGIN without a connection limit each make the check `NOT READY`. The ops SQL repairs the attribute and grant cases. The grant function refuses an INHERIT role, a role with a membership, and the CRM login names. A wrong password is refused with 28P01; the cluster enforces SCRAM, and the probe notes it and skips this step on trust clusters.

**Measured, not granted:**
- Before the hardening release: TEMP on the database (the PUBLIC default, G2 §3).
- The role can always set its own session defaults (the ops SQL resets them).
- After hardening (rehearsal): TEMP denied, CONNECT to `postgres` denied, and no USAGE on `public`.

## 5. Both database worlds, and the production-shaped rehearsal

**`scripts/comm-p1-migration-roles-smoke.ts`** is new. CI's smoke loop picks it up through `scripts/*-smoke.ts`.

- **World A (migrated before the release).**
  1. The whole chain is applied as the superuser app login.
  2. The ops SQL makes the role READY.
  3. `harden-db-roles.sql` runs. The check now says NOT READY: the CRM login cannot read `comm`.
  4. `comm` is given to a "bootstrap" role to mimic production; the ops SQL realigns it to the owner and re-grants it. READY.
  5. The new `crm_app` reads `comm`.
  6. As `crm_owner`, the DDL a later migration would run (new `comm` table plus FORCE row security, `alter table comm.attempt`, both grant functions) works. CREATE ROLE is denied.
  7. The probe passes. `--upgrade` as the owner succeeds, and the database stays HARDENED.
- **World B2 (migration first, after the release).**
  1. The pre-P1 tree (≤0170) is applied, then hardened.
  2. `db-migrate-local.js --upgrade` as the **non-superuser owner, which has no CREATEROLE**, prints `Applied` for 0171 and 0172.
  3. The database is still HARDENED with no failed checks. The owner owns `comm` and the grant function.
  4. The ops SQL runs, then the probe passes. A re-run shows `Skipped`.
- **World B1 (role first, after the release, real name `comm_service`).**
  1. The ops SQL runs before the migration (notice "not migrated yet"; NOT READY).
  2. The owner's migration grants `comm_service` by itself: no "skipped" warning, and every service-side check passes.
  3. An INHERIT role is refused by the grant function. The probe passes. The database is HARDENED.
- **Mutation proof.** Appending `create role …` to 0172 made world B2 fail with "permission denied to create role", while world A passed. This shows world B really applies the P1 migrations as a non-superuser. The file was restored and verified byte-identical with `cmp`.

**Production-shaped rehearsal** (scratch script, real names, `crm_app` = OID 10):
1. Created `crm_admin`.
2. Migrated `crm` as the bootstrap `crm_app` (0171/0172 Applied).
3. Ran the ops SQL: READY.
4. Ran `harden-db-roles.sql`. It printed:
   - WARNING "other schemas exist (comm)";
   - the rename NOTICE;
   - "306 objects moved to crm_owner".
5. Effects after hardening:
   - `comm` was still owned by `crm_bootstrap`, and the check said NOT READY (owner, CRM login);
   - `--upgrade` as `crm_owner` still exited 0;
   - **`alter table comm.attempt …` as `crm_owner` failed with "permission denied for schema comm"**.
6. Ran the ops SQL again: "8 object(s) in schema comm now owned by crm_owner". READY.
7. Afterwards:
   - `crm_owner` DDL plus the grant function work;
   - the new `crm_app` reads `comm`;
   - `comm_service` (login simulated) inserts a heartbeat stamped `dbRole=comm_service`, and is denied `public."User"`, TEMP and CONNECT to `postgres`.
8. `check-db-roles.sql` was HARDENED except check 19, an environment deviation: `crm_admin` needs a password here because this cluster has no unix socket. A first run also failed check 17 because of my two extra scratch databases; with `ignore_dbs` only check 19 remained.

## 6. Separate DB roles for the sender and the events worker: evaluation

**What a split would buy:**
- A compromised SNS/SQS parser, the most exposed input, could not forge `comm.attempt_result` rows. The CRM trusts those as evidence for outcome reports.
- A compromised sender could not forge provider events, which drive acceptance reconciliation and suppression.

**What it would cost:**
- a second login, password and secret file;
- a second pool inside a connection budget that group 4 has not yet measured;
- a second grant function parameter and check;
- more operator steps.

**Recommendation: one role in P1.** P1 runs both loops in **one container and one process**, so both credentials would sit in the same memory. The split adds little until the event intake runs separately. The AWS credentials are already split (Q3).

**Split when the event intake runs in its own process or container.** The likely trigger is P2/P4 internet-facing webhook ingress. At that point:
- `comm_events` gets SELECT/INSERT on `provider_event_inbox` and the heartbeat;
- `comm_sender` gets attempt and attempt_result.

The schema already allows this cheaply:
- grants are per table, in one function;
- every row is stamped with `dbRole`, so the projection can then also require the expected writer role.

## 7. Backward compatibility (the deployed image keeps working)

**Smokes on the migrated database, current tree.** All exit 0:
- `system-activity`
- `unsubscribe`
- `campaign-launch-atomic`
- `template-approval`
- `tenant-suspend-audit`
- `audience-batches`
- `usage-limits` (after `ci-seed.ts`; it failed identically on the pre-P1 database before seeding)
- `module-health`
- `snippet-expansion`

**Committed HEAD code (`431cc16`, the deployed-image proxy).** I extracted it read-only with `git archive` and ran the same 9 smokes from that tree against **both** the P1 database (≤0172) and a pre-P1 baseline (≤0170). The result was 18/18 with exit 0.

**A real B10 worker tick from the HEAD code** on the P1 database:
- processed a legacy-shaped row: `QUEUED`, attempt 1, `COMMUNICATION_PROVIDER_NOT_CONFIGURED`, no stuck lease;
- the row kept `dispatcher=LEGACY` and `claimGeneration=0`.

On the baseline database the scratch script could only fail on reading the new column, which was expected.

**Harness.** The existing B10/B16/B17 checks and all other checks pass on the migrated schema.

## 8. Pending follow-ups (not done here)

1. **B10 discovery filter (blocks any `COMM_SERVICE` row).** After the owner's P0 commit, the following changes go into `src/lib/server/communications.ts`:
   - in `processCommunicationOutbox`, both the discovery query and the per-message `for update skip locked` re-read get `and o.dispatcher = 'LEGACY'`;
   - `queueCommunicationOnClient` writes `dispatcher` explicitly and validates `idempotencyKey`, `category` and `expiresAt`;
   - the SQL-text tests are updated, and a native check proves that "a `COMM_SERVICE` row is never claimed by a B10 tick in either mode".

   Until then the column defaults to LEGACY, and no code writes `COMM_SERVICE`, so current behaviour is unchanged. **Nothing may write a `COMM_SERVICE` row before this lands.**
2. **The restricted-login release must handle `comm`.** I did not edit the phase B files. Either:
   - add "run `deploy/vps/scripts/comm-service-role.sh` after `harden-db-roles.sh`" to `docs/runbooks/RESTRICTED_LOGIN_RELEASE.md` step 6, **or**
   - extend `harden-db-roles.sql`/`check-db-roles.sql` to treat schema `comm` like `public` (move ownership; grant the app login USAGE plus SELECT only).

   The second option is cleaner. The coordinator decides.
3. **Runbook p1-5 Step 7 and the deploy notes:** reference `comm-service-role.sh` (apply, `--enable-login`, `--check`, `--disable-login`) and the secret file.
4. **WP-5 notes:**
   - Service inserts into `comm.attempt` take FOR KEY SHARE on the referenced intent or outbox row through the foreign key check. Claims should use `for no key update skip locked`; plain `for update` would conflict.
   - The `outcome` operation must treat a row already marked SENT by an early event as an idempotent ACCEPTED.
   - Register a secret purpose for `PlatformMessageIntent.sealedPayload` in `secret-locations.ts` (not editable in this slice).
5. **Retention.** The intake tables have no purge path by design. A later reviewed migration would add one: an owner transaction that disables `comm_no_change` and re-enables it as ALWAYS.
6. **Deleting referenced rows.** The foreign keys from `comm.attempt` to `CommunicationOutbox`/`PlatformMessageIntent` are NO ACTION, so they block deleting a referenced message. This matters for tenant purge and for `scripts/demo/wipe.ts` once tenant rows go through the service (P2).
7. **Shared records:** HANDOFF, LEDGER, TRACEABILITY (D01, D09, T01, T07, T08 foundations), SCHEMA_PERMISSION_INVENTORY (5 new public tables and the `comm` schema), and the hardening-release grant list for `crm_app` (USAGE on `comm` plus SELECT).

## 9. Risks

- `TEMP` (the PUBLIC default) stays available to `comm_service` until the restricted-login release.
- If the restricted-login release ships without follow-up 2, `comm` keeps the wrong owner on the production shape. The `--check` command and this report flag it, and the rehearsal reproduced it.
- A misconfigured `comm_service` during a migration only produces a WARNING (the grants are skipped, so the service fails closed). Operators must read `--check`.
- A foreign key violation message tells the service whether an outbox or intent id exists. The ids are random UUIDs, so this is low risk.
- `PlatformEmailSuppression` stores the plaintext address next to its hash (per the plan, for the admin UI). It is readable only through the owner path.
- The `comm-p1-migration-roles-smoke.ts` smoke creates and drops the real-named `comm_service` role. It refuses to run if that role already exists, so it is meant for disposable clusters and CI only.
