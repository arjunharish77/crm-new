# Backup and restore runbook (CRM VPS)

**Scope:** the nightly off-server backup and the weekly restore test (phase B section B1, which is also Communications P0 group 6). Plan: [../phase-b/b1-backups-restore.md](../phase-b/b1-backups-restore.md). Rebuilding on a new server: [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md).

**Targets:** data loss of at most 24 hours (RPO, nightly sets) and a 4-hour rebuild (RTO target). Point-in-time recovery is deferred until about 10 customers.

**Owner decisions behind this runbook:** AWS S3 Mumbai (ap-south-1), with separate buckets and keys for backups and app files; 30-day retention; a weekly automatic restore test; **D1 = A** (the `age` private key is a root-only file on the server, plus a password-manager copy and a sealed printout); **D2 = A** (S3 Object Lock, governance mode, 30 days, set when the bucket is created). **The master key `MARKETPLACE_SECRET_ENCRYPTION_KEY` is never in a backup** (spec §19; [G5 contract](../communications-phase-0/G5_CREDENTIAL_CONTRACT.md)).

Never paste keys, passwords, heartbeat URLs or access keys into chat, tickets or the ledger.

---

## 1. One-time setup (owner/operator, task B1-0)

Run these from a laptop with the AWS CLI, signed in as an account administrator. Replace `<account-id>`. Region is always `ap-south-1`.

### 1.1 KMS key for backups (separate from any app-files key)

```bash
aws kms create-key --region ap-south-1 --description "Unnatify CRM backups" --query KeyMetadata.Arn --output text
aws kms create-alias --region ap-south-1 --alias-name alias/unnatify-crm-backups --target-key-id <key ARN from above>
aws kms enable-key-rotation --region ap-south-1 --key-id <key ARN>
```

### 1.2 Bucket, with Object Lock switched on at creation

Object Lock **can only be enabled when the bucket is created**. It also turns versioning on.

```bash
B=unnatify-crm-backups-<account-id>
aws s3api create-bucket --region ap-south-1 --bucket "$B" \
  --create-bucket-configuration LocationConstraint=ap-south-1 --object-lock-enabled-for-bucket
aws s3api put-public-access-block --bucket "$B" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-ownership-controls --bucket "$B" --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
aws s3api put-object-lock-configuration --bucket "$B" --object-lock-configuration \
  '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"GOVERNANCE","Days":30}}}'
aws s3api put-bucket-encryption --bucket "$B" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms","KMSMasterKeyID":"<key ARN>"},"BucketKeyEnabled":true}]}'
```

Refuse plain-HTTP access (bucket policy):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "TlsOnly", "Effect": "Deny", "Principal": "*", "Action": "s3:*",
      "Resource": ["arn:aws:s3:::unnatify-crm-backups-<account-id>", "arn:aws:s3:::unnatify-crm-backups-<account-id>/*"],
      "Condition": { "Bool": { "aws:SecureTransport": "false" } } }
  ]
}
```

`aws s3api put-bucket-policy --bucket "$B" --policy file://tls-only.json`

### 1.3 Lifecycle rules

`lifecycle.json`:

```json
{
  "Rules": [
    { "ID": "daily-30d", "Filter": { "Prefix": "daily/" }, "Status": "Enabled",
      "Expiration": { "Days": 30 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 } },
    { "ID": "predeploy-30d", "Filter": { "Prefix": "predeploy/" }, "Status": "Enabled",
      "Expiration": { "Days": 30 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 } },
    { "ID": "logs-180d", "Filter": { "Prefix": "logs/" }, "Status": "Enabled",
      "Expiration": { "Days": 180 }, "NoncurrentVersionExpiration": { "NoncurrentDays": 1 } },
    { "ID": "delete-markers", "Filter": {}, "Status": "Enabled",
      "Expiration": { "ExpiredObjectDeleteMarker": true } }
  ]
}
```

`aws s3api put-bucket-lifecycle-configuration --bucket "$B" --lifecycle-configuration file://lifecycle.json`

With the 30-day governance lock, a version can't be deleted early. At day 30 the lifecycle adds a delete marker, and the old version is removed a day later, after its lock has expired.

### 1.4 The backup IAM user (put, get and list only; **no delete**)

Create user `unnatify-crm-backup` (no console access) with this inline policy named `backup`. It deliberately has no `s3:DeleteObject`, `s3:PutObjectRetention` or `s3:BypassGovernanceRetention`. `kms:Decrypt` is needed by the restore test; HEAD requests use `s3:GetObject`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectAttributes"], "Resource": "arn:aws:s3:::unnatify-crm-backups-<account-id>/*" },
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::unnatify-crm-backups-<account-id>" },
    { "Effect": "Allow", "Action": ["kms:GenerateDataKey", "kms:Decrypt"], "Resource": "<backup KMS key ARN>" }
  ]
}
```

Create one access key for it. It goes only into `deploy/vps/.env.backup` (below) and the password manager. Rotate it every 90 days (G5).

### 1.5 The `age` key (D1)

On the owner's laptop:

```bash
age-keygen -o crm-backup.agekey      # prints "Public key: age1..."
```

- Store `crm-backup.agekey` in the password manager **and** as a sealed printout.
- Copy it to the VPS as `/etc/unnatify/backup.agekey`: `sudo install -d -m 700 -o root -g root /etc/unnatify && sudo install -m 400 -o root -g root crm-backup.agekey /etc/unnatify/backup.agekey`.
- Delete the laptop copy afterwards.
- The public key (`age1…`) goes into `.env.backup` as `BACKUP_AGE_RECIPIENT`.

### 1.6 On the VPS

```bash
sudo apt-get install -y age
cd /opt/unnatify-crm
sudo cp -n deploy/vps/backup.env.example deploy/vps/.env.backup
sudo chown root:root deploy/vps/.env.backup && sudo chmod 600 deploy/vps/.env.backup
sudoedit deploy/vps/.env.backup     # bucket, KMS ARN, the backup user's key, BACKUP_AGE_RECIPIENT
```

The template is named `backup.env.example` (not `.env.backup.example`) because the repo's `.gitignore` re-allows only `.env.example`.

### 1.7 Password manager (sealed copies)

Keep these as separate entries:
- `deploy/vps/.env` (the live file, **including** the master key);
- `deploy/vps/.env.backup`;
- the `age` key (`crm-backup.agekey`);
- **the master key `MARKETPLACE_SECRET_ENCRYPTION_KEY` and `FILE_DOWNLOAD_SIGNING_SECRET`, as their own entry**, plus a sealed printout. The backups don't carry them; a rebuild needs this copy;
- after B2-5, `deploy/vps/.env.db-admin`.

### 1.8 Old local dumps (OPS-13)

Delete `db-dumps/supabase-data.sql` and `supabase-schema.sql` on the developer machine if the data is real, or move them into an encrypted volume. The owner does this; agents never delete it.

### 1.9 Verify (read-only)

```bash
aws s3api get-bucket-encryption --bucket "$B"
aws s3api get-bucket-lifecycle-configuration --bucket "$B"
aws s3api get-object-lock-configuration --bucket "$B"
aws s3api get-public-access-block --bucket "$B"
aws iam get-user-policy --user-name unnatify-crm-backup --policy-name backup
```

Then, on the VPS, after the image with `scripts/ops/backup-s3.ts` is deployed:

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env --profile ops run --rm --no-deps backup \
  node_modules/.bin/tsx scripts/ops/backup-s3.ts latest daily
```

It prints `none` on a new bucket. That proves the credentials and the network.

---

## 2. What runs and when

| What | Script | When | Exit codes |
|---|---|---|---|
| Nightly set | `deploy/vps/scripts/backup-offsite.sh` | 21:30 UTC = 03:00 IST, daily | 0 ok · 2 config · 3 dump · 4 encrypt · 5 upload · 6 locked · 7 disk |
| Restore test | `deploy/vps/scripts/backup-restore-test.sh` | Saturday 23:00 UTC = Sunday 04:30 IST | 0 ok · 2 config · 3 download/checksum · 4 decrypt · 5 restore · 6 a sanity check |
| Before a deploy (B2-4) | `backup-offsite.sh --label predeploy --tag <version>` | from `deploy.sh` | as above |

`/etc/cron.d/unnatify-crm` (installed in B1-5):

```cron
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# times in UTC; 21:30 UTC = 03:00 IST
30 21 * * *  root  /opt/unnatify-crm/deploy/vps/scripts/backup-offsite.sh >> /var/log/unnatify-backup.log 2>&1
0 23 * * 6   root  /opt/unnatify-crm/deploy/vps/scripts/backup-restore-test.sh >> /var/log/unnatify-restore-test.log 2>&1
```

`/etc/logrotate.d/unnatify-crm`:

```
/var/log/unnatify-backup.log /var/log/unnatify-restore-test.log {
    weekly
    rotate 8
    compress
    missingok
    notifempty
}
```

**What a nightly set contains** (`daily/<UTC stamp>/` in the bucket):

| File | Content |
|---|---|
| `globals.sql.age` | roles and grants (`pg_dumpall --globals-only`) |
| `crm.dump.age` | the CRM database (`pg_dump -Fc`, run inside the `postgres` container so the v16 tools match) |
| `unnatividya.dump.age` | the website database, when `UNNATIVIDYA_POSTGRES_DB` is set (read-only dump) |
| `files.tar.gz.age` | the `app-storage` volume in local file mode: uploads, recordings, documents, exports **and the ml-service's scoring models** |
| `files-in-s3.txt` | instead of the tarball, in S3 file mode (the app bucket's versioning protects files) |
| `env.age` | `deploy/vps/.env` **without** `MARKETPLACE_SECRET_ENCRYPTION_KEY`, `FILE_DOWNLOAD_SIGNING_SECRET` or any line sharing the master key's value |
| `manifest.json` | plain, no secrets: time, `CRM_VERSION`, PostgreSQL version, latest migration, file count, `envRemovedKeys`, each file's size and SHA-256 |

How it is protected:
- every file is encrypted with `age` before it leaves the server;
- every S3 object is also encrypted with SSE-KMS under the backup key;
- every upload uses If-None-Match (never overwrite) and a SHA-256 that S3 verifies, and is HEAD-checked afterwards;
- the backup user can't delete, and Object Lock blocks deletion for 30 days;
- a set counts only once its `manifest.json` exists (uploaded last).

The last 2 encrypted sets also stay on the server in `deploy/vps/backups/staging/`, for a fast restore after a bad deploy. Plaintext never stays on disk: it is removed right after encryption, and on any failure.

---

## 3. Heartbeats and logs

- **Heartbeats** (Better Stack, D3/D4; URLs in `.env.backup`):
  - `BACKUP_HEARTBEAT_URL`: expected every 24 h (grace about 2 h). Alerts "Backup failed" to phone push and email.
  - `RESTORE_HEARTBEAT_URL`: expected every 7 days (grace about 6 h).
  - Each script calls `<url>/start`, then `<url>` on success or `<url>/fail` (body `exit=<code>`) on failure. A missed heartbeat also alerts, so a server that is down or a cron that never ran is caught. If the monitor doesn't support `/start`, the script logs a warning and carries on.
- **Logs:** `/var/log/unnatify-backup.log` and `/var/log/unnatify-restore-test.log`. Each run ends with one JSON line:
  - backup: `{"ok":true,"prefix":"daily/…","bytes":…,"seconds":…}`;
  - restore test: `{"ok":true,"prefix":…,"tenants":…,"users":…,"appliedMigrations":…,"latestMigration":…,"fileEntries":…,"filesChecked":…,"sealedChecked":…,"memAfterRestore":…,"seconds":…}`.
  - A failure prints `ERROR: <reason>` and the exit code. The bucket CLI prints `{"ok":false,"error":"<CODE>"}`, for example `BACKUP_OBJECT_EXISTS`, `BACKUP_CHECKSUM_MISMATCH:<file>`, `BACKUP_PLAINTEXT_REFUSED:<file>`, `BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET`, or an AWS error name such as `AccessDenied`.
- **Freshness by hand:**

  ```bash
  cd /opt/unnatify-crm
  DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
  $DC --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts check-age daily 26
  ```

  It exits 1 when the newest complete set is older than 26 hours.
- **Common failures:**
  - exit 6 with a lock older than 12 hours: the script takes it over by itself. A fresh lock means another run is active; check with `ps aux | grep backup-offsite`.
  - exit 7: free disk is under twice the previous set (or 5 GB on the first run). Clean up `deploy/vps/backups/` (old manual dumps), not `staging/`.
  - restore test exit 6 "N of M sampled FileObject files are missing": the sample skips exports whose request is EXPIRED (the expiry job deletes those files on purpose after 7 days). Any other missing file is real: find which with a read-only join of `FileObject` to `ExportRequest` (status, `expiresAt`) and the volume listing before changing anything.
  - exit 5 with `AccessDenied`: the backup user's key or policy. Exit 5 with `BACKUP_OBJECT_EXISTS`: a set with that stamp already exists (two runs in the same second); rerun.

---

## 4. Restoring one table or one workspace's rows (into a scratch database, never production)

1. Get the set. Use a local one if it's recent (`ls deploy/vps/backups/staging/`), otherwise download it:

   ```bash
   cd /opt/unnatify-crm && umask 077
   W=deploy/vps/backups/manual/$(date -u +%Y%m%dT%H%M%SZ) && sudo mkdir -p "$W"
   sudo $DC --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts latest daily
   sudo $DC --profile ops run --rm --no-deps backup node_modules/.bin/tsx scripts/ops/backup-s3.ts get-set daily/<stamp> /backups/manual/$(basename "$W")
   for f in "$W"/globals.sql.age "$W"/crm.dump.age; do sudo age -d -i /etc/unnatify/backup.agekey -o "${f%.age}" "$f"; done
   ```

2. Start a throwaway server with no network (the same as the restore test):

   ```bash
   sudo docker run -d --name crm-scratch --network none --memory 2g -e POSTGRES_USER=restore_admin -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" postgres:16-alpine
   sudo docker cp "$W/globals.sql" crm-scratch:/tmp/ && sudo docker cp "$W/crm.dump" crm-scratch:/tmp/
   sudo docker exec crm-scratch psql -U restore_admin -d postgres -f /tmp/globals.sql
   sudo docker exec crm-scratch pg_restore -U restore_admin --create --exit-on-error -d postgres /tmp/crm.dump
   ```

3. Take out only what you need, for example one workspace's rows of one table:

   ```bash
   sudo docker exec crm-scratch psql -U restore_admin -d crm -c "\copy (select * from \"Lead\" where \"tenantId\" = '<tenant id>') to '/tmp/lead.csv' csv header"
   sudo docker cp crm-scratch:/tmp/lead.csv "$W/"
   ```

   Re-insert into production deliberately (a reviewed SQL script, inside a transaction), never by restoring a dump over it.
4. Clean up: `sudo docker rm -f crm-scratch && sudo rm -rf "$W"`.

---

## 5. Full disaster restore into production (same server)

Use this only when the production database itself is lost or corrupted. For a new server, use [REBUILD_ON_NEW_HOST.md](REBUILD_ON_NEW_HOST.md).

1. Decide which set (`latest daily`, or a `predeploy/…` set taken before a bad deploy). Note its `manifest.json` `crmVersion` and `latestMigration`.
2. **Stop writers:** `sudo $DC stop web worker ml-service` (and `unnatividya-web` if restoring the website database).
3. Download and decrypt as in §4 step 1 (all files, including `files.tar.gz.age` and `env.age`).
4. Restore the database. The guard needs `RESTORE_ALLOW_PRODUCTION_TARGET=yes`, and the script takes two arguments:

   ```bash
   sudo RESTORE_ALLOW_PRODUCTION_TARGET=yes deploy/vps/scripts/restore-postgres.sh "$PWD/$W/crm.dump" crm
   # website, only if needed:
   sudo RESTORE_ALLOW_PRODUCTION_TARGET=yes deploy/vps/scripts/restore-postgres.sh "$PWD/$W/unnatividya.dump" unnatividya
   ```

   (`restore-postgres.sh` uses `--clean --if-exists --no-owner`. Roles still exist on the same server, so `globals.sql` is needed only if roles were lost: `docker compose exec -T postgres psql -U crm_app -d postgres -f /backups/manual/<dir>/globals.sql`.)
5. Restore files (local mode):

   ```bash
   VOL=$(sudo docker volume ls -q --filter label=com.docker.compose.volume=app-storage)
   sudo docker run --rm -v "$VOL":/data -v "$PWD/$W":/in:ro alpine:3.20.3 sh -c 'cd /data && tar -xzf /in/files.tar.gz'
   ```

6. Start the version that matches the restored schema: `sudo SKIP_MIGRATE=1 deploy/vps/scripts/deploy.sh <crmVersion from the manifest>`, then `sudo $DC up -d ml-service unnatividya-web`. If the current image is newer, run `deploy.sh <current version>` (with migrations) instead.
7. Check `/api/health`, a sign-in and a file download.
8. **Wipe the decrypted copies:** `sudo rm -rf "$W"`, plus the copies `restore-postgres.sh` left in `deploy/vps/backups/` (`sudo rm -f deploy/vps/backups/crm.dump deploy/vps/backups/unnatividya.dump`). Record the event in the ledger (dates and prefixes only).

---

## 6. Key custody (D1) and rotation

| Key | Where | Who | In a backup? |
|---|---|---|---|
| `age` private key | `/etc/unnatify/backup.agekey` (root, 0400); password manager; sealed printout | owner; root on the VPS | No |
| `age` public key | `.env.backup` `BACKUP_AGE_RECIPIENT`; each `manifest.json` | anyone (not secret) | Yes (manifest) |
| Backup KMS key | AWS KMS `alias/unnatify-crm-backups` (automatic yearly rotation) | the backup IAM user (encrypt/decrypt), account admins | — |
| Backup IAM access key | `.env.backup`; password manager | root on the VPS | No |
| **Master key** `MARKETPLACE_SECRET_ENCRYPTION_KEY` (+ `FILE_DOWNLOAD_SIGNING_SECRET`) | live `deploy/vps/.env`; its own password-manager entry; sealed printout (G5 moves it to a keyring file later) | owner; root on the VPS | **Never** (spec §19). The restore test fails if it finds it |

Why the master key is excluded: `crm.dump` holds every tenant credential sealed with that key. A set that carried both, plus the `age` key, would expose all of them. Keeping the key out means a stolen set and `age` key are still not enough.

**Rotating the `age` key** (yearly, or at once if exposed):
1. `age-keygen -o new.agekey` on the laptop; store it as in §1.5.
2. On the VPS, **append** the new private key to `/etc/unnatify/backup.agekey` (an identity file may hold several keys), so sets made with the old key still decrypt.
3. Set `BACKUP_AGE_RECIPIENT` to the new public key in `.env.backup`. The next nightly set uses it.
4. After 31 days (every old set has expired), remove the old key line from `/etc/unnatify/backup.agekey` and destroy its offline copies.

**Rotating the backup IAM key** (every 90 days): create a second access key, update `.env.backup`, run `backup-s3.ts latest daily` (§1.9), then delete the old key in IAM.

**The master key** is not rotated here. Its rotation needs the G5 keyring and a rewrap job. Until then: "never change it".

---

## 7. Deliberately not backed up

| Item | Why |
|---|---|
| Redis | BullMQ repeatable jobs are re-registered when the worker starts; outboxes and durable state live in PostgreSQL |
| Caddy certificates (`caddy-data`) | Caddy re-issues them by itself (mind Let's Encrypt rate limits on a rebuild) |
| Docker images | the CRM image is in GHCR at the manifest's `CRM_VERSION`; voice-bot and ml-service are built on the server (OPS-2) |
| The master key and `FILE_DOWNLOAD_SIGNING_SECRET` | spec §19: restored from their offline copy, never from a backup |
| `.env.backup`, `.env.db-admin`, the `age` key | in the password manager; a backup can't hold the key that opens it |
| App files in S3 mode | the app bucket's versioning protects them (Communications group 5) |
