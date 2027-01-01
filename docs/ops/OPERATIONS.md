# Operations

How production runs: the VPS, the deploy procedure, backups and restore tests, AWS, environment files, secrets, emergency switches. Owner rules for all of this are in [../WORKING_RULES.md](../WORKING_RULES.md). Detailed step-by-step runbooks stay in [../runbooks/](../runbooks/): [BACKUP_AND_RESTORE.md](../runbooks/BACKUP_AND_RESTORE.md), [REBUILD_ON_NEW_HOST.md](../runbooks/REBUILD_ON_NEW_HOST.md), [RESTRICTED_LOGIN_RELEASE.md](../runbooks/RESTRICTED_LOGIN_RELEASE.md), [SECRET_KEYS.md](../runbooks/SECRET_KEYS.md).

## 1. The server

- One VPS (hostname `srv1626934`), 4 vCPU / 16 GB / 200 GB NVMe (audit decision 7: keep it, upgrade later). Repo checkout at `/opt/unnatify-crm` (owned by the `deploy` user; never `sudo git`). Docker Compose v5.3.1 (≥ 2.24 needed). AWS CLI v2 installed (15 Dec 2026). Disk after the 21 Dec housekeeping: 63 GB used (33 %).
- Public hosts: `app.unnatify.com` (CRM), `api.unnatify.com` (same API), `unnatividya.com` (website, separate app and database), verified tenant subdomains via on-demand TLS.
- Services and networks: see [../crm/CRM.md](../crm/CRM.md) (Containers). Caddy shows a static maintenance page when web is down; public `/api/internal/*` is 404.
- Cron (`/etc/cron.d/unnatify-crm`, root, times in UTC): nightly backup `30 21 * * *` (03:00 IST) and weekly restore test `0 23 * * 6` (Sunday 04:30 IST); logs `/var/log/unnatify-backup.log`, `/var/log/unnatify-restore-test.log` (logrotate weekly ×8). Website crons: scheduled-article publishing every 5 minutes (`deploy/vps/scripts/publish-scheduled-articles.sh`), weekly source check Monday 04:00 UTC (`weekly-unnatividya-source-check.sh`).

### 1.1 Baseline measurement (B2-1, owner, read-only)

Run before changing limits, and again after a busy day. Paste the output (it has no secrets) for the ledger.

```sh
cd /opt/unnatify-crm
free -m; nproc; df -h /; swapon --show
sudo docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres psql -X -U crm_admin -d crm -At -c "show max_connections" -c "show shared_buffers" -c "select count(*) from pg_stat_activity" -c "select pg_size_pretty(pg_database_size(current_database()))"
printf 'AUTH %s\nINFO memory\n' "$(sudo grep '^REDIS_PASSWORD=' deploy/vps/.env | tail -1 | cut -d= -f2-)" | sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T redis redis-cli | grep -E '^(used_memory_human|used_memory_peak_human|maxmemory_human):'
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres postgres --version
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T redis redis-server --version
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy version
timedatectl | grep -E 'synchronized|NTP'
```

### 1.2 Applying the limits and tuning (B2-2, owner, after the release that contains them)

`deploy.sh` restarts only web and worker. The other services pick up their new limits when recreated (the Communications containers, which already had limits, get log rotation at their next `deploy-communications.sh`); PostgreSQL and Redis restart once (a short outage, seconds): do it outside the 02:30–04:00 IST backup window, at a quiet time.

```sh
cd /opt/unnatify-crm
# pull the pinned images first: a tag that doesn't exist fails here, before anything restarts
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env pull postgres redis caddy
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-build
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps
sudo docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' $(sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps -q)
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres psql -X -U crm_admin -d crm -At -c "show shared_buffers" -c "show max_connections"
curl -fsS https://app.unnatify.com/api/health
```

### 1.3 Swap and clock sync (host, owner, once)

The 22 Dec baseline showed the clock already synchronised (NTP active), so only the swap lines are needed; install chrony only if `timedatectl` ever shows `synchronized: no`.

```sh
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-unnatify-swap.conf && sudo sysctl -p /etc/sysctl.d/99-unnatify-swap.conf
sudo apt-get install -y chrony && sudo systemctl enable --now chrony
swapon --show; timedatectl | grep synchronized
```

## 2. Deploying the CRM (owner, one step at a time)

Images are built **on the VPS** (owner never publishes to GHCR; CI publishes only when `PUBLISH_IMAGE=true`, which is off). Never deploy in the **02:30–04:00 IST** backup window. Run inside tmux, in bash, from `/opt/unnatify-crm`.

1. Commit and push from the laptop (owner, when asked: `git add -A` in `/Users/arjunh/Documents/crm/crm`), wait for CI green.
2. On the VPS, update the checkout without sudo: `git fetch origin && git reset --hard origin/main` (as `deploy`; the 16 Dec release used this after repairing root-owned `.git` objects with `chown -R deploy:deploy .git`).
3. Build the CRM image for the commit (the image tag is `unnatify-crm:${CRM_VERSION}`; web and worker share it):

   ```bash
   DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
   V=sha-$(git rev-parse --short HEAD)
   sudo CRM_VERSION=$V $DC build web
   ```

   (This is the command given to the owner for the 21 Dec releases and the one `deploy.sh` names in its LOCAL_IMAGE comment: `sudo CRM_VERSION=$SHA docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build web`. Check `docker images unnatify-crm` afterwards.)
   The build may use up to 6 GB of memory beside the live CRM (it needed about 4.5 GB on 28 Dec 2026; the limit is in the `Dockerfile`). Look at `free -h` first: **available** should be 7 GB or more. With less, ask before building.
4. Deploy: `sudo LOCAL_IMAGE=1 deploy/vps/scripts/deploy.sh $V`. `deploy.sh` checks the image exists locally (no pull), refuses if the G5 keyring isn't configured, asks the image which migrations are pending (DRIFT stops it), and with pending migrations takes an off-server pre-deploy backup, holds the backup lock, stops web and worker (Caddy maintenance page), migrates with `crm_owner` (`migrate` service), starts the new version, waits for health, and starts the previous version again on failure. History in `deploy/vps/.deploy-history`.
5. Read back: `curl -s https://app.unnatify.com/api/health` shows the version; paste output to the ledger.
6. After the release: any post-release steps from the module doc (for example a secrets rewrap: dry run → `--apply` → dry run) and from §2.2.

Rules learned in production:
- `sudo` is needed for build and deploy (since B2-6 `.env.db-admin` is root 600); never `sudo` for git.
- After a pull that changes the Caddyfile: validate in a throwaway container, then `sudo $DC up -d --no-deps --force-recreate caddy` (reload re-reads the old inode). Compare host and container file hashes first.
- Going back to the previous version: `sudo LOCAL_IMAGE=1 deploy/vps/scripts/rollback.sh` (without `LOCAL_IMAGE=1` it tries to download an image that exists only on the server, and stops). Roll forward only after 0186/0195/0197; `rollback.sh` is not safe across those. Never deploy an image older than G5 step 1.
- **What a stop does (since release A of January 2027; not released):** web closes the live connections, lets running requests finish (up to 20 s) and then exits; the worker takes no new jobs and waits up to 100 s for the running ones. Docker allows 30 s and 120 s (`stop_grace_period`). `deploy.sh` stops the worker first, while web still answers, and prints how many jobs were running and how many did not finish. Never stop them with a shorter `-t`.
- **What goes into an image build:** `.dockerignore` keeps `.env*` files, backups and logs out at every depth; `tests/docker-context.test.ts` checks it and that everything a Dockerfile copies is still there. `voice-bot` and `ml-service` build from their own folders.
- **Request sizes:** a new address that receives files must be added to both lists in the Caddyfile (`@uploads` and `@notUploads`).
- Recreate a single service to load a changed `.env`: `sudo $DC up -d --no-deps --no-build --pull never --force-recreate web` (add `worker` when it reads the same setting).
- Keep the last two images for rollback (since 27 Dec 2026, 04:07 IST: running `sha-fa03a99`, rollback `sha-9b80988`; `sha-b0b244f` is older; `sha-30ab024` was only built, never run); old images can be removed with the owner's approval.

### 2.0 Disk clean-up after a release is accepted (25 Dec 2026)

Every release leaves a 2 GB image and its build cache on the server. On 25 Dec 2026 the disk was at 136 GB of 193 GB, nearly all of it Docker (`/var/lib/containerd`); the clean-up below brought it to 73 GB. After a release is accepted:

```bash
sudo docker images --format 'table {{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}'
sudo docker rmi unnatify-crm:sha-<each tag older than the rollback>
sudo docker builder prune --filter until=72h
df -h /
```

Keep: the running CRM image and its rollback, both `unnatify-comm` images, `vps-voice-bot` and `voice-bot-previous`, the two website images, `vps-ml-service`, the pinned `caddy`, `postgres` and `redis`, and `alpine` (the backup script uses it). `docker rmi` without `-f` refuses an image a container uses. Never run `docker volume prune` or `docker system prune --volumes` here: remove volumes only by name, after looking at what they hold.

### 2.1 Checks on the laptop before a release (25 Dec 2026)

- `npm run db:lint-migrations -- --since <the production commit>`: names, numbers, statements that remove data or lock for long; released files unchanged. A new migration that removes data, rewrites a table or builds an index on an existing table needs a comment directly above the statement: `-- migration-lint: allow <rule>: <reason>`. CI runs the same check.
- **All of CI's database job, not only its big loop.** A plain run of `scripts/*-smoke.ts` leaves out what `ci.yml` runs in steps of their own: the five checks on an empty cluster (`comm-credit-ledger-smoke`, `comm-routing-rules-smoke`, `comm-template-catalogue-smoke`, `comm-sent-snapshot-smoke`, `comm-composer-email-e2e`), `tenant-branding-smoke` in both modes, the API regression and `access-matrix-smoke`. Also `npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids`, which lists each table its restricted login may use: a new table that sign-in, sessions or passwords touch must be added there. And all of the first job: `node scripts/check-lockfile.js`, `npm run env:check`, `npm run db:lint-migrations`, both type checks, `npm run lint:crm`, the unit tests. Run these too before telling the owner a tree is safe to commit (steps missed on 26 Dec 2026 turned CI red twice).
- `npm run release:notes`: prints migrations, settings, scheduled jobs, new checks, CI and deploy changes, and the rollback steps that follow from them. Paste it into the LEDGER entry and add what only people know.
- Browser checks: 56 scripted checks of the screens (`scripts/ui-*.cjs`), about ten minutes, against a production build of the tree running locally with the demo workspace on its own database (never the shared development database, never production). Playwright is not part of the project; give its folder:

  ```
  CRM_UI_BASE_URL=http://localhost:<port> CRM_UI_EMAIL=<demo admin> CRM_UI_PASSWORD=<the demo password> \
  CRM_PLAYWRIGHT_MODULE=<Playwright folder> CRM_CHROMIUM_PATH=<headless browser> bash scripts/ui-smokes.sh
  ```

  One line per check and a total; exit code 0 only when nothing failed; a log and a picture of the last page for each failure. One check alone: `bash scripts/ui-smokes.sh settings-smoke`. Only local addresses are accepted. Four checks that ask the AI assistant real questions are skipped unless `CRM_UI_AI=1`; run them only for a release that changes the AI assistant (owner, 25 Dec 2026). The checks test 320 px at normal text size and 200% text at desktop width; the two are not combined (owner, 25 Dec 2026). When a check fails because the screen was changed on purpose, bring the script up to date in the same change; otherwise fix the screen.
- A paused job queue (Super Admin › Failed jobs) must be resumed before a rollback to a version older than 25 Dec 2026.

### 2.2 Steps for one release

**The release with migration 0212** (WhatsApp settings and reports, built 25–26 Dec 2026; goes out together with 0211).

*Before the deploy: how large is the audit log?* 0212 builds an index on `"AuditLog"` inside the migration, and gives up after 60 seconds (then nothing has changed). Its other indexes are on small tables. Read the size:

```bash
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select reltuples::bigint as about_rows, pg_size_pretty(pg_total_relation_size(oid)) as size from pg_class where oid = 'public."AuditLog"'::regclass;
SQL
```

Up to a few million rows: nothing to do. More than that: build the index beforehand, under the same name, while the CRM runs. This is a change to the production database and needs the owner's yes:

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
create index concurrently if not exists "AuditLog_tenant_action_created" on public."AuditLog" ("tenantId", action, "createdAt");
select indisvalid from pg_index where indexrelid = 'public."AuditLog_tenant_action_created"'::regclass;
SQL
```

The last line must print `t`; the migration then finds the index in place. With `f` the build didn't finish: ask before going on, because the migration would accept the unfinished index.

*After the deploy: put "Waiting for a reply" right once.* When `sudo $DC ps` shows web and worker of the new version only:

```bash
sudo $DC exec -T worker node_modules/.bin/tsx scripts/ops/whatsapp-waiting-repair.ts
```

It prints one line: how many workspaces it looked at and how many chats it corrected. It works the column `waitingSince` out again from each chat's own messages; it reads out, sends and changes no message, and can be run as often as wanted. **Run it again after any rollback and roll-forward:** an older version stores messages without keeping that column.

**The release with migration 0213** (MCP server, built 26 Dec 2026; 0213 approved by the owner on 26 Dec 2026).

- The migration must be in the database before the new version starts, as the deploy script does it. Password changes, deactivating a person and signing out a device write to its tables and fail without them.
- Nothing opens by itself: the module is off for every workspace until the Super Admin switches it on ([mcp](../crm/modules/mcp.md)).
- On a rollback, also remove the job schedule `mcp.upkeep` by hand. The tables can stay.

**The release with migration 0214** (MCP version 2, deployed 27 Dec 2026): one new empty table, nothing to do before or after. On a rollback the table can stay.

**The release with migration 0215** (help centre, points approval and the fixes of 27 Dec 2026; committed in `964fea9`, CI green, not released): two new tables, `"PlatformSettings"` (one row, help centre shown) and `"GamificationPointsReview"` (empty). It changes no existing table. It has to run before the new image starts, which `deploy.sh` does: without the second table the automation step "Award gamification points" fails, and without the first one the help links stay hidden. After the deploy: Super Admin → Platform settings shows the switch. On a rollback both tables can stay; points that wait for approval stay waiting until the new version is back.

**The release with migrations 0216 and 0217** (targets, journeys, stage rules, applications, blocked numbers, API reference and many faults; committed in `e7f4b08`, whose image build failed for lack of memory, fixed in the commit after it; **both approved for production by the owner, 27 Dec 2026**). It goes out after `964fea9` (0215) or together with it.

- **0216:** one new column on `"MarketingJourney"`; eight new tables; triggers on `"Lead"`, `"Opportunity"`, `"Application"` and `"User"` that note status, stage, owner and team changes from then on; eight small indexes on `"Activity"`, `"Task"`, `"Lead"`, `"Opportunity"` and `"OpportunityStageHistory"`. No existing row is changed. It takes a short lock on those tables (gives up after 5 seconds and can simply be run again).
- **0217:** one new column each on `"StageDefinition"` and `"OpportunityStageHistory"`. No existing row is changed.
- *Before the deploy: how large is `"Activity"`?* Run the read-only query of 0212 above with `"Activity"` instead of `"AuditLog"`. Up to a million rows: nothing to do. More: build `"Activity_lead_link"` and `"Activity_opportunity_link"` beforehand with `create index concurrently`, exactly as written in the migration, and check that both are valid. That is a change to the production database and needs the owner's yes.
- *After the deploy:* `/api/health`, and that the jobs run (`sudo $DC logs worker --since 5m`), among them the new `targets.refresh`.
- *On a rollback* everything can stay: the older version ignores the tables and columns, and the triggers go on noting changes.

*What people notice without anybody switching something on. Tell the admins before the release:*

| What changes | What to do |
|---|---|
| **Times typed in automation steps** ("Due at", "Reminder at", "Resume at") are the workspace's time. They were read as UTC, so 10:00 happened at 15:30 in India | Open automations with a typed time. If somebody typed an earlier time on purpose, correct it |
| **"Before" and "after" a day in conditions** start at the workspace's midnight, no longer at 05:30 in India. The same for the start and end dates of assignment rules | Nothing; a record dated between 00:00 and 05:30 can now match differently |
| **A shared report or metric that filters by a field hidden from the person** shows "This report uses something that your role can't see, so it can't be shown to you.", and its scheduled sends for them stop working; its rows were wrong before | Nothing; if somebody needs the report, make the field visible to them or take the filter out |
| **Pipeline by stage, Where deals get stuck, Lead groups over time and Leads being missed** are closed to people from whom the stage or the lead's status is hidden, and so are stage widgets on their dashboards | Nothing; look at permission templates that hide Stage if somebody misses a report |
| **"On" a day in a condition works** ("Is" with a date in automations). It never matched before, so a points rule, commission rule or automation that uses it can begin to act | Before the release, look for active rules and automations with "On" or "Is" and a date, and switch off what shouldn't start |
| **An automation whose "No" or "Else" path was deleted ends there.** People went down the other path before, so some messages stop | Look at automations with If/else and only one path |
| **Journeys start everybody who joins later.** People who joined earlier without getting a step are only counted; a button starts them | Decide per journey |
| **Messages and webhooks go out faster**; each campaign keeps its limit per minute | Nothing |
| **Admins get a daily notice** when three or more calls (and a fifth of all) couldn't be started | Open **Connection health** |
| **Phone numbers typed into names, companies and titles are hidden** for people who may not see numbers | Nothing |
| **Scheduled reports ask for approval again** when their view was changed after the approval | Approve once |
| **An application's owner** can be changed only by somebody with the "manage" right | Check the permission template of whoever hands applications over |
| **Automations from before December 2026** show the switch **Use up-to-date details**, off | Turn it on one by one after reading the conditions |
| **Opportunities show the student's name, phone and email** to everyone who can open the opportunity, also to roles without Leads; files of opportunities have two new columns, phone and email, and their Lead column is filled in for them too | Where that isn't wanted, hide Name, Phone and Email for **Lead** in the permission template of those people **before** the deploy (today a role without Leads doesn't see them) |
| **WhatsApp from an opportunity:** who can open an opportunity reads the student's whole WhatsApp chat, colleagues' messages included, and writes in it when they may change the opportunity. A role with Leads "none" that says nothing about Opportunities gets this too | Look at the roles that shouldn't: set Opportunities to "none" or "read" for them **before** the deploy |
| **Campaigns to opportunities:** a view with both tabs asks "Leads" or "Opportunities"; what is sent about an opportunity counts towards that lead's limits | Nothing to do; campaigns made before still go to leads |
| **A rejected template never sends,** also while "Send only approved templates" is off (SMS, older email campaigns, WhatsApp through another provider, automations) | Look for templates marked Rejected that are still in use; correct and save them, then choose the new version |

*Off until an admin sets it up:* targets and stage rules.

**Released together with it** (owner, 28 Dec 2026: "ok, single deploy"; migrations 0215 to 0218 in one deploy; rollback `sha-fa03a99`): the four additions of the finish and safety batch, MCP version 3, the automation triggers on an opportunity, the clean-up of ended imports, and the ring time of calls. The new job `communications.emailAlerts` must show in the worker's log. On a rollback nothing has to be removed: an older worker removes the schedule by itself.

*What people notice:*

| What changes | What to do |
|---|---|
| **Files of reports made in the report builder** wait for approval when a column is on the list in Settings › Export rules; only reports by an AI app did before | Tell whoever approves exports |
| **Super Admins get notices about email problems**, and the server check reports the urgent ones to Better Stack (`email:…`) | On the first day, look at Email health for old leftovers: each kind gives one notice |
| **Reports sorted by name** can have another order: names ending in a number were in the wrong place | Nothing |
| **Automations that start from an activity or a task on an opportunity** stay quiet until an admin publishes them again; this trigger never worked before | Look at the automations list: it shows which ones. Publish those that are still wanted |
| **An automation builder left open during the deploy** asks to reload before publishing | Reload |
| **Imports that failed, or were rejected or cancelled, more than 14 days ago** lose their stored rows within about six hours; their report stays | Nothing |

**Migration 0218 in the same deploy** (ring time of calls, 28 Dec 2026; approved by the owner that day; deployed 28 Dec 2026): one new empty column on `"TelephonyCallLog"`, no row changed. It has to run before the new version starts, as `deploy.sh` does: call updates fail without it. On a rollback the column can stay.

*Correct old calls from the phone system's list* (once, after that release; changes the production database, so only with the owner's yes to the preview). Save the list as CSV with the call IDs as text, copy it to the server, then:

```bash
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
FIX="node_modules/.bin/tsx scripts/ops/call-times-correction.ts"
# Preview; changes nothing. The column names are those of the file.
sudo $DC exec -T worker $FIX --workspace "<exact name>" --call-id "<column>" --talk "<column>" --ring "<column>" < calls.csv
# The same line with --apply before "< calls.csv" corrects the calls.
# Puts everything back (preview without --apply):
sudo $DC exec -T worker $FIX --workspace "<exact name>" --undo --apply < /dev/null
```

It prints counts and call IDs, never names or phone numbers. Take a backup first, and delete the file from the server afterwards.

**The release after `sha-2a316c8`** (recording player, fewer requests, built and deployed 28 Dec 2026 as `sha-5f881b7`; no migration, no new setting; rollback `sha-2a316c8`).

| What changes | What to do |
|---|---|
| **Recordings** open in a window from a speaker button, on answered calls only. All sound now comes through the server, up to 50 MB for each call; before, the browser opened the dialler's own link | Right after the deploy, play and download one real recording on the live CRM. If it can't be played, the window says why: note that sentence |
| **The incoming-call window** shows calls of the last five minutes only; closing it closes it in all tabs | Nothing; old unread calls stay in the notifications |
| **A change to a setup list** (statuses, fields, types, branding) can take up to a minute to show for other people's newly opened tabs | Nothing |

**The release with migrations 0220 to 0229** (portals, both builds, SMS providers, fields for applications; `96c24af`; all ten approved for production by the owner, 30 Dec 2026). Migration 0230 (lead sources) isn't in it.

- **Lead sources may already be on `main` by then:** put the server on this commit by name, `git fetch origin && git reset --hard 96c24af`, not on `origin/main`.

- The migrations make new tables and add empty columns; 0229 drops one unused index on `"CustomFieldValue"`. No existing record is changed.
- *Before the deploy, after the pull:* check the new Caddyfile in a throwaway container with made-up domains (it must end with "Valid configuration"):

  ```bash
  sudo docker run --rm -v "$PWD/deploy/vps/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
    -e APP_DOMAIN=app.example.com -e API_DOMAIN=api.example.com -e UNNATIVIDYA_DOMAIN=www.example.com -e ACME_EMAIL=ops@example.com \
    caddy:2.11.4-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  ```
- *After the deploy:* `deploy.sh` doesn't touch Caddy. Recreate it (`sudo $DC up -d --no-deps --no-build --pull never --force-recreate caddy`); the sites are away for a few seconds. Until then the CRM works as before, but a portal's payment windows and videos would be blocked.
- `FILE_SCANNER` stays empty until the scanner is set up in AWS (section 4): live portals take no files until then.
- New jobs: `portals.sweep` and `portalPayments.sweep`, every minute.
- Portals are off for every workspace until the Super Admin switches them on.
- *On a rollback* everything in the database can stay, and the older worker removes the two schedules by itself.

**All three together, `6778466`** (portals, lead sources, first contact; migrations 0220 to 0235, all approved for production by the owner; rollback `sha-3a1b4fa`). **Deployed 31 Dec 2026** as `sha-6778466e`; rehearsed the same evening ([LEDGER](../LEDGER.md)). Put the server on `6778466` by name. The steps are those of the portals release above: check the Caddyfile, build, `deploy.sh`, then recreate Caddy once (it also holds the line that phone and browser alerts need). More jobs than in that list: `firstCalls.advance` every 5 seconds, `bookings.sweep` and `adResults.sweep` every minute.

*What changes without anybody switching something on:* an API push for a lead that is there already answers 200 and updates it by the capture rules (it was the error 409); a form set to "Update" fills only empty fields at first, recognises people by phone too and starts "lead updated" automations; forms anybody can open never change or add a phone or email on a known lead; every form, ad, API push and chat leaves a "Lead capture" activity.

**Next: release A of the January 2027 audit** (not committed yet; one migration, 0236, which **needs the owner's own approval for production**; rollback `sha-6778466e`; no new setting). CRM, Caddy and the website; the Communications containers stay as they are. The repository is public, so deploy on the day it is pushed, as soon as CI is green.

- *Before the deploy, each with its own yes, all read-only:*
  - which workspaces have a retention rule, and what 0236 makes of it (periods under 365 days become 400; empty stays empty):

    ```sql
    select t.id, p."auditLogRetentionDays" as days, p."lastEnforcedAt" from "DataRetentionPolicy" p left join "Tenant" t on t.id = p."tenantId";
    ```
  - each workspace with a voice bot has the right phone country, and bots that call abroad: after the deploy a bot calls only the workspace's own country until other countries are added in the bot's Calling tab; waiting calls to other countries become "Not called";
  - whether a file `apps/unnatividya/.env` exists on the server (`ls`, never its contents): it no longer goes into the images;
  - no website admin uses a password of more than 200 characters.
- *After the pull, before the deploy:* check the new Caddyfile in a throwaway container (command in the portals release above; it must end with "Valid configuration").
- *Order:* build the CRM image, `deploy.sh`, then the website image and its container (no website migration), then recreate Caddy once. Recreate Caddy the same day: the smaller request limits are partly in it.
- The deploy can take up to two minutes longer when long jobs run: the worker finishes them first. Web's own clean stop works from the deploy after this one.
- *After the deploy:* health; a normal CRM sign-in, a normal website admin sign-in, one website enquiry; then requests that are too large, which must be refused:

  | Address | Body | Answer |
  |---|---|---|
  | CRM `/api/auth/login` | 2 MB | 413 |
  | CRM `/api/cases/x/attachments` and `/api/agency/x/uploads/y`, not signed in | 2 MB | 401 |
  | Website `/api/newsletter/unsubscribe` and `/api/admin/login/request` | 100 KB | 413 |

- *What changes without anybody switching something on:* messages and calls that a change made by an AI app would set off wait in AI requests until a person confirms them (Settings > AI apps and agents > Settings can allow them); a new phone number or email from an AI app always waits; bots stop at 600 minutes a day for the workspace (Voice bots > Limits); typed dates are read day first and an unreadable date is refused; leaving a support visit asks for the Super Admin's own two-factor code; counters of failed sign-ins start again once.
- *Later, each with its own yes:* four read-only checks for calls without a lead and for dates stored with day and month swapped (in the private audit folder); the rebuild rehearsal on a rented server.
- *On a rollback* migration 0236 can stay: the older version works on it; only saving an audit-log period under 365 days fails there. Put the older Caddyfile back with the older checkout.

### Communications containers
Deployed separately with `sudo deploy/vps/scripts/deploy-communications.sh <sha> --build` (built on the VPS from the same checkout; `--with-provisioner` includes the provisioner; `--allow-unready crm_ping` before the internal API is on). Running image: `unnatify-comm:sha-f99273c` (22 Dec 2026; previous `sha-f0458a2`). Settings in `deploy/vps/.env.communications` (from `communications.env.example`); secrets in `/opt/unnatify-secrets/comm/` (uid 10010, 0400) switched on by `COMM_*_HOST_FILE` lines in `.env`. Readiness: `readyz() { sudo $DC --profile comm exec -T "$1" node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"; }`. Credential check: `apps/communications/src/ops/credential-check.ts` in the container. Kill switches (T1–T13 in the archived P2/P3 runbook) include `COMM_SES_SEND_MODE=off`, `COMM_TENANT_SEND_ENABLED=false`, `COMM_TENANT_DISPATCH_ENABLED=false`, platform route back to SMTP in the P1-4.7 console, per-workspace routing, the platform emergency stop.

### Website
Separate image and database; follow [../unnatividya/UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#deploy). Website deploys also avoid the backup window.

## 3. Backups and restore tests

- **Nightly encrypted off-server backup** (`backup-offsite.sh`, `backup` compose service, phase B B1): `globals.sql`, `crm.dump`, `unnatividya.dump`, `files-in-s3.txt` (app files are in S3 since 13 Dec 2026, protected by bucket versioning) or a files tarball in local mode, `env.age` (without the master key or signing secret), `manifest.json`; each file `age`-encrypted, uploaded with SSE-KMS to `unnatify-crm-backups-433464105528` (Object Lock governance 30 days; backup IAM user can't delete). Last 2 sets also kept in `deploy/vps/backups/staging/`.
- **Weekly automatic restore test** (`backup-restore-test.sh`) into a throwaway PostgreSQL: checks tenants/users counts, applied migrations, sealed values open with the live keyring (canary key ids `k202612`, `legacyv1`). Latest reported: 21 Dec 2026 (set `daily/20261219T213001Z`): 3 tenants, 18 users, 206 migrations (latest 0206), 5 sealed values, 49 s.
- The restore test removes its throwaway container **and its data volume** (`docker rm -f -v`, fixed 25 Dec 2026, on the server since 27 Dec 2026). Before the fix every run left a restored copy of the database (about 700 MB) on the disk with no container attached; five such copies (13, 15 and 19 Dec) were removed by the owner on 25 Dec 2026. To check after the first run with the fix (Sunday 27 Dec, 04:30 IST): `sudo docker volume ls -qf dangling=true` should list nothing new (the six `vps_` volumes are never in that list while their containers exist).
- Pre-deploy backups `predeploy/<stamp>-<tag>` are taken by `deploy.sh`.
- Targets: RPO 24 h; RTO 4 h (target only — the timed rebuild rehearsal was skipped by the owner on 13 Dec 2026, risk accepted). Point-in-time recovery (WAL archiving) deferred until about 10 customers.
- Heartbeats to Better Stack (`BACKUP_HEARTBEAT_URL`, `RESTORE_HEARTBEAT_URL` in `.env.backup`) are set (22 Dec 2026); the Better Stack monitors and heartbeats are live — see [../runbooks/MONITORING.md](../runbooks/MONITORING.md).
- Not backed up on purpose: Redis, Caddy certificates, Docker images (built on the server), the keyring and other secret files, `.env.backup`, `.env.db-admin`, the `age` key, ml-service `scoring-models/` (gap: fix before model scoring is switched on).
- Details: [BACKUP_AND_RESTORE.md](../runbooks/BACKUP_AND_RESTORE.md); full rebuild: [REBUILD_ON_NEW_HOST.md](../runbooks/REBUILD_ON_NEW_HOST.md).

## 4. AWS

Account **433464105528**, region **ap-south-1**, CLI profile **`unnatify-production`** (never the laptop `default` profile, which is account 183631350701). AWS is closed for provisioning: every change needs explicit approval. Resources:
- S3: `unnatify-crm-backups-433464105528` (backups; Object Lock, SSE-KMS), `unnatify-crm-files-433464105528` (app files; versioning 30 days).
- IAM users: `unnatify-crm-backup`, `unnatify-crm-app-files`, `unnatify-prod-comm-send`, `unnatify-prod-comm-events`, `unnatify-prod-comm-provision` (+ managed policy `unnatify-prod-comm-provision-tenant-create`), `unnatify-prod-comm-send-tenant`.
- SES (production access; quota 50,000/24 h, 14/s; increase to 200,000/50 requested 16 Dec), native tenants `unnatify-platform` and per-workspace `unnatify-prod-tenant-*`, configuration sets `unnatify-prod-platform-*` / `unnatify-prod-tenant-*-tx|-mkt`; SNS `unnatify-ses-events` (SignatureVersion 2); SQS `unnatify-ses-events-queue`, DLQs `unnatify-ses-events-dlq`, `unnatify-prod-ses-sns-dlq`; alarms → SNS `unnatify-prod-alerts` (email confirmed).
- Budget: only "My Zero-Spend Budget" (USD 1) as of 13 Dec (adjust when the alert email is chosen).
- Read-only verification: `bash deploy/aws/p1/verify-event-pipeline.sh` (see `deploy/aws/p1/README.md`).
- Key rotation: AWS access keys every 90 days (G5 Q2). Comm keys due 13 Mar 2027 (send/events) and 15 Mar 2027 (provisioner, tenant sender); reminder 3 Mar 2027. Backup and app-files keys were also created 13 Dec 2026.

### Virus scanner for files from portals (prepared 30 Dec 2026; needs the owner's yes)

Until this is done, live portals take no files; everything else works. The scanner is AWS GuardDuty Malware Protection for S3 (owner, 29 Dec 2026). Price in Mumbai: $0.1125 per GB and $0.271 per 1,000 files, the first 1 GB and 1,000 files a month free.

1. AWS console, account 433464105528, region **ap-south-1**, GuardDuty › **Malware Protection for S3** › **Enable** (under "Protected buckets"). The rest of GuardDuty isn't needed.
2. Bucket `unnatify-crm-files-433464105528`. Prefix: "Objects beginning with a specific prefix", **`portals-incoming/`**. If `FILE_STORAGE_S3_PREFIX` is set in `deploy/vps/.env`, put that in front: `<prefix>/portals-incoming/`.
3. **Tag scanned objects: Tag objects.** The CRM reads this tag; without it every file stays "Checking".
4. Service access: **Create and use a new service role**. Then **Enable**, and wait until the bucket's status is "Active".
5. IAM user `unnatify-crm-app-files`: add `s3:GetObjectTagging` for that folder. Don't give it `s3:PutObjectTagging`, so the CRM's own key can't mark a file as clean.
6. VPS, `deploy/vps/.env`: `FILE_SCANNER=guardduty`, then start web and worker again.
7. Test on staging with a normal PDF (opens after a short "Checking") and the harmless EICAR test file (is refused).

To go back: empty `FILE_SCANNER` and start web and worker again; live portals then take no files.

## 5. Environment files

| File | Where | Used by | Notes |
|---|---|---|---|
| `deploy/vps/.env` | VPS only, from `.env.example` (`cp -n`, never overwrite) | every service in Compose | `APP_DOMAIN`, `API_DOMAIN`, `ACME_EMAIL`, database URLs (restricted `crm_app`), `JWT_SECRET`, `ML_SERVICE_SECRET`, `FILE_DOWNLOAD_SIGNING_SECRET`, `CRM_SECRET_KEYRING_HOST_FILE`, `SECRET_WRITE_FORMAT=v2`, `FILE_STORAGE_DRIVER=s3` + bucket settings, `MODEL_SCORING_ENABLED` (unset/false), comm switches (`COMM_INTERNAL_API_ENABLED`, `COMM_TENANT_DISPATCH_ENABLED`, `COMM_PROVISIONING_API_ENABLED`, `COMM_CLICK_TRACKING`, `PLATFORM_AUTH_EMAIL_ROUTE`, `PLATFORM_INVITATION_EMAIL`), `COMM_*_HOST_FILE` lines, `TENANT_CUSTOM_DOMAINS_ENABLED=true` (also switches on the addresses of portals), `FILE_SCANNER` (empty until the virus scanner is set up, section 4), `SYSTEM_SMTP_*` (SMTP rollback path), Sentry DSN, voice-bot secret, website settings (`UNNATIVIDYA_*`, `GROQ_API_KEY`/`GROQ_MODEL` for the website). The master key `MARKETPLACE_SECRET_ENCRYPTION_KEY` was **removed** in G5 step 4 (it lives only in the keyring) |
| `deploy/vps/.env.communications` | VPS | comm containers | from `communications.env.example`: `COMM_SERVICE_ENABLED`, `COMM_EVENTS_ENABLED`, `COMM_SES_SEND_MODE=live`, `COMM_SES_LIVE_CONFIRM`, `COMM_DISPATCH_WORKLOADS=auth,interactive,transactional,campaign`, `COMM_TENANT_SEND_ENABLED`, `COMM_TENANT_PROVISIONING_ENABLED`, `COMM_TENANT_CONFIGURATION_SETS_ENABLED`, account/topic/queue, Reply-To (empty until `support@unnatify.com` exists) |
| `deploy/vps/.env.backup` | VPS, root 600 | `backup` service | from `backup.env.example`: bucket, backup IAM key, `age` recipient, heartbeat URLs |
| `deploy/vps/.env.db-admin` | VPS, root 600 | `migrate`, backups | from `db-admin.env.example`: `crm_admin` / `crm_owner` URLs |
| `/opt/unnatify-secrets/crm/*` | VPS, root-only folder | web, worker | `secret_keyring`, optional `aws_app_files`, `comm_signing_keys` (uid 1001) |
| `/opt/unnatify-secrets/comm/*` | VPS, root-only folder | comm containers | AWS key files with `.created` dates, DB/Redis URLs, signing keys (uid 10010) |
| `crm/.env` / `.env.local` | laptop | local dev | dev placeholders; production start refuses them (use scratch launch scripts with test values) |
| `apps/unnatividya/.env` | laptop | website dev | see website doc |
| `ml-service/.env.example` | template | ml-service dev | reads the CRM `.env` in dev |

`npm run env:check` (`scripts/check-env-documented.js`) verifies every setting the code reads is documented (70 CRM + 30 service settings on 16 Dec). On the VPS, `sudo python3 deploy/vps/scripts/check-upgrade-env.py` checks secret files, modes, rotation dates (warns from day 80) and shared values without printing any value.

### Removing the old SMTP account (prepared 29 Dec 2026; needs the owner's yes, from 30 Dec 2026)

Password-reset links, invitations and two-step verification notices go through SES since 16 Dec 2026. The platform's own SMTP account (`SYSTEM_SMTP_*`) was kept for 14 days as the way back (P1 Q7). This takes it off the server. It doesn't touch the SMTP connectors of workspaces (Settings › Integrations) or the website's own email settings. Do it after the release that contains this section, outside 02:30–04:00 IST; web and worker restart, about a minute.

1. **Check first.** Both lines must say `intent`, and Platform admin › Communications › Platform email must show "Current route: SES". If not, stop here.

   ```sh
   cd /opt/unnatify-crm
   DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
   sudo $DC exec -T web printenv PLATFORM_AUTH_EMAIL_ROUTE PLATFORM_INVITATION_EMAIL
   ```

2. **Take the lines out** (a copy of the file stays beside it, readable by root only, never in Git), and restart. The last command prints 0.

   ```sh
   sudo sed -i.before-smtp-removal -E '/^(SYSTEM_SMTP_[A-Z]+|SYSTEM_EMAIL_FROM)=/d' deploy/vps/.env
   sudo chmod 600 deploy/vps/.env.before-smtp-removal
   sudo $DC up -d --no-deps --no-build --pull never --force-recreate --wait web worker
   sudo $DC exec -T web sh -c 'env | grep -c "^SYSTEM_SMTP_"'
   ```

3. **Check after.** `curl -s https://app.unnatify.com/api/health` is ok; "Forgot password?" on the sign-in page sends you a link; the Platform email page says "SES is the only route".
4. **A few days later:** `sudo rm deploy/vps/.env.before-smtp-removal` (it holds secrets), and close the mail account or change its password at the mail provider. First make sure nothing else uses that account, such as the website.

**Way back:** put the removed lines back into `deploy/vps/.env` from the copy and repeat the restart. Don't copy the whole old file over the new one after a later deploy: it also holds the version number.

**Later, in code (needs a migration, so its own approval):** remove the SMTP branch itself and the routes `SMTP` and `SES_CANARY`, whose name is still the default of the settings row.

## 6. Emergency switches

- **Module emergency suspension** (any module, one or all tenants), even without the UI: `EMERGENCY="$DC run --rm --no-deps worker npx tsx scripts/module-emergency.ts"`; always `--dry-run` first; `--actor <active platform admin email> --reason "<incident>"`; `suspend` / `lift` restore each tenant's previous status; new tenants don't inherit a suspension (re-run). Details: [../crm/modules/platform-admin.md](../crm/modules/platform-admin.md).
- **Communications emergency stop:** Platform admin › Communications › Controls (typed confirmation, reason); platform auth mail continues.
- **Platform email route:** P1-4.7 console (SES ↔ SMTP; switching back cancels queued SES intents). Once the SMTP account is removed (section 5), SES is the only route and the console offers no other.
- **Workspace email routing:** Platform admin › Email routing (LEGACY / SES_CANARY / SES / BLOCKED; Unnati Vidya rollback allowed until 29 Dec 2026 23:39 IST).
- **Custom domains:** `TENANT_CUSTOM_DOMAINS_ENABLED=false` + recreate web.
- **Voice bots:** module off by default; disable per workspace.
- **Voice-bot container release:** `deploy.sh` does **not** rebuild the voice-bot service (its Compose entry has no image tag). After a release that changes `voice-bot/`, rebuild and restart it on its own, outside 02:30–04:00 IST: `sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build voice-bot` then `sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-deps voice-bot`, then check `ps voice-bot` shows healthy. Calls in progress drop when it restarts. Rollback: put the previous release back in the checkout (the owner's usual git step) and run the same two commands. The voice-bot `/health` is internal only; the public `/voice-bot/health` 404 is expected.
- **Model scoring:** `MODEL_SCORING_ENABLED` unset (off).

## 7. Monitoring

- `/api/health` (database, redis, worker, version). `deploy/vps/scripts/healthcheck.sh`.
- Sentry (hosted) for web, worker and browser: user id only, and emails, phone numbers and tokens masked in the error texts (locally tested 29 Dec 2026). Alert rules: [MONITORING.md](../runbooks/MONITORING.md) section 5, set by the owner in Sentry.
- Platform admin: Module Health, Email health (heartbeats, queue ages, quota headroom, quarantine/DLQ jobs, stuck UNKNOWN/manual-decision counts, credit reconciliation, per-tenant route and reputation).
- AWS CloudWatch alarms for SES bounce/complaint rates, queue age and DLQs → email.
- **Ops check and alerts (B3-0/1/2, deployed in `f99273c` and installed 22 Dec 2026; alerts proven):** `deploy/vps/scripts/ops-check.sh` every 5 minutes from root cron; one heartbeat to Better Stack (D3) with short reasons on failure; restarts `web`/`worker` once after 3 unhealthy checks (never postgres, redis, caddy or the comm containers); app numbers from `scripts/ops/ops-metrics.ts --check` in the worker container (since 28 Dec 2026, locally tested, also urgent email problems). Owner setup, install, proof and the meaning of every reason: [runbooks/MONITORING.md](../runbooks/MONITORING.md).
- **Container limits and PostgreSQL tuning (B2-2, built 22 Dec 2026, **deployed and applied** 22 Dec in `f99273c`; swap 4 GB on):** every service in `docker-compose.yml` rotates logs (10 MB × 5) and has a memory limit; PostgreSQL `mem_limit` 5g (no swap, `oom_score_adj -500`) with tuned flags (`shared_buffers=1536MB`, `max_connections=150`, …); Redis `--maxmemory 512mb --maxmemory-policy noeviction`; web/worker 2g with `NODE_OPTIONS=--max-old-space-size=1536`. Adjusted to the 22 Dec B2-1 baseline (website 1536m, voice bot 2g, PostgreSQL reservation 2g); images pinned to PostgreSQL 16.14, Redis 7.4.9 (both Redis services), Caddy 2.11.4. Applying them restarts PostgreSQL and Redis once (a short outage): see §1.2.
- Still not built (phase B B3): Caddy access logs with 180-day shipping (B3-4), breach runbook (B3-5).

## 8. Third-party setup still to provide (from the archived setup guide)

Items the owner provides when the related work starts (step-by-step instructions in `docs-archive/crm-repo/docs/SETUP_REQUIREMENTS_GUIDE.md`):
- Messaging Channels: India DLT registration (SMS), SMS provider test accounts (MSG91, Gupshup, Twilio, Exotel, Kaleyra), Meta WhatsApp Cloud API app or BSP accounts.
- Payment gateways (Razorpay, Cashfree, PayU, Stripe, Juspay) test accounts.
- Platform OAuth apps for connectors (Google, Microsoft 365, Meta, LinkedIn, Google Ads, Slack, Teams/Chat, Zoom/Calendly, accounting, e-signature, storage/SSO, automation platforms) and workspace test accounts (lead sources, telephony, KYC, data quality, BI, education systems, DigiLocker).
- Voice bots: a CRM-only Groq account, Google Cloud Text-to-Speech project with a ₹1 budget alert, Azure Speech F0, Plivo India KYC and a normal-series number, and (decision 36, 22 Dec 2026) a Sarvam account with an API subscription key for bots set to hear callers with Sarvam; keys entered in the CRM (never in chat).
- Website: Search Console / Bing ownership, production Groq key, ZeptoMail.

## Older sources

`VPS_DEPLOYMENT.md` (first-install/wipe runbook, historical), `VPS_UPGRADE_2026_09.md` (9c3b95f upgrade, historical), `VPS_MODULE_EMERGENCY.md`, `SETUP_REQUIREMENTS_GUIDE.md`, `19_ENV_FILES_REFERENCE.md`, `08`–`11` VPS migration docs, `phase-b/b1`–`b3`, `PHASE_B_PLAN.md`, `communications-p1/RELEASE_RUNBOOK.md`, `communications-p2/RELEASE_RUNBOOK_P2_P3.md`, `communications-p1/p1-5-aws-runbook.md`, `deploy/vps/README.md` (kept, refreshed), memory `aws-accounts`.
