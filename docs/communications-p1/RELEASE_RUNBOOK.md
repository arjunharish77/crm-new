# Communications P1: dark-deploy release runbook

**Written 13 December 2026. Nothing in this runbook has been run.** It is the procedure for the P1 production release, from preconditions through the dark deploy, the readiness and AWS checks, the simulator and staff tests, and the staff canary. Every step is an owner or operator action. **Engineering runs no AWS, VPS or database command.** It reviews the outputs you paste and records them in [LEDGER.md](LEDGER.md).

**Authority:** [P1_PLAN.md](P1_PLAN.md) (including its amendment block), [LEDGER.md](LEDGER.md) (the 2026-12-13 entries and owner decisions win where documents differ), [p1-5-aws-runbook.md](p1-5-aws-runbook.md) (AWS baseline, rotation in Step 8), the WP reports in [reports/](reports/), [RESTRICTED_LOGIN_RELEASE.md](../runbooks/RESTRICTED_LOGIN_RELEASE.md), [SECRET_KEYS.md](../runbooks/SECRET_KEYS.md) and [BACKUP_AND_RESTORE.md](../runbooks/BACKUP_AND_RESTORE.md). This runbook supersedes the release sequence in P1_PLAN §7 and p1-5 Step 7 where they differ.

**What this release does not include:** the cutover of everyone to SES and the SMTP removal (p1-4 P1-4.9 steps 4–6, each needing its own owner approval), and anything tenant-scoped (P2).

**Blocked phases:** Phases H, I and J depend on tooling that does not exist yet. See [Gaps found](#gaps-found) G-1 to G-3. Phases A–G and K can run without them. **Update 2026-12-15:** that tooling now exists locally: G-1 (simulator acceptance script), G-2 (P1-4.7 console) and G-3 (SES intent path without SMTP settings) are **closed locally** (implemented and locally tested; see the gap-status table). It is not committed or deployed, so Phases H–J still wait for the combined-release commit and deploy, Phase H's preconditions and, for Phase J, the written canary approval.

---

## Fixed facts (do not change them; never recreate these resources)

| Item | Value |
|---|---|
| AWS account / region / CLI profile | **433464105528**, **ap-south-1**, profile **`unnatify-production`** only. **Never the `default` profile** (it is a different account). |
| SES tenant | `unnatify-platform` (5 associations: 3 configuration sets, 2 identities) |
| Configuration sets | `unnatify-prod-platform-auth`, `unnatify-prod-platform-system`, `unnatify-prod-platform-test`; event destination `crm-email-events` on each; no open/click tracking |
| SNS topic | `unnatify-ses-events` (`arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events`) |
| SQS | main queue `unnatify-ses-events-queue`; processing DLQ `unnatify-ses-events-dlq`; SNS-failure DLQ `unnatify-prod-ses-sns-dlq` |
| IAM users | `unnatify-prod-comm-send` (SES send + `GetAccount`), `unnatify-prod-comm-events` (SQS on the main queue only). Keys created 2026-12-13, **rotation due 13 March 2027** |
| From addresses | `Unnatify <no-reply@auth.unnatify.com>` (auth), `Unnatify <notifications@notify.unnatify.com>` (system) |
| Reply-To | `support@unnatify.com` (owner decision I4). **The mailbox must exist and be monitored before any email carries it.** |
| Auth reserve | **3 recipients/s and 5,000 recipients per rolling 24 h** at the current quota (14/s, 50,000/24 h). Computed from `GetAccount` with the default settings and recomputed when the quota changes |
| Latency targets, quota behaviours, auth priority hold | Accepted as proposed (owner, 2026-12-13). They are the defaults, so leave the `COMM_TARGET_*`, `COMM_QUOTA_*`, `COMM_AUTH_*` lines commented out |
| Migrations | **0171, 0172, 0173, 0175, 0176, 0177** (from `ls migrations` on 13 Dec 2026; there is no 0174). Applied by the `migrate` compose service, which `deploy.sh` runs |
| DB role | `comm_service`, created by `deploy/vps/scripts/comm-service-role.sh` as `crm_admin`, never by a migration |
| Containers (Compose profile `comm`) | `communications-sender` (SES key only), `communications-events` (SQS key only), `comm-redis`. **`communications-provisioner` is P2 and stays off** (it isn't in `deploy/vps/docker-compose.yml`; never add or start it) |
| Secret files | `/opt/unnatify-secrets/comm/` (folder `root:root 0700`). Files owned by uid **10010**, mode **0400**: `aws_ses_sender`, `aws_sqs_events`, `database_url`, `redis_url`, `signing_keys`. The exception is `redis_password`, which is `root:root 0400` (comm-redis reads it as root). The CRM's copy of the signing key is `/opt/unnatify-secrets/crm/comm_signing_keys`, uid **1001**, mode **0400**, mounted into web only |

**Flags stay dark by default** and change only in the step that says so:

| Flag | File | Dark value | Order |
|---|---|---|---|
| `COMM_INTERNAL_API_ENABLED` | `deploy/vps/.env` | unset / `false` | `true` in E1 |
| `COMM_SERVICE_ENABLED`, `COMM_EVENTS_ENABLED` | `deploy/vps/.env.communications` | `false` | `true` in E3 |
| `COMM_SES_SEND_MODE` | `.env.communications` | **`off`** | `off` → `simulator` (E4) → `allowlist` (I) → `live` (J) |
| `COMM_SES_LIVE_CONFIRM` | `.env.communications` | empty | `yes-send-to-real-recipients` only together with `live` (J) |
| `COMM_DISPATCH_WORKLOADS` | `.env.communications` | empty | `auth,transactional` in E4 |
| `PLATFORM_INVITATION_EMAIL` | `deploy/vps/.env` | `off` | stays `off` in this release |
| `PLATFORM_AUTH_EMAIL_ROUTE` | `deploy/vps/.env` | `smtp` | `intent` only in I and J |
| `COMM_TENANT_DISPATCH_ENABLED` | `deploy/vps/.env` | unset / `false` | **stays off** (P2) |
| `COMM_TENANT_PROVISIONING_ENABLED` | `.env.communications` | `false` | **stays off** (P2) |
| `PlatformCommunicationSettings.systemEmailRoute` | database | `SMTP` | `SES_CANARY` only in H, I and J, through an audited control (G-2) |

## Who does what

| Role | Who | Does |
|---|---|---|
| **Owner** | You | AWS commands from the laptop (profile `unnatify-production`), approvals, the Reply-To mailbox, password-manager entries, the staff tests |
| **Operator** | You, or a delegate you name | VPS commands, in tmux, as a sudo user |
| **Engineering** | The coordinating agent | Reviews pasted outputs, records evidence in LEDGER/HANDOFF, never holds a secret or runs a command |

## Rules for every step

- **Secrets never go into chat, Git, logs, tickets, the ledger, a screenshot, a command line or an env file.** AWS access keys and the `comm_service` password are typed or pasted only at a **hidden prompt** (`read -rs`, `\password`). Generated secrets go straight from `openssl` into a file with `umask 077`.
- **Paste back only what each step says.** Outputs here contain names, ids, modes and codes, never values. Never paste `docker compose config` output (it prints the env values).
- **One step at a time.** If a step's output doesn't match "Expect", stop, run its rollback if one is given, and paste the output for review.
- **Laptop blocks (zsh):** no `#` comments (zsh treats them as text and an apostrophe opens a quote); `AWS_PAGER=""`, `--no-cli-pager`, and `--profile unnatify-production --region ap-south-1` on every AWS command.
- **VPS blocks (bash):** run inside tmux, from `/opt/unnatify-crm`. The blocks rely on bash word splitting of `$DC`. If your login shell is zsh, type `bash` first (zsh doesn't split it; that caused the P0-31 incident).
- Not between **02:30 and 04:00 IST** (the nightly backup runs at 03:00 IST).

### Session setup

**VPS (operator, bash):** set `V` to the release version: the CRM image tag CI published for the release commit, for example `sha-1a2b3c4`. Rerun the lines after `tmux new` whenever you reattach in a new window.

```bash
tmux new -s p1-dark
cd /opt/unnatify-crm
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
DCC="$DC --profile comm"
V=sha-0000000
readyz() { sudo $DCC exec -T "$1" node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"; }
echo "$SHELL $V"; git -C /opt/unnatify-crm log -1 --format=%h
```

Expect your shell to be bash, `V` to be set, and the commit to match `V`. The checkout must be at the release commit, because `deploy-communications.sh --build` builds from it.

**Read-only SQL on the VPS:** every query below uses this shape. It runs as `crm_admin` over the container socket, in a read-only transaction:

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select current_user, current_database();
SQL
```

**Laptop (owner, zsh):**

```zsh
cd /Users/arjunh/Documents/crm/crm
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=unnatify-production AWS_REGION=ap-south-1 AWS_PAGER=""
aws sts get-caller-identity --profile unnatify-production --region ap-south-1 --no-cli-pager --query Account --output text
```

**Expect:** `433464105528`. **Stop if** anything else prints. Refresh the profile's temporary credentials the way you normally do and rerun.

---

## Phase A: preconditions (checklist; all must be ticked before Phase B)

| # | Who | Check | How / read-back | Stop if |
|---|---|---|---|---|
| A1 | Owner + Engineering | **P0 exit is recorded** in [P0 PROGRESS](../communications-phase-0/PROGRESS.md). After the 13 Dec decisions, the remaining items are: (1) owner commit and green CI; (2) deploy plus G5 release steps 1–5; (3) busy-hours capacity snapshot; (4) restricted-login release B2-6; (5) B07 notification window; (6) the coordinator's final evidence review. Waived or accepted: the 7 backup nights, the rebuild rehearsal, and file scanning (**open risk: raise it again at this release review**) | A dated PROGRESS entry saying "P0 exit recorded". On the VPS: `sudo deploy/vps/scripts/harden-db-roles.sh --check; echo "exit $?"` | No P0-exit entry. `--check` not ending in `HARDENED` with exit 0. **No P1 production migration may run before P0 exit** |
| A2 | Owner | **Green CI on the release commit**, including `typecheck:comm`, the P0 isolation check and the communications image build; the CRM image `V` is published | Laptop: `cd /Users/arjunh/Documents/crm && gh run list --workflow ci.yml --limit 5` | The run for the release commit isn't `completed success` |
| A3 | Owner | **Owner approval for this release**, naming the commit/`V` and Phases A–G and K (H–J are approved separately when their gaps close) | Engineering records it in LEDGER with the date | No recorded approval |
| A4 | Operator | **Backup taken and restore-tested** for this release | See A4 below | A non-zero exit, `"ok":false`, or a restore test that didn't use this backup's prefix |
| A5 | Owner | **`support@unnatify.com` exists and is monitored.** Send a message to it from an outside account and confirm it arrives. Name who reads it and how often | Laptop: `dig +short MX unnatify.com` shows the mail provider. Record the date of the test message and the monitor's name in LEDGER | No delivery, or nobody named. Then leave `SYSTEM_EMAIL_REPLY_TO`, `COMM_PLATFORM_REPLY_TO` and `COMM_SES_REPLY_TO` empty in D1/D2 (no Reply-To), and record that |
| A6 | Owner | **Password manager ready:** the access key id and secret of `unnatify-prod-comm-send` and of `unnatify-prod-comm-events` (created 2026-12-13); a new entry "CRM DB comm_service" with a fresh 48-hex-character password (`A–Z a–z 0–9` only, URL-safe) | You can open both key entries | A secret wasn't stored when the key was created. Stop: issuing a new key is an AWS change that needs your explicit approval (p1-5 Step 8 rotation steps) |
| A7 | Owner | **The alarm destination is confirmed** (alarms exist; don't recreate them) | See A7 below | Any subscription shows `PendingConfirmation`, or no email subscription exists |
| A8 | Operator | **AWS CLI v2 on the VPS host** (Phase G only) supports SES tenants | See A8 below | Not installed, or the count is `0`. Install or upgrade it before Phase G (see G-13) |
| A9 | Owner | **Group 4 numbers** from the busy-hours snapshot: the `comm_service` connection limit (placeholder 5), container `mem_limit`/`cpus` (placeholders 512m/0.75), comm Redis 128 MB | Recorded in P0 PROGRESS | The snapshot doesn't support the placeholders and nothing replaced them |
| A10 | Owner | **Input I2:** is `SYSTEM_SMTP_HOST` set on the VPS today, and with which provider? (Needed for Phases I and J; see G-3) | VPS: `sudo grep -c '^SYSTEM_SMTP_HOST=.\+' deploy/vps/.env` prints `1` if set (it prints no value) | — (record the answer; it doesn't block A–G) |

**A4. Backup and restore test** (operator, VPS, bash):

```bash
sudo deploy/vps/scripts/backup-offsite.sh --label predeploy --tag "p1-dark-$V"
```

**Expect:** a last line `{"ok":true,"prefix":"predeploy/…",…}`. Note the prefix, then restore-test exactly that set:

```bash
sudo deploy/vps/scripts/backup-restore-test.sh --prefix predeploy/REPLACE-WITH-THE-PREFIX-STAMP
```

**Expect:** exit 0 and `{"ok":true,…,"latestMigration":"0170…",…}`. The latest migration is the current production one, before P1. **Stop if:** any non-zero exit (codes in BACKUP_AND_RESTORE §2/§3). **Rollback:** none (read-only for production).

**A7. Alarm destination** (owner, laptop, zsh). Read the alarm actions, then list the subscriptions of each SNS topic that prints:

```zsh
aws cloudwatch describe-alarms --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'MetricAlarms[].AlarmActions[]' --output text | tr '\t' '\n' | sort -u
aws sns list-subscriptions-by-topic --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-prod-alerts --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'Subscriptions[].[Protocol,SubscriptionArn]' --output text
```

**Expect:** the first command prints the `unnatify-prod-alerts` topic ARN (use whatever ARN it prints in the second command). The second prints `email` and a full subscription ARN, not `PendingConfirmation`.

**A8. AWS CLI on the VPS** (operator, VPS, bash):

```bash
aws --version
aws sesv2 send-email help | grep -c tenant-name
```

**Expect:** `aws-cli/2.…` and a count of at least `1`.

---

> **Amendment 2026-12-14 (coordinator): one combined release.** The owner will commit P0–P3 and the tenant-branding slice together, so the first deploy applies **every** pending migration, not only 0171–0177. Read Phase B with these changes:
> - **B1/B2 expect** pending migrations **0171–0205** (0174 and 0192 are unused), including **0198 `tenant_branding_domains`** (tenant logo/name and one custom subdomain per tenant; see [docs/TENANT_BRANDING_AND_CUSTOM_DOMAINS.md](../TENANT_BRANDING_AND_CUSTOM_DOMAINS.md)). Stop if any other pending file appears.
> - **Roll forward only.** After 0186 the previous CRM image can no longer launch legacy campaigns (its `ON CONFLICT` doesn't name the new partial index), and 0195/0197 are read on every email enqueue. `rollback.sh` to the previous image is **not** a safe fallback once these apply; fix forward, using the feature flags and the communications emergency stop as kill switches.
> - **Before B2:** confirm `TENANT_CUSTOM_DOMAINS_ENABLED` is absent or `false` in `deploy/vps/.env` (add it to the B2 grep). Logo upload and branded platform sign-in links work with it off.
> - **Caddyfile changed** (shared CRM policy snippet, private `/api/internal/tenant-domains/allow` ask endpoint, on-demand TLS catch-all; Unnati Vidya site blocks unchanged). After the new image is deployed, validate and reload Caddy **once**, separately, and confirm the canonical CRM and the independent website still answer:
>   ```bash
>   sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
>   ```
>   ```bash
>   sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
>   ```
>   Expect `Valid configuration`, then no error. Stop if validation fails (keep the running Caddy config). Public `https://<APP_DOMAIN>/api/internal/tenant-domains/allow?domain=x` must return 404.
> - **Restricted-login release (B2-6)** must also refresh tenant-role grants for `TenantBranding` (CRM tenant runtime only; never the communications service) plus the consolidated P2/P3 grant list in `docs/communications-p2/RELEASE_RUNBOOK_P2_P3.md`.
> - **Custom-domain activation** (`TENANT_CUSTOM_DOMAINS_ENABLED=true`) is a **separate, later** operator step with its own live acceptance, following [TENANT_BRANDING_AND_CUSTOM_DOMAINS.md](../TENANT_BRANDING_AND_CUSTOM_DOMAINS.md) "Controlled activation commands"; it is not part of this dark deploy.
> - P2/P3 activation (tenant sending, campaigns) follows `docs/communications-p2/RELEASE_RUNBOOK_P2_P3.md`, after this runbook's phases A–J.

## Phase B: database migrations and the `comm_service` role

**B1. Read the migration state before** (operator, VPS, read-only SQL):

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select id, status from "SchemaMigration" where id ~ '^01(6[5-9]|7[0-9])' order by id;
select to_regnamespace('comm') is not null as comm_exists;
SQL
```

- **Expect:** 0165–0170 `APPLIED`, no `017[1-7]` rows, and `comm_exists = f`.
- **Stop if:** 0170 is missing (the G5 release isn't done, so P0 exit isn't met), or any `017x` row already exists. Investigate before deploying.
- **Rollback:** none (read-only).

**B2. Deploy the CRM image with the migrations, all flags dark** (operator, VPS). First confirm the dark CRM flags, then deploy:

```bash
sudo grep -E '^(COMM_INTERNAL_API_ENABLED|COMM_TENANT_DISPATCH_ENABLED|PLATFORM_INVITATION_EMAIL|PLATFORM_AUTH_EMAIL_ROUTE)=' deploy/vps/.env
sudo deploy/vps/scripts/deploy.sh "$V"
```

- **Expect from the grep:** nothing, or only `false`/`off`/`smtp` values.
- **Expect from `deploy.sh`:**
  - `==> Pending migrations:` lists exactly the 0171, 0172, 0173, 0175, 0176 and 0177 files;
  - the pre-deploy backup prints `{"ok":true,…}`;
  - the migrations run through the `migrate` service;
  - the last line is `==> Deployed <V> (migrated)`.
- **Stop if:**
  - the grep shows a flag on;
  - any `DRIFT:` line (the script aborts before changing anything);
  - a pending migration outside that list;
  - the backup fails;
  - any revert message.
- **Rollback:** `deploy.sh` restarts the previous version by itself on failure or interrupt. The migrations are additive and stay; never down-migrate. For a manual return to the previous CRM image later: `sudo deploy/vps/scripts/rollback.sh` (the previous image ignores the new tables).
- **Release note:** this image also activates WP-10's forced password change. Users created by an admin from now on must change their password at first sign-in, existing users are unaffected, and a duplicate email on `POST /api/users` now answers 409.

**B3. Read back the migrations** (operator, VPS, read-only SQL):

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select id, status from "SchemaMigration" where id ~ '^017[1-7]' order by id;
select nspname, pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'comm';
select "systemEmailRoute", cardinality("canaryUserIds") as canary from "PlatformCommunicationSettings";
SQL
sudo deploy/vps/scripts/harden-db-roles.sh --check | tail -1
```

- **Expect:**
  - six rows `APPLIED`;
  - `comm | crm_owner`;
  - `SMTP | 0`;
  - `HARDENED`.
- **Stop if:** any row is `FAILED` or missing, `comm` belongs to another role, or the check isn't `HARDENED`.
- **Rollback:** as B2.

**B4. Create the `comm_service` role and its grants** (operator, VPS). It runs as `crm_admin` (`POSTGRES_ADMIN_USER` from `.env.db-admin`), and no secret is involved:

```bash
sudo deploy/vps/scripts/comm-service-role.sh
sudo deploy/vps/scripts/comm-service-role.sh --check; echo "exit $?"
```

- **Expect:** the first command prints `==> Creating or repairing comm_service … (as crm_admin, …)` and `==> READY. The login stays as it was …`. The check lists `ok` lines and `info  login: not enabled (NOLOGIN)`, ends with `READY`, and exits 0.
- **Stop if:** the admin isn't `crm_admin`, the result is `NOT READY`, or exit 3.
- **Rollback:** none needed: a NOLOGIN role with grants on `comm` only is inert. Engineering has no documented drop procedure (G-16).

**B5. Rerun rule (whenever it applies, now or later).** Run `sudo deploy/vps/scripts/comm-service-role.sh`, then `--check` (it must say `READY`), right after any of these:

- `harden-db-roles.sh` runs (the restricted-login release, a re-harden, or the repair after a restore);
- a restore of the `crm` database or of `globals.sql`.

The hardening leaves `comm` with `crm_bootstrap` and recreates `crm_app`. The rerun moves `comm` to `crm_owner` and re-grants `comm_service` and `crm_app`. This is the conditional step in RESTRICTED_LOGIN_RELEASE.md §5. With P0 exit before this release, B2-6 has already happened, so the rerun is normally not needed now.

**Evidence for Phase B:** the `deploy.sh` pending list and last line, the B3 output, the B4 `--check` output, and `V`.

---

## Phase C: secret files

All commands are run by the operator on the VPS, in bash. Each file is written as `<name>.new` with `umask 077`, given its owner and mode, then moved over the final path (atomic, new inode). **Nothing is echoed.** After each block that reads a secret, run `clear`.

**C1. Folder:**

```bash
sudo install -d -m 700 -o root -g root /opt/unnatify-secrets /opt/unnatify-secrets/comm
sudo stat -c '%a %U:%G %n' /opt/unnatify-secrets/comm /opt/unnatify-secrets/crm
```

- **Expect:** `700 root:root` for both folders (`crm` exists from G5).
- **Stop if:** `crm` is missing (G5 isn't released) or either mode isn't 700.
- **Rollback:** `sudo rmdir /opt/unnatify-secrets/comm` (only while it is empty).

**C2. Enable the `comm_service` login.** You paste the new password from the A6 entry at psql's hidden `\password` prompt, twice. Use the group 4 connection limit (placeholder 5):

```bash
sudo deploy/vps/scripts/comm-service-role.sh --enable-login --connection-limit 5
```

- **Expect:** `Login enabled with connection limit 5`, the check, then `READY. Write the database URL secret file …`.
- **Stop if:** `NOT READY`.
- **Rollback:** `sudo deploy/vps/scripts/comm-service-role.sh --disable-login`.

**C3. Database URL file.** Paste the same password at the hidden prompt. The database name is the `POSTGRES_DB` value in `.env` (`crm`):

```bash
sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/database_url; read -rsp "comm_service password: " PW; echo; printf "postgresql://comm_service:%s@postgres:5432/crm\n" "$PW" > "$f.new"; unset PW; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
clear
```

**C4. Comm Redis password and URL**, generated and never shown:

```bash
sudo bash -c 'set -eu; umask 077; d=/opt/unnatify-secrets/comm; p=$(openssl rand -hex 32); printf "%s\n" "$p" > "$d/redis_password.new"; printf "redis://:%s@comm-redis:6379/0\n" "$p" > "$d/redis_url.new"; unset p; chown root:root "$d/redis_password.new"; chown 10010:root "$d/redis_url.new"; chmod 400 "$d/redis_password.new" "$d/redis_url.new"; mv "$d/redis_password.new" "$d/redis_password"; mv "$d/redis_url.new" "$d/redis_url"'
```

**C5. Signing key: one random key written to both files** (service `signing_keys`, uid 10010; CRM `comm_signing_keys`, uid 1001). The JSON is `{"current":{"id":"k1","secret":"<96 hex>"}}`:

```bash
sudo bash -c 'set -eu; umask 077; a=/opt/unnatify-secrets/comm/signing_keys; b=/opt/unnatify-secrets/crm/comm_signing_keys; s=$(openssl rand -hex 48); printf "{\"current\":{\"id\":\"k1\",\"secret\":\"%s\"}}\n" "$s" > "$a.new"; cp "$a.new" "$b.new"; unset s; chown 10010:root "$a.new"; chown 1001:root "$b.new"; chmod 400 "$a.new" "$b.new"; mv "$a.new" "$a"; mv "$b.new" "$b"'
```

**C6. AWS key files.** Paste the key id and the secret from the A6 entries at the hidden prompts. One profile per file, holding only the two key lines.

Sender:

```bash
sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/aws_ses_sender; read -rsp "unnatify-prod-comm-send access key id: " K; echo; read -rsp "unnatify-prod-comm-send secret access key: " S; echo; printf "[comm-send]\naws_access_key_id = %s\naws_secret_access_key = %s\n" "$K" "$S" > "$f.new"; unset K S; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
clear
```

Events:

```bash
sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/aws_sqs_events; read -rsp "unnatify-prod-comm-events access key id: " K; echo; read -rsp "unnatify-prod-comm-events secret access key: " S; echo; printf "[comm-events]\naws_access_key_id = %s\naws_secret_access_key = %s\n" "$K" "$S" > "$f.new"; unset K S; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
clear
```

**C7. Read back owners and modes** (names only):

```bash
sudo sh -c "stat -c '%a %u:%g %n' /opt/unnatify-secrets/comm/* /opt/unnatify-secrets/crm/comm_signing_keys"   # the glob must expand as root: the folder is 0700
```

- **Expect:**
  - `400 10010:0` for `aws_ses_sender`, `aws_sqs_events`, `database_url`, `redis_url` and `signing_keys`;
  - `400 0:0` for `redis_password`;
  - `400 1001:0` for `crm/comm_signing_keys`;
  - no `.new` files left.
- **Stop if:** any mode isn't 400, any owner differs, or a `.new` file remains.
- **Rollback for C3–C6:** the files do nothing until D2 switches them on. To undo, `sudo rm` the affected file(s) and rerun the block.

**Rules for these files:** they are never in a backup set (they sit outside `deploy/vps/`). If one is lost, reissue it: AWS keys through p1-5 Step 8 (an AWS change, owner-approved), the signing key by rerunning C5 (then recreate web and the sender), the `comm_service` password through C2/C3, and the Redis password through C4 (then recreate all three comm containers). Rotation is in [SECRET_KEYS.md](../runbooks/SECRET_KEYS.md) and p1-5 Step 8. The AWS keys are due **13 March 2027**. No script warns about this yet (G-8), so set a calendar reminder for 3 March 2027.

**Evidence for Phase C:** the C1 and C7 outputs, and the C2 `READY` line.

---

## Phase D: deploy the containers dark

**D1. Service settings file** (operator, VPS). Create it from the template, then edit **only** the Reply-To line, and only if A5 passed. Every other value stays as the template has it: `COMM_SERVICE_ENABLED=false`, `COMM_EVENTS_ENABLED=false`, `COMM_SES_SEND_MODE=off`, `COMM_SES_LIVE_CONFIRM=` and `COMM_DISPATCH_WORKLOADS=` empty, `COMM_TENANT_PROVISIONING_ENABLED=false`, and the production identity values.

```bash
sudo install -m 600 -o root -g root deploy/vps/communications.env.example deploy/vps/.env.communications
sudoedit deploy/vps/.env.communications
```

Set: `COMM_SES_REPLY_TO=support@unnatify.com`. Then read it back:

```bash
sudo grep -E '^(COMM_SERVICE_ENABLED|COMM_EVENTS_ENABLED|COMM_SES_SEND_MODE|COMM_SES_LIVE_CONFIRM|COMM_DISPATCH_WORKLOADS|COMM_SES_TEST_RECIPIENTS|COMM_SES_REPLY_TO|COMM_SES_TENANT_NAME|COMM_SES_CONFIGURATION_SET_[A-Z]+|COMM_SES_EXPECTED_ACCOUNT_ID|COMM_SES_EVENTS_TOPIC_ARN|COMM_SES_EVENTS_QUEUE_URL|COMM_TENANT_PROVISIONING_ENABLED)=' deploy/vps/.env.communications
```

- **Expect:**
  - `false`/`off`/empty for the switches;
  - `unnatify-platform`;
  - the three `unnatify-prod-platform-*` sets;
  - `433464105528`;
  - the topic ARN and queue URL from the fixed facts;
  - `support@unnatify.com`.
- **Stop if:** anything differs.
- **Rollback:** `sudo rm deploy/vps/.env.communications`.

**D2. Switch the secret files on, and set the CRM Reply-To** (operator, VPS). Keep a root-only copy of `.env` first:

```bash
sudo cp -p deploy/vps/.env deploy/vps/.env.before-p1-dark && sudo chmod 600 deploy/vps/.env.before-p1-dark
sudoedit deploy/vps/.env
```

Add these lines (paths only, no secrets). Leave out the two Reply-To lines if A5 didn't pass:

```
COMM_AWS_SES_SENDER_HOST_FILE=/opt/unnatify-secrets/comm/aws_ses_sender
COMM_AWS_SQS_EVENTS_HOST_FILE=/opt/unnatify-secrets/comm/aws_sqs_events
COMM_DATABASE_URL_HOST_FILE=/opt/unnatify-secrets/comm/database_url
COMM_REDIS_URL_HOST_FILE=/opt/unnatify-secrets/comm/redis_url
COMM_SIGNING_KEYS_HOST_FILE=/opt/unnatify-secrets/comm/signing_keys
COMM_REDIS_PASSWORD_HOST_FILE=/opt/unnatify-secrets/comm/redis_password
CRM_COMM_SIGNING_KEYS_HOST_FILE=/opt/unnatify-secrets/crm/comm_signing_keys
SYSTEM_EMAIL_REPLY_TO=support@unnatify.com
COMM_PLATFORM_REPLY_TO=support@unnatify.com
COMM_INTERNAL_API_ENABLED=false
COMM_TENANT_DISPATCH_ENABLED=false
PLATFORM_INVITATION_EMAIL=off
PLATFORM_AUTH_EMAIL_ROUTE=smtp
```

The three Reply-To settings must hold the same address: `SYSTEM_EMAIL_REPLY_TO` (templates and SMTP), `COMM_PLATFORM_REPLY_TO` (the CRM payload) and `COMM_SES_REPLY_TO` (what the service allows). A mismatch makes the sender refuse with `SES_REPLY_TO_NOT_APPROVED`. Then check the Compose file without printing it:

```bash
sudo $DCC config --quiet && echo config-ok
sudo $DCC config --services | grep -E '^(comm-redis|communications-sender|communications-events|communications-provisioner)$'
```

- **Expect:** `config-ok`, then the service names. **Amended 15 Dec 2026:** since the combined P0–P3 release the compose file also defines `communications-provisioner` in profile `comm` (P2), so it **is** listed here. That is expected: `deploy-communications.sh` never starts it without `--with-provisioner`, its key file falls back to `/dev/null`, and D5 checks that no provisioner container runs. Never run a bare `$DCC up -d` (it would start every `comm` service, the provisioner included); always name the services.
- **Stop if:** the config fails (a host file path is wrong).
- **Rollback:** `sudo cp -p deploy/vps/.env.before-p1-dark deploy/vps/.env`.

**D3. Recreate web and worker** (web joins `comm-net` and gets the CRM key file; both pick up the Reply-To):

```bash
sudo $DC up -d --no-deps --force-recreate --wait web worker
sudo $DC exec -T web node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j)))"
sudo $DC exec -T web sh -c 'test -s "$COMM_SIGNING_KEYS_FILE" && echo web-has-key-file'
sudo $DC exec -T worker sh -c 'test -z "$COMM_SIGNING_KEYS_FILE" && echo worker-has-no-key'
```

- **Expect:**
  - both containers healthy;
  - health shows `"database":"ok"` and `"redis":"ok"`;
  - `web-has-key-file`;
  - `worker-has-no-key`.
- **Stop if:** web or worker is unhealthy, or a message is missing.
- **Rollback:** restore `.env.before-p1-dark` and rerun the `up` line.
- Web restarts for a few seconds; Caddy shows the maintenance page meanwhile.

**D4. Build and start the communications containers dark.** CI builds the image but doesn't publish it, so build it here (G-9):

```bash
sudo deploy/vps/scripts/deploy-communications.sh "$V" --build --allow-unready crm_ping
```

- **Expect:**
  - `==> Building the communications image`, then `==> Making sure comm-redis is up`;
  - a readiness JSON per container: events `"ready":true`; sender all checks true except `crm_ping` (allowed; the internal API is still off);
  - last line `==> Deployed communications <V> (ready-with-allowed)`.
- **Stop if:** exit non-zero or a revert message. On a first deploy the script stops the two containers itself (fail closed).
- **Rollback:** `sudo $DCC stop communications-sender communications-events comm-redis`.

**D5. Read back the dark state:**

```bash
sudo $DCC ps comm-redis communications-sender communications-events
readyz communications-sender
readyz communications-events
sudo $DCC exec -T communications-sender ls /run/secrets
sudo $DCC exec -T communications-events ls /run/secrets
sudo $DCC logs --since 10m communications-sender communications-events | grep -c dark_mode
sudo docker ps --format '{{.Names}}' | grep -c provisioner
```

- **Expect:**
  - all three containers `healthy`;
  - sender `"serviceEnabled":false`, checks `file.comm_aws_ses_sender`, `file.comm_database_url`, `file.comm_redis_url`, `file.comm_signing_keys`, `db`, `redis`, `heartbeat`, `shutdown` and `ses` all true, `crm_ping` false;
  - events: its files, `db`, `redis`, `heartbeat` and `shutdown` true;
  - sender secrets exactly `comm_aws_ses_sender comm_database_url comm_redis_url comm_signing_keys`, plus (amended 15 Dec 2026, combined release) `comm_aws_sender_tenant`: P2's optional tenant-send key, mounted from `/dev/null` (empty) until approval A3 and `COMM_AWS_SENDER_TENANT_HOST_FILE`;
  - events secrets exactly `comm_aws_sqs_events comm_database_url comm_redis_url`;
  - a `dark_mode` count of at least 2;
  - provisioner count `0`.
- **Stop if:** any file check fails (codes such as `SECRET_FILE_PERMISSIONS`, `AWS_PROFILE_MISSING`), `db` says `DB_WRONG_ROLE`, or a container holds the other role's AWS file.
- **Rollback:** as D4.

**Evidence for Phase D:** the D1 read-back (no values beyond those listed), the D2 service list, the D3 health line, the `deploy-communications.sh` last line, the D5 outputs, and the image id from `sudo docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep unnatify-comm`.

---

## Phase E: readiness checks (signed ping, heartbeat, quota, limiter)

**E1. Signed ping: turn on the CRM internal API** (operator, VPS). `sudoedit deploy/vps/.env` and change `COMM_INTERNAL_API_ENABLED=false` to `COMM_INTERNAL_API_ENABLED=true`. Then:

```bash
sudo $DC up -d --no-deps --force-recreate --wait web
readyz communications-sender
```

- **Expect:** sender `"crm_ping":true` and `"ready":true`, with `codes` empty.
- **Stop if:** `crm_ping` stays false. A 404-type code means the flag or key file isn't seen by web; a signature code means the two signing-key files differ (rerun C5, then recreate web and the sender); a clock-skew code means the clocks are more than 60 s apart.
- **Rollback:** set it back to `false` and rerun the `up` line. Every `/api/internal/communications/*` route then answers 404. Caddy keeps `/api/internal/*` closed publicly in either state.
- Note: this also exposes the P2 provisioning routes to the holder of the signing key (G-14). No provisioner exists to call them.

**E2. Credential check inside each container.** It proves each key belongs to the right IAM user, prints the caller ARN only, and prints no key:

```bash
sudo $DCC exec -T communications-sender node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts
sudo $DCC exec -T communications-events node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts
```

- **Expect:**
  - mode `0400` and owner uid matching the process uid;
  - profile `comm-send` or `comm-events`;
  - STS caller `arn:aws:iam::433464105528:user/unnatify-prod-comm-send` for the sender and `…/unnatify-prod-comm-events` for events.
- **Stop if:** the ARN names the wrong user or account, or an error name prints. Recheck C6.
- **Rollback:** none (read-only).

**E3. Turn on event intake** (still nothing sends). First check what is waiting in the main queue (owner, laptop, zsh):

```zsh
aws sqs get-queue-attributes --queue-url https://sqs.ap-south-1.amazonaws.com/433464105528/unnatify-ses-events-queue --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible --profile unnatify-production --region ap-south-1 --no-cli-pager
```

Record the counts. Leftover events from your 13 Dec AWS tests are ingested and end UNMATCHED in quarantine after 24 h. That is expected, and they don't touch suppression. Then, on the VPS, `sudoedit deploy/vps/.env.communications` and set `COMM_SERVICE_ENABLED=true` and `COMM_EVENTS_ENABLED=true`. Leave `COMM_SES_SEND_MODE=off`. Then:

```bash
sudo $DCC up -d --no-deps --force-recreate --wait communications-events communications-sender
sleep 45
readyz communications-events
readyz communications-sender
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select worker, "dbRole", now() - "seenAt" as age, version from comm.service_heartbeat order by worker;
SQL
```

- **Expect:**
  - events `"events_intake":true` and `"ready":true`;
  - sender still ready (it logs `dispatch_not_started` with `SES_SEND_MODE_OFF`);
  - heartbeat row `comm-events | comm_service | <under 1 minute> | contract-…`.
- **Stop if:** `EVENTS_INTAKE_RECEIVE_FAILED` (IAM or queue URL), `EVENTS_INTAKE_STALE`, or no heartbeat row.
- **Rollback:** set `COMM_EVENTS_ENABLED=false` and recreate events. Messages stay in SQS (7 days).

**E4. Quota and limiter: start dispatch in simulator mode, with nothing to claim.** First prove that nothing is claimable (read-only SQL):

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select "systemEmailRoute" from "PlatformCommunicationSettings";
select count(*) as ses_queued from "PlatformMessageIntent" where route = 'SES' and status in ('QUEUED', 'SENDING');
select count(*) as tenant_comm_rows from "CommunicationOutbox" where dispatcher <> 'LEGACY';
SQL
```

**Expect:** `SMTP`, `0`, `0`. **Stop if** any differs. Then `sudoedit deploy/vps/.env.communications` and set `COMM_SES_SEND_MODE=simulator` and `COMM_DISPATCH_WORKLOADS=auth,transactional`. Leave the `COMM_AUTH_*`, `COMM_QUOTA_*` and `COMM_TARGET_*` lines commented out (the accepted defaults). Then:

```bash
sudo $DCC up -d --no-deps --force-recreate --wait communications-sender
sleep 45
readyz communications-sender
sudo $DCC logs --since 5m communications-sender | grep -E 'dispatch_running|quota_refresh_failed|limiter|usage_rebuilt' | tail -5
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select worker, "dbRole", now() - "seenAt" as age from comm.service_heartbeat order by worker;
SQL
```

- **Expect:**
  - sender checks `"quota":true` (the quota was read from SES `GetAccount`), `"limiter":true` (Redis mode, not `LIMITER_LOCAL_MODE`), `"dispatch":true` and `"ses":true`;
  - a `dispatch_running` log line;
  - heartbeat rows for both `comm-events` and `comm-sender`, each under a minute old.
- **Stop if:** `QUOTA_UNKNOWN`, `LIMITER_LOCAL_MODE`, `DISPATCH_START_FAILED`, or `SES_CREDENTIALS_MISSING`.
- **Rollback:** set `COMM_SES_SEND_MODE=off` and empty `COMM_DISPATCH_WORKLOADS`, then recreate the sender.

Then read the quota the reserve comes from (owner, laptop, zsh):

```zsh
aws sesv2 get-account --profile unnatify-production --region ap-south-1 --no-cli-pager --query '{prod:ProductionAccessEnabled,sending:SendingEnabled,quota:SendQuota}'
```

**Expect:** `prod: true`, `sending: true`, `MaxSendRate: 14.0`, `Max24HourSend: 50000.0`. The auth reserve is then ceil(max(1, 20 % × 14)) = **3/s** and 10 % × 50,000 = **5,000/24 h**. If the quota differs, record it; the reserve follows automatically. No runtime read-back of the effective reserve exists (G-11).

**Evidence for Phase E:**
- the E1 `crm_ping` line;
- both E2 caller ARNs;
- the queue counts before E3;
- both heartbeat rows;
- the E4 readiness JSON;
- the `get-account` output, with the account id shortened to its last 4 digits.

---

## Phase F: event pipeline verification and the SignatureVersion switch

**F1. Read-only pipeline check** (owner, laptop, zsh):

```zsh
cd /Users/arjunh/Documents/crm/crm
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=unnatify-production AWS_REGION=ap-south-1 AWS_PAGER=""
bash deploy/aws/p1/verify-event-pipeline.sh
```

- **Expect:**
  - `ok: account 433464105528, region ap-south-1, profile unnatify-production`;
  - `verified: topic policy (… unnatify-prod-platform-*)`;
  - `verified: sns-dlq`, `verified: main-queue`, `verified: proc-dlq`;
  - `verified: subscription (raw delivery off, confirmed, failures to the SNS DLQ)`;
  - `ok: event pipeline verified`.
- **Stop if:** any `STOP:` line. Change nothing in AWS; paste it for review.
- **Rollback:** none (read-only).

Also read the configuration sets' event destinations (read-only; never recreate them):

```zsh
for cs in unnatify-prod-platform-auth unnatify-prod-platform-system unnatify-prod-platform-test; do aws sesv2 get-configuration-set-event-destinations --configuration-set-name $cs --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'EventDestinations[].[Name,Enabled,SnsDestination.TopicArn]' --output text; done
```

**Expect:** three lines, each `crm-email-events  True  arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events`.

**F2. SignatureVersion: read it before the switch** (owner, laptop, zsh):

```zsh
aws sns get-topic-attributes --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'Attributes.SignatureVersion' --output text
```

**Expect:** `1` or `None` (unset means version 1). Record it.

**F3. Switch to SignatureVersion 2** (owner decision, at the dark deploy; one AWS change). It is safe at any time in this release, because the events container accepts versions 1 and 2:

```zsh
aws sns set-topic-attributes --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events --attribute-name SignatureVersion --attribute-value 2 --profile unnatify-production --region ap-south-1 --no-cli-pager
```

**Expect:** no output and exit 0.

**F4. Read it back:**

```zsh
aws sns get-topic-attributes --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'Attributes.SignatureVersion' --output text
```

- **Expect:** `2`.
- **Stop if:** anything else prints. Rerun F3 once, then stop and report.
- **Rollback:** the same F3 command with `--attribute-value 1`, then F4 expecting `1`.
- The verifier still accepts version 1 after the switch. Narrowing it to SHA256-only needs a code change (G-4). After Phase H, confirm no signature errors on the VPS: `sudo $DCC logs --since 2h communications-events | grep -oE 'SNS_[A-Z_]+' | sort | uniq -c` should print nothing.

**Evidence for Phase F:**
- the full F1 output;
- the three destination lines;
- the F2 value before, the time of F3, and the F4 value after.

---

## Phase G: the two deferred negative IAM tests

These tests show that the sender key cannot send from an unapproved From address or through an unapproved configuration set. **The only acceptable result is an IAM `AccessDeniedException`.** A validation, not-found or tenant error does not count. The recipient is the SES mailbox simulator only.

**Hidden-input rules:**
- run on the VPS host (no production key on a laptop);
- use a fresh, isolated shell with no history, no AWS profile and no config file;
- paste the key id and secret of `unnatify-prod-comm-send` at hidden prompts;
- never put them on a command line;
- unset them and exit the shell right after;
- run `clear`.

**G1. Open the isolated shell and load the key** (operator, VPS):

```bash
env -i HOME=/nonexistent PATH=/usr/local/bin:/usr/bin:/bin TERM="$TERM" bash --noprofile --norc
```

Then, inside that new shell:

```bash
set +o history
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_PAGER="" AWS_DEFAULT_REGION=ap-south-1
read -rsp "Sender access key id: " AWS_ACCESS_KEY_ID; echo
read -rsp "Sender secret access key: " AWS_SECRET_ACCESS_KEY; echo
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
aws sts get-caller-identity --no-cli-pager --query Arn --output text
```

- **Expect:** `arn:aws:iam::433464105528:user/unnatify-prod-comm-send`.
- **Stop if:** any other ARN. Run `exit`, then `clear`.

**G2. Test 1: unapproved From address** (an approved identity domain, but a local part outside the `ses:FromAddress` list):

```bash
aws sesv2 send-email --no-cli-pager --region ap-south-1 --from-email-address iam-negative-test@auth.unnatify.com --destination ToAddresses=success@simulator.amazonses.com --content "Simple={Subject={Data=iam-negative-test-1},Body={Text={Data=iam-negative-test-1}}}" --configuration-set-name unnatify-prod-platform-test --tenant-name unnatify-platform
```

**Expect:** `An error occurred (AccessDeniedException) when calling the SendEmail operation: User: arn:aws:iam::433464105528:user/unnatify-prod-comm-send is not authorized to perform: ses:SendEmail …`.

**G3. Test 2: unapproved configuration set** (an approved From address, and `my-first-configuration-set`, which is outside the policy):

```bash
aws sesv2 send-email --no-cli-pager --region ap-south-1 --from-email-address no-reply@auth.unnatify.com --destination ToAddresses=success@simulator.amazonses.com --content "Simple={Subject={Data=iam-negative-test-2},Body={Text={Data=iam-negative-test-2}}}" --configuration-set-name my-first-configuration-set --tenant-name unnatify-platform
```

**Expect:** `AccessDeniedException … not authorized to perform: ses:SendEmail …`.

**G4. Clean up immediately:**

```bash
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
exit
```

Then run `clear` in your normal shell.

- **Stop if:**
  - either test returns a `MessageId` (the policy is too broad; the message only reached the simulator, but stop before H and report; fixing IAM is an AWS change that needs your approval);
  - the error is anything other than `AccessDeniedException`, such as `BadRequestException`, `NotFoundException` or a tenant error;
  - the CLI rejects `--tenant-name` (A8).
- **Rollback:** none; nothing changes in AWS.

**Evidence for Phase G:** both error lines (error code, user name, action; the account id may be shortened), the date, and confirmation that the shell was exited. Engineering records them as the two pending acceptance tests from the LEDGER.

---

## Phase H: simulator sends (SES mailbox simulator only)

> **BLOCKED** until G-1 (`scripts/comm-simulator-acceptance.ts` doesn't exist) and G-2 (no audited control for `systemEmailRoute`/`canaryUserIds`) are closed and approved. Don't substitute hand-written SQL writes: route changes must be audited (B21). The steps below define what the run must show once the tooling exists.

> **Note (2026-12-13): G-1 is resolved locally** (built and tested on a disposable PostgreSQL 16; not committed, not deployed). `scripts/comm-simulator-acceptance.ts` replaces the H2 command. Run it in a **one-off CRM `worker` container**: that container has the CRM database login, the secret keyring that seals the payload, `APP_URL` and the `COMM_PLATFORM_*` settings, and `run --rm --no-deps` doesn't touch the running worker. Run the dry run first, then the real run; use `--cleanup` only if a run leaves intents QUEUED:
>
> ```bash
> sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts --subject-user-id <your user id> --dry-run
> sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts --subject-user-id <your user id> --confirm simulator-only
> sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts --cleanup --confirm simulator-only
> ```
>
> - **When it refuses (exit 2), writing nothing:**
>   - the `--confirm simulator-only` flag is missing;
>   - you aren't an active platform admin or on the canary list;
>   - the route doesn't send your mail through SES (it reads the route and never changes it);
>   - a simulator address has an active suppression.
> - **What it creates:** one `SYSTEM_SECURITY_NOTICE` intent (template `system.mfa_change` v1) for each of `success`, `bounce`, `complaint`, `suppressionlist` and `ooto` `@simulator.amazonses.com`, a hard-coded list. It waits up to 5 minutes (`--timeout`).
> - **Expect** a table with `PASS` on every row: success `SENT DELIVERED SEND,DELIVERY`; bounce `SENT BOUNCED SEND,BOUNCE(P)`; complaint `SENT COMPLAINED SEND,DELIVERY,COMPLAINT`; suppressionlist `SENT BOUNCED` with `BOUNCE(P)` (its SEND is optional); ooto `SENT DELIVERED SEND,DELIVERY`. Projection is all `IGN_SIM`.
> - **Then these lines:**
>   - `Simulator suppression check: 0 PlatformEmailSuppression row(s) and 0 suppression audit row(s)`;
>   - an `Evidence:` block with the intent ids, SES message ids, the configuration set and the inbox ids;
>   - `RESULT: PASS (5/5 …)`, exit 0.
> - **Timings:** intent → claimed → accepted → first event, and event → projection, against the 5 s / 10 s targets. They are reported only; `--strict-latency` makes them fail the run.
> - **Corrections to H2–H4:**
>   - Simulator recipients use the configuration set `unnatify-prod-platform-test` (WP-5 claim), not `-system` as the H3 table says.
>   - The `ooto` auto-reply goes to the sender mailbox, outside the event pipeline. To skip it, use `--scenarios success,bounce,complaint,suppressionlist`.
>   - **Coordinator ruling (2026-12-13): run Phase H with `--scenarios success,bounce,complaint,suppressionlist`** (no `ooto`). Phase H uses no real address; H4's refusal of a real address is evidenced by the WP-7 guard unit tests and by phase I's allowlist behaviour.
>   - H4 isn't covered: the script never addresses a real recipient. The guard's refusal is proven by the WP-7 tests.
>
> Details: [reports/SIMULATOR-ACCEPTANCE-REPORT.md](reports/SIMULATOR-ACCEPTANCE-REPORT.md).

**Preconditions:** Phases A–G passed; sender in `simulator` mode with `auth,transactional`; events intake on; `PLATFORM_AUTH_EMAIL_ROUTE=smtp`; your own platform-admin user id known.

**H1. Route only your own user to SES** (owner, through the P1-4.7 control once built; audited). Read-back:

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select "systemEmailRoute", cardinality("canaryUserIds") as canary from "PlatformCommunicationSettings";
SQL
```

**Expect:** `SES_CANARY | 1`. **Rollback:** set the route back to `SMTP` through the same control.

**H2. Run the simulator acceptance** (operator, VPS). This is the planned command from p1-3 P1-3.6. Confirm it against the deployed Compose project once the script exists:

```bash
sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts
```

The script creates four platform intents (purpose `SYSTEM_SECURITY_NOTICE`, your user as the subject) addressed only to `success@`, `bounce@`, `complaint@` and `suppressionlist@simulator.amazonses.com`, and refuses any other recipient in code.

**H3. Read back the results** (operator, VPS, read-only SQL):

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select split_part(recipient, '@', 1) as sim, route, status, "deliveryState", "latestEventType", "errorCode", "acceptedAt" - "createdAt" as to_accept
  from "PlatformMessageIntent" where recipient like '%@simulator.amazonses.com' and "createdAt" > now() - interval '1 hour' order by "createdAt";
select "eventType", "bounceType", "isSimulator", "configurationSet", count(*)
  from comm.provider_event_inbox where "receivedAt" > now() - interval '1 hour' group by 1, 2, 3, 4 order by 1;
select p.status, p."lastErrorCode", count(*) from "CommunicationEventProjection" p
  join comm.provider_event_inbox i on i.id = p."inboxId" where i."receivedAt" > now() - interval '1 hour' group by 1, 2;
select count(*) as new_suppressions from "PlatformEmailSuppression" where "createdAt" > now() - interval '1 hour';
select count(*) as suppression_audits from "PlatformAuditLog" where action = 'PLATFORM_EMAIL_SUPPRESSION_ADDED' and "occurredAt" > now() - interval '1 hour';
SQL
```

**Expect** (p1-3 P1-3.6 step 3 and the WP-9 report):

| Simulator | Intent | Inbox events (`isSimulator = t`, set `unnatify-prod-platform-system`) | Projection | Suppression |
|---|---|---|---|---|
| `success` | `SENT`, `DELIVERED` | SEND, DELIVERY | `IGNORED_SIMULATOR` | none |
| `bounce` | `SENT`, `BOUNCED` | SEND, BOUNCE `PERMANENT` | `IGNORED_SIMULATOR` | **none** (simulator events never suppress) |
| `complaint` | `SENT`, `COMPLAINED` | SEND, DELIVERY, COMPLAINT | `IGNORED_SIMULATOR` | **none** |
| `suppressionlist` | `SENT`, `BOUNCED` | SEND, BOUNCE | `IGNORED_SIMULATOR` | none |

Also expect `new_suppressions = 0`, `suppression_audits = 0`, no OPEN or CLICK events (the table doesn't allow them), and event-to-projection under about 10 s at p95 (a measurement, not a promise). The real suppression path (a matched permanent bounce or complaint from a real recipient → `PlatformEmailSuppression` plus a `PLATFORM_EMAIL_SUPPRESSION_ADDED` audit row in the same transaction) is proven by the WP-9 tests, not by this run.

**H4. Negative check:** the script (or a second run, per p1-3 step 5) shows that in `simulator` mode an intent to a real address ends refused with `PROVIDER_UNSUPPORTED` and is never sent.

**H5. Queues are clean afterwards** (owner, laptop, zsh):

```zsh
for q in unnatify-ses-events-queue unnatify-ses-events-dlq unnatify-prod-ses-sns-dlq; do aws sqs get-queue-attributes --queue-url https://sqs.ap-south-1.amazonaws.com/433464105528/$q --attribute-names ApproximateNumberOfMessages --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'Attributes.ApproximateNumberOfMessages' --output text; done
```

**Expect:** `0` three times, within a few minutes.

**H6. Route back to SMTP** through the same audited control. Read-back as H1: `SMTP | 0`, or keep `SES_CANARY` only if Phase I follows straight away.

- **Stop if, anywhere in H:**
  - an `AccessDenied` from SES on the first send (`ses:FromAddress` rejects the `Unnatify <…>` display name: the WP-7 ruling, so engineering must change the From format);
  - any `UNKNOWN_ACCEPTANCE`;
  - a suppression row;
  - an event in a DLQ;
  - a non-simulator recipient anywhere.
- **Rollback:** `COMM_SES_SEND_MODE=off` (K1), route `SMTP`.

**Evidence for Phase H:** the date, the account (last 4 digits), the configuration set, the SES message ids, inbox ids, the H3 output, timings, the image id, the migration ids, and the H5 counts. Engineering records it as "P1 simulator evidence" for T06 (not full T06).

---

## Phase I: allowlisted staff test (owner tests in production after the dark test; Q1/Q2)

> **BLOCKED** until Phase H has passed, G-2 is closed, and G-3 is resolved: the SES path for the reset link and the MFA notice runs only when `SYSTEM_SMTP_HOST` is configured (A10).

**I1. Allowlist mode** (operator, VPS). `sudoedit deploy/vps/.env.communications`: set `COMM_SES_SEND_MODE=allowlist` and `COMM_SES_TEST_RECIPIENTS=` to the email of your own CRM account (for example `admin@unnatividya.com`, the retained staff identity). Then:

```bash
sudo $DCC up -d --no-deps --force-recreate --wait communications-sender
readyz communications-sender
```

- **Expect:** `"ready":true` and `"ses":true`.
- **Rollback:** `COMM_SES_SEND_MODE=simulator`, then recreate.

**I2. Send platform auth mail through intents** (operator, VPS). `sudoedit deploy/vps/.env`: set `PLATFORM_AUTH_EMAIL_ROUTE=intent`, then:

```bash
sudo $DC up -d --no-deps --force-recreate --wait web worker
```

**Rollback:** `PLATFORM_AUTH_EMAIL_ROUTE=smtp`, then recreate. With the route still `SMTP` in the database, every user keeps today's SMTP behaviour; only the canary subject goes to SES.

**I3. Route only your own user to SES** (as H1, audited).

**I4. The test** (owner). Request a password reset for your own account, and/or change your MFA to get the security notice. In the received message, check:

- `Authentication-Results`: `spf=pass`, `dkim=pass` (`header.d=auth.unnatify.com`, or `notify.unnatify.com` for the notice), `dmarc=pass`;
- From `Unnatify <no-reply@auth.unnatify.com>` (notice: `notifications@notify.unnatify.com`);
- Reply-To `support@unnatify.com`;
- no tracking (links go straight to `app.unnatify.com`, with no tracking redirect domain);
- the reset link works once, and a second use is refused.

**I5. Read back** (read-only SQL):

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select purpose, route, status, "deliveryState", "errorCode", "acceptedAt" - "createdAt" as to_accept from "PlatformMessageIntent" where route = 'SES' and "createdAt" > now() - interval '1 hour' order by "createdAt";
select "eventType", "isSimulator", count(*) from comm.provider_event_inbox where "receivedAt" > now() - interval '1 hour' group by 1, 2;
select status, count(*) from "CommunicationEventProjection" where "updatedAt" > now() - interval '1 hour' group by 1;
SQL
```

**Expect:** `SENT`/`DELIVERED`, SEND and DELIVERY events with `isSimulator = f`, and projection `PROJECTED`.

**I6. Back to dark until the canary is approved:** route `SMTP` (audited), `PLATFORM_AUTH_EMAIL_ROUTE=smtp` (recreate web and worker), `COMM_SES_SEND_MODE=simulator` (recreate the sender).

- **Stop if:**
  - a header check fails;
  - the email didn't arrive within 5 minutes;
  - `UNKNOWN_ACCEPTANCE`;
  - a mail went to anyone outside the allowlist.

**Evidence for Phase I:** the header lines (Authentication-Results, From, Reply-To), the link single-use result, the I5 output, and the date. This is the T05 platform part.

---

## Phase J: staff canary

> **BLOCKED** until Phase I passes, G-2 and G-3 are closed, and you **approve the canary in writing** (LEDGER: date, approver, window, staff list).

**J1. Live mode** (operator, VPS). `sudoedit deploy/vps/.env.communications`: set `COMM_SES_SEND_MODE=live` and `COMM_SES_LIVE_CONFIRM=yes-send-to-real-recipients`. Then:

```bash
sudo $DCC up -d --no-deps --force-recreate --wait communications-sender
readyz communications-sender
```

- **Expect:** `"ses":true` (not `SES_LIVE_BLOCKED`, which means the fresh `GetAccount` didn't show production access and sending enabled).
- **Rollback:** K1.

**J2. Intent path on** (as I2) and **the canary route on:** `systemEmailRoute=SES_CANARY` with the platform admins and the named staff in `canaryUserIds` (at most 200; audited, G-2).

**J3. Monitor for the agreed window (suggested 7 days), once a day:**

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select purpose, status, "deliveryState", count(*) from "PlatformMessageIntent" where route = 'SES' and "createdAt" > now() - interval '24 hours' group by 1, 2, 3 order by 1, 2, 3;
select count(*) as unknown_or_manual from "PlatformMessageIntent" where status = 'UNKNOWN_ACCEPTANCE' or "needsManualDecision";
select status, "lastErrorCode", count(*) from "CommunicationEventProjection" where status in ('QUARANTINED', 'FAILED') group by 1, 2;
select count(*) as suppressions_24h from "PlatformEmailSuppression" where "createdAt" > now() - interval '24 hours';
SQL
sudo $DCC logs --since 24h communications-sender communications-events | grep -c platform_alert
```

```zsh
aws cloudwatch describe-alarms --state-value ALARM --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'MetricAlarms[].AlarmName' --output text
```

- **Expect:**
  - `unknown_or_manual = 0`;
  - no `QUARANTINED`/`FAILED` rows except leftover UNMATCHED ones from before the release;
  - no alarm in state ALARM;
  - the `platform_alert` count explained (quota thresholds and slow acceptance alerts are logs only; see G-10).
- **Stop (K1, then report) if:**
  - any `UNKNOWN_ACCEPTANCE`;
  - a bounce alarm (3 % warning / 4.5 %) or a complaint alarm (0.05 % / 0.08 %);
  - any DLQ message;
  - queue age above 120 s;
  - the auth latency targets missed repeatedly (queue wait p95 ≤ 2 s, intent → SES-accepted p95 ≤ 5 s).

**J4. End of window:** the cutover of everyone (`systemEmailRoute=SES`), the 14-day SMTP rollback window and the SMTP removal follow p1-4 P1-4.9 steps 4–6, **each with its own owner approval**. They are not part of this runbook.

**Rollback for Phase J:** route `SMTP`. Pending SES intents are then **cancelled, not moved to SMTP**, and the person asks again (owner decision). Then `COMM_SES_SEND_MODE=off` (K1).

**Evidence for Phase J:** the approval, the start and end dates, the daily J3 outputs, alarm states, and any incident.

---

## Phase K: rollback and kill switches

Use the narrowest switch that stops the problem. All are reversible. **Never:** purge the SQS queue while the events container runs; delete or edit `comm` rows (they are append-only by design); down-migrate; resend an `UNKNOWN_ACCEPTANCE` message blindly; or recreate any AWS resource.

| # | Stops | Who / where | Command | Effect / read-back |
|---|---|---|---|---|
| K1 | **All SES sending** (fastest; events keep flowing) | Operator, VPS | `sudoedit deploy/vps/.env.communications`: `COMM_SES_SEND_MODE=off` (or empty `COMM_DISPATCH_WORKLOADS`), then `sudo $DCC up -d --no-deps --force-recreate --wait communications-sender` | Sends are held in SQL as `TRANSIENT SES_SEND_MODE_OFF`. `readyz communications-sender` shows `serviceEnabled` and no `dispatch` check |
| K2 | The sender process | Operator, VPS | `sudo $DCC stop communications-sender` | Drains for up to 45 s. Claimed work waits for its 5-minute lease. Events keep running |
| K3 | New platform mail on SES | Owner (route) + operator (env) | Route `SMTP` through the audited control (G-2), and/or `PLATFORM_AUTH_EMAIL_ROUTE=smtp` in `.env` plus `sudo $DC up -d --no-deps --force-recreate --wait web worker` | New intents use SMTP. Queued SES intents are cancelled, never resent by SMTP |
| K4 | Every signed CRM operation | Operator, VPS | `COMM_INTERNAL_API_ENABLED=false` in `.env`, then `sudo $DC up -d --no-deps --force-recreate --wait web` | Every internal route answers 404. The sender's `crm_ping` turns false and nothing can be claimed |
| K5 | Database access by the service | Operator, VPS | `sudo deploy/vps/scripts/comm-service-role.sh --disable-login` | NOLOGIN, and its sessions end. `--check` shows `login: not enabled`. Re-enable with `--enable-login` |
| K6 | Event intake | Operator, VPS | `COMM_EVENTS_ENABLED=false`, then `sudo $DCC up -d --no-deps --force-recreate --wait communications-events` | Events wait in SQS (7 days). Nothing goes to the DLQ while nothing receives |
| K7 | A leaked AWS key | Owner, laptop | `aws iam list-access-keys --user-name unnatify-prod-comm-send --profile unnatify-production --region ap-south-1 --no-cli-pager`, then `aws iam update-access-key --user-name unnatify-prod-comm-send --access-key-id <AccessKeyId from the list> --status Inactive --profile unnatify-production --region ap-south-1 --no-cli-pager` (same for `unnatify-prod-comm-events`) | Then K1/K6 and the p1-5 Step 8 compromise steps (rotate, CloudTrail, SES statistics) |
| K8 | A bad communications image | Operator, VPS | `sudo deploy/vps/scripts/deploy-communications.sh <previous version>` (with `--build` and the checkout at that commit, until CI publishes the image) | Previous version running and ready. History in `deploy/vps/.deploy-history-comm` |
| K9 | A bad CRM image | Operator, VPS | `sudo deploy/vps/scripts/rollback.sh` | The previous image works on the newer schema (additive migrations). Accepted and unknown history stays |
| K10 | The SignatureVersion change | Owner, laptop | F3 with `--attribute-value 1`, then F4 | `1` |
| K11 | Everything P1 (back to fully dark) | Operator, VPS | K4, then `sudo $DCC stop communications-sender communications-events comm-redis`, then K5 | Containers stopped, API 404, login off. Secret files and migrations stay. The comm Redis data is a rebuildable queue |

**After any rollback:** run `readyz` on the remaining containers, check `/api/health`, run the J3 query for `UNKNOWN_ACCEPTANCE`, and record the time, the switch and the reason in LEDGER.

---

## Evidence to record per phase (engineering writes it to LEDGER; no secrets, account id may be shortened)

| Phase | Evidence |
|---|---|
| A | P0-exit entry reference; CI run id and conclusion for the release commit; `V`; owner approval (date, scope); backup prefix and restore-test JSON; Reply-To test date and monitor name; alarm subscription status; AWS CLI version on the VPS; group 4 values used; I2 answer |
| B | `deploy.sh` pending list and last line; B3 output; `comm-service-role.sh --check` output |
| C | C1 and C7 owners/modes; the C2 `READY` line (never the password) |
| D | D1 read-back; D2 service list; D3 health; `deploy-communications.sh` last line; D5 readiness JSON and secret lists; image id |
| E | `crm_ping: true`; both caller ARNs; queue counts before intake; heartbeat rows; quota/limiter/dispatch readiness; `get-account` quota and the computed reserve (3/s, 5,000/24 h) |
| F | `verify-event-pipeline.sh` output; event destinations; SignatureVersion before, time of the switch, and after (`2`) |
| G | Both `AccessDeniedException` lines (code, user, action), date |
| H | Simulator results table (H3), message/inbox ids, timings, queue counts (H5), route changes and their audit rows |
| I | Header lines, single-use link result, I5 output |
| J | Canary approval, daily J3 outputs, alarm states, end-of-window summary |
| K | Any switch used: time, switch, reason, read-back |

Keep the status vocabulary separate: implemented locally → locally tested → reviewed → committed → **deployed** (D) → **integration tested** (E–H) → **production accepted** (only after J and the owner's acceptance).

---

## Gaps found

Found while writing this runbook (13 Dec 2026). None was invented around. Each blocks or weakens the step named.

| # | Gap | Affects | Needed |
|---|---|---|---|
| G-1 | `scripts/comm-simulator-acceptance.ts` (p1-3 Task P1-3.6) **does not exist**. No other tool creates simulator-addressed platform intents | Phase H | Engineering builds it as specified in p1-3 P1-3.6 (fixed simulator list, refusal of other recipients) |
| G-2 | **P1-4.7 platform admin controls are not built**: there is no audited way to set `PlatformCommunicationSettings.systemEmailRoute`/`canaryUserIds`, and no unknown-acceptance list or resolution. A direct SQL update would bypass the B21 platform audit | H1, H6, I3, J2, K3 | Engineering builds P1-4.7 (or an audited CLI) before H |
| G-3 | The SES intent path for the password reset and the MFA notice is still gated by `isSystemEmailConfigured()` (SMTP settings): `requestPasswordResetByEmail`, `notifyMfaChange` and the forgot-password route all return early without `SYSTEM_SMTP_HOST`. Input I2 is open | Phases I, J | Owner answers I2. If SMTP isn't configured, engineering changes the gate to include SES readiness |
| G-4 | There is no setting to narrow the SNS verifier to SignatureVersion 2: `acceptedSignatureVersions` exists in `events/sns-envelope.ts`/`sqs-intake.ts`, but `service.ts` doesn't pass it, so versions 1 and 2 stay accepted after F3 | F (the "SHA256-only afterwards" part) | A small code change plus a setting, after F4 reads `2` |
| G-5 | **Secret file names disagree.** p1-5 Step 7 says `comm_database_url`, `comm_aws_ses_sender`, … as host files. `deploy/vps/.env.example`, the WP-1 report and the p1-5 amendment use `database_url`, `aws_ses_sender`, … (the `comm_` prefix is the Compose secret name). p1-5 Step 7's paste-back uses the removed service name `communications` | Phase C/D | This runbook uses the `.env.example` names; p1-5 now points here (amendment block) |
| G-6 | CRM settings not documented in `deploy/vps/.env.example`: `COMM_TENANT_DISPATCH_ENABLED`, `COMM_PLATFORM_REPLY_TO` and the other WP-5 settings (`COMM_TENANT_CONFIGURATION_SET`, `COMM_UNKNOWN_MANUAL_AFTER`, `COMM_PLATFORM_FROM_*`, `COMM_PLATFORM_CONFIGURATION_SET_*`; read dynamically, so `env:check` misses them); and `COMM_UNMATCHED_QUARANTINE_AFTER` (`node scripts/check-env-documented.js` flags it on 13 Dec) | D2, CI `env:check` | Engineering documents them |
| G-7 | `communications.env.example` comments are stale: the WP-6 thresholds say "PROPOSED … awaits the owner's confirmation" (accepted 2026-12-13); `COMM_SES_REPLY_TO` says "input I4 … is open" (decided: `support@unnatify.com`) | D1 (confusion only) | Engineering updates the comments |
| G-8 | No automated rotation warning for the comm keys: `check-upgrade-env.py` inspects only the CRM files (uid 1001), not `/opt/unnatify-secrets/comm/*` or `CRM_COMM_SIGNING_KEYS_HOST_FILE` | Rotation due 13 Mar 2027 | Owner calendar reminder now; engineering may extend the script |
| G-9 | CI builds but doesn't publish the communications image, so it is built on the VPS (`--build`), without CI provenance or a digest | D4, K8 | CI publishing step (later) |
| G-10 | Service alerts (quota 70/85/95 %, stale quota, slow acceptance) are log lines only; there is no `comm.service_alert` table or CRM job yet (WP-6 ruling: follow-up before go-live) | J3 monitoring | Engineering follow-up before go-live |
| G-11 | No runtime read-back of the effective auth reserve (no log line or endpoint shows 3/s and 5,000/24 h) | E4 evidence | Evidence is computed from `GetAccount` and the default settings; optional log line later |
| G-12 | Superseded text still in place: P1_PLAN §7 (single `communications` container; "sandbox", request production access in step 5) and p1-3 P1-3.6 ("while still in the sandbox"; runs against a dev/test account first); p1-5 Step 5/9 negative tests "in the dev/test account" (Q2 = test in production; production access was already granted) | Reading only | LEDGER and this runbook win; correct the plan text when convenient |
| G-13 | The AWS CLI on the VPS is not documented anywhere, and `--tenant-name` support on `sesv2 send-email` is unverified | Phase G | Owner checks or installs it (A8) |
| G-14 | `COMM_INTERNAL_API_ENABLED=true` also opens the P2 provisioning routes (`/api/internal/communications/provisioning/{claim,report}`) to the holder of the signing key; there is no separate flag. Mitigated by the domain switch (default OFF), no provisioner container and no provisioner key | E1 | Owner awareness; consider a separate flag in P2 |
| G-15 | Broken references: migration 0176 cites `reports/WP-12A-PRODUCER-REPORT.md` and the WP-7 report cites `reports/WIRING-WP7-WP8-REPORT.md`; neither is in `reports/`. Migration 0174 is absent from the sequence | Records | Engineering adds the reports, or confirms 0174 is intentionally unused |
| G-16 | No documented procedure to drop the `comm_service` role (not needed: NOLOGIN with grants on `comm` only is inert) | B rollback | None for this release |
| G-17 | Open coordinator item: separate `comm_sender`/`comm_events` database roles for the two containers; both use `comm_service` today | Least privilege | Decide before go-live |

### Gap status update (2026-12-13, coordinator)
| Gap | Status |
|---|---|
| G-1 | **Closed locally:** `scripts/comm-simulator-acceptance.ts` (see the 2026-12-13 note under Phase H). Not yet committed or deployed. |
| G-2 | **Closed locally:** P1-4.7 console at `/platform-admin/communications/platform-email` (audited route switch, canary list, cancel of queued SES intents). Not yet committed or deployed. |
| G-3 | **Closed locally:** with `PLATFORM_AUTH_EMAIL_ROUTE=intent`, SES-routed reset/MFA intents no longer need SMTP. Owner input I2: **SMTP is live** today, so it stays configured as the comparison and route-back path through phases I–K. |
| G-6 | **Closed:** CRM comm settings documented; `env:check` passes. |
| G-7 | **Closed:** thresholds marked accepted (owner, 2026-12-13); Reply-To decision recorded (`support@unnatify.com`, set only once the mailbox exists). |
| G-9 | **Accepted by the owner:** the communications image is built on the VPS (`--build`); CI does not publish it. |
| G-13 | Owner unsure whether the AWS CLI is on the VPS: run step A8's read-only check first; install or upgrade before Phase G if it fails. |
| G-14 | **Closed locally:** provisioning routes also require `COMM_PROVISIONING_API_ENABLED=true` (keep false in P1). |
| G-8 | **Closed locally:** `check-upgrade-env.py` now checks the comm secret files (uid 10010, mode 0400, root-only 0700 folder) and the CRM's comm signing-key file (uid 1001), and warns from day 80 of an AWS key's 90-day rotation. **In phase C, next to each comm AWS key file, write its creation date:** `date -u +%Y-%m-%d \| sudo tee /opt/unnatify-secrets/comm/aws_ses_sender.created > /dev/null` (same for `aws_sqs_events`), using the key's IAM creation date if it is older. Without the date file the script warns that rotation can't be tracked. |
| Keys | Owner confirmed both IAM users' access keys are saved in a password manager; no new keys needed (Phase C hidden prompt). |

Phases H–J stay **BLOCKED** until these changes are committed, deployed and G-1 has landed.
