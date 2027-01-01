# Secret keys runbook (CRM VPS): keyring, AWS app-files key, shared secrets

**Scope:** Communications P0 group 5 (G5), operations part. This covers where the master key and the other platform keys live, who holds the offline copies, the G5 release (steps 1–6), rotations, and what to do after a compromise. Design: G5_CREDENTIAL_CONTRACT.md (archived: `docs-archive/crm-repo/docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md`; summary in `docs/crm/modules/security-secrets.md`) §3.3, §3.4, §4.1. Backups: [BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md). New server: [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md).

**Owner decisions (13 December 2026):**
- **Q1 = A:** the master key is a protected key file on the server, never in backups, with offline copies.
- **Q2 = C:** the master key, the service signing key and the DB passwords are rotated only when there is a reason: a suspected compromise, someone with server access leaving, or a security finding. The procedure below must still be safe and rehearsed. AWS access keys are rotated every 90 days.
- **Q3 = A:** the owner holds the offline copies of the keyring. They are a separate password-manager entry plus a sealed printout, kept **apart from the backup `age` key's copies**.

**Rules:**
- Never paste a key, password, AWS secret or keyring content into chat, tickets, the ledger, a screenshot or a shell command line.
- The scripts print key ids, dates, owners and modes only.
- Engineering never holds a key. Every step here is an owner/operator action on the VPS.

**Status (22 Dec 2026):** G5 steps 1–5 were run on production on 15 Dec 2026 (keyring created with current key `k202612` and `legacyV1`; writers on v2; rewrap final clean dry run 15 Dec; `JWT_SECRET`, `ML_SERVICE_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET` reissued; master key removed from `.env`; backup restore test with the canary keys passed). **Step 6 (retire `legacyV1`) is due on or after 15 Jan 2027.** Records: `docs/LEDGER.md` and `docs/crm/modules/security-secrets.md`. Historical note: Steps that name `scripts/secrets-rewrap.ts`, the `SecretKeyCheck` table, or the keyring loader's startup checks depend on the G5 core code release (contract §4.1 step 0). The release notes of that version are the authority for exact names.

All commands run on the VPS from the checkout:

```bash
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
```

---

## 1. What lives where

| Item | Host location | Container | Who can read it | In a backup? |
|---|---|---|---|---|
| **Keyring** (master key, KEK) | `/opt/unnatify-secrets/crm/secret_keyring`. Folder `root:root 0700`; file owner uid **1001**, mode **0400** | web and worker only: `/run/secrets/crm_secret_keyring` (`SECRET_KEYRING_FILE`) | root on the host; the `nextjs` user in web/worker | **Never.** It is outside `deploy/vps/` and outside every backup set |
| App-files S3 key (IAM user limited to `unnatify-crm-files-433464105528`) | today: `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` in `deploy/vps/.env`. After §5: `/opt/unnatify-secrets/crm/aws_app_files`, profile `[crm-files]`, uid 1001, 0400, plus a `aws_app_files.created` date file | web and worker only: `/run/secrets/crm_aws_app_files` (`AWS_SHARED_CREDENTIALS_FILE`, `AWS_PROFILE=crm-files`) | as above | Today: in `env.age`. After §5: never |
| `MARKETPLACE_SECRET_ENCRYPTION_KEY` (the old master key) | `deploy/vps/.env` until G5 step 4; then only as `legacyV1` inside the keyring until step 6 | env of web and worker | root; web and worker | Never: `backup-offsite.sh` strips it, and every line sharing its value, from `env.age`; with the keyring configured also every line equal to `legacyV1` or a keyring key |
| `JWT_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET`, cron secrets, `ML_SERVICE_SECRET`, `VOICE_BOT_SERVICE_SECRET`, DB and Redis passwords | `deploy/vps/.env`. These can be reissued, so they may stay there (contract §3.3) | web and worker (the whole file); ml-service gets only `ML_SERVICE_SECRET`; voice-bot only its own | root; web and worker | Yes (`env.age`), except lines sharing the master key's value or (keyring configured) a keyring key's |
| *(Communications P1, WP-3)* CRM copy of the service signing keys (same JSON as the sender's `comm_signing_keys`: `{"current":{"id","secret"},"previous"?:{…}}`) | `/opt/unnatify-secrets/crm/comm_signing_keys`, uid **1001**, mode **0400**; switched on with `CRM_COMM_SIGNING_KEYS_HOST_FILE` in `deploy/vps/.env` | **web only**: `/run/secrets/crm_comm_signing_keys` (`COMM_SIGNING_KEYS_FILE`). The worker does not get it (it verifies nothing). Unset: the internal API answers 404 | root; the `nextjs` user in web | Never |

**How the switch works:** `deploy/vps/docker-compose.yml` always declares the secrets `crm_secret_keyring` and `crm_aws_app_files` for web and worker. Their host paths come from `deploy/vps/.env`:
- `CRM_SECRET_KEYRING_HOST_FILE=/opt/unnatify-secrets/crm/secret_keyring`. Compose then sets `SECRET_KEYRING_FILE=/run/secrets/crm_secret_keyring`.
- `CRM_AWS_APP_FILES_HOST_FILE=/opt/unnatify-secrets/crm/aws_app_files`. Compose then sets `AWS_SHARED_CREDENTIALS_FILE=/run/secrets/crm_aws_app_files` and `AWS_PROFILE=crm-files`.
- `CRM_COMM_SIGNING_KEYS_HOST_FILE=/opt/unnatify-secrets/crm/comm_signing_keys` (Communications P1). Compose then sets `COMM_SIGNING_KEYS_FILE=/run/secrets/crm_comm_signing_keys` in **web only** and mounts `crm_comm_signing_keys` there; the worker gets neither. Rotation: §5.4.

**Files of the email service (how each is made: [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md) §3 step 7; no values here).** The provisioning key (`aws_ses_provisioner`) and the key for the clients' domains (`aws_ses_sender_tenant`) lie beside the two in the table, with the same owner and mode, **due 15 March 2027**:

| File | Location, owner, mode | Mounted into | Rotation |
|---|---|---|---|
| Service signing key (`{"current":{"id","secret"},"previous"?:{…}}`) | `/opt/unnatify-secrets/comm/signing_keys`, uid **10010**, **0400** (`COMM_SIGNING_KEYS_HOST_FILE`); the CRM copy above (`crm/comm_signing_keys`, uid 1001) must hold the same JSON | `communications-sender` only | Only on a reason (Q2 = C): both files, web recreated first, `previous` removed after ≥ 10 min (§5.4) |
| SES sender AWS key, profile `[comm-send]`, IAM user `unnatify-prod-comm-send` | `/opt/unnatify-secrets/comm/aws_ses_sender`, uid **10010**, **0400** (`COMM_AWS_SES_SENDER_HOST_FILE`) | `communications-sender` only | Every 90 days; current key created 2026-12-13, **due 13 March 2027** (§5.3; not covered by `check-upgrade-env.py`) |
| SQS events AWS key, profile `[comm-events]`, IAM user `unnatify-prod-comm-events` | `/opt/unnatify-secrets/comm/aws_sqs_events`, uid **10010**, **0400** (`COMM_AWS_SQS_EVENTS_HOST_FILE`) | `communications-events` only | As above, **due 13 March 2027** |

Folder `/opt/unnatify-secrets/comm` is `root:root 0700`. The keys are entered only at a hidden prompt, never in `.env`, chat, Git or logs. None of these files is in any backup set; on loss, reissue (new AWS key via IAM, new signing key in both files).

Leave a line out and its secret is `/dev/null` (an empty file nothing reads), with the variables empty. That is why an install from before G5 keeps working unchanged.

The switch is in `.env`, not in an extra compose file, because `deploy.sh` and every other script always run `docker compose -f docker-compose.yml`. A `-f` override would be dropped silently by the next deploy.

**If a configured file is missing, web and worker fail to start** (Docker can't mount it). That is deliberate.

**Compose bind-mounts each file**, so the container sees the host file's own owner and mode. That is why the file must be owned by uid 1001 with mode 0400. Replacing a file (all the scripts write a new file and rename it) is only seen after web and worker are **recreated**:

```bash
sudo $DC up -d --no-deps --force-recreate --wait web worker
```

**Checks you can run at any time** (they print no values):

```bash
sudo python3 deploy/vps/scripts/check-upgrade-env.py      # WARN lines: shared values, owner/mode, missing files, rotation due
sudo deploy/vps/scripts/keyring-add-key.sh --status        # key ids, dates, owner, mode
sudo deploy/vps/scripts/keyring-verify.sh                  # what web/worker actually see, plus an S3 HeadBucket
```

Run `check-upgrade-env.py` with `sudo`. As a normal user it cannot look inside the root-only folder, and says so.

---

## 2. Key custody (Q3 = A): the offline copies

**What to keep:**
- **Password-manager entry "Unnatify CRM keyring"**: the whole content of `secret_keyring` as a secure note. Add the `--status` line (key ids and dates) and the date of the copy. This entry is **separate** from the `age` key entry and from the `deploy/vps/.env` entry.
- **Sealed printout** of the same content. Label it "Unnatify CRM keyring, <date>, keys <ids>". Keep it in a **different place** from the `age` key's printout. One lost envelope or one leaked entry must never expose both the backups and the key that opens the secrets inside them.
- **AWS app-files key:** in its own password-manager entry, or not at all, since it can be reissued in IAM.

**Making or updating the copy** (after `keyring-init.sh` and after **every** keyring change):
1. Open a private SSH session (nobody watching, no screen sharing, no recording).
2. Run `sudo cat /opt/unnatify-secrets/crm/secret_keyring` and copy the one line into the password-manager entry.
3. Run `clear`, then close the terminal, so the scrollback is gone.
4. Print from the password manager on a local printer (never a shared or cloud printer), seal the printout and replace the old envelope. Shred the old printout, unless it holds a retired key that must still be kept (below).

**Retired keys:** a key removed from the live keyring stays in the offline copy until the oldest backup that could need it has expired. That is **31 days** after the rewrap moved everything off it: 30-day Object Lock and lifecycle (D2), plus one day. Keep the previous version of the entry, labelled "retired <id>, destroy after <date>". Destroy it on that date unless a legal hold applies.

**Restoring the keyring onto a server** (rebuild, lost disk):

```bash
sudo install -d -m 700 -o root -g root /opt/unnatify-secrets /opt/unnatify-secrets/crm
sudo sh -c 'umask 077; cat > /opt/unnatify-secrets/crm/secret_keyring.new'   # paste the line, Enter, then Ctrl-D
sudo chown 1001:root /opt/unnatify-secrets/crm/secret_keyring.new
sudo chmod 400 /opt/unnatify-secrets/crm/secret_keyring.new
sudo mv /opt/unnatify-secrets/crm/secret_keyring.new /opt/unnatify-secrets/crm/secret_keyring
sudo deploy/vps/scripts/keyring-add-key.sh --status   # must print the ids and dates recorded in the entry, and exit 0
clear
```

---

## 3. The G5 release (contract §4.1, steps 1–6)

Do these in order. Each step has a check and a way back. Write the date of each step in the ledger, with key ids only.

### Before step 1

- The G5 core release (step 0: keyring loader, `v2` format, `SecretKeyCheck` canary, rewrap job) is built, tested and published. Note its version (`sha-…`).
- A recent backup exists (`backup-s3.ts latest daily`, BACKUP_AND_RESTORE §3).
- `sudo python3 deploy/vps/scripts/check-upgrade-env.py` runs with no unexpected `WARN` lines. The "share the master key's value" warning (JWT_SECRET and others) is expected now; it is dealt with before step 4.

### Step 1: readers release (writers still write `v1`)

1. Create the keyring. Its `legacyV1` is the current master key, and it gets a new current key `k<yyyymm>`:

   ```bash
   sudo deploy/vps/scripts/keyring-init.sh
   ```

   It refuses if a keyring already exists, or if the `.env` value is missing, a placeholder, or written in a form Compose could rewrite (quotes with `$` or `\`). In that case take the value the app really uses, piped and never shown:

   ```bash
   sudo $DC exec -T web printenv MARKETPLACE_SECRET_ENCRYPTION_KEY | sudo deploy/vps/scripts/keyring-init.sh --legacy-from-stdin
   ```

2. **Make the offline copies now** (§2). Nothing depends on the file yet. From here on, losing it means losing every stored integration secret.
3. Switch it on in `.env` (`sudoedit deploy/vps/.env`), keeping the master key line:

   ```
   CRM_SECRET_KEYRING_HOST_FILE=/opt/unnatify-secrets/crm/secret_keyring
   SECRET_WRITE_FORMAT=v1
   ```

4. Check, **before deploying**, what web and worker will see. This uses the currently deployed image in a throwaway container:

   ```bash
   sudo python3 deploy/vps/scripts/check-upgrade-env.py
   sudo deploy/vps/scripts/keyring-verify.sh
   ```

   Expect `"keyring":{…"uid":1001,"mode":"400","current":"k…","legacyV1":"matches-env"}` and `"ok":true`. If `legacyV1` says `DIFFERS-FROM-ENV`, stop. Remove the `.env` line, then `sudo rm /opt/unnatify-secrets/crm/secret_keyring` and recreate it with `--legacy-from-stdin`.
5. Deploy the readers release: `sudo deploy/vps/scripts/deploy.sh <G5 version>`.
6. **Checks:**
   - `/api/health` is ok, and the web and worker logs show the keyring loaded (key ids only) with no startup refusal.
   - An integration settings page shows stored secrets as set.
   - A test message or webhook works.
   - The canary for the new key exists:

     ```bash
     sudo $DC exec -T postgres psql -U crm_app -d crm -Atc 'select "keyId", "createdAt" from "SecretKeyCheck" order by "createdAt"'
     ```

     There is a `legacyv1` row only if at least one stored `v1` value opened with the keyring's `legacyV1` at start-up. If stored `v1` values exist and none opens, web and worker refuse to start with `SECRET_LEGACY_KEY_MISMATCH`: the `legacyV1` text in the keyring is not the old master key. Fix the keyring; never delete rows by hand.

**What start-up refuses in production (G5 review fix round).** Web and worker do not serve until the key-check canary has been verified:
- A keyring key that doesn't open its own `SecretKeyCheck` row: `SECRET_KEY_CHECK_MISMATCH` or `SECRET_DECRYPT_FAILED` (mistyped or regenerated key).
- The keyring's `current` key has no row while rows exist for key ids the keyring doesn't have: `SECRET_KEYRING_FOREIGN`. This is the wrong keyring for this database, for example a fresh `keyring-init.sh` on a new host restored from a backup. Restore the real keyring from its offline copy (§2, [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md)). Nothing is created under the wrong key.
- Stored `v1` values that `legacyV1` can't open: `SECRET_LEGACY_KEY_MISMATCH`.
- If the database isn't reachable, start-up retries every 5 s for `SECRET_KEY_CHECK_STARTUP_TIMEOUT_MS` (default 120000), then exits. The container restarts.

Diagnose with `sudo $DC run --rm --no-deps -T web node_modules/.bin/tsx scripts/secrets-keycheck.ts status`. It shows key ids and codes only.

**Supported recovery (no manual DELETE):**
- `scripts/secrets-keycheck.ts replace <keyId> --confirm` rewrites one key's canary row, for a canary created under a wrong key before these checks existed. It refuses (`SECRET_KEY_NOT_PROVEN`) unless stored data proves the key in the keyring:
  - a `v2` key: every sampled stored `v2:<keyId>` value unwraps with it;
  - `legacyv1`: a sampled stored `v1` value opens.
- `scripts/secrets-keycheck.ts retire <keyId> --confirm` removes the canary row of a key that is no longer in the keyring. It refuses while a full rewrap dry run still finds a value under that key.
- Without `--confirm`, both commands only report what they would do. Each change writes a platform audit row.

**Rollback:** `sudo LOCAL_IMAGE=1 deploy/vps/scripts/rollback.sh` or `sudo LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh <previous version>` (images exist only on this server). The old image ignores the keyring, and no `v2` value exists yet. The keyring file can stay where it is.

### Step 2: writers (`v2`)

1. `sudoedit deploy/vps/.env` and set `SECRET_WRITE_FORMAT=v2`.
2. `sudo $DC up -d --no-deps --force-recreate --wait web worker`.
3. Check: re-save one integration's settings and confirm it still works. The rewrap `--dry-run` in step 3 shows `v2:<current id>` counts above 0.

**Rollback:** set `SECRET_WRITE_FORMAT=v1` and recreate, or deploy the step-1 image. **Never go back to an image from before step 1 after this:** it can't read `v2` values.

### Step 3: rewrap everything onto the current key

```bash
sudo $DC run --rm --no-deps -T web node_modules/.bin/tsx scripts/secrets-rewrap.ts --dry-run   # counts per location and key id
sudo $DC run --rm --no-deps -T web node_modules/.bin/tsx scripts/secrets-rewrap.ts --apply     # the real run (batches, resumable); without --apply it only reports
sudo $DC run --rm --no-deps -T web node_modules/.bin/tsx scripts/secrets-rewrap.ts --dry-run   # must show 0 v1 and 0 plaintext
```

- **The final clean dry run is mandatory.** The job never overwrites a concurrent save (compare-and-swap), and such a save is not guaranteed to be under the current key. A save that copied an existing ciphertext, as the telephony settings save once did, keeps the old key. Repeat `--apply` and the dry run until the dry run shows only the current key id. Rows listed as unreadable or `malformed` are the exception.
- Rows that fail to open are listed by id. They are never changed. A value with a `v<n>:` prefix that doesn't parse is reported as `malformed`/unreadable, never re-sealed as plain text. Ask that workspace to re-enter the credential.
- **Run the rewrap only with `SECRET_WRITE_FORMAT=v2`.** Once a `v2` key-check row exists (from step 1), the job refuses to run with `SECRET_WRITE_FORMAT=v1` or unset (`SECRET_REWRAP_FORMAT_DOWNGRADE`). It never turns `v2` back into `v1`.
- `scripts/encrypt-secrets-at-rest.ts` is the old name for this job. Like the new name, it is a dry run unless `--apply` is given.
- **Optional, after the clean dry run: refuse legacy plain text.** Set `SECRET_REJECT_PLAINTEXT=true` in `.env` and recreate web and worker. Reads then treat a stored value that isn't sealed as unreadable (a `DECRYPT_FAILED` row and an alert) instead of accepting it as legacy plain text. It is off by default. Turn it off again (remove the line, recreate) if a workspace reports a broken integration that the dry run did not show.
- **Write down the date of the final clean dry-run.** Step 6 and every "31 days" below count from it.
- Rollback: none needed. The step-1/2 image reads everything.

### Step 4: remove the master key from `.env`

Preconditions:
- **The step-5 restore-test change is already on the server** (the repository's `backup-restore-test.sh` and `backup-offsite.sh` with keyring support, and an image whose `scripts/ops/secret-key-check.ts` has `--canary`). An older `backup-restore-test.sh` reads `MARKETPLACE_SECRET_ENCRYPTION_KEY` from `.env` and exits 2 without it.
- **No other `.env` line holds the master key's value.** `backup-offsite.sh` strips lines by the master key's value, and with the keyring configured also any line equal to `legacyV1` or a keyring key, so `JWT_SECRET` (which shares it today) is kept out of `env.age` even after the line is gone. It is still a step-4 precondition: a shared value means that secret is never in a backup either (a rebuild needs its offline copy), and the step-4 check below expects no key-material warning. Reissue each line named by the checker's "share the master key's value" warning first (§6):
  - `JWT_SECRET`: everyone is signed out once; do it in a quiet hour and tell users;
  - `ML_SERVICE_SECRET`;
  - `FILE_DOWNLOAD_SIGNING_SECRET`, if listed: outstanding signed download links stop working.

Then:
1. `sudoedit deploy/vps/.env` and delete the `MARKETPLACE_SECRET_ENCRYPTION_KEY=` line.
2. `sudo $DC up -d --no-deps --force-recreate --wait web worker`.
3. Checks:
   - health ok, with no "master key present" warning in the logs;
   - `keyring-verify.sh` shows `"legacyV1":"env-unset"`;
   - `check-upgrade-env.py` (with sudo) shows no "hold keyring key material" warning.
4. Update the password-manager entry for `deploy/vps/.env`, which no longer has the master key. The keyring entry is now the only master-key copy. Keep the old separate "master key" entry until step 6.

**Rollback:** put the line back and recreate. That is harmless.

### Step 5: backups line up with the keyring

- `backup-restore-test.sh` proves the keyring and a backup belong together. When `CRM_SECRET_KEYRING_HOST_FILE` is set in `.env` (from step 1), it mounts the keyring read-only into a no-network CRM container and runs `scripts/ops/secret-key-check.ts --canary` on the restored database's `SecretKeyCheck` rows: every keyring key that has a canary row must open it, the `current` key must have one, and a few sampled `v1`/`v2` values must open (`v1` through `legacyV1`, `v2` by unwrapping their data key; a `v2` value under a key id missing from the keyring fails). Any mismatch is exit 6. It also fails if the backup's `env` holds the master key or any keyring key. Without a keyring it keeps the old master-key check.
- [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md) restores the keyring from its offline copy before starting web.
- Check: `sudo deploy/vps/scripts/backup-restore-test.sh` exits 0, and its JSON line shows `canaryKeyIds` with the current key id (and `legacyv1` until step 6).
- **Retired key ids (G5 review M9).** A canary row in a restored backup for a key id the keyring no longer has fails the restore test (`"unexpectedCanary"`, exit 6). This catches a backup paired with the wrong keyring.
  - When you remove a key from the keyring (§4 step 5, or `legacyV1` in step 6), add its id to `CRM_SECRET_KEY_RETIRED_IDS` in `.env`: comma-separated, `legacyv1` for the legacy key, e.g. `CRM_SECRET_KEY_RETIRED_IDS=k202612,legacyv1`.
  - Keep each id there for 31 days: backup sets older than the removal still hold its row.
  - After the removal, `scripts/secrets-keycheck.ts retire <id> --confirm` removes the row from the live database. Older backups keep theirs, which is why the 31 days still apply.

### Step 6: retire `legacyV1` (31 days after step 3)

```bash
sudo deploy/vps/scripts/keyring-add-key.sh --remove-legacy --yes
sudo $DC up -d --no-deps --force-recreate --wait web worker
```

- Check: health ok, and integrations still work. A `v1` value would now fail as `SECRET_KEY_RETIRED`; the step-3 dry-run showed none.
- Update the offline copies (§2), and destroy the old separate "master key" entry and printout.
- Rollback: put `"legacyV1"` back from the offline copy (§2 restore procedure), then recreate.

---

## 4. Rotating the master key (Q2 = C: only when there is a reason)

**Triggers:**
- a server login, root, or `docker` access may have been compromised;
- someone who had server or password-manager access leaves;
- a security finding says so.

There is no calendar rotation. Rehearse the procedure once on a scratch server, so an emergency rotation is routine. It takes about 30 minutes and two restarts.

1. **Add the new key (not current)**, so every reader knows it before anything is written with it:

   ```bash
   sudo deploy/vps/scripts/keyring-add-key.sh                    # adds k<yyyymm>; pass --key-id k<yyyymm>b if that id exists
   sudo $DC up -d --no-deps --force-recreate --wait web worker
   ```

2. **Make it current.** On start-up the canary seals and checks the new key:

   ```bash
   sudo deploy/vps/scripts/keyring-add-key.sh --make-current <new id>
   sudo $DC up -d --no-deps --force-recreate --wait web worker
   ```

   If web or worker refuse to start: `--make-current <old id>`, then recreate.
3. **Rewrap**, exactly as in G5 step 3: dry-run, real run, dry-run showing 0 rows under the old id. Note the date.
4. **Update the offline copies** (§2).
5. **Remove the old key 31 days after step 3**, then update the offline copies again and destroy the retired copy when its date comes (§2):

   ```bash
   sudo deploy/vps/scripts/keyring-add-key.sh --remove-key <old id> --yes
   sudo $DC up -d --no-deps --force-recreate --wait web worker
   ```

Record each step in the ledger and the platform audit (key ids only).

---

## 5. The app-files AWS key (every 90 days)

### 5.1 Once: move it from `.env` into the secret file

The app-files IAM user's key is in `deploy/vps/.env` today, so it travels in `env.age`. Move it:

1. Create the file without showing it on screen. Copy the two values from the current `.env`; this moves the existing key, with no IAM change:

   ```bash
   sudo install -d -m 700 -o root -g root /opt/unnatify-secrets /opt/unnatify-secrets/crm
   sudo sh -c 'umask 077; cat > /opt/unnatify-secrets/crm/aws_app_files.new'
   ```

   Paste the lines below, filling in the two values, then press Enter and Ctrl-D:

   ```
   [crm-files]
   aws_access_key_id = <AKIA… from .env>
   aws_secret_access_key = <secret from .env>
   ```

   Then install it:

   ```bash
   sudo chown 1001:root /opt/unnatify-secrets/crm/aws_app_files.new && sudo chmod 400 /opt/unnatify-secrets/crm/aws_app_files.new
   sudo mv /opt/unnatify-secrets/crm/aws_app_files.new /opt/unnatify-secrets/crm/aws_app_files
   date -u +%Y-%m-%d | sudo tee /opt/unnatify-secrets/crm/aws_app_files.created > /dev/null   # the key's creation date (IAM shows it)
   clear
   ```

2. Add `CRM_AWS_APP_FILES_HOST_FILE=/opt/unnatify-secrets/crm/aws_app_files` to `.env`.
3. `sudo deploy/vps/scripts/keyring-verify.sh`. Expect `"aws":{…"profileFound":true,"hasKeyId":true,"hasSecret":true,"mode":"400","uid":1001}` and `"s3":"ok"`. With `AWS_PROFILE` set, the AWS SDK uses the file and ignores the `.env` keys. So `"s3":"ok"` proves the file works, even while `envKeysAlsoSet` is still `true`.
4. `sudo $DC up -d --no-deps --force-recreate --wait web worker`. Then check that the connector health check shows File Storage ok, and that an upload and a download work.
5. Delete the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` lines from `.env` (`sudoedit`), recreate web and worker again, and repeat the step-4 checks. `check-upgrade-env.py` no longer warns about them.
6. Update the password-manager entry for `.env`.

**Rollback:** put the two lines back in `.env`, remove `CRM_AWS_APP_FILES_HOST_FILE`, and recreate.

### 5.2 Rotation every 90 days (`check-upgrade-env.py` warns from day 80), or at once on suspicion

1. From a laptop with admin AWS access, create a second key for the app-files user:

   ```bash
   aws iam create-access-key --user-name <app-files IAM user>
   ```

   The response shows the new secret once. Don't save it anywhere else.
2. Write the new file (`aws_app_files.new`) exactly as in §5.1 step 1, rename it into place, and update `aws_app_files.created`.
3. Run `sudo deploy/vps/scripts/keyring-verify.sh` (expect `"s3":"ok"`), then `sudo $DC up -d --no-deps --force-recreate --wait web worker`. Then repeat the §5.1 step-4 checks.
4. Deactivate the old key:

   ```bash
   aws iam update-access-key --user-name <app-files IAM user> --access-key-id <old id> --status Inactive
   ```

5. A day later, confirm `aws iam get-access-key-last-used --access-key-id <old id>` shows no use after the switch (CloudTrail for detail). Then delete the key with `aws iam delete-access-key …`.

The same pattern applies to the backup IAM key in `.env.backup` (BACKUP_AND_RESTORE §6) and to the keys of the email service, next.

### 5.3 The four email keys: every 90 days, or at once on suspicion

Due dates: [OPERATIONS.md](../ops/OPERATIONS.md) §4. One key at a time, outside 02:30–04:00 IST. On suspicion, start with step 4 (deactivate); email stops until the new key is in place.

1. On the laptop, a second key for the IAM user: `aws iam create-access-key --user-name <IAM user> --profile unnatify-production`. The secret is shown once; keep that window private and close it after step 2. (IAM allows two keys per user: delete an old inactive one first.)
2. On the server, write it at a hidden prompt: the command in [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md) §3 step 7, part 2, with the file and profile from its table. It puts the new file in place of the old one and writes the date.
3. Recreate only the container that reads it, and check that it is ready:

   | Key | Container |
   |---|---|
   | `comm-send`, `comm-send-tenant` | `communications-sender` |
   | `comm-events` | `communications-events` |
   | `comm-provision` | `communications-provisioner` |

   ```bash
   sudo $DC --profile comm up -d --no-deps --force-recreate --wait <container>
   sudo $DC --profile comm exec -T <container> node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"
   ```

   `stale_credentials` means that the container still has the old file. Then send yourself a password reset, and a test email from a workspace.
4. Deactivate the old key: `aws iam update-access-key --user-name <IAM user> --access-key-id <old id> --status Inactive --profile unnatify-production`.
5. A day later: `aws iam get-access-key-last-used --access-key-id <old id>` must show no use since the switch. Then delete it. Write the date and the key's id, never its secret, into the ledger.

### 5.4 The signing key between the CRM and the email service (only with a reason)

Two files hold the same text: `/opt/unnatify-secrets/comm/signing_keys` (uid 10010) and `/opt/unnatify-secrets/crm/comm_signing_keys` (uid 1001), both 0400.

1. Write `{"current":{"id":"<new id>","secret":"<new>"},"previous":{<the old current>}}` to both, each as a new file moved over the old one.
2. Recreate **web first**, then `communications-sender`. The worker has no copy.
3. After at least 10 minutes, write both files again without `previous`, and recreate both again.

If the key itself may be known to somebody, leave `previous` out from the start and recreate both together: email waits for a moment. On a rebuilt server both files are new anyway (REBUILD_ON_NEW_HOST.md §3 step 7, part 1).

---

## 6. Reissuing a shared secret in `.env` (`ML_SERVICE_SECRET`, `JWT_SECRET`, …)

**`ML_SERVICE_SECRET`** is only the shared header between the CRM and ml-service (`src/lib/server/ml-service-client.ts`, `ml-service/app/config.py`). It must have **its own random value**: never `JWT_SECRET`'s, never the master key's. ml-service must not hold a key that opens stored secrets. `check-upgrade-env.py` warns while they are equal.

This replaces one line with a fresh random value without showing it, after keeping a root-only copy of the old file:

```bash
NAME=ML_SERVICE_SECRET            # or JWT_SECRET, FILE_DOWNLOAD_SIGNING_SECRET, a *_CRON_SECRET
sudo cp -p deploy/vps/.env "deploy/vps/.env.before-reissue-$(date -u +%Y%m%dT%H%M%SZ)"
sudo python3 -I - deploy/vps/.env "$NAME" <<'PY'
import os, re, secrets, sys
path, name = sys.argv[1], sys.argv[2]
with open(path) as handle:
    lines = handle.read().splitlines(keepends=True)
hits = [i for i, line in enumerate(lines) if re.match(r'^\s*(export\s+)?' + re.escape(name) + r'\s*=', line)]
if len(hits) != 1:
    sys.exit(name + ': expected exactly one line, found ' + str(len(hits)) + '; nothing changed')
lines[hits[0]] = name + '=' + secrets.token_hex(32) + '\n'
info = os.stat(path)
temp = path + '.reissue-tmp'
with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as out:
    out.writelines(lines)
os.chown(temp, info.st_uid, info.st_gid)
os.replace(temp, path)
print(name + ' reissued (value not shown)')
PY
```

Then restart whatever reads it, together:

| Secret | Restart | Effect |
|---|---|---|
| `ML_SERVICE_SECRET` | `sudo $DC up -d --no-deps --no-build --force-recreate --wait web worker ml-service` | Scoring calls fail for a few seconds and fall back to the built-in scores |
| `JWT_SECRET` | `sudo $DC up -d --no-deps --force-recreate --wait web worker` | Everyone is signed out once |
| `FILE_DOWNLOAD_SIGNING_SECRET` | same | Outstanding signed download links stop working |
| `*_CRON_SECRET` | same | none |

**Check:**
- `check-upgrade-env.py` (with sudo) no longer warns;
- health ok;
- for ML: no 401 errors in `sudo $DC logs --tail 50 worker ml-service`.

Update the `.env` password-manager entry. Once the checks pass, delete the `.env.before-reissue-*` copy (`sudo rm`).

---

## 7. Compromise procedure

Use this when the server, a root or `deploy` login, a backup set **together with** the `age` key, or the password manager may have been exposed. Work top to bottom, write times in the ledger (no values), and don't wait for certainty.

> **Status: corrected 1 Jan 2027, not rehearsed.** The list now names every key the server holds; before, it left out the four that can send email.

1. **Contain:**
   - remove unknown SSH keys and users, and change the `deploy` password and sudo access;
   - if the host itself is untrusted, build a new server ([REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md)) and do the rest there.
2. **AWS keys first** (they work from anywhere). The server holds six; the IAM user names are in [OPERATIONS.md](../ops/OPERATIONS.md) §4. Deactivate each in IAM, then issue a new one. In this order:
   1. **the two sending keys** (`…comm-send`, `…comm-send-tenant`): whoever has them can send email as the CRM and as every client's domain. Email stops until the new ones are in place;
   2. the provisioning key (`…comm-provision`: can create sending identities) and the events key (`…comm-events`);
   3. the app-files key and the backup key (§5.2 and BACKUP_AND_RESTORE §6).

   New key files for the four email keys: [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md) §3 step 7, part 2. Then recreate the containers that read them: `sudo $DC --profile comm up -d --no-deps --force-recreate communications-sender communications-events communications-provisioner`.

   Check CloudTrail for use of any of the six from unknown addresses, and in the SES console the number of messages sent since the first suspicion and the list of identities (delete none before it is written down).
3. **Master key, at once** (§4, steps 1–4, on the same day). Then **remove the old key from the live keyring right after the rewrap** (don't wait 31 days): an attacker may hold it, so it must not stay on a server.
   - It stays only in the offline copy, until the last backup made under it expires.
   - Restoring such an older backup then means putting that key back from the offline copy.
4. **Credentials of the workspaces:** if the database (or a backup together with its `age` key) may have been copied, treat every stored provider credential as exposed:
   - ask each workspace to rotate at the provider (SMTP, WhatsApp, Plivo, voice/AI keys);
   - rotate CRM-issued secrets with their existing grace flows (API keys, inbound/telephony webhook secrets, marketplace secrets);
   - disconnect AI apps and agents (Settings › Integrations › AI apps and agents, in each workspace), and revoke all sessions: reissuing `JWT_SECRET` in step 5 signs people out, but not AI app connections.
5. **Shared secrets:**
   - reissue `JWT_SECRET` (signs everyone out), the cron secrets, `ML_SERVICE_SECRET`, `VOICE_BOT_SERVICE_SECRET` (§6);
   - change the DB and Redis passwords (`\password <role>` in psql, prompted, never in shell history; then update `.env` and recreate the consumers). The database roles are `crm_app` (in `.env`), `crm_owner` (in `.env.db-admin`), the website's role (in `.env`) and `comm_service` (its own file: REBUILD_ON_NEW_HOST.md §5 step 6);
   - the key between the CRM and the email service (two files, one text) and the email queue's Redis password: REBUILD_ON_NEW_HOST.md §3 step 7, part 1. Then recreate `web`, `comm-redis` and the three communications containers together;
   - the website: `UNNATIVIDYA_SESSION_SECRET` (signs its admins out), `UNNATIVIDYA_CMS_SETUP_TOKEN` (empty it if setup is done), its mail key and its Groq key at the providers, the CRM key it holds (Settings › Security › API keys in the workspace); then recreate `unnatividya-web`;
   - Better Stack: make new addresses for the three heartbeats (backup, restore test, ops check), so nobody can send a false "all well"; put them into `.env.backup` and `.env.ops`. Sentry: a new project key (DSN), to stop false reports;
   - the scanner, payment, SMS and sign-in keys of the platform, if any were added to `.env` since: go through the file line by line.
6. **Backups:** rotate the `age` key (BACKUP_AND_RESTORE §6), then run `backup-offsite.sh` and `backup-restore-test.sh` by hand.
7. **Offline copies:** update every changed entry and printout, and record what was rotated and when (names and key ids only).

---

## 8. Script reference

| Script | Run as | Does | Exit codes |
|---|---|---|---|
| `deploy/vps/scripts/keyring-init.sh [--key-id ID] [--legacy-from-stdin \| --no-legacy]` | root | Creates the folder (0700) and the keyring (uid 1001, 0400): `legacyV1` from `.env` or stdin, plus a new random current key. Never overwrites | 0 · 2 usage/config · 3 refused · 4 write failed |
| `deploy/vps/scripts/keyring-add-key.sh [--key-id ID]` | root | Rotation step 1: adds a key, not current | same |
| `… --make-current ID` | root | Rotation step 2, or its rollback | same |
| `… --remove-key ID --yes` | root | Removes a retired key; refuses the current one | same |
| `… --remove-legacy --yes` | root | G5 step 6 | same |
| `… --status` | root | Ids, dates, owner and mode; exit 3 if owner or mode is wrong | same |
| `deploy/vps/scripts/keyring-verify.sh` | root (docker) | One throwaway web container: what web/worker see, plus an S3 HeadBucket | 0 ok · 1 a check failed |
| `deploy/vps/scripts/check-upgrade-env.py` | root, for full checks | Required `.env` keys (fails); G5 warnings (never fail), including a missing `CRM_SECRET_KEYRING_HOST_FILE` | 0 · 1 |
| `deploy/vps/scripts/deploy.sh <version>` | root | Also refuses a G5 image (one that ships `scripts/secrets-rewrap.ts`) while `CRM_SECRET_KEYRING_HOST_FILE` is not set, before anything is stopped | 0 · 1 |
| `scripts/secrets-keycheck.ts status \| replace ID [--confirm] \| retire ID [--confirm]` | in the web/worker container | Key-check canary status and its supported recovery (see step 1) | 0 · 1 failed/foreign · 2 usage |
| `scripts/secrets-rewrap.ts [--apply] [--tenant=ID] [--json]` | in the web/worker container | The rewrap (dry run unless `--apply`; refuses `SECRET_WRITE_FORMAT=v1` once v2 keys exist) | 0 · 1 error · 2 unreadable rows |
| `python3 deploy/vps/scripts/keyring_tool.py env-holders --keyring FILE --env FILE [--equal]` | root (called by `backup-offsite.sh` and `backup-restore-test.sh`) | Names the env lines that hold `legacyV1` or a keyring key (`--equal`: the parsed value equals one; otherwise the line contains one). Names only | 0 · 2 unreadable · 3 invalid keyring |

The keyring scripts generate key material inside Python's `secrets` module, write it straight to a 0400 file (`umask 077`), and print ids only; `keyring_tool.py` does the work for both. None of the scripts prints a value.
