# Group 5: provider credential storage, use, rotation and protection (design for approval)

**Status: design only (13 December 2026). Nothing in this document is implemented.** No code, key, migration, Compose file, env file or production setting has changed because of it. It answers the group 5 item "resolve credential references/rotation" ([handoff §8](AGENT_HANDOFF.md#8-p0-exit-and-later-phase-dependencies)) and the P1 hard dependency E1-G5 ([P1 plan](../communications-p1/P1_PLAN.md), "credential reference/rotation contract"). The [approved specification](../Unnatify_Communications_Engineering_Spec.md) is the authority. This design adapts its credential rules to the actual CRM:
- §4: never expose provider credentials in UI responses, logs or exports;
- §5: store secrets by reference only, plus `comm_connections.credential_ref`;
- §7 Step 5: IAM keys in Docker secret files, rotated;
- §8 and §12: BYO SES, Meta, Engati and generic connectors;
- §17: no provider secrets in logs or archives;
- §19: envelope encryption with a versioned key, rotation, access audit, and the secret key kept separate from DB backups.

It does not change D01–D23 or the approved [Group 2 design](G2_SERVICE_PRINCIPAL_DESIGN.md).

Owner decisions this design respects (do not re-ask): G2 decisions 1–3; storage on AWS S3 Mumbai with separate buckets/keys for backups vs app files (P0-35); phase B **D1 = A** (the backup `age` key is a root-only file on the server plus a password-manager copy and a sealed printout); **D2 = A** (Object Lock, 30 days); "backups must not carry the secret key".

---

## 1. Inventory

**How to read it:**
- "Encrypted" means `encryptSecretAtRest` in [secret-encryption.ts](../../src/lib/server/secret-encryption.ts): AES-256-GCM, random 12-byte IV, format `v1:<iv>:<tag>:<data>` (lines 27–47). The key is `SHA-256(MARKETPLACE_SECRET_ENCRYPTION_KEY)` (lines 19–25), and there is no key id or additional authenticated data (AAD).
- "Backups today" means `deploy/vps/scripts/backup-postgres.sh` (local disk, opt-in `openssl enc`, plaintext when `BACKUP_ENCRYPTION_KEY` is unset).
- "Backups under B1" means the plan in [b1-backups-restore.md](../phase-b/b1-backups-restore.md), being implemented now. Each nightly set holds `crm.dump.age`, `globals.sql.age` and **`env.age` (the whole `deploy/vps/.env`)**, all encrypted to the same `age` recipient (b1 lines 35–41, step 7 line 286).

### 1.1 Platform credentials

| Credential | Where it lives today | Protection | Who can read it | Rotation today | In DB backups? |
|---|---|---|---|---|---|
| **Master encryption key** `MARKETPLACE_SECRET_ENCRYPTION_KEY` | `deploy/vps/.env` ([.env.example:51](../../deploy/vps/.env.example)); required at startup ([settings-check.ts:20](../../src/lib/server/settings-check.ts), length ≥ 32 only) | Plain text in the env file. The AES key is its SHA-256, with no KDF salt or entropy check. Non-production falls back to `JWT_SECRET` (secret-encryption.ts:21–23) | web and worker (whole `.env` via `env_file`, [docker-compose.yml:50,84](../../deploy/vps/docker-compose.yml)); anyone with root or `docker inspect`; the process environment of every child process | **None.** "Never change ... afterwards" (.env.example:49–50). PHASE_B_PLAN line 303 defers it to phase F | Today: no (not in the dump). **Under B1: yes, in `env.age`, in the same set and under the same `age` key as `crm.dump.age`.** B1's restore test even asserts it is present (b1 line 458) |
| Likely key reuse | The install guide set the master key **and** `FILE_DOWNLOAD_SIGNING_SECRET` to the then-current `JWT_SECRET` value ([SETUP_REQUIREMENTS_GUIDE.md:93–94](../SETUP_REQUIREMENTS_GUIDE.md)) | — | — | — | Unverified on the VPS; the operator can compare the lengths/hashes without printing them |
| `JWT_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET`, `BOOTSTRAP_TOKEN`, four `*_CRON_SECRET`, `ML_SERVICE_SECRET`, `VOICE_BOT_SERVICE_SECRET`, `REDIS_PASSWORD` | `.env` (.env.example:21, 46–54, 105–120) | Plain text | web and worker (whole file). ml-service and voice-bot get only their own secret (narrowed `environment:`) | Manual edit and restart. JWT rotation signs everyone out; the others have no grace window | Under B1: yes (`env.age`) |
| DB passwords: `crm_app` (`POSTGRES_PASSWORD`, `DATABASE_URL`, `DIRECT_DATABASE_URL`), `unnatividya_app` | `.env` (.env.example:18–29, 146); after B2-5 the admin login moves to `.env.db-admin` | Plain text. The dump carries only SCRAM verifiers in `globals.sql` | web and worker; the postgres container | Manual. B2-6 issues new passwords once | Under B1: the passwords in `env.age`, the verifiers in `globals.sql.age` |
| `comm_service` DB password and comm Redis password (P1) | Planned: `/opt/unnatify-secrets/comm/comm_database_url`, `comm_redis_url` ([p1-5 Step 7](../communications-p1/p1-5-aws-runbook.md)) | Root 0700 directory, files 0400 | communications container only | `\password comm_service`, update the file, restart (p1-5 Step 8) | No (outside the backup set) |
| **Service signing key** (service → CRM HMAC, G2 §5) | Module [comm-service-signature.ts](../../src/lib/server/comm-service-signature.ts) (not mounted; takes `{current, previous}` keys). Planned: the service file `comm_signing_keys`, and **the CRM copy in `deploy/vps/.env` as `COMM_SERVICE_SIGNING_KEY_CURRENT`** (p1-5 line 141) | Plain text | Service: its own file. CRM: web and worker env | current + previous with a grace window longer than the 5-minute nonce TTL (p1-5 line 153) | The CRM copy would be in `env.age` under B1 |
| SES send / SQS event IAM keys (P1) | Planned: `/opt/unnatify-secrets/comm/comm_aws_credentials`, two profiles (p1-5 lines 119, 142) | File 0400 | communications container | Every 90 days, two-key overlap and a CloudTrail check (p1-5 line 152; P1 decision Q3(a), not yet answered) | No |
| S3 app-files IAM key | `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` in `.env` (.env.example:60–63). Read through the AWS default credential chain ([s3-storage.ts:17–19, 52–58](../../src/lib/storage/s3-storage.ts)) | Plain text | web and worker; any AWS SDK call in either process | None defined | Under B1: yes (`env.age`) |
| Backup IAM key, backup KMS key, `age` key | `.env.backup` (b1 line 239); `/etc/unnatify/backup.agekey` root 0400 (b1 line 98); KMS key in AWS | File permissions; KMS | One-off `backup` service and host cron (root) only | `age`: new recipient, old sets readable for 30 days (b1 line 492); IAM: none defined | No. The password-manager copy is per D1 (b1 line 103) |
| `SYSTEM_SMTP_PASSWORD` | `.env` (.env.example:135); [system-email.ts:48](../../src/lib/server/system-email.ts) | Plain text | web and worker | Manual. Removed after the SES cutover (P1 plan item 8) | Under B1: yes |
| Website-only secrets (`ZEPTOMAIL_API_KEY`, `GROQ_API_KEY`, `UNNATIVIDYA_*`) | `.env` | Plain text | Narrowed to the website containers | — | Under B1: yes. **Out of scope** (independent website) |

### 1.2 Tenant credentials (all in PostgreSQL, sealed with the single master key)

Common to every row below:
- **Who can read the ciphertext:** `crm_app`, which is superuser/BYPASSRLS on the VPS ([handoff §6](AGENT_HANDOFF.md#6-environment-facts-already-supplied--do-not-ask-again)), and the migration admin.
- **Who can decrypt:** any code in web or worker, because the key is in their environment.
- **Backups:** every row is in `crm.dump` as ciphertext, or as plaintext where the [backfill](../../scripts/encrypt-secrets-at-rest.ts) never ran. The production backfill run is **not recorded** anywhere in the docs (only planned in [phase-a/a1-auth.md:2344](../phase-a/a1-auth.md)).
- **Access audit:** decrypts are never logged anywhere. Only some rotations write an audit row.

| Class | Location (write → read) | Shape | UI exposure today | Rotation today |
|---|---|---|---|---|
| Comm provider: SMTP password, generic HTTP / WhatsApp / Engati headers and tokens | `CommunicationProviderConfig."secretConfig"`: sealed at [communications.ts:216–236](../../src/lib/server/communications.ts), opened only in `withOpenProviderSecrets` (:175, callers :1042, :1050), used at :1172–1183 | One `{"__enc":"v1:..."}` envelope (secret-encryption.ts:87–109) | Key names masked as `********` (:151–154) | Replace in place (`{}` keeps the stored value, :221–223). No grace window; no audit of the secret change |
| Comm provider webhook token | `CommunicationProviderConfig."webhookToken"` (:161; checked :1691) | scalar `v1:` | Embedded in the webhook URL shown to admins (:164–165) | Rotate action (:1734), audited `webhookTokenRotated` (:1740) |
| External integration auth (API key / bearer / basic) | `ExternalIntegration."secretConfig"` ([external-integrations-postgres.ts:81, 115 → 307](../../src/lib/repositories/external-integrations-postgres.ts)) | envelope | Redacted (:291) | Replace in place |
| Telephony: Plivo auth token | `IntegrationSetting(TELEPHONY).config.plivoAuthTokenEncrypted` ([telephony-settings.ts:101–104](../../src/lib/server/telephony-settings.ts) → [plivo.ts:65](../../src/lib/server/plivo.ts), [voice-bots.ts:390](../../src/lib/server/voice-bots.ts), [plivo test route:21](../../src/app/api/integrations/telephony/plivo/test/route.ts)) | scalar inside JSON | Only "has token" | Replace in place |
| Telephony: webhook secret, connector API key, click-to-call / disposition header values | Same row ([telephony-secrets.ts:27–56](../../src/lib/server/telephony-secrets.ts), [telephony-webhook.ts:109–110](../../src/lib/server/telephony-webhook.ts), [telephony-click-to-call.ts:329](../../src/lib/server/telephony-click-to-call.ts)) | scalars inside JSON and arrays | **Webhook secret and header values are returned in clear to the admin screen** (telephony-secrets.ts:63–73); API key: "has key" only | Webhook secret: current + previous. Others: replace |
| Inbound webhook signing secret | `IntegrationSetting(INBOUND_WEBHOOK).config.currentSecret/previousSecret` ([inbound-webhooks.ts:46, 78–79 → 64, 127, 134, 270](../../src/lib/server/inbound-webhooks.ts)) | scalars inside JSON | Shown to admin for copying | current + previous with expiry (B11) |
| API keys (HMAC shared secret, so encrypted, not hashed) | `ApiKey.secret/previousSecret` ([api-keys-postgres.ts:90, 176 → 268–270](../../src/lib/repositories/api-keys-postgres.ts)) | scalar | Once, at create/rotate (:97) | Atomic rotation with grace, redacted audit (B14/B15) |
| Outgoing webhook signing secret | `WebhookSubscription.secret` ([crm.ts:2135, 2166](../../src/lib/server/crm.ts) → [webhook-outbox.ts:194, 420](../../src/lib/server/webhook-outbox.ts)) | scalar | `hasSecret` only | Replace in place |
| Marketplace app secret and signing secret | `TenantAppSecret.secret/previousSecret/signingSecret/previousSigningSecret` ([marketplace-postgres.ts:149, 602, 1007, 1030, 1127](../../src/lib/repositories/marketplace-postgres.ts) → [app-signing.ts:18–22](../../src/lib/server/app-signing.ts), [marketplace-inbound.ts:110–111](../../src/lib/server/marketplace-inbound.ts)) | scalar | Once | Grace rotation; audited `ROTATE` / `PLATFORM_ADMIN_ROTATE_SECRET` |
| Voice/AI provider keys (Groq, Claude, Google, Azure) | `VoiceProviderSettings.config.*Key` ([voice-providers.ts:54, 108](../../src/lib/server/voice-providers.ts)). Handed to the voice-bot container when it claims a session ([voice-bot-sessions.ts:247–264](../../src/lib/server/voice-bot-sessions.ts)) | scalar inside JSON | Last-4 hint (voice-providers.ts:62–69) | Replace |
| AI assistant provider keys | `AiProviderSettings."secretConfig"`, one `v1:` value per field; self-heals plaintext on read ([ai-assistant.ts:73–102](../../src/lib/server/ai-assistant.ts)) | per-field scalars | Redacted `********` | Replace |
| TOTP seeds (not a provider credential, same key) | `User."mfaSecret"` ([mfa.ts:27, 128](../../src/lib/server/mfa.ts)) | scalar | Never | Re-enrol |
| **Not built yet:** BYO SES (P2), Meta WhatsApp system-user token / app secret / verify token (P4), Engati-native adapter, `comm_connections.credential_ref` | spec §5, §8, §12 | — | — | — |

**Exports:** no secret table appears in [privacy.ts](../../src/lib/server/privacy.ts) or [exports.ts](../../src/lib/server/exports.ts) today (checked 13 Dec 2026). Nothing enforces that, though.

**Logs:** [logger.ts](../../src/lib/server/logger.ts) writes `fields` verbatim with no redaction. Sentry scrubs request headers and bodies ([error-reporting.ts:8–17](../../src/lib/server/error-reporting.ts)) but not `extra`/`contexts`.

---

## 2. Gaps against the specification

| # | Gap | Evidence | Spec |
|---|---|---|---|
| G-1 | **One master key, no key id, no rotation path.** `v1:` names the format, not the key. `sealSecret`/`decryptsWithCurrentKey` know only one key (secret-encryption.ts:65–78), so changing the env value makes every stored secret unreadable | secret-encryption.ts:19–47; .env.example:49–50 | §19 "versioned key, rotation" |
| G-2 | **No envelope encryption.** Every secret is encrypted directly with the master key. A future KMS move or a rotation means re-encrypting every payload | same | §19 "envelope encryption" |
| G-3 | **Master key in `.env`, next to the DB passwords.** It sits beside `DATABASE_URL`, is visible through `docker inspect` / `/proc/*/environ`, and is likely equal to `JWT_SECRET` | .env.example:27–51; SETUP_REQUIREMENTS_GUIDE.md:93 | §19 Docker secrets / protected files, "never in committed env files" |
| G-4 | **Backups will hold decryptable secrets.** B1 puts `env.age` (which contains the master key) and `crm.dump.age` in one set under one `age` key. Anyone holding that set plus the `age` key (the server, the password-manager entry, the printout) can decrypt every tenant credential. The current local dump can be plaintext, and any row the backfill missed is plaintext in it | b1 lines 35–41, 286, 458; backup-postgres.sh | §19 "separate secret key from DB backup" |
| G-5 | **No access audit.** Decrypts are not recorded. Rotations are audited for some classes only (API keys, marketplace, comm webhook token). Secret changes for providers, telephony, voice and webhooks are not. Platform-scope events can't be written at all (`writeAuditRow` requires a tenant, [audit-write.ts:26](../../src/lib/server/audit-write.ts); B21 in progress) | — | §19 "access audit"; §4 audited Super Admin changes |
| G-6 | **Ciphertext is not bound to its owner.** Without AAD, a sealed value copied into another tenant's row, or another column, decrypts fine. `sealSecret` stores any typed value that already decrypts as-is (secret-encryption.ts:64–77), and the telephony screen returns header values in clear. A leaked ciphertext can therefore be turned into plaintext by a tenant admin pasting it | secret-encryption.ts:64–77; telephony-secrets.ts:63–73 | §4 tenant isolation |
| G-7 | **Secrets shown in UI.** Telephony webhook secret and click-to-call/disposition header values are returned in clear on every settings load; voice keys show the last 4 characters | telephony-secrets.ts:63–73; voice-providers.ts:62–69 | §4, §18 "no raw credentials" |
| G-8 | **No log redaction.** `logEvent` dumps fields; nothing stops a future caller logging a provider header or `secretConfig` | logger.ts:8–22 | §4, §17, §19 "redacted payload" |
| G-9 | **`v1:` hardcoded outside the crypto module.** These break, or silently skip rows, once a second format exists | ai-assistant.ts:73, 88; secret-backfill.ts:55, 63, 97; smoke assertions in scripts/system-activity-smoke.ts:143, scripts/voice-bots-smoke.ts:129, scripts/lib/api-key-administration-check.ts:57 | — |
| G-10 | **No registry of secret locations.** The backfill covers 8 locations ([secret-backfill.ts:9–18](../../src/lib/server/secret-backfill.ts)) but not `TenantAppSecret`, `VoiceProviderSettings`, `AiProviderSettings` or `plivoAuthTokenEncrypted` (always encrypted, or self-healing). A rewrap that missed them would strand rows under a retired key | — | — |
| G-11 | **Inconsistent decrypt-failure handling.** Telephony and voice turn a wrong-key or tampered value into "not set" silently (telephony-secrets.ts:17–24; voice-providers.ts:62–69). Others throw. Nobody is alerted | — | §19 monitoring |
| G-12 | **Platform keys in the shared env.** The S3 app-files key, and the planned CRM copy of the signing key, would sit in the whole-`.env` that web and worker load, and therefore in `env.age` | .env.example:60–63; p1-5 line 141 | §7 Step 5, §19 |
| G-13 | **comm_service tenant credentials.** No service exists yet, so nothing is broken. But no contract fixes that it gets a tenant credential only through the G2 "resolve connection credential" operation, only in memory, and audited. The only precedent (voice-bot session claim) hands over every provider key at once, unaudited | G2 §4.2; voice-bot-sessions.ts:247–264 | §5 `credential_ref`, §19 |

---

## 3. Recommended contract

### 3.1 Credential references: keep secrets in their existing rows

**Decision (planner, routine):** no parallel vault table. Each secret stays sealed in the row that owns it (§1.2). A **credential reference** is a CRM-internal pointer to that row, not a copy of the secret:

```
credref:<location>:<rowId>          e.g. credref:comm_provider:6f1c…   credref:telephony:9a0e…
```

- `<location>` is a key in a new **secret-location registry** (code constant, one module). Each entry records:
  - table and column;
  - shape: `scalar`, `json-envelope`, `json-field:<path>` or `json-array-values:<path>`;
  - **purpose label** (the AAD in §3.2): current and previous columns share a purpose, e.g. `api_key.secret`, `comm_provider.secret_config`, `telephony.webhook_secret`;
  - tenant column (or `platform` for `User.mfaSecret` with a null tenant);
  - whether the UI may ever reveal it (§3.6).

  The backfill, the rewrap job, the coverage report and a unit test all read this one list. The test fails when a `sealSecret`/`encryptSecretAtRest` call site uses an unregistered purpose.
- When `comm_connections` lands (P2/P4), `credential_ref` holds this string plus a `credentialVersion` integer. The CRM bumps that version whenever the owning row's secret changes, so the service can drop a cached credential. **No secret material is ever in schema `comm`.** comm_service can't use the reference itself; only the CRM resolves it (§3.7).
- BYO SES (spec §8) has **no long-lived customer secret**. Its row holds the role ARN and the per-connection external ID (sealed as `byo_ses.external_id`, because it is confidential though not secret). The service gets STS session credentials only in memory (§3.7).

*Why not a vault table:* the secrets already live under tenant RLS, the tested writers (B11–B15) and the existing UI. A vault would duplicate RLS, migrations and every writer, and buys nothing, because no other process ever reads secrets from SQL. Revisit only if per-secret KMS keys or an external secret manager are adopted (decision Q1 option B).

### 3.2 Envelope encryption with key ids: format `v2`

```
v2:<keyId>:<edk>:<iv>:<tag>:<ciphertext>          (all binary parts standard base64; ':' never appears in them)
```

- **Data key:** a fresh random 32-byte data key per sealed value. The payload is AES-256-GCM under that data key, with a random 12-byte IV, and:
  **AAD = `crm-secret.v2.<keyId>.<purpose>.<scope>`**
  where `scope` is `t:<tenantId>` or `p`.
- **Wrapped data key:** `edk` = base64(`wrapIv(12) ‖ AES-256-GCM_KEK(dataKey) (32) ‖ wrapTag(16)`), with AAD `crm-dek.v2.<keyId>`. `<keyId>` names the key-encryption key (KEK) in the keyring.
- **What the AAD binding stops:** moving a value to another tenant, another purpose, or relabelling its key id all fail authentication (closes G-6).
- `keyId`: `^[a-z0-9]{2,16}$`, e.g. `k202612`.
- **Size:** about 110 characters more than `v1` per value. The values are small and few.
- **Encrypt:** always with the keyring's `current` KEK.
- **Decrypt:** any KEK present in the keyring.
  - A `v2` value whose key id is absent fails with `SECRET_KEY_RETIRED`.
  - A wrong key or a tampered value fails with `SECRET_DECRYPT_FAILED`.
  - `v1` values decrypt with the `legacyV1` entry (§3.3) while it exists.
- **API change (internal):** seal and open take a context `{ purpose, tenantId | null, ref }`.
  - `sealSecret` keeps its "don't double-seal" behaviour **only** when the value decrypts under the *same* context. A foreign ciphertext pasted into a field is sealed as literal text.
  - The JSON envelope `{"__enc": …}` keeps its shape.
  - `isEncryptedSecret` accepts the exact `v1` (4-part) and `v2` (6-part) shapes.
  - Every hardcoded `v1:` check (G-9) moves behind module helpers.
- **Re-encryption:**
  - *Lazy:* every write path seals under `current`, including rotations that move the current value to "previous" (they re-seal rather than copy ciphertext).
  - *Reads never write.* This avoids writes inside read paths and RLS/transaction surprises. The existing `AiProviderSettings` self-heal (ai-assistant.ts:102) stays, under the new helpers.
  - *Rewrap job* (§4.2): moves everything else.
- **Fail closed:** a decrypt failure never becomes "not set" silently. Callers may still treat the credential as unavailable (a webhook verification fails, a send is held), but every failure writes a `DECRYPT_FAILED` access event (§3.5) and raises a platform alert through the existing A03 outbox. That fixes G-11.

### 3.3 Where the master key lives

- **The keyring file.** It sits on the host at `/opt/unnatify-secrets/crm/secret_keyring`:
  - the directory is `root:root 0700`;
  - the file is owned by uid **1001** (the image's `nextjs` user, [Dockerfile:39–55](../../Dockerfile)) with mode `0400`. Inside the container only that user can read it; on the host only root can reach it.
- **Mounting.** It is mounted into **web and worker only** as a Compose `secrets:` file at `/run/secrets/crm_secret_keyring`. Compose secrets are bind-mounted files (spec §19 notes they are not a managed vault). The variable `SECRET_KEYRING_FILE` names the path.
- **Content** (never printed, never in a repo):
  ```json
  {"current":"k202612","keys":{"k202612":{"key":"<base64 of 32 random bytes>","created":"2026-12-20"}},"legacyV1":"<the old MARKETPLACE_SECRET_ENCRYPTION_KEY value, removed after §4.3 step 6>"}
  ```
  New keys are 32 random bytes (`openssl rand -base64 32` written straight to the file with `umask 077`), not hashes of strings.
- **Startup checks (production refuses to start):**
  - the file is missing or unreadable;
  - `current` is not in `keys`;
  - a key is not exactly 32 bytes;
  - the file is group- or world-readable;
  - the **key-check canary** fails to decrypt.

  The canary is a new table `SecretKeyCheck(keyId, ciphertext, createdAt)` holding a `v2` seal of a fixed constant under each key (purpose `key_check`, scope `p`). It catches a mistyped or regenerated key **before** anything is written under it. Errors name the key id, never the content.
- **Development and CI** keep working without a file: outside production the loader builds an in-memory keyring from `MARKETPLACE_SECRET_ENCRYPTION_KEY` / `JWT_SECRET` as `legacyV1` plus a derived test key. `.github/workflows/ci.yml:79` is unchanged until the tests add an explicit test keyring.
- **Never in DB backups.** The keyring is outside `deploy/vps/` and outside every B1 set. After migration step 4 (§4.3) the master key is **no longer in `.env`**, so `env.age` no longer carries it (closes G-4). A backup thief now needs the keyring as well, which is held separately.
- **How a restore gets it.**
  - *Same server:* the keyring file is still there.
  - *New server or lost disk:* the operator restores the keyring from its **offline copy**: a password-manager entry plus a sealed printout, per D1's custody model. These are separate from the `age` key's copies (decision Q3). The rebuild runbook gets a "restore keyring, then start web" step.
  - *Proof:* the weekly B1 restore test proves the keyring and backup match by decrypting the `SecretKeyCheck` canary from the restored database with the server's keyring. That replaces B1's current "env contains `MARKETPLACE_SECRET_ENCRYPTION_KEY=`" check (b1 line 458).
  - *Retired keys:* a key removed from the live keyring stays in the offline copy until the oldest backup that could need it has expired (§3.4).
- **Other platform keys move into secret files too (routine):**
  - the S3 app-files key becomes `/opt/unnatify-secrets/crm/aws_app_files` (profile `crm-files`), mounted for web and worker and selected with `AWS_SHARED_CREDENTIALS_FILE` + `AWS_PROFILE`. The default chain already reads these, so s3-storage.ts needs no change;
  - the CRM copy of the service signing keys becomes `/opt/unnatify-secrets/crm/comm_signing_keys` (same JSON shape as the service's file), **not** `.env` (amends p1-5 line 141).

  Passwords and shared secrets that can be reissued (DB, Redis, cron, JWT) may stay in `.env` for now. They are recoverable by reissue, and moving them is phase F hygiene.

### 3.4 Rotation procedures

All are owner/operator actions; engineering supplies runbooks and never holds a key. Each writes a platform audit event (B21) with key ids or names only.

| What | Cadence | Procedure |
|---|---|---|
| **Master key (KEK)** | Decision **Q2** (recommended: yearly, and at once on suspicion or when someone with server access leaves) | 1. Generate `kNEW` and add it to `keys` (not current). Restart web and worker, so every reader knows it. 2. Set `current = kNEW` and restart. The startup canary seals and checks `kNEW`. 3. Rewrap job `--dry-run` (counts per key id), then a real run, then `--dry-run` again: zero rows under old ids. 4. Update the offline copies. 5. Remove the old key from the live keyring **31 days after step 3** (after the last backup containing it has expired: 30-day lifecycle/Object Lock, D2). Destroy its offline copy then, unless a legal hold applies. **On compromise:** do all of this immediately, and also treat every tenant provider credential as exposed if the DB may have been copied. Ask tenants to rotate at the provider, and rotate CRM-issued ones (API keys, webhook secrets) with their existing grace flows |
| First rotation = the `v1` → `v2` migration | Once, before go-live | §4.3. This also ends the `JWT_SECRET` reuse |
| Service signing key | Same cadence as the master key; on suspicion at once | p1-5 Step 8: add `previous` = old and `current` = new on both sides (CRM file first, then the service), and remove `previous` after more than 10 minutes. The CRM reads its copy from the secret file (§3.3) |
| SES send / SQS IAM keys | **90 days** (P1 Q3(a)) and on suspicion | p1-5 Step 8: second key, file swap, restart, simulator send, deactivate, check CloudTrail shows the old key unused, delete. Each secret file gets a non-secret sidecar `<name>.created` date. The daily ops check warns at 80 days |
| S3 app-files IAM key | 90 days (same rule) | Same as above, for profile `crm-files`; restart web and worker; health probe green |
| Backup IAM key | 90 days | Same, in `.env.backup`; then a manual `backup-s3.ts latest daily` |
| KMS keys (backup; app files if used) | Yearly, automatic | Turn on AWS KMS automatic rotation. It is transparent: old data stays readable |
| `age` backup key | Per the B1 runbook | New recipient; old sets readable with the old key for 30 days (b1 line 492) |
| DB passwords (`crm_app`, `comm_service`, admin) | Same cadence as the master key; at B2-6; on suspicion | `\password <role>` (prompted, never in history), update the env/secret file, restart the consumer |
| Tenant provider credentials | Tenant-driven; the CRM shows "last changed" on each connection | Replacing a secret bumps `credentialVersion` and writes `CREDENTIAL_CHANGED` (§3.5). CRM-issued secrets keep their existing grace rotations (API keys B14, inbound/telephony webhook secrets, marketplace) | <!-- gitleaks:allow (prose, no credential) -->

### 3.5 Access audit

The final storage shape aligns with the **B21 platform audit design** being written in parallel. This contract fixes *what* is recorded:

| Event | Granularity | Where |
|---|---|---|
| `REVEAL` (a person sees a stored secret in clear: one-time display at create/rotate, or an audited reveal, §3.6) | One row each | Tenant `AuditLog` (existing writer) and the secret access log |
| `RESOLVE` (comm_service resolve, §3.7) | One row each: claim id, connection ref, credentialVersion | Secret access log |
| `DECRYPT_USE` (in-process use by web/worker: sends, webhook verification, API-key auth) | Decision **Q5** (recommended: **hourly summary** per credential ref × principal kind × purpose, with a count and first/last time, buffered in the process and flushed every 60 s and at shutdown; a crash may lose up to 60 s of counts, documented) | Secret access log |
| `DECRYPT_FAILED` (wrong key, retired key, tampered value) | One row each, plus a platform alert (A03) | Secret access log; platform audit when the scope is the platform |
| `CREDENTIAL_CHANGED` / `ROTATED` | One row each: field names and credentialVersion, never values | Tenant `AuditLog` |
| Keyring loaded (key ids, process), master-key rotation, rewrap run start/finish with counts | One row each | B21 platform audit (scope `p`) |

**The secret access log** is a new append-only table `SecretAccess`. Its columns:
- scope: tenant id, or the platform flag;
- `credentialRef`, `purpose`, `keyId`;
- principal kind (`user`, `web`, `worker`, `comm_service`, `job`) and principal id (user id or service key id);
- action;
- `count`, `firstAt`, `lastAt`;
- request id or claim id.

How it is written, read and kept:
- **Writes:** it is written by the crypto module itself, which already receives `{purpose, tenantId, ref}` for the AAD, so no call site can forget it.
- **Reads:** platform admins read all rows; tenant admins read their tenant's rows through the existing Audit area.
- **Contents:** rows never hold a secret, a ciphertext or a header value.
- **Retention:** follows B21's audit retention.

### 3.6 Redaction rules

1. **API responses** return, for any registered secret, only `configured: true|false`, masked key names (`********`), `lastChangedAt` and `credentialVersion`. They never return the ciphertext. **Allowed exceptions, each audited as `REVEAL`:**
   - one-time display of a CRM-generated secret at create/rotate (API key, marketplace secrets, inbound and telephony webhook secrets);
   - a hint of at most the last 4 characters, for keys of at least 16 characters (voice keys today);
   - the telephony screen behaviour, decision **Q4** (recommended: header values become write-only; the webhook secret is shown once at rotation, then only through an audited "reveal" button).
2. **Logs:** `logEvent` and Sentry's `beforeSend` apply one redactor before anything is written:
   - it drops values whose key matches `secret|token|password|passwd|authorization|api[-_]?key|credential|signature|cookie|__enc|private[-_]?key`;
   - it masks any value matching a `v1:`/`v2:` ciphertext shape, an AWS access key id (`AKIA…`/`ASIA…`), or a `Bearer` / `Basic` credential;
   - provider errors are classified by code and status, never logged with raw request headers or bodies (spec §19 "redacted payload").
3. **Audit rows** hold field names and versions only (the existing B14/B15 rule, now for every class).
4. **Exports and archives:** registered secret tables and columns are never exported. A unit test compares the registry with the export/privacy field lists, so a future export can't add one silently (spec §4, §17).
5. **Queues, Redis, schema `comm` and job payloads** carry references only (P0 §2, already required).
6. **Client errors** are stable codes (`CREDENTIAL_UNAVAILABLE`) with no crypto detail.
7. **Backups** carry ciphertext only. The keyring, AWS secret files and signing keys are never inside a backup set.

### 3.7 How comm_service receives a tenant credential (G2 §4.2 "resolve connection credential")

- **P1 (central SES only):** the service uses its own IAM keys from its secret file. **No tenant credential reaches it** (P1 plan E8). The operation below ships with P2 (BYO SES) and P4 (WhatsApp).
- **Request:** a signed `POST /api/internal/communications/credentials/resolve` (G2 §5 signature, nonce and claim fence) with `{claimId, generation, connectionId}`.
- **What the CRM checks:**
  1. the lease and generation are current;
  2. the connection is the one the claim resolved, and belongs to the claim's tenant;
  3. the connection is active and the entitlement is current.

  Then it opens the referenced row with the purpose and tenant AAD, and writes `RESOLVE`.
- **Response:** `{credentialVersion, expiresAt, credential}` with `Cache-Control: no-store`. `expiresAt` is at most the lease expiry.
  - For BYO SES the `credential` is `{roleArn, externalId}`. The service assumes the role with its own AWS identity, and the STS session lives in memory for at most its duration.
  - For Meta / Engati / generic connectors it is the decrypted fields the adapter needs, and nothing else from the row.
- **What the service may do with it:**
  - keep it **in process memory only**, keyed by claim, and drop it when the claim reports, the lease expires or `credentialVersion` changes;
  - never write it to schema `comm`, Redis, the job payload, logs, heartbeats or error reports;
  - send it only to the connector definition's allowlisted host (spec §12 "never forward secrets to different host").
- **Refused:** an expired or stale claim; a foreign or other connection; a disabled connection; any bulk or "all connections" form. These are tested as in G2 §7.
- **Limitation recorded:** the response crosses the private Docker network unencrypted at the application layer, which is the same trust boundary as the DB connection. Mutual TLS was G2's rejected alternative.
- **Voice bot (outside Communications scope):** its session claim (voice-bot-sessions.ts:247–264) should adopt the same rules later: only the keys that session needs, plus `RESOLVE` audit rows. It is listed so the two paths converge.

---

## 4. Migration and rollout

### 4.1 Order: readers first

| Step | Change | Production effect | Rollback |
|---|---|---|---|
| 0 (code) | Keyring loader; `v2` seal/open with AAD context; registry; all `v1:` literals behind helpers; `SecretKeyCheck` migration (next free number after 0168); `SecretAccess` table; redactor; `SECRET_WRITE_FORMAT` = `v1` (default) or `v2` | None until deployed | — |
| 1 (readers release) | Deploy with the keyring file containing `legacyV1` (the current value), `k1` (new) and `current: k1`, **but `SECRET_WRITE_FORMAT=v1`**. Writers still emit `v1`, and the startup canary for `k1` is created | Reads `v1` and `v2`; writes `v1`. Nothing new on disk except the canary | The old image works unchanged (no `v2` rows exist) |
| 2 (writers) | `SECRET_WRITE_FORMAT=v2`, restart web and worker | New and changed secrets are written as `v2:k1` | Back to the step-1 image only. **The pre-step-1 image can't read `v2` rows**, and the runbook says so |
| 3 (rewrap) | `scripts/secrets-rewrap.ts --dry-run` → real run → `--dry-run` again: zero `v1` and zero plaintext | Every registered location ends up `v2:k1` | Rows stay readable by the step-1/2 image |
| 4 | Remove `MARKETPLACE_SECRET_ENCRYPTION_KEY` from `deploy/vps/.env`. Production now ignores it and warns if it is present. Update the offline copies of the keyring | `env.age` no longer carries a master key | Re-add the line (harmless) |
| 5 (B1 alignment) | The B1 restore test checks the `SecretKeyCheck` canary instead of the env line; the rebuild runbook restores the keyring from its offline copy | — | — |
| 6 | 31 days after step 3, remove `legacyV1` from the keyring | `v1` values now fail as `SECRET_KEY_RETIRED` (there should be none) | Put the entry back from the offline copy |

### 4.2 The rewrap job (replaces and extends the backfill)

- **What it is:** `scripts/secrets-rewrap.ts` absorbs [encrypt-secrets-at-rest.ts](../../scripts/encrypt-secrets-at-rest.ts) and [secret-backfill.ts](../../src/lib/server/secret-backfill.ts). It is driven by the registry, so it covers all §1.2 locations, including the four the backfill misses (G-10). It handles plaintext → current, `v1` → current, and `v2:old` → current. The old script name stays as a thin alias, so existing runbooks still work.
- **How it finds and updates rows:**
  - discovery goes through the existing system reader and returns ids, tenant and key id only, never values;
  - each row is opened and re-sealed with the **same AAD context** under its tenant's scope;
  - each update is compare-and-swap (`where id = $1 and <col> = <value read>`, as the backfill does today), so a concurrent admin save wins and is already current.
- **Batching:** batches of 100 with a short pause; resumable; idempotent.
- **Flags:** `--dry-run` prints counts per location and key id, plus rows that fail to open (with ids, never values). `--tenant=<id>` limits it to one workspace.
- **Audit:** it writes one platform audit event at start and one at finish.
- **Retired keys:** it never deletes or blanks a row it can't open. Those rows are reported for manual action (the tenant re-enters the credential).

### 4.3 Why existing rows don't break

- `v1` stays readable, through `legacyV1`, until the rewrap has verifiably emptied it, plus 31 days.
- The key that reads `v1` is the **same** SHA-256 derivation of the same value, merely moved from the env file into the keyring file.
- A value that is still plaintext (backfill never run) is read as legacy plaintext, exactly as `readStoredSecret` does today, until the rewrap seals it.
- AAD applies only to `v2`. `v1` rows have none and are accepted as legacy until step 6.

### 4.4 Test plan

**Unit** (extend `tests/secret-encryption.test.ts` and `tests/secret-at-rest-helpers.test.ts`; new `tests/secret-keyring.test.ts`, `tests/secret-locations-registry.test.ts`, `tests/log-redaction.test.ts`):
- `v2` round-trip; a distinct data key and IV every time; `v1` read through `legacyV1`; the write format follows the flag.
- **Wrong key** (same id, different bytes) → `SECRET_DECRYPT_FAILED`.
- **Retired key** (id absent) → `SECRET_KEY_RETIRED`.
- **Tampered ciphertext:** each of keyId, edk, iv, tag and data altered, a segment truncated, extra segments, non-base64. All fail.
- **AAD swap** (other tenant, other purpose, platform ↔ tenant) → fail.
- `sealSecret` passes through only a same-context ciphertext; a foreign ciphertext is sealed as literal text.
- Keyring loader refusals: missing file in production, `current` absent, a bad key length, mode too open, invalid JSON. Error text never contains file content.
- The canary mismatch refuses to start; the settings check is updated.
- **Redaction:** each denylisted key and value pattern is removed from `logEvent` output and from Sentry `extra`.
- **Registry coverage:** every seal/open call site's purpose is registered; no registered table appears in the export/privacy field lists.
- No literal `v1:` outside the crypto module (a source scan).

**Native PG16 harness:** a new `scripts/lib/secret-keyring-check.ts`, run by `scripts/communications-p0-isolation-check.ts --run` in **both modes** (legacy owner pool, and `ENFORCE_TENANT_RLS=true` with the restricted URL), on a disposable loopback cluster only.
- **Setup:** every registered location is seeded across two tenants plus a platform admin, with plaintext, `v1`, `v2:k0` and `v2:k1` values.
- **Real readers return the original values:**
  - provider send open (`withOpenProviderSecrets`);
  - inbound, telephony and marketplace webhook verifiers;
  - API-key HMAC auth;
  - TOTP verify;
  - Plivo token;
  - voice and AI keys.
- **Rewrap:** dry-run counts; the real run; a second run changes 0; `--tenant` scope; works in restricted mode.
- **Race:** an admin save during the rewrap keeps the admin's value, under the current key.
- **Negative:**
  - a ciphertext copied by SQL into another tenant's row fails closed, with a `DECRYPT_FAILED` row and an alert intent, and no plaintext returned;
  - a row left under a key then removed from the keyring → `SECRET_KEY_RETIRED`, reported by the rewrap and never overwritten;
  - a tampered row fails;
  - the wrong keyring fails the startup canary.
- **Audit:** `SecretAccess` and `AuditLog` rows are written for reveal, change, failure and the rollup flush. A scan of every text column in both tables finds no seeded plaintext marker and no ciphertext.
- **Dump check:** a `pg_dump` of the fixture contains no seeded plaintext marker.

**Smokes:** update the `v1:` assertions (system-activity-smoke.ts:143, voice-bots-smoke.ts:129, api-key-administration-check.ts:57) to "sealed, current key", and extend `scripts/secrets-at-rest-smoke.ts` to the rewrap. **Later (P2/P4):** the resolve operation's refusals, per G2 §7.

---

## 5. Decisions for the owner (ask one at a time, recommended option first)

**Q1. "Where should the main key that locks stored integration passwords be kept?"**
- **A (recommended):** a protected key file on the server (root-only folder, readable only by the CRM's own container user), never in backups, with offline copies. No new service, works without network, and the new format can move to B later without re-encrypting the data.
- B: AWS KMS. Each start-up asks AWS to unlock the key. You get an AWS log of every unlock and can switch it off remotely, but the server still needs an AWS key to ask, start-up depends on AWS being reachable, and it costs about $1 a month plus requests.

- **Owner answer (2026-12-13): A.** A protected key file in a root-only folder on the server, readable only by the CRM container, never in backups, with offline copies.

**Q2. "How often should we change that main key (and the service signing key and database passwords)?"**
- **A (recommended):** once a year, and immediately if a server login might be compromised or someone with server access leaves. Each change is about 30 minutes of operator time, with no downtime beyond two restarts.
- B: every 6 months, with the same immediate triggers.
- C: only when there's a reason (suspected leak or staff change).

*(The AWS access keys follow the 90 days already recommended in P1 question Q3.)*

- **Owner answer (2026-12-13): C.** Rotate the master key, the signing key and DB passwords only when needed: after a suspected compromise, when someone with server access leaves, or on a security finding. The rotation procedure must still be built and tested, so an emergency rotation is safe. AWS access keys stay at 90 days (P1 Q3).

**Q3. "Who should hold the offline copies of that main key?"**
- **A (recommended):** you, in a **separate** password-manager entry and a sealed printout kept in a **different place** from the backup key's copies. A single leak then never exposes both the backups and the key that unlocks the passwords inside them.
- B: as A, plus one named trusted person holds a sealed copy, so a restore doesn't depend on you alone.
- C: next to the backup key's copies. Simplest, but one leak exposes everything. Not recommended.

- **Owner answer (2026-12-13): A.** The owner holds the offline copies: a separate password-manager entry plus a sealed printout, kept apart from the backup key's copies.

**Q4. "Should the telephony settings screen stop showing saved secrets?"** (Today it shows the webhook secret and the click-to-call/disposition header values in plain text every time it opens.)
- **A (recommended):** header values become write-only (shown as `********`, kept unless retyped). The webhook secret is shown once when it's created or rotated, and afterwards only through a "reveal" button that is recorded in the audit log.
- B: write-only for everything; to see the webhook secret again, rotate it.
- C: keep today's behaviour. Not recommended: it breaks the spec rule "no raw credentials in the UI".

- **Owner answer (2026-12-13): A.** Header values write-only; the webhook signing secret shown once at create/rotate, then only via an audited Reveal. (Closes telephony review M2 and the T13-UI ruling.)

**Q5. "How detailed should the record of credential use be?"**
- **A (recommended):** one row per person-visible reveal, per service lookup and per failure, plus an hourly count for automatic use (for example "provider X used 340 times by the worker between 10:00 and 11:00"). Full accountability at low write cost.
- B: one row for every single use. Complete, but about one extra database write per message sent.
- C: reveals and failures only. Cheapest, but it can't answer "what used this credential yesterday?"
- **Owner answer (2026-12-13): A.** One row per reveal, per service lookup and per failure, plus hourly counts for routine automatic use.

> **All five G5 decisions answered (2026-12-13).** Ready for implementation in P0 when scheduled.

---

## 6. Effort and dependencies

| Piece | When | Developer-days |
|---|---|---|
| Keyring loader, `v2` format with AAD, startup canary, settings check | P0 (group 5) | 1.5 |
| Registry; context plumbed through about 35 seal/open call sites; `v1:` literals removed; consistent fail-closed | P0 | 2.5 |
| Rewrap job (replaces the backfill) + native both-mode check + smokes | P0 | 1.5 |
| Log/Sentry redactor + export guard test | P0 | 0.5 |
| `SecretAccess` table, rollup flush, reveal/change/failure events, A03 alert | P0, after B21's shape is approved | 1.5 |
| Compose `secrets:` wiring for web/worker (keyring, app-files AWS file, CRM signing-key file), `.env.example`, key-custody and rotation runbooks, B1 canary note | P0 | 1 |
| Telephony screen per Q4 | P0 | 0.5–1 |
| Full gate (unit, tsc, lint, native harness, smokes) | P0 | 1 |
| **P0 subtotal** | | **about 10–10.5** |
| Resolve-connection-credential operation + refusal tests | P2 (BYO SES) / P4 (WhatsApp) | 1 |
| Owner/operator: create the keyring and offline copies, the two releases, the rewrap run, removing the env line | Release | about 0.5 |

If Q1 = B (KMS), add about 1.5 days (KMS client, IAM policy, boot retry/caching) and an owner AWS step.

**Dependencies:**
- **B21 platform audit** (approved shape): needed for the platform-scope events and the `SecretAccess` retention.
- **B1 backups** (being implemented now): the coordinator should pass on that the restore test checks the canary rather than the env line (b1 line 458), and that the rebuild runbook restores the keyring from its offline copy. The keyring path is already outside the set.
- **P1:** WP-1 (the service's secret files) and p1-5 Step 7 (the CRM signing-key copy moves from `.env` to a secret file) need one-line amendments by their owners.
- **Phase B:** PHASE_B_PLAN line 303 ("rotating `MARKETPLACE_SECRET_ENCRYPTION_KEY` → phase F") is superseded by this design for Communications P0. B2-5/B2-6 own the DB password changes.
- **A03 outbox:** carries the `DECRYPT_FAILED` alerts; reused as is.
- **Owner answers Q1–Q5:** Q1 and Q3 block the keyring runbook, Q4 blocks the telephony UI change, Q5 blocks the access-log write path. Q2 blocks only the runbook's calendar.

**Not covered here (other group 5 items):** the S3 bucket/IAM creation, the malware scanner, retention/lifecycle and quotas.

## 7. Traceability

| Spec requirement | Section here |
|---|---|
| §5 store secrets by reference; `credential_ref` | 3.1 |
| §19 envelope encryption, versioned key | 3.2 |
| §19 rotation; §7 Step 5 rotated IAM keys | 3.4 |
| §19 access audit | 3.5 |
| §19 secret key separate from DB backup; backup/restore including encryption keys | 3.3, 4.1 steps 4–5 |
| §4 / §17 / §18 never in UI, logs or exports | 3.6 |
| §19 Docker secrets / protected files | 3.3 |
| G2 §4.2 resolve connection credential | 3.7 |
| §12 never forward secrets to another host | 3.7 |
| T20 (no credential leaks) and §21 security tests (credential rotation, secrets scanning) | 4.4 |
