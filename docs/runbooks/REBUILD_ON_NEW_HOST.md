# Rebuild the CRM on a new server (from zero)

**When:** the VPS is lost, compromised or unrecoverable. **Target: 4 hours** from a blank server to a working CRM (RTO). **Data loss:** up to the last nightly set (RPO 24 h). Backups and keys: [BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md).

> **Status: corrected 1 Jan 2027, not rehearsed.** The corrections add the Communications service (all sign-in and client email), the host checks and the commands for images built on the server. They were checked against the scripts and the compose file, not by running them. The first full rehearsal is planned on a rented server; until then expect to stop and think at each step.

Every block below is run in bash on the new server, inside `tmux`, from `/opt/unnatify-crm`. In a new shell, set this first:

```bash
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
W=deploy/vps/backups/restore      # where the downloaded set is unpacked (§3)
```

**You need before you start** (all from the owner's offline copies, never from chat):
- AWS console access (to read the backup bucket) or the backup IAM user's key from the password manager (`.env.backup` entry);
- the `age` private key (`crm-backup.agekey`, password manager or sealed printout);
- **the master key `MARKETPLACE_SECRET_ENCRYPTION_KEY` and `FILE_DOWNLOAD_SIGNING_SECRET`** (their own password-manager entry or sealed printout). **They are not in any backup** (spec §19). Without the master key, the CRM starts but every stored integration secret is unreadable;
- **the keyring** (G5 is live since 15 Dec 2026) (`secret_keyring`, its own password-manager entry "Unnatify CRM keyring" or its sealed printout, kept apart from the `age` key's copies; [SECRET_KEYS.md](SECRET_KEYS.md) §2), and the app-files AWS key if it was moved into `aws_app_files`. **Never in a backup.** After G5 step 4 the keyring is the only copy of the master key;
- `.env.db-admin` (after B2-5) from the password manager;
- **for email (the Communications service):** the offline copy of `deploy/vps/.env.communications` (it holds no secret, but the production values are in no backup), and AWS administrator access to issue new keys for its four IAM users (the key files are in no backup either). Without these nobody can reset a password and no client email is sent;
- `.env.ops`: only the "Ops check" heartbeat URL, from Better Stack;
- read access to the git repository (`arjunharish77/crm-new`) to clone it on the new server (images are built on the server; nothing is pulled from GHCR);
- DNS access for the app domains.

Write down the start time. Record each step's duration in the ledger afterwards (B1-5 rehearsal).

---

## 1. New server

- Ubuntu LTS VPS in India (Mumbai), at least the current size (4 CPU, 15 GiB).
- Follow the old first-install runbook, archived at `docs-archive/crm-repo/docs/VPS_DEPLOYMENT.md` (see also [OPERATIONS.md](../ops/OPERATIONS.md)), Part 3: updates, `ufw` (22/80/443), SSH hardening, fail2ban, Docker and the compose plugin.
- `sudo apt-get install -y age chrony`.
- A 4 GB swap file with `vm.swappiness=10` (B2-2).

## 2. The code at the backed-up version

1. Find the newest set. Use the AWS console (bucket `unnatify-crm-backups-<account-id>`, folder `daily/`), or the AWS CLI with the backup user's key:

   ```bash
   aws s3 ls s3://unnatify-crm-backups-<account-id>/daily/ --region ap-south-1 | tail -3
   ```

   Pick the newest folder that has a `manifest.json`. Read its `crmVersion`, `latestMigration` and `envRemovedKeys`.
2. Check out the repository as in VPS_DEPLOYMENT.md Part 4 (`/opt/unnatify-crm`), then `git checkout` the commit matching `crmVersion` (`sha-<short>`), so the scripts and compose file match the image.

## 3. Secrets

1. Put the `age` key in place: `sudo install -d -m 700 /etc/unnatify && sudo install -m 400 -o root -g root crm-backup.agekey /etc/unnatify/backup.agekey`, then delete the copied file.
2. Recreate `deploy/vps/.env.backup` from the password manager (mode 0600, root). It holds the backup user's key.
3. Download the set with the AWS CLI. The `backup` service needs the image, so do this before step 4 only if you have the CLI; otherwise do step 4 first and use `backup-s3.ts get-set` as in BACKUP_AND_RESTORE §4:

   ```bash
   cd /opt/unnatify-crm && umask 077
   W=deploy/vps/backups/restore && sudo mkdir -p "$W"
   sudo aws s3 cp --recursive s3://unnatify-crm-backups-<account-id>/daily/<stamp>/ "$W/" --region ap-south-1
   # as root: the folder is open to root only
   sudo bash -c 'set -eu; cd "$1"; sha256sum *.age; cat manifest.json' _ "$W"   # each sha256 must equal the manifest's
   sudo bash -c 'set -eu; umask 077; cd "$1"; for f in *.age; do age -d -i /etc/unnatify/backup.agekey -o "${f%.age}" "$f"; done; ls' _ "$W"
   ```

4. Restore `.env` from the backup, then add back the removed keys **from the offline copy**:

   ```bash
   sudo install -m 600 -o root -g root "$W/env" deploy/vps/.env
   sudoedit deploy/vps/.env
   ```

   - Replace each `# <KEY>=<removed: restore from the offline copy>` line (the names are in `manifest.json` `envRemovedKeys`) with `KEY=<value from the password manager>`. Always `FILE_DOWNLOAD_SIGNING_SECRET`, and `MARKETPLACE_SECRET_ENCRYPTION_KEY` unless G5 step 4 is done (then it lives only in the keyring, step 6 below, and must not be added back); also `JWT_SECRET` or `ML_SERVICE_SECRET` if listed (they shared the master key's value).
   - **Never generate a new master key here:** stored integration secrets would become unreadable.
   - If the server's IP or domains changed, update `APP_DOMAIN`, `API_DOMAIN`, `UNNATIVIDYA_DOMAIN` now.
   - `.env` also names the Communications files (`CRM_COMM_SIGNING_KEYS_HOST_FILE` and eight `COMM_*_HOST_FILE` lines). Keep those lines; step 7 makes the files. **Until they exist, no `docker compose create` or `up` of web works.**
5. Restore `.env.db-admin` from the password manager, if B2-5 is live.
6. **Restore the keyring from its offline copy, before web is started** (the restored `.env` has `CRM_SECRET_KEYRING_HOST_FILE`: G5 is live since 15 Dec 2026). Follow [SECRET_KEYS.md](SECRET_KEYS.md) §2 "Restoring the keyring onto a server": folder `/opt/unnatify-secrets/crm` root 0700, file owner uid 1001, mode 0400, then `sudo deploy/vps/scripts/keyring-add-key.sh --status` must show the key ids recorded in the entry. If `.env` has `CRM_AWS_APP_FILES_HOST_FILE`, recreate `aws_app_files` the same way (SECRET_KEYS.md §5.1; a new IAM key is fine). A configured file that is missing stops web and worker from starting. Never take the keyring from a backup set: it is never in one.
7. **Make the Communications files that need no database.** They are in no backup, and new ones are as good as the old. Nothing is shown on screen; run `clear` after each block that asks for a value.

   1. The folder, the queue's Redis password, and one new signing key written to both places (the sender's file belongs to uid 10010, the CRM's copy to uid 1001; the text is the same):

      ```bash
      sudo install -d -m 700 -o root -g root /opt/unnatify-secrets /opt/unnatify-secrets/comm
      sudo bash -c 'set -eu; umask 077; d=/opt/unnatify-secrets/comm; p=$(openssl rand -hex 32); printf "%s\n" "$p" > "$d/redis_password.new"; printf "redis://:%s@comm-redis:6379/0\n" "$p" > "$d/redis_url.new"; unset p; chown root:root "$d/redis_password.new"; chown 10010:root "$d/redis_url.new"; chmod 400 "$d/redis_password.new" "$d/redis_url.new"; mv "$d/redis_password.new" "$d/redis_password"; mv "$d/redis_url.new" "$d/redis_url"'
      sudo bash -c 'set -eu; umask 077; a=/opt/unnatify-secrets/comm/signing_keys; b=/opt/unnatify-secrets/crm/comm_signing_keys; s=$(openssl rand -hex 48); printf "{\"current\":{\"id\":\"k1\",\"secret\":\"%s\"}}\n" "$s" > "$a.new"; cp "$a.new" "$b.new"; unset s; chown 10010:root "$a.new"; chown 1001:root "$b.new"; chmod 400 "$a.new" "$b.new"; mv "$a.new" "$a"; mv "$b.new" "$b"'
      ```

   2. The four AWS keys. In IAM create a new access key for each user in the table (the old ones went with the server: set them to Inactive now, and delete them in §10). Then run this once per row, with the file and profile of that row:

      | IAM user (names: [OPERATIONS.md](../ops/OPERATIONS.md) §4) | `F` | `P` |
      |---|---|---|
      | the one ending in `comm-send` | `aws_ses_sender` | `comm-send` |
      | `comm-events` | `aws_sqs_events` | `comm-events` |
      | `comm-provision` | `aws_ses_provisioner` | `comm-provision` |
      | `comm-send-tenant` | `aws_ses_sender_tenant` | `comm-send-tenant` |

      ```bash
      F=aws_ses_sender P=comm-send     # change both for the next key
      sudo F="$F" P="$P" bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/$F; read -rsp "$P key id: " K; echo; read -rsp "$P key: " S; echo; printf "[%s]\naws_access_key_id = %s\naws_secret_access_key = %s\n" "$P" "$K" "$S" > "$f.new"; unset K S; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"; date -u +%Y-%m-%d > "$f.created"'
      clear
      ```

   3. Put `deploy/vps/.env.communications` back from its offline copy (mode 0600, root). No copy: start from `deploy/vps/communications.env.example` and fill in the production values listed in [OPERATIONS.md](../ops/OPERATIONS.md) §5. **Set `COMM_SERVICE_ENABLED=false` in it for now**: the service then starts but sends nothing (§8).
   4. `database_url` comes in §5 step 6, because its password is set in the database first. Make an empty place for it, so Docker can mount it: `sudo install -m 400 -o 10010 -g root /dev/null /opt/unnatify-secrets/comm/database_url`.
   5. Check that the file names match the `COMM_*_HOST_FILE` lines in `.env`, and the owners: `sudo sh -c "stat -c '%a %u:%g %n' /opt/unnatify-secrets/comm/* /opt/unnatify-secrets/crm/comm_signing_keys"`. Expect `400 10010:0`, except `redis_password` (`400 0:0`), `crm/comm_signing_keys` (`400 1001:0`) and the `.created` dates.

## 4. Images

The CRM image is built on the server from the commit named by the backup manifest's `CRM_VERSION` (it is not published to GHCR):

```bash
git checkout <commit from CRM_VERSION, without the sha- prefix>
sudo CRM_VERSION=<CRM_VERSION> $DC build web
sudo $DC build unnatividya-web
sudo $DC pull postgres redis caddy
```

Set `CRM_VERSION=<CRM_VERSION>` in `deploy/vps/.env` (or keep it on every compose command) so web and worker use that image. Updated 22 Dec 2026: the earlier GHCR pull steps no longer apply (owner builds images on the VPS).

**Voice-bot and ml-service are still built on the server** (publishing images: release L of the audit). Build ml-service (`sudo $DC build ml-service`). Leave the voice bot stopped: it is off at launch.

## 5. Database

1. Start PostgreSQL and Redis, nothing else: `sudo $DC up -d postgres redis`, then wait until both are healthy (`sudo $DC ps postgres redis`). Redis has to run before §7: `deploy.sh` starts only web and worker, and goes back when the health check finds no Redis.
2. Roles. The container already created `POSTGRES_USER`, so expect one harmless "role already exists" error for it; the `ALTER ROLE` lines still restore its settings and password hash:

   ```bash
   sudo $DC exec -T postgres psql -U "$(grep '^POSTGRES_USER=' deploy/vps/.env | cut -d= -f2-)" -d postgres -f /backups/restore/globals.sql
   ```

3. Databases, with their recorded owners and grants. The container auto-created an empty `POSTGRES_DB`, so drop that first (it's new and empty):

   ```bash
   U="$(grep '^POSTGRES_USER=' deploy/vps/.env | cut -d= -f2-)"
   sudo $DC exec -T postgres dropdb -U "$U" crm
   sudo $DC exec -T postgres pg_restore -U "$U" --create --exit-on-error -d postgres /backups/restore/crm.dump
   # the website database, if the set has it:
   sudo $DC exec -T postgres pg_restore -U "$U" --create --exit-on-error -d postgres /backups/restore/unnatividya.dump
   ```

4. Check: `sudo $DC exec -T postgres psql -U "$U" -d crm -Atc "select id from \"SchemaMigration\" where status = 'APPLIED' and id ~ '^[0-9]' order by id desc limit 1"` must print the manifest's `latestMigration`.
5. **Only if the restricted-login release (B2-6) is live** (`POSTGRES_USER=crm_admin` in `.env`, and `.env.db-admin` restored in §3):
   1. The postgres image gave `crm_admin` the `POSTGRES_PASSWORD` value when it initialised the volume, and `globals.sql` doesn't clear it. `crm_admin` must have **no** password (it is used only through the trusted socket inside the container; a password would make it a superuser login reachable over the Docker network). Remove it:

      ```bash
      sudo $DC exec -T postgres psql -X -U crm_admin -d postgres -c 'alter role crm_admin password null'
      ```

   2. Prove a network login as `crm_admin` is refused, from the web container with the env's own `POSTGRES_PASSWORD`. It must print `refused: ...`:

      ```bash
      sudo $DC run --rm --no-deps web node -e "const {Client}=require('pg');new Client({host:'postgres',user:'crm_admin',password:process.env.POSTGRES_PASSWORD||'x',database:'postgres'}).connect().then(()=>{console.log('ACCEPTED: run step 1 again');process.exit(1)},e=>{console.log('refused:',e.message);process.exit(0)})"
      ```

   3. Re-apply the role hardening. `globals.sql` and the dumps bring back the roles, owners and the `crm` database's own grants, but a new cluster's `postgres` and `template1` databases have PUBLIC CONNECT again. Nothing else connects yet, so:

      ```bash
      sudo deploy/vps/scripts/harden-db-roles.sh     # the last line must say HARDENED
      ```

6. **The Communications service's database login.** The restored role has its old password, which is in no copy, so set a new one (long and random, into the password manager) at psql's hidden prompt, and write the same one into the service's file:

   ```bash
   sudo deploy/vps/scripts/comm-service-role.sh                                     # must end with READY
   sudo deploy/vps/scripts/comm-service-role.sh --enable-login --connection-limit 5 # asks for the new password twice
   sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/database_url; read -rsp "comm_service password: " PW; echo; printf "postgresql://comm_service:%s@postgres:5432/crm\n" "$PW" > "$f.new"; unset PW; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
   clear
   ```

   Use letters and digits only in this password: other characters would have to be written differently inside the address.

## 6. Files (local mode)

Create the containers (this also creates the `app-storage` volume) without starting them, then unpack:

```bash
sudo $DC create web worker ml-service
VOL=$(sudo docker volume ls -q --filter label=com.docker.compose.volume=app-storage)
sudo docker run --rm -v "$VOL":/data -v "$PWD/$W":/in:ro alpine:3.20.3 sh -c 'cd /data && tar -xzf /in/files.tar.gz'
```

This also restores the ml-service scoring models. If the set has `files-in-s3.txt` instead, files are in the app bucket: nothing to do.

## 7. Start the app

```bash
sudo LOCAL_IMAGE=1 SKIP_MIGRATE=1 deploy/vps/scripts/deploy.sh <crmVersion from the manifest>
sudo $DC up -d ml-service unnatividya-web caddy
```

`LOCAL_IMAGE=1` is needed every time: images exist only on the server that built them, and without it `deploy.sh` tries to download one and stops.

`deploy.sh` starts web and worker and waits for `/api/health`. Caddy waits for web and the website to be healthy. With G5 live, run `sudo deploy/vps/scripts/keyring-verify.sh` first: it must show the keyring (uid 1001, mode 400) and `"s3":"ok"` in S3 mode. A wrong keyring makes web refuse to start (startup canary), which is the signal to recheck §3 step 6.

## 8. Start the email service

Password resets, invitations, two-step notices and all client email go through these containers.

1. Build and start them. `COMM_SERVICE_ENABLED` is still `false`, so nothing is sent yet:

   ```bash
   sudo deploy/vps/scripts/deploy-communications.sh <COMM_VERSION from .env> --build --with-provisioner
   ```

   It builds from the checkout, starts `comm-redis`, and prints each readiness check. `deploy/vps/.env` holds `COMM_VERSION`; if its commit differs from the CRM's, check that commit out for this build and go back afterwards.
2. **Look before you switch sending on.** The database is from the last backup, up to 24 hours old. Messages that were waiting then may have been sent after it was taken, and would go out a second time. Open Platform admin › Communications › Email health and look at the number and age of waiting messages. If a campaign is among them, stop it first (Communications › Controls). The CRM's own worker has the same effect for SMS and WhatsApp messages that were waiting.
3. Set `COMM_SERVICE_ENABLED=true` in `deploy/vps/.env.communications`, then start the three containers again with it (not with `deploy-communications.sh`: without `--build` that tries to download an image that exists only here):

   ```bash
   sudo $DC --profile comm up -d --no-deps --force-recreate --wait communications-sender communications-events communications-provisioner
   ```
4. From the laptop, with the production AWS profile: `bash deploy/aws/p1/verify-event-pipeline.sh` (read-only) must end with `event pipeline verified`.

## 8a. DNS

Point the app, API and website domains to the new IP. Caddy issues certificates by itself once DNS resolves. **Let's Encrypt rate limits** (5 duplicate certificates per week per domain set): don't repeatedly recreate `caddy-data`. Skip this step in a rehearsal.

## 9. Checks

- `curl -fsS https://<APP_DOMAIN>/api/health`: `database` ok, `redis` ok, `worker` reporting.
- Sign in as a platform admin and as a workspace user.
- Open or download an uploaded file (an invoice or an application document).
- Open an integration settings page and confirm stored secrets show as set, not empty. This proves the master key from the offline copy is right.
- Platform › Failed jobs: worker queues report within a few minutes.
- The website loads, and its admin sign-in works.
- **Email:** "Forgot password?" on the sign-in page sends you a link that opens. Platform admin › Communications › Email health is green. Send yourself one test message from a workspace that uses its own domain.
- `sudo docker ps --format '{{.Names}} {{.Status}}'`: postgres, redis, web, worker, caddy, the website, the three communications containers and `comm-redis` are up, and healthy where a health check exists.

## 10. Re-enable the jobs, clean up

1. Install `/etc/cron.d/unnatify-crm` and `/etc/logrotate.d/unnatify-crm` (BACKUP_AND_RESTORE §2).
2. Run `sudo deploy/vps/scripts/backup-offsite.sh` once by hand, and confirm exit 0 and the heartbeat.
   Then install the 5-minute host check: `.env.ops`, its cron line and log rotation ([MONITORING.md](MONITORING.md) §2). Without it nobody is told when the new server has a problem.
3. **Wipe the decrypted copies:** `sudo rm -rf /opt/unnatify-crm/deploy/vps/backups/restore`.
4. Delete the old server's AWS keys in IAM (the four of §3 step 7, and the app-files and backup keys if you issued new ones).
5. If the old server may be compromised: follow [SECRET_KEYS.md](SECRET_KEYS.md) §7 (all AWS keys, the master key, shared secrets and passwords in `.env`, the `age` key). Treat tenant provider credentials as exposed if the database may have been copied (G5).
6. Put copies of what is new into the password manager: `.env`, `.env.communications`, the `comm_service` password.
7. Record the start and end times, the set prefix and any runbook fixes in the ledger.
