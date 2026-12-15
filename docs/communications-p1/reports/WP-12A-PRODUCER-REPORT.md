# WP-12A report: the WP-5 platform intent producer, and reset and MFA notices on the intent path

**Date:** 13 December 2026.

**Scope:**
- P1-4.4 wiring: WP-10 invitations reach the WP-5 intent path.
- P1-4.2: the password-reset email on the intent path.
- P1-4.3: the MFA-change notice on the intent path.
- The coordinator's mid-task request G-3: an SES-routed reset or notice must not need the SMTP host.
- P1-4.7 (the platform-admin canary controls) was not built.

**State:** implemented locally and locally tested, using unit tests and a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes.
- Not reviewed, committed, deployed, normal-dev-applied or production-activated.
- No git writes and no `npm install`/`npm ci`.
- No AWS or VPS access and no email sent. SMTP went only to an in-memory capture.

## 1. Files

### New

| File | What |
|---|---|
| `migrations/0176_platform_intent_tenant_invite_policies.sql` | Three RLS policies on `PlatformMessageIntent`. Nothing else is created or changed. 0176 was free when checked (`ls migrations`: 0175, then 0177) |
| `src/lib/server/comm-platform-producer.ts` | The `PlatformIntentProducer` implementation (`commPlatformIntentProducer`, `createCommPlatformIntentProducer`, `handoffForIntent`), lazy registration (`invitationProducer`, `invitationEmailAvailable`), `PLATFORM_AUTH_EMAIL_ROUTE`, `enqueuePlatformEmailInOwnTransaction`, `notifyMfaChangeThroughIntent`, `mfaNoticeKey`, and the forgot-password gates `passwordResetMayRun` and `passwordResetAvailable` |
| `scripts/comm-platform-producer-check.ts` | Standalone native check. It generates a database and roles, migrates, runs both modes, scans for secrets and drops everything |
| `tests/comm-platform-producer.test.ts` | 19 tests: mapping, one send at most, cancel, owner reader, registration, settings, MFA key, G-3 |
| `tests/comm-platform-auth-route.test.ts` | 7 tests: reset routing (default path unchanged, intent path, D23, refusals, rollback, G-3) |
| `tests/comm-platform-intent-policies-migration.test.ts` | 6 static house-rule tests for 0176 |

### Modified

Each edit is small and explained.

**`src/lib/server/comm-intents.ts`** (WP-5), two edits:
1. `createPlatformMessageIntent` takes an optional fourth argument, `{ platformReader }`.
   - The read-only lookups go through it: the existing key (twice), the route and the suppression check.
   - The INSERT stays on the caller's client, inside the caller's transaction.
   - If the argument is omitted, behaviour is byte-for-byte the same as before.
   - Why: a restricted tenant transaction cannot read the platform tables.
2. `markPlatformIntentSmtpResult` takes an optional fourth argument, `errorCode`.
   - The default is `SMTP_SEND_FAILED`, which is the old fixed value. The code is validated against the column's pattern.
   - Why: G-3 needs `SYSTEM_EMAIL_NOT_CONFIGURED` recorded.

**`src/lib/server/user-onboarding.ts`** (WP-10), one import line:
- `invitationProducer` now comes from `comm-platform-producer.ts`. That version registers the WP-5 producer first when `PLATFORM_INVITATION_EMAIL=intent`.
- The three call sites are unchanged.

**`src/lib/server/platform-email-dispatch.ts`** (WP-10): **not modified.** Its rule that "intent" with nothing registered stays off, and its test, are unchanged.

**`src/app/api/users/access-status/route.ts`**: one import line. `invitationEmailAvailable` comes from the lazy resolver, so the admin UI shows ON in intent mode before the first invitation.

**`src/lib/server/password-policy.ts`**: P1-4.2.
- Adds an import, a branch to `requestPasswordResetThroughIntent`, the G-3 gate and two comment updates.
- The default path is unchanged.

**`src/lib/server/mfa.ts`**: P1-4.3.
- Adds an import and a branch to `notifyMfaChangeThroughIntent`, placed before the SMTP check (G-3), plus a comment update.
- The default path is unchanged.

**`src/app/api/auth/forgot-password/route.ts`**: G-3.
- GET `available` uses `passwordResetAvailable()`.
- POST runs the reset when `passwordResetMayRun()` is true.
- In smtp mode both reduce to `isSystemEmailConfigured()`, which is the old behaviour.

**`scripts/comm-p1-migration-roles-smoke.ts`**: the "pre-P1 tree" now stops before 0171.
- Before, it excluded only 0171/0172. That meant 0176 (policies on a 0171 table) and the existing 0177 (indexes on schema `comm`) would run before their tables existed. **0177 already broke this smoke before WP-12A.**
- World B now also asserts that 0176 is Applied, and then Skipped on a re-run, by the non-superuser owner.

**`.env.example` and `deploy/vps/.env.example`**: four comment lines documenting `PLATFORM_AUTH_EMAIL_ROUTE`, appended right after the unique anchor `# PLATFORM_INVITATION_EMAIL=off`.

**Not touched:** `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `comm-claims.ts`, `comm-outcomes.ts`, `comm-intent-jobs.ts`, `job-registry.ts`, `scripts/worker.ts`, LEDGER, HANDOFF and `instrumentation.ts`.

## 2. The producer

### `enqueue(client, request)`
`enqueue` calls `createPlatformMessageIntent` in the caller's transaction and does no network I/O.
- `templateId` and `templateVersion` come from `request.rendered`.
- For `AUTH_*` purposes, `tokenExpiresAt = request.expiresAt`, which is the token's own expiry. For `SYSTEM_*` it is null.
- The route is chosen once, inside `createPlatformMessageIntent`.

| Intent result | Handoff |
|---|---|
| SES route | `initialStatus: QUEUED`; `afterCommit` does nothing (the service sends) |
| New SMTP-routed intent | `initialStatus: null`; `afterCommit` sends **once** (memoised, so concurrent or repeated calls still send once) through `sendSystemEmail`, then `markPlatformIntentSmtpResult` |
| SMTP-routed with no SMTP account (G-3) | No send; `FAILED` / `SYSTEM_EMAIL_NOT_CONFIGURED` recorded on the intent |
| SUPPRESSED, either route | `NOT_SENT`, `errorCode: SUPPRESSED`; nothing sent |
| Duplicate key, same request | The stored state: QUEUED/SENDING/UNKNOWN → QUEUED, SENT, FAILED, SUPPRESSED/CANCELLED/EXPIRED → NOT_SENT. **Never a second send** |
| Error (e.g. `IDEMPOTENCY_KEY_REUSED`) | Propagates, and the caller's transaction rolls back |

**No fallback.** A failed SMTP send is FAILED and is never retried or rerouted. SES problems belong to the service and the claim/outcome operations. The plan allows no SMTP fallback on this path, so none exists.

A failure to *record* the SMTP result after a send keeps the send's outcome and does not resend. The row stays QUEUED on route SMTP; nothing claims it and the expiry job ends it.

### `cancel(client, key)`
It runs one statement:

```sql
update "PlatformMessageIntent" set status = 'CANCELLED', "sealedPayload" = null, "errorCode" = 'SUPERSEDED', "updatedAt" = clock_timestamp()
where "idempotencyKey" = $1 and status = 'QUEUED'
```

- Malformed keys run no query. Unknown and terminal keys match no row. Both are safe.
- **SENDING rows are left alone on purpose:**
  - the service has claimed them and may already be calling SES;
  - changing them would race the claim fence;
  - cancelling cannot recall a message in flight;
  - the link inside is already invalid, because the caller ended the token in the same transaction. A late delivery shows only a refused link.

### Owner reader
`enqueue` asks the caller's own connection whether it sees every platform row. The test is superuser, `BYPASSRLS` or table owner, using schema-qualified catalogs.
- If it does (legacy or owner transactions), everything runs on the client as before.
- If it does not (the restricted tenant role), the read-only lookups run on the CRM owner pool, which is a separate pool. The write stays on the client.
- This follows the existing pattern in `lockPasswordUser`.
- The owner pool is never borrowed while holding an owner-pool connection, so the pool cannot deadlock on itself.

### Registration: lazy (chosen)
The producer is registered the first time `invitationProducer()` is called while the mode is `intent`, in the caller's module graph.
- **Why not start-up registration in `instrumentation.ts`:** Next.js compiles instrumentation separately from route handlers. Module state set there is not guaranteed to be the instance a route handler reads. The registry is a plain module variable, not `globalThis`. A missed registration would silently behave as "off".
- Lazy registration:
  - cannot miss;
  - loads nothing when the mode is off;
  - behaves the same in scripts and tests;
  - keeps WP-10's "intent with nothing registered stays off" rule.

## 3. RLS solution: migration 0176

**Problem:** an invitation is created inside the admin's restricted tenant transaction. The user, its INVITE token, the audit row and the intent must commit together. `PlatformMessageIntent` had RLS enabled and no policy, so the restricted role was refused.

**Fix:** three policies, nothing else. The restricted tenant role gains exactly the following.

| Policy | Command | Allows |
|---|---|---|
| `platform_intent_tenant_invite_insert` | INSERT | All of these conditions together:<br>• `purpose = 'AUTH_INVITE'`, AUTHENTICATION, `subjectTenantId = app.tenant_id`<br>• a fresh state only: QUEUED/SUPPRESSED, no claim, attempt, acceptance or event<br>• the key `invite:<id>` names a **live, unused INVITE token of the same user and tenant** that does not expire before the intent<br>• the recipient is **that user's own saved email** |
| `platform_intent_tenant_invite_select` | SELECT | AUTH_INVITE rows of the current tenant. PostgreSQL applies this to `INSERT … ON CONFLICT … RETURNING` and `UPDATE … WHERE`, which the probe proved: without a SELECT policy even ON CONFLICT DO NOTHING was refused |
| `platform_intent_tenant_invite_cancel` | UPDATE | Only a QUEUED AUTH_INVITE row of the current tenant, and only into CANCELLED with `sealedPayload` null |
| — | DELETE | Nothing (no policy) |

**Why this is safe:**
- Route choice, suppression and key lookups stay on the owner path.
- `comm-claims.ts` rechecks route, canary, suppression and expiry before any send. Nothing the tenant role writes can make an email leave without those checks.
- Any row the role can update ends up dead.
- The sealed payload is ciphertext under the CRM keys.

**What the tenant role can read:** its own workspace's invitation intents, which includes ciphertext and its own users' addresses. It cannot read:
- other tenants' intents;
- reset links or security notices;
- platform (null-tenant) intents;
- suppression, settings or PlatformAdmin.

**Rejected: a SECURITY DEFINER insert function.**
- A callable public-schema definer is refused by the restricted runtime guard by design (B06, `runtime-role.ts`, "no allowlist").
- B21 §6.2 answered the same question for `PlatformAuditLog`: a definer in another schema "would only move the risk", so B21 used an INSERT policy.
- 0176 follows that precedent. Changing the B06 guard would reverse a recorded P0 decision, which is outside this slice.

**Rejected: an insert-only policy.** `createPlatformMessageIntent` uses `on conflict … returning`, and `cancel` needs `UPDATE … WHERE`. Both need SELECT visibility.

**Migration properties:**
- Idempotent: `drop policy if exists` before each `create policy`, and re-applied twice in the check.
- Timeouts as in 0165–0177.
- No role, grant, function or definer.
- Applies as a non-superuser owner that is `NOCREATEROLE NOCREATEDB` (roles smoke, world B2).
- PUBLIC policies like 0103 and 0169. The owner and BYPASSRLS logins ignore them, and `comm_service` has no right on the table.

**Atomicity:** proven in RLS mode by dropping the insert policy. The invitation then fails and **no user, token or intent remains**. An injected failure after enqueue also leaves neither row.

## 4. Reset (P1-4.2) and MFA notice (P1-4.3)

**Setting:** `PLATFORM_AUTH_EMAIL_ROUTE`.
- Default `smtp`: exactly today's direct send.
- `intent`: the intent path.
- Any other value means `smtp`.
- Documented in both env examples. `env:check` passes.

**Reset, intent mode:** one CRM owner transaction, which also covers platform accounts (D23). In order:
1. End the earlier RESET links, returning their ids.
2. Insert the new token.
3. Cancel `reset:<old id>` for each earlier link that is still QUEUED.
4. Render the email and enqueue `reset:<tokenId>`, with expiry equal to the token expiry.
5. Commit.
6. Send once if the intent is SMTP-routed.

The audit call is unchanged. The silent-return rules are unchanged: unknown, inactive or suspended workspace means nothing happens.

**MFA notice, intent mode:**
- A SYSTEM intent in its own short owner transaction.
- Key `mfa:<userId>:<change>:<minuteBucket>`. The expiry is the start of that minute + 24 h, so a repeat within the minute hashes the same and becomes a duplicate.
- Best effort, as today.

**G-3 (coordinator request):** in intent mode the SMTP check applies only to SMTP-routed intents.
- An SES-routed reset or notice is created with no SMTP settings.
- An SMTP-routed one without SMTP is recorded FAILED with `SYSTEM_EMAIL_NOT_CONFIGURED`. There is no fallback.
- The forgot-password route:
  - POST runs in intent mode;
  - GET offers the link in intent mode without SMTP only when the platform route is `SES`, because a canary still needs SMTP for everyone else.
- Smtp mode is unchanged.

## 5. Test commands and results

- **Environment:** Node 24.24.0 first on PATH (`export PATH=/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin:$PATH`), PG16 binaries `/opt/homebrew/opt/postgresql@16/bin`.
- **Cluster:**
  - location: `…/scratchpad/wp12a/data`
  - initdb `--auth=scram-sha-256 --pwfile`, superuser `wp12a_admin`
  - `-p 55452 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`
- **Isolation:**
  - every database variable was passed inline, with the unwanted ones set to empty;
  - the target database name was asserted before any write;
  - the cluster was stopped and its data directory and password file removed afterwards;
  - final generated database/role count on the cluster before removal: `0:0`;
  - the normal dev database was never used.

| Command | Result |
|---|---|
| `LOCAL_POSTGRES_ADMIN_URL=… node --import tsx scripts/comm-platform-producer-check.ts --run` (final, run twice) | **exit 0 both times**: "120 checks across both runtime modes (2323 text/json columns x 22 tokens scanned)"; generated databases/roles left 0:0 |
| Mutation 1: drop the owner reader for restricted callers | **check failed** at `[ENFORCE_TENANT_RLS=true] invitation -> one QUEUED SES AUTH_INVITE intent` (the route silently became SMTP). File restored, `cmp` identical |
| Mutation 2: `cancel` also matches SENDING | **check failed** (`a SENDING (claimed) intent is not cancelled`) **and the unit test failed**. Restored, `cmp` identical |
| `node --import tsx scripts/comm-p1-migration-roles-smoke.ts` (PSQL_PATH = psql 16) | **exit 0**. World B2: hardened pre-P1 chain, then 0171–0177 applied by the non-superuser owner (0176 asserted Applied, then Skipped on re-run), still HARDENED |
| `node --import tsx scripts/comm-operations-check.ts --run` (WP-5, after both `comm-intents.ts` edits) | **exit 0**, 42 scenarios across both modes |
| `scripts/wp10-auth-native-check.ts seed` (chain to 0173), full migrate (Applied 0175/0176/0177), `verify` | **47/47** |
| `scripts/forgot-password-smoke.ts` (default route, after the G-3 route change) | **9/9** |
| `node --import tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids` | **exit 0**, 28 PASS lines |
| `npx tsc --noEmit -p .` | exit 0 |
| `npx eslint` on the 12 changed/new TS files | exit 0 |
| `npm run lint:crm` | **Final run: 0 problems.** An earlier run failed once on `src/components/communications/platform-email-console.tsx:410` (react/no-unescaped-entities). That is another agent's in-progress file, and it was fixed by the time of the final run |
| `npm run env:check` | **Final run: passes** (64 CRM / 28 service settings). Earlier it failed only on `COMM_UNMATCHED_QUARANTINE_AFTER`, which is the coordinator's known item, not mine |
| vitest, 14 related files (the 3 new files, `log-redaction-guard`, `user-onboarding`, `password-policy`, `mfa`, `platform-email-templates`, `comm-wp5-operations`, `comm-p1-migrations`, `password-change-required`, `db-migrate-runner`, `mfa-enrolment-guard`, `auth`) | **225/225 pass** |
| Full `npx vitest run` (before G-3) | 452 files passed, 3 failed; 5,703 tests passed, 8 failed. All 8 failures are in files I did not touch: `tests/comm-domain-internal-routes.test.ts` (1), `tests/communications-service/compose-config.test.ts` (3), `tests/communications-service/service.test.ts` (4, provisioner role, P2 wiring) |

### Native check coverage
Each item below ran in both modes. In RLS mode it ran through the NOBYPASSRLS role with DML on every table.

**Invitations:**
- Lazy registration resolves `comm-intent`.
- Invitation with route SES gives one QUEUED SES intent:
  - its sealed payload opens only for that intent and carries the link whose hash is stored;
  - its expiry equals the token's;
  - template id/version are recorded;
  - delivery is QUEUED;
  - nothing goes to SMTP.
- With the 0176 insert policy dropped: refused and atomic in RLS mode, unaffected in legacy mode. Re-applying 0176 twice leaves 3 policies.
- SES_CANARY with a non-canary subject gives an SMTP-routed intent, sent once and recorded SENT.
- An injected failure after enqueue leaves neither row.
- Resend cancels the old intent and clears its payload, a SENDING row stays untouched, and revoke cancels.
- `cancel` on unknown or terminal keys is a no-op in both transaction kinds.
- A suppressed recipient gives NOT_SENT on both SES and SMTP routes.

**Tenant role probes:**
- With no tenant set it sees nothing.
- Tenant A sees only its own invitation intents.
- It cannot select or cancel B's intent.
- It has no DELETE.
- It cannot insert:
  - a reset intent;
  - a notice;
  - an invitation without a live token;
  - an invitation to another address;
  - an intent for another workspace;
  - a non-fresh row.
- It can insert a fresh bound invitation intent.
- It cannot mark an intent SENT, and it can cancel its own queued intent.

**Reset:**
- With the setting unset: today's path, and no intent.
- Intent mode with SES: a sealed QUEUED intent with key `reset:<tokenId>`, and the link is the live token.
- A newer reset cancels the older queued one and the older link stops working.
- A platform account (no workspace) gets an intent.
- The SMTP route sends once and records SENT, carrying the right token.
- An injected intent failure rolls the token back.

**MFA:**
- The real `confirmMfaEnrollment` produces one sealed SYSTEM QUEUED intent, within 24 h, attributed to the workspace.
- `disableMfa` produces its own intent.
- The same change twice within a minute gives one intent.
- The SMTP route sends once and records SENT.

**G-3:**
- Smtp mode without SMTP: the link stays hidden and nothing is created.
- Intent mode with route SES and no SMTP: the link is offered, and `POST /api/auth/forgot-password` creates the SES intent.
- Intent mode with route SMTP and no SMTP: the link stays hidden, and the reset is recorded FAILED with `SYSTEM_EMAIL_NOT_CONFIGURED`.
- The real MFA enable with no SMTP creates the SES notice. An SMTP-routed notice with no SMTP records FAILED with `SYSTEM_EMAIL_NOT_CONFIGURED`.

**Secret scan:** no raw token in any text/json column of `public` or `comm`, or in console output.

## 6. Not run or not done

- Any service-side send. The communications service, the simulator and real SES are out of scope; SES intents were only queued.
- A browser check, the Docker build and the full CI.
- The full vitest suite after the G-3 change; only the 14 related files were rerun.
- An `explain` of the 0176 policy subqueries. They use the PasswordResetToken and User primary keys.
- Load tests.
- P1-4.6 beyond G-3: availability does not yet consider service readiness or `COMM_INTERNAL_API_ENABLED`.
- P1-4.7, the platform-admin canary controls.
- LEDGER, HANDOFF and TRACEABILITY were not edited (off-limits). The coordinator should add the entry.
- The B21/B06 documents were not changed. 0176 does not alter them.

## 7. Open questions

1. **Tenant read scope.** The tenant role can now read its own workspace's AUTH_INVITE intents, including the ciphertext and its own users' addresses. That is required for `RETURNING` and `UPDATE … WHERE`. Is that acceptable, or should `cancel` move to a key-bound GUC policy (`app.platform_intent_key`)? That would narrow accidental reads, but it is no barrier to an attacker who can call `set_config`.
2. **Phase F.** When `crm_app` loses BYPASSRLS, every owner-pool platform path will need its own platform role. That includes WP-5 claims, the reset and MFA transactions, and the reads here. This is a release-planning item, not specific to WP-12A.
3. **Same-transaction duplicate keys** on the restricted path are not visible to the owner reader. The second insert hits the conflict and throws `PLATFORM_INTENT_NOT_FOUND`, which rolls the transaction back. Keys are per token id, so this does not happen today.
4. **Delivery status of SES-routed invitations** stays QUEUED on `PasswordResetToken.deliveryStatus` until something projects intent outcomes back. This is a WP-9/WP-10 follow-up; the admin view could join on `idempotencyKey = 'invite:'||id`.
5. **Canary links.** During `SES_CANARY` with no SMTP account, non-canary users get FAILED resets and the "Forgot password?" link stays hidden, by design. The runbook should keep SMTP configured through the canary, as planned.
6. **Release notes.**
   - Migration 0176 must run before an image that uses `PLATFORM_INVITATION_EMAIL=intent` under `ENFORCE_TENANT_RLS`.
   - With the settings unset, nothing changes for users.
   - In intent mode the forgot-password GET does one platform-settings read when SMTP is unset.
