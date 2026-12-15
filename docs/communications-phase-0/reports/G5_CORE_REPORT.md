# G5 core: credential storage, envelope format, registry, access log, rewrap (agent report)

**13 December 2026. Scope:** [G5 contract](../G5_CREDENTIAL_CONTRACT.md) §3.1, §3.2, §3.3 (loader and canary), §3.4 (rotation tooling), §3.5, §4.1 step 0, §4.2 and §4.4. Owner answers Q1 = A, Q2 = C, Q3 = A, Q4 = A, Q5 = A were applied as written.

**State:** implemented, unit-tested, and applied to fixtures on a disposable PostgreSQL 16.14 cluster (loopback port 55430, since stopped and deleted). Migration 0170 is **not** applied to the normal development database or the VPS. Nothing is deployed and nothing is production-activated. No git writes, no dependency changes. The shared records (PROGRESS, AGENT_HANDOFF, TRACEABILITY, NEXT_AGENT_PROMPT) were left for the coordinator.

## What was built

| Piece | Files |
|---|---|
| Keyring loader (§3.3) | `src/lib/server/secret-keyring.ts`:<br>- `SECRET_KEYRING_FILE` holds the JSON shape from §3.3.<br>- The file must be a regular file with no group or other permission bits (0400/0600). Key ids match `^[a-z0-9]{2,16}$`; `legacyv1` is reserved. `current` must be in `keys`, and every key must be exactly 32 bytes of base64. `legacyV1` is the old key text.<br>- Error text names a rule or a key id, never the content.<br>- In production, a missing or **empty** `SECRET_KEYRING_FILE` refuses.<br>- Outside production there is an in-memory fallback: `legacyV1` = SHA-256 of `MARKETPLACE_SECRET_ENCRYPTION_KEY` or `JWT_SECRET`, plus a derived HMAC key `devkey`. CI is unchanged.<br>- `SECRET_WRITE_FORMAT` is `v1` (default) or `v2`; anything else refuses.<br>- Helpers for harnesses and tests: `withSecretKeyring`, `setSecretKeyringForProcess`, `explicitSecretKeyring`. |
| v2 envelope with AAD (§3.2) | `src/lib/server/secret-encryption.ts` (rewritten):<br>- Format `v2:<keyId>:<edk>:<iv>:<tag>:<ct>`, with a fresh 32-byte data key per value. `edk` = wrapIv(12) ‖ wrapped key(32) ‖ tag(16), AAD `crm-dek.v2.<keyId>`. The payload AAD is `crm-secret.v2.<keyId>.<purpose>.<t:tenant\|p>`.<br>- Strict canonical base64 with exact lengths. `v1` is read through `legacyV1`.<br>- Errors are `SecretDecryptError`, either `SECRET_DECRYPT_FAILED` or `SECRET_KEY_RETIRED`.<br>- **Every seal/open takes a required `SecretContext {purpose, tenantId \| null, ref?}`**, and the type checker enforces it. An unregistered purpose throws `SECRET_PURPOSE_UNREGISTERED`.<br>- `sealSecret` / `sealSecretJson` pass a value through only when it opens under the **same** context. A same-context value under an older key is re-sealed. A foreign ciphertext, or a v1 value once writers emit v2, is sealed as literal text.<br>- New helpers: `resealStoredSecret`, `resealStoredSecretOrNull` (rotations), `sealedKeyIdOf`, `isSealedForCurrentWrite`, `openSecretWithoutRecord` (rewrap and canary only), `encryptSecretWith` (canary and tests). |
| Secret-location registry (§3.1) | `src/lib/server/secret-locations.ts`:<br>- 17 purposes, each with table, columns, shape (scalar / json-envelope / json-field / json-array-values / json-object-values), id column, tenant column (null-tenant platform scope for `User.mfaSecret`; platform-only for the canary), fixed `where` and reveal class.<br>- `credentialRef(purpose, rowId)` → `credref:<location>:<rowId>`. |
| Context plumbed through every seal/open call site | `communications.ts`, `telephony-secrets.ts` (seal/open helpers only; new `telephonySecretContext`, `telephonyHeaderContext`), `telephony-settings.ts`, `telephony-webhook.ts`, `telephony-click-to-call.ts`, `telephony-disposition-push.ts`, `plivo.ts`, `voice-bots.ts`, `voice-bot-calls.ts`, `voice-bot-sessions.ts`, `voice-providers.ts`, `ai-assistant.ts` (its `"v1:"` prefix check replaced by `isEncryptedSecret`), `marketplace-inbound.ts`, `app-signing.ts` (now takes `tenantId`) and its four callers, `marketplace-postgres.ts`, `inbound-webhooks.ts`, `webhook-outbox.ts`, `crm.ts`, `mfa.ts`, `api-keys-postgres.ts`, `external-integrations-postgres.ts`, and `api/integrations/telephony/plivo/test/route.ts`. Rotations now re-seal the outgoing secret instead of copying ciphertext: API key, marketplace app and signing secrets, inbound webhook, telephony webhook. |
| Migration | `migrations/0170_secret_keyring.sql`:<br>- `SecretKeyCheck(keyId, ciphertext, createdAt)`. UPDATE is refused by an ENABLE ALWAYS trigger; RLS is on with no policy.<br>- `SecretAccess`: append-only (UPDATE/DELETE/TRUNCATE raise `SECRET_ACCESS_APPEND_ONLY`, ENABLE ALWAYS), and an insert trigger stamps `recordedAt` and `dbRole`.<br>- Format checks: `credentialRef` shape, purpose shape, key id, principal kind, action, error code paired with `DECRYPT_FAILED`, `periodStart` paired with `DECRYPT_USE`, and REVEAL requires a user. `requestId` and `principalId` refuse a `v<n>:` prefix.<br>- Four indexes. RLS: tenant SELECT, and an INSERT policy for a person's REVEAL row in the current workspace only.<br>- Written in the 0169 style: `lock_timeout`, invoker functions, fixed `search_path`, EXECUTE revoked from PUBLIC. No foreign keys. |
| Start-up canary (§3.3) | `src/lib/server/secret-key-check.ts`:<br>- `ensureSecretKeyChecks` creates a missing row per key id (a v2 seal of a public constant; plus a v1 row `legacyv1` for the legacy key), then checks every key.<br>- `verifyKeyCheckRows` is the pure check, intended for the B1 restore test.<br>- `enforceSecretKeyringAtStartup`. In production, these stop the process: a keyring error, a canary mismatch, or `SECRET_WRITE_FORMAT=v1` without `legacyV1`. An unreachable or unmigrated database is retried every 30 s. It warns when `MARKETPLACE_SECRET_ENCRYPTION_KEY` is still set beside the file.<br>- B21 rows: `SECRET_KEYRING_LOADED`, `SECRET_KEY_CHECK_CREATED` and `SECRET_KEY_CHECK_FAILED`, with key ids only.<br>- Wired into `src/instrumentation.ts` (web) and `scripts/worker.ts`.<br>- `settings-check.ts`: production requires `SECRET_KEYRING_FILE`; with the file, the env master key is no longer required. |
| Access log (§3.5) | `src/lib/server/secret-access.ts`:<br>- The crypto module records each open: hourly `DECRYPT_USE` counters per hour × workspace × credential ref × purpose × key id × principal kind (`web` / `worker` / `job`; the worker calls `setSecretAccessPrincipal("worker")`).<br>- Each failure is buffered as one `DECRYPT_FAILED` row (500 pending at most; any excess is folded into counted rows).<br>- `startSecretAccessFlusher` flushes every 60 s, plus about 1 s after a failure; `stopSecretAccessFlusher` runs at shutdown (web and worker). A failed flush puts the rows back, within the same bounds.<br>- Failure alerts: tenant scope → A03 outbox (new alert kind `SECRET_DECRYPT_FAILED` in `platform-alert-contract.ts`), at most one per workspace × purpose × code per hour per process. Platform scope → B21 `SECRET_DECRYPT_FAILED`.<br>- `recordSecretReveal` and `recordCredentialChange` (below).<br>- New B21 registry entries in `platform-audit.ts`: 6 `SECRET_*` actions and 3 SYSTEM jobs (`secret-keyring`, `secret-access-monitor`, `secret-rewrap`). |
| REVEAL / CREDENTIAL_CHANGED wiring | **REVEAL:**<br>- API key create and rotate (inside the existing transaction);<br>- marketplace app register and install (both secrets), app secret and signing rotation, platform-admin rotation (access row only; the platform decision row is its audit);<br>- inbound webhook rotation.<br>**CREDENTIAL_CHANGED:**<br>- comm provider `secretConfig`;<br>- external integration `secretConfig`;<br>- webhook subscription secret;<br>- telephony Plivo token, connector key and typed header values (on save);<br>- voice keys;<br>- AI keys.<br>Telephony webhook reveal/rotate REVEAL rows stay with the telephony agent's code (see below). |
| Rewrap job (§4.2, §3.4) | `src/lib/server/secret-rewrap.ts` and `scripts/secrets-rewrap.ts`:<br>- Driven by the registry; batches of 100 by keyset; 50 ms pause.<br>- Each value is re-sealed with its own AAD context: plain → current, v1 → current, `v2:old` → current. Current values are still opened, which proves they read.<br>- Compare-and-swap on every column read. Unreadable values are reported with ids and codes and never overwritten.<br>- `--tenant=<id>`. **Dry run is the default** (`--apply` writes); `--json` gives the report.<br>- B21 `SECRET_REWRAP_STARTED` / `_FINISHED` rows (counts only). Exit 2 when unreadable rows exist.<br>- `scripts/encrypt-secrets-at-rest.ts` is now a thin alias and keeps its old write-by-default behaviour. `src/lib/server/secret-backfill.ts` was removed (absorbed). |
| Native PG16 check (§4.4) | `scripts/lib/secret-keyring-check.ts`, called by `scripts/communications-p0-isolation-check.ts --run` after the Group 2 check. The harness now also grants the restricted role `SELECT, INSERT` on `SecretAccess` (the hardening grant list). |
| Smokes | `secrets-at-rest-smoke.ts` covers the rewrap (40 checks):<br>- the v1 phase;<br>- idempotence;<br>- then `SECRET_WRITE_FORMAT=v2`, which moves every value to `v2:<current>` and checks the readers again.<br>The `v1:` assertions were replaced with `isSealedForCurrentWrite`: `system-activity-smoke.ts`, `voice-bots-smoke.ts`, `scripts/lib/api-key-administration-check.ts`. Fixtures gained contexts in the API-key, SCIM, inbound and worker-ingress checks and in the Plivo, voice-bot, app-signing smokes. |
| Unit tests | New: `tests/secret-keyring.test.ts`, `tests/secret-locations-registry.test.ts`, `tests/secret-access.test.ts`. Rewritten: `tests/secret-encryption.test.ts`. Updated: `tests/secret-at-rest-helpers.test.ts`, `tests/telephony-secrets.test.ts`, and the fixtures of about 25 other tests (contexts added; marketplace rotation now asserts the re-seal; two inbound tests stub `recordSecretReveal`). |
| B1 ops script (to compile) | `scripts/ops/secret-key-check.ts`: same input and output, now through an explicit legacy keyring and `openSecretWithoutRecord`. v1 values only, as before. |

## `recordSecretReveal` (for the telephony Reveal agent and the coordinator)

```ts
import { recordSecretReveal } from "@/lib/server/secret-access";

export type SecretRevealInput = {
  actor: { id: string; tenantId: string | null; isPlatformAdmin?: boolean; apiKeyId?: string | null; isImpersonating?: boolean | null; impersonatedBy?: string | null };
  purpose: SecretPurpose;            // e.g. "telephony.webhook_secret"
  tenantId: string | null;           // the secret's workspace (null = platform scope)
  rowId: string;                     // owning row id -> credref:<location>:<rowId>
  field?: string | null;             // e.g. "webhookSecret" (a name, never a value)
  reason: "create" | "rotate" | "reveal" | "hint";
  auditLog?: boolean;                // default true: also writes the tenant AuditLog REVEAL row; pass false if the caller writes its own
};
export async function recordSecretReveal(input: SecretRevealInput, client?: Queryable): Promise<void>;
```

- It always writes one `SecretAccess` row: action `REVEAL`, principal kind `user`, principal id = the actor.
- When `auditLog` is not false, it also writes one tenant `AuditLog` row: action `REVEAL`, entity type `CREDENTIAL`, entity id = the credential ref, metadata `{purpose, field, reason}`.
- It is awaited and **throws** on any failure (fail closed: do not show the value if it throws).
- Pass the caller's transaction `client` so both rows commit with it. In restricted mode the RLS insert policy lets the runtime role write a REVEAL for its own workspace only (tested).
- For `recordTelephonySecretReveal` in `telephony-secret-view.ts`, which already writes its own AuditLog row, the TODO becomes:

  ```ts
  recordSecretReveal({ actor: user, purpose: "telephony.webhook_secret", tenantId: user.tenantId, rowId: input.settingId, field: input.field, reason: input.reason, auditLog: false })
  ```
- `recordCredentialChange({actor, purpose, tenantId, rowId, fields, rotated?}, client?)` writes `CREDENTIAL_CHANGED` or `CREDENTIAL_ROTATED` to the tenant AuditLog, with field names only.

## Runner revoke line (scripts/db-migrate-local.js, owned by another agent)

The runner should revoke UPDATE/DELETE/TRUNCATE on `SecretAccess` from the app role right after the blanket grant, as it already does for B21:

```js
const secretAccess = await client.query(`select to_regclass('public."SecretAccess"') is not null as present`);
if (secretAccess.rows[0]?.present) await client.query(`revoke update, delete, truncate on public."SecretAccess" from ${quotedRole}`);
```

The runner agent's latest version already does this through `const APPEND_ONLY_TABLES = ["PlatformAuditLog", "SecretAccess"]`. The file was changing during this work: it was briefly reverted at about 18:50 local time. **The G5 native check asserts this revoke** (`has_table_privilege(app role, SecretAccess, UPDATE)` must be false), so the harness fails if the runner loses it.

**Hardening grant list:**
- `crm_app`: `SecretAccess` INSERT, SELECT; `SecretKeyCheck` SELECT, INSERT and DELETE (DELETE only to remove a retired key's row).
- Restricted tenant role: `SecretAccess` SELECT, INSERT.
- `comm_service`: nothing on either table.

## Deviations from the contract, and why

1. **Hourly counts on an append-only table.** `SecretAccess` can't be updated, so each 60-second flush writes one row per changed counter, tagged with `periodStart` (its hour). The hourly figure is the sum of those rows. This keeps both owner requirements: hourly summaries (Q5), and at most 60 s of counts lost in a crash. Volume is bounded by active credentials × flushes; idle credentials write nothing.
2. **No `credentialVersion` yet.** No `comm_connections` exists, and adding version columns to every secret table was out of scope. `CREDENTIAL_CHANGED` rows carry field names only. The version arrives with P2/P4 (§3.1).
3. **The rewrap does not write access rows for its own opens.** It opens with `openSecretWithoutRecord`. Unreadable rows are reported by id in its output (exit 2) and counted in the B21 finish row; a dry run therefore doesn't flood the alerts.
4. **Rewrap discovery reads values in batches in process memory**, rather than through an ids-only reader. A re-seal needs the value anyway. Nothing is printed or logged except ids, purposes, key ids and counts.
5. **Dry run is the default for `secrets-rewrap.ts`** (`--apply` writes), as instructed. The old name, `encrypt-secrets-at-rest.ts`, keeps its old behaviour (writes unless `--dry-run`), so existing runbooks still work.
6. **Alert dedupe:** one A03 alert per workspace × purpose × code per hour per process, so a hammered webhook can't flood platform admins. Each failure still gets its own access row (capped as described above).
7. **Platform-scope failures** (a platform account's TOTP seed) go to B21 `SECRET_DECRYPT_FAILED`, because the A03 outbox requires a workspace.
8. **The canary also covers the legacy key** (`SecretKeyCheck` row `legacyv1`, a v1 seal). It catches a `legacyV1` changed after the first start, but **not** one mistyped before the very first start (the row would be created under the wrong key). The rewrap dry run (unreadable v1 rows) is the check for that case.
9. **Legacy plaintext accepted by more readers.** The marketplace app/signing readers and the voice key readers now accept legacy plain text, as §4.3 says for every reader (they used to throw). An unreadable sealed value fails closed everywhere: a webhook, API key or marketplace secret simply doesn't match, and TOTP doesn't verify.
10. **Rotations drop an unreadable outgoing secret** (`resealStoredSecretOrNull`). They no longer copy it, so a broken secret can still be rotated away.
11. **API key rotation approvals:** `keyVersion` is a hash of the stored ciphertext. A rewrap between an approval request and its approval makes the approval stale (`ROTATION_APPROVAL_STALE`), and the requester asks again. This is harmless but noted.
12. **The context is required at the type level**, rather than only checked by a source scan. tsc enforces it. Two source scans also guard it: every seal/open call in `src` passes two arguments, and every purpose-like string is registered.

## Verification (Node 24.24.0)

- **TypeScript:** `npx tsc --noEmit` reports one error, in `tests/aws-p1-event-pipeline-scripts.test.ts` (another agent's new file, not mine). Earlier runs also showed `tests/db-migrate-runner.test.ts` errors from the runner agent. No error in G5 files.
- **ESLint:** clean on all changed files. `npm run lint:crm`: clean.
- **Full `npx vitest run`:** 385 files / 4,756 tests; **4,749 passed, 7 failed**. All 7 failures are `Test timed out in 5000ms` in `tests/backup-offsite-script.test.ts` and `tests/backup-restore-test-script.test.ts`. Those are B1 shell-script tests with stubbed docker and age; they don't touch G5 code and are under concurrent edits (`deploy/vps/scripts/*`). Run alone with these changes they pass 32/32 (the test that drives the updated `secret-key-check.ts` included). Under the load of other agents, a later solo run also timed out.
- **Focused unit tests (new or changed for G5):** `secret-encryption` 16, `secret-keyring` 12, `secret-locations-registry` 10, `secret-access` 6, `secret-at-rest-helpers` 9, plus every secret, telephony, marketplace, API-key, MFA and webhook suite. All pass.
- **Native harness** on the disposable PG16 cluster:
  - **Focused** (`--run --check-notification-ids`): exit **0**, 27 PASS lines, including the new G5 line.
  - **Expanded ID-only** (`--check-notification-ids --audit-boundaries`): exit **0**.
  - **Historical** (`--audit-boundaries`): exit **2**, BLOCKED with **B07 only**.
  - Baselines kept.
  - One earlier historical run failed in a pre-existing check (`PROCESSING` vs `PENDING` after B05, a timing flake under load); the rerun was clean. Three variants run in parallel once also tripped B21's runner assertion while the runner file was being changed. All final results above are from serial runs.
- **G5 native check** (both modes, legacy then restricted).
  - **Positive:**
    - Canary created for k0, k1 and legacyv1; a wrong keyring fails it; canary UPDATE refused.
    - Every registered location seeded across two workspaces (plus four platform-admin TOTP seeds), with plain, v1, v2:k0 and v2:k1 values.
    - Real readers return the originals: provider send open and provider webhook token, inbound verifier (current and previous), telephony verifier (current and previous), marketplace app secret auth, marketplace signing current and previous, API-key auth (current and previous), TOTP verify (workspace and platform), Plivo token, voice keys. AI, connector and webhook-subscription values are opened with their registry context (they have no reader that runs without a provider call).
  - **Rewrap:**
    - The dry run sees every state for every multi-value purpose and writes nothing.
    - The real run equals the dry-run count; a second run changes 0.
    - `--tenant` leaves the other workspace untouched.
    - Restricted mode works.
    - A race (an admin save through the restricted role between read and CAS) keeps the admin's value, under k1.
    - The whole-database run moves the platform seeds; the final dry run finds nothing left except the planted unreadable rows.
  - **Negative:**
    - A ciphertext copied by SQL into another workspace's API key does not authenticate (`INVALID_SECRET`). It produces a `DECRYPT_FAILED` row and a `SECRET_DECRYPT_FAILED` alert intent in `DomainEventOutbox`.
    - A tampered row (`SECRET_DECRYPT_FAILED`) and a retired-key row (`SECRET_KEY_RETIRED`) are reported and left byte-identical.
  - **Access log:** use counts flushed; REVEAL inside a restricted workspace transaction; a REVEAL for another workspace is refused by RLS; CREDENTIAL_CHANGED rows written; restricted reads see only their own workspace; restricted UPDATE refused.
  - **Leak scans:** every row of `SecretAccess`, `AuditLog` and `PlatformAuditLog` holds no seeded marker and no ciphertext. The `pg_dump --data-only` of the fixture holds no seeded marker.
  - **Append-only:** UPDATE/DELETE/TRUNCATE refused, also in replica mode; the app role has no UPDATE.
  - B21 rewrap start/finish rows present.
- **Smokes** on a separate migrated database (with `scripts/ci-seed.ts`) on the same disposable cluster: `secrets-at-rest-smoke` 40, `app-signing-rotation-smoke` 7, `plivo-smoke` 17, `system-activity-smoke` 27, `voice-bots-smoke` 31, `voice-bot-calls-smoke` 46, `voice-bot-triggers-smoke` 31. All pass. `secrets-rewrap.ts` and the alias run (dry run).
- **Cleanup:** generated databases and roles **0:0**; the cluster was stopped and its data directory deleted.

## Not done (open)

- **Response shaping outside telephony** (§3.6 rule 1), owned by nobody in this round:
  - `getInboundWebhookSettingsForTenant` still returns the inbound signing secret in clear on every load. The rotation is now recorded as REVEAL.
  - The comm provider webhook URL (which embeds the token) is returned on every provider list.
  - The voice key last-4 hint is still shown for keys longer than 8 characters, with no REVEAL row (the contract says at least 16 characters, audited).
- The resolve-connection-credential operation and its refusals (P2/P4, §3.7).
- The B1 restore-test canary switch (coordinator, below).
- Compose `secrets:` wiring, `.env.example`, runbooks (ops agent; its `docs/runbooks/SECRET_KEYS.md` names match: `scripts/secrets-rewrap.ts` and `SecretKeyCheck(keyId, ciphertext, createdAt)`).
- The log/Sentry redactor (another agent).
- Telephony REVEAL access rows (coordinator; TODO in `telephony-secret-view.ts`).
- No build, Docker, browser or remote CI run.

## For the coordinator

1. **Telephony reveal:** wire `recordSecretReveal(..., auditLog: false)` into `recordTelephonySecretReveal` (signature above). `telephony-secret-view.ts` already passes the new contexts and compiles.
2. **B1 restore test:** switch from "env contains `MARKETPLACE_SECRET_ENCRYPTION_KEY=`" plus `scripts/ops/secret-key-check.ts` (v1 values only) to the canary.
   - Read `select "keyId", ciphertext from "SecretKeyCheck"` from the restored database.
   - Check it with the server's keyring: `verifyKeyCheckRows(rows, keyring)` with `loadSecretKeyringFile(...)`, in the CRM image with no network.
   - Missing or failed key ids mean the keyring and the backup don't match.
3. **Runner:** keep the `SecretAccess` revoke (above). The G5 check depends on it.
4. **Settings and env docs:**
   - New variables: `SECRET_KEYRING_FILE` (required in production; empty = unset) and `SECRET_WRITE_FORMAT` (`v1` by default; `v2` from rollout step 2).
   - In production, `MARKETPLACE_SECRET_ENCRYPTION_KEY` is no longer required once the file exists (a warning is logged while it remains).
   - The keyring's `legacyV1` must be the exact old env value.
5. **Rollout reminder (§4.1):**
   - **Step 1:** deploy with the keyring file, `current = k1`, `legacyV1` = the old key, and `SECRET_WRITE_FORMAT=v1`. The canary for k1 and legacyv1 is created at start-up.
   - **Step 2:** set `v2`.
   - **Step 3:** run `secrets-rewrap.ts` (dry run), then `--apply`, then the dry run again. The goal is zero `plain`/`v1`/old-key values and zero unreadable rows.
   - **Step 6:** remove `legacyV1` 31 days after step 3.
   - **Warning:** an image from before step 1 cannot read v2 rows.
6. Merge this report into PROGRESS, AGENT_HANDOFF and TRACEABILITY. P0 group 5 core is implemented and fixture-tested. It is not normal-dev-applied, not deployed and not production-activated.

---

## Review fix round (13 December 2026)

An independent security review found no Critical items. The items below were fixed in the G5 core area with tests, under the same rules as before. Nothing was applied to the normal development database or the VPS, and there were no git writes and no new dependencies.

### Fixes

| Item | Fix | Files |
|---|---|---|
| **1. `sealSecret` pass-through (cross-workspace v1 oracle)** | `sealSecret` and `sealSecretJson` now **always encrypt what they are given**. A ciphertext or envelope that is typed, pasted or submitted is sealed as literal text and is never passed through, under either write format. The only re-seal of a stored value is `resealStoredSecret` / `resealStoredSecretOrNull`, which first opens the value under its own context. No current caller needed pass-through. Telephony's `sealTelephonySecrets` (stored configs only, no production caller) now seals plain header values only, so it stays idempotent; `sealClickToCallHeaders` (typed input) seals every value literally. | `src/lib/server/secret-encryption.ts`, `src/lib/server/telephony-secrets.ts` (one helper, `sealPlainHeaderValues`) |
| **2. Canary accepted a foreign keyring and could lock in a mistyped `legacyV1`** | **Foreign keyring:** the start-up check reads every `SecretKeyCheck` row. When the keyring's `current` key has no row while rows exist for key ids the keyring lacks, it fails with `SECRET_KEYRING_FOREIGN`, creates nothing, and **production refuses to start** (my choice: refuse rather than alert). This covers a fresh `keyring-init` on a new host restored from a backup. The normal procedures still pass: adding a key, making it current (including in the same restart), and removing an old key.<br>**Legacy key:** the `legacyv1` row is created only after a sampled stored v1 value opens with `legacyV1`. Up to 5 values are sampled per registered scalar, JSON-field and envelope location, in memory and never printed. If v1 data exists and none opens, the check fails (`SECRET_LEGACY_KEY_MISMATCH`) and nothing is created. With no v1 data, no legacy row is made and that is not a failure.<br>**Supported recovery** (no manual DELETE): new `scripts/secrets-keycheck.ts`:<br>- `status`;<br>- `replace <keyId> --confirm`: only when stored data proves the key. For v2, every sampled `v2:<keyId>` value must unwrap with it, using the new `unwrapsWithKeyring`. For `legacyv1`, a sampled v1 value must open;<br>- `retire <keyId> --confirm`: only for a key not in the keyring that a full dry run finds unused.<br>Each change writes a B21 row: new actions `SECRET_KEY_CHECK_REPLACED` and `SECRET_KEY_CHECK_RETIRED`. | `src/lib/server/secret-key-check.ts` (rewritten), `scripts/secrets-keycheck.ts` (new), `src/lib/server/platform-audit.ts` (two registry entries) |
| **6. A v1/unset rewrap turned v2 back into v1** | `rewrapSecrets` refuses (`SECRET_REWRAP_FORMAT_DOWNGRADE`) when `SECRET_WRITE_FORMAT` is v1 or unset and any v2 key-check row exists, which is the case from rollout step 1. A v2 value met under v1 is always kept as stored. The alias `scripts/encrypt-secrets-at-rest.ts` is now a **dry run unless `--apply`**, like the new name. `docs/phase-a/a1-auth.md` (the script header near line 2318 and the two runbook lines) now carries a G5 note. | `src/lib/server/secret-rewrap.ts`, `scripts/secrets-rewrap.ts`, `scripts/encrypt-secrets-at-rest.ts`, `docs/phase-a/a1-auth.md` |
| **M1. Malformed sealed values read as plain text** | New `looksSealedSecret` (`/^v\d+:/`). `readStoredSecret` and the rewrap treat any such value as sealed: a malformed one is `SECRET_DECRYPT_FAILED` (unreadable, reported as `malformed` by the rewrap) and is never re-sealed as plain text. `openSecretJson` and the rewrap treat any one-key `{"__enc": …}` object as an envelope. New opt-in switch `SECRET_REJECT_PLAINTEXT=true` (off by default): after the step-3 clean dry run, reads refuse unsealed stored values (failure recorded as `DECRYPT_FAILED`). Documented in SECRET_KEYS.md and both `.env.example` files. | `secret-encryption.ts`, `secret-rewrap.ts` |
| **M2. Short v1 IV/tag accepted** | v1 decrypt uses strict canonical base64 with IV exactly 12 bytes and tag exactly 16 bytes, plus `authTagLength: 16`. | `secret-encryption.ts` |
| **M3. One append-only row per unauthenticated failure** | Failures are folded per minute × workspace × credential ref × purpose × key id × code. The first is written within about 1 s (and raises the alert); later ones in the same minute are counted and written when the minute ends (or at shutdown). That is at most 2 rows per credential per minute. Past 500 distinct keys, failures fold further into one row per minute × workspace × purpose × code, with no ref. | `src/lib/server/secret-access.ts` |
| **M4. Rewrap comment overstated the CAS guarantee** | The comment now says a concurrent save is never overwritten but is not necessarily under the current key. SECRET_KEYS.md step 3 makes the **final clean dry run mandatory**: repeat `--apply` plus the dry run until only the current key id remains, apart from rows listed as unreadable or malformed. The telephony save side belongs to the telephony agent. | `secret-rewrap.ts`, `docs/runbooks/SECRET_KEYS.md` |
| **M5. Production served before the canary was verified** | Chosen: **block start-up**. In production, `enforceSecretKeyringAtStartup` retries every 5 s until the first successful check, for up to `SECRET_KEY_CHECK_STARTUP_TIMEOUT_MS` (default 120000), then exits(1). Web awaits it inside `instrumentation.register`; the worker awaits it before creating queues. Outside production the background retry is unchanged. Documented in SECRET_KEYS.md and the env examples. | `secret-key-check.ts`, `.env.example`, `deploy/vps/.env.example` |
| **M6. Deploying a G5 image without the keyring** | After the pull, `deploy.sh` probes the new image: `docker run --rm --network none --entrypoint sh <CRM_IMAGE>:<version> -c '[ -f scripts/secrets-rewrap.ts ] …'`. A G5 image while `CRM_SECRET_KEYRING_HOST_FILE` is unset aborts before anything is stopped or migrated. An image that can't be inspected also aborts (fail closed). `check-upgrade-env.py` warns when the variable is unset. Three new `deploy-script` cases; the existing 22 are unchanged. One `check-upgrade-env` expectation was updated: a clean env now gets exactly this warning. | `deploy/vps/scripts/deploy.sh`, `deploy/vps/scripts/check-upgrade-env.py`, `tests/deploy-script.test.ts`, `tests/check-upgrade-env-script.test.ts` |
| **M7. Reserved key id `legacyv1` accepted** | `keyring_tool.py` rejects `legacyv1` for init and add-key (`valid_key_id`), and also inside an existing keyring. `keyring-add-key.sh` rejects it in the wrapper. Tests added. | `deploy/vps/scripts/keyring_tool.py`, `deploy/vps/scripts/keyring-add-key.sh`, `tests/keyring-scripts.test.ts` |
| **M9. Restore-test `ok` ignored canary rows for unknown key ids** | `checkCanary` now fails on any `canaryWithoutKey` id that is not passed as retired; the output gains `unexpectedCanary`. The script takes `--retired=<id>[,…]`. `backup-restore-test.sh` passes it from `CRM_SECRET_KEY_RETIRED_IDS` in the live `.env` (validated, exit 2 if malformed). The 31-day rule is documented in the script header, SECRET_KEYS.md step 5 and `deploy/vps/.env.example`. The `tests/backup-restore-test-script.test.ts` docker stub forwards `--retired`; one new case. | `scripts/ops/secret-key-check.ts`, `deploy/vps/scripts/backup-restore-test.sh`, `tests/secret-key-check.test.ts`, `tests/backup-restore-test-script.test.ts` |

**Also changed:**
- `scripts/lib/secret-keyring-check.ts` (native check) now uses the development master key as `legacyV1`, so its v1 data is the fixture's own, and covers every item above.
- Unit tests:

  | File | Tests now | New / changed |
  |---|---|---|
  | `tests/secret-encryption.test.ts` | 20 | v1 oracle repro, M1, M2, plaintext switch |
  | `tests/secret-at-rest-helpers.test.ts` | 9 | updated for item 1 |
  | `tests/secret-keyring.test.ts` | 19 | canary policy, recovery, M5 |
  | `tests/secret-access.test.ts` | 7 | M3 |
  | `tests/telephony-secrets.test.ts` | 7 | literal sealing, idempotent stored seal |

### Concurrency and ownership

- I did not edit `secret-locations.ts`, `communications.ts`, `ai-assistant.ts`, inbound files, migrations 0171+, the harness entry file or other `scripts/lib/*` files.
- In telephony I made **one** additive edit to `src/lib/server/telephony-secrets.ts`: `sealPlainHeaderValues`, used only by `sealTelephonySecrets`. Without it, item 1 would have made `sealTelephonySecrets` double-seal already-sealed headers. **Telephony agent: please keep it.**
- `ai-assistant.ts` (`decryptSecretConfig` uses `isEncryptedSecret` to pick decrypt vs plain) and the telephony `isPlain` helper should adopt `looksSealedSecret`, so a malformed `v<n>:` value there is unreadable rather than plain (M1, owners' files).
- Phase-A records not edited (ledger/handoff rule): `docs/phase-a/HANDOFF.md:176`, `OWNER_SUMMARY.md:47` and `work-log/LEDGER.md:611` say "run `encrypt-secrets-at-rest.ts` (dry run first)". The real run now needs `--apply`; coordinator to update.

### Verification (Node 24.24.0)

- **Disposable PostgreSQL 16.14** on 127.0.0.1:55430, `initdb --auth=scram-sha-256` (6 scram hba rules), password file in the scratchpad. The cluster was stopped and its data directory and password file removed afterwards; generated databases and roles 0:0 before removal.
- **Harness entry file** (run read-only; the DB agent's in-progress edits did not break it):

  | Variant | Command | Exit | PASS lines | Notes |
  |---|---|---|---|---|
  | Focused | `--run --check-notification-ids` | **0** | 28 | includes the G5 line |
  | Expanded ID-only | `--check-notification-ids --audit-boundaries` | **0** | 28 | `NO_BLOCKERS_IN_TESTED_BOUNDARIES` |
  | Historical | `--audit-boundaries` | **2** | 27 | `BLOCKED` with **B07 only** |

  Baselines kept.
- **G5 native check (both modes), new assertions:**
  - a mistyped `legacyV1` → `SECRET_LEGACY_KEY_MISMATCH`, no row;
  - the legacy row is created only after stored v1 data opens;
  - a foreign keyring → `SECRET_KEYRING_FOREIGN`, nothing created;
  - rewrap under v1 → `SECRET_REWRAP_FORMAT_DOWNGRADE`;
  - a malformed `v2:K1:…` row is reported unreadable and left untouched;
  - a ciphertext pasted into another workspace's field opens to itself;
  - `replaceKeyCheckRow` succeeds for k1 and `legacyv1` when proven, and refuses a wrong key, against the real schema's sampling SQL.
  - All earlier assertions still pass.
- **Smokes and CLI** on a separate migrated database:
  - `secrets-at-rest-smoke` 40 passed;
  - `encrypt-secrets-at-rest.ts` with no flags printed "Dry run (nothing written)";
  - `secrets-keycheck.ts`:
    - `status`: JSON with key ids only;
    - `retire zz`: `wouldRetire`;
    - `retire devkey`: `SECRET_KEY_STILL_IN_KEYRING`;
    - `replace devkey`: `wouldReplace`;
    - bad usage: usage text.
- **TypeScript:** `npx tsc --noEmit` clean (0 errors).
- **ESLint** on changed files: clean. **`npm run lint:crm`** (now also covering `apps/communications` and `packages/communication-contracts`): clean.
- **Script syntax:** `bash -n` (deploy, restore test, keyring-add-key) and `python3 -m py_compile` (keyring_tool, check-upgrade-env) ok.
- **`node scripts/check-env-documented.js`:** all 57 settings documented.
- **Full `npx vitest run`:** **407 files / 5,056 tests, all passed** (exit 0).

### Decisions taken (and documented)

- **Item 2: refuse, not alert.** A foreign keyring, or a legacy key that stored v1 data contradicts, stops production start-up; recovery is the proven `secrets-keycheck.ts` path.
- **M5: block start-up**, bounded at 120 s by default; nothing is served before the keyring is proven.
- **M6: fail closed.** An image that can't be inspected is not deployed.
