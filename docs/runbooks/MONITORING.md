# Monitoring and alerts (phase B B3-0, B3-1, B3-2)

Built 22 Dec 2026; **installed and proven 22 Dec 2026** (Better Stack: App up and API up keyword monitors on `/api/health` with certificate expiry at 14 days, since the free plan has no separate SSL monitor type; heartbeats Ops check, Nightly backup, Weekly restore test; `.env.ops` and `.env.backup` set; cron `*/5` and logrotate in place; first scheduled run `ok` 06:55 UTC; missed-heartbeat and test alerts arrived by email and push). Owner decisions: **D3 = Better Stack (Uptime)**, **D4 = email to the owner and one named technical contact, plus phone-app push for "CRM down" and "Backup failed"** (13 Dec 2026).

**Design:** the monitor delivers alerts, not the server. The server only pings heartbeat URLs, so if the server dies the heartbeats stop and Better Stack alerts on its own. No mail or WhatsApp credentials live on the VPS for alerts.

What runs where:
- **Better Stack:** the outside checks (app up, certificates) and three heartbeats (ops check, nightly backup, weekly restore test).
- **VPS, root cron every 5 minutes:** `deploy/vps/scripts/ops-check.sh`. It checks disk, memory, container health, PostgreSQL connections and long transactions, Redis memory, clock sync, and the app's queue/outbox numbers (`scripts/ops/ops-metrics.ts --check`, run inside the worker container). Then it sends one heartbeat: fine, or `/fail` with short reasons such as `disk:/:91%; container:worker:unhealthy`. Reasons never contain personal data.
- **Restart rule:** if `web` or `worker` is unhealthy for 3 checks in a row (15 minutes), the script restarts that one container once and reports `restarted:<service>`, so a person still hears about it. PostgreSQL, Redis, Caddy and the Communications containers are never restarted automatically.

## 1. Better Stack setup (owner, about 30 minutes, browser)

1. Sign up at Better Stack (Uptime). Confirm the free-tier limits cover the monitors below.
2. **On-call / alert routes (D4):** add yourself and the technical contact by email. Install the Better Stack phone app and turn on push for the "App up" monitor and the "Nightly backup" heartbeat.
3. Create the monitors:

| Monitor | Type | Target / period | Alert when |
|---|---|---|---|
| App up | Keyword (HTTP) | `https://app.unnatify.com/api/health`, every 1 min, India/Asia region if offered; keyword `"status":"ok"` | status ≠ 200 or the keyword is missing, confirmed over 3 checks |
| App TLS | SSL expiry | `app.unnatify.com` and `api.unnatify.com` | under 14 days left |
| Ops check | Heartbeat | period 5 min, grace 10 min | missed, or a `/fail` ping (the body carries the reasons) |
| Nightly backup | Heartbeat | period 24 h, grace 3 h | missed or `/fail` |
| Weekly restore test | Heartbeat | period 7 days, grace 12 h | missed or `/fail` |
| Website up (optional) | Keyword (HTTP) | `https://unnatividya.com` | your choice; read-only |

4. Copy each heartbeat URL **only into the VPS files below**. Never paste a heartbeat URL into chat, a ticket or the repository: anyone holding it can silence or fake an alert.

## 2. Install on the VPS (owner, after the release that contains `ops-check.sh`)

```sh
cd /opt/unnatify-crm
# heartbeat for the ops check (paste the URL at the editor; mode 600)
sudo cp deploy/vps/ops.env.example deploy/vps/.env.ops
sudo chmod 600 deploy/vps/.env.ops
sudo nano deploy/vps/.env.ops          # set OPS_HEARTBEAT_URL=
# backup and restore heartbeats (already supported by the backup scripts)
sudo nano deploy/vps/.env.backup       # set BACKUP_HEARTBEAT_URL= and RESTORE_HEARTBEAT_URL=
# first run by hand: Better Stack should show a green ping for "Ops check"
# (< /dev/null: the f99273c script otherwise stalls 60 s per container step when run from a terminal; fixed after f99273c)
sudo deploy/vps/scripts/ops-check.sh < /dev/null
sudo tail -n 5 /var/log/unnatify-ops-check.log 2>/dev/null || true
```

The first manual run prints `ok`, or `problems: …` with the reasons. Fix or explain every reason before installing the cron line. A reason that's expected for now can be raised in `.env.ops`; the possible limits are listed in `deploy/vps/ops.env.example`.

Install the cron line (root):

```sh
echo '*/5 * * * * root /opt/unnatify-crm/deploy/vps/scripts/ops-check.sh >> /var/log/unnatify-ops-check.log 2>&1' | sudo tee /etc/cron.d/unnatify-ops-check
sudo chmod 644 /etc/cron.d/unnatify-ops-check
```

Log rotation for the check's own log:

```sh
printf '%s\n' '/var/log/unnatify-ops-check.log {' '  weekly' '  rotate 8' '  compress' '  missingok' '  notifempty' '}' | sudo tee /etc/logrotate.d/unnatify-ops-check
```

## 3. Prove the alerts arrive (owner, once)

- **Heartbeat missed:** `sudo mv /etc/cron.d/unnatify-ops-check /root/` for 15 minutes. An alert should reach you by email and push. Then move it back.
- **Failure reason:** create a large file to push the disk over the warning level for one run (`sudo fallocate -l <size> /tmp/fill`), run `sudo deploy/vps/scripts/ops-check.sh`, confirm the red alert shows `disk:/:…%`, then `sudo rm /tmp/fill`.
- **App down:** don't stop the app for this. Check that the "App up" monitor's recent results are green, then use Better Stack's "Send test alert" to confirm the email and push arrive.

Record the date of each check in `docs/LEDGER.md`, without the URLs.

## 4. What each reason means

| Reason | Meaning | First thing to look at |
|---|---|---|
| `disk:<mount>:<pct>%` | disk use above `OPS_DISK_WARN_PCT` (80) | `df -h`, `docker system df`; old images (`docker image prune` only with care: keep the rollback images) |
| `memory:available<…MB(…MB)` | MemAvailable below 750 MB | `docker stats --no-stream` |
| `container:<svc>:<state>` | a service stopped, missing or unhealthy | `docker compose ps`, `docker compose logs --tail 100 <svc>` |
| `restarted:web` / `restarted:worker` | restarted after 15 minutes unhealthy | the container's logs before the restart |
| `db:connections:<pct>%` | PostgreSQL connections above 80% of `max_connections` | `select usename, application_name, state, count(*) from pg_stat_activity group by 1,2,3` |
| `db:long-transactions:<n>` | transactions running over 5 minutes | `pg_stat_activity` where `xact_start` is old |
| `redis:memory:<pct>%` | Redis above 80% of `maxmemory` (once B2-2 sets one) | `redis-cli info memory` |
| `clock:not-synchronised` | NTP not in sync (CERT-In needs synced clocks) | `timedatectl`; install/enable `chrony` |
| `worker:stale` / `worker:unknown` | worker heartbeats older than 3 minutes | worker logs; Redis |
| `queue:<class>:waiting>500` / `failed>50` | a job queue backing up or failing | Platform admin › Module health |
| `outbox:overdue>50` | legacy message queue not leaving | Platform admin › Email health; worker logs |
| `webhook-outbox:overdue>50` | webhook deliveries stuck | Settings › Integrations › Webhooks › Deliveries |
| `platform-alerts:backlog>25` | in-app platform alerts not delivered | worker logs |
| `comm:<svc>:not-ready:<check>=<code>` | a Communications container's /readyz fails, e.g. `tenant_sender=SES_ACCESS_DENIED` (the whole tenant sender is paused; it retries itself, 5 min doubling to 60 min) | `docker compose --profile comm logs --tail 100 <svc>`; Platform admin › Email health |
| `comm:communications-sender:workspaces-paused:<n>` | n workspaces' SES setup failed (missing SES tenant, configuration set or MAIL FROM); only their mail waits, retried by itself | sender logs `ses_tenant_workspace_paused` (the SES tenant id); that workspace's Email domains page |
| `email:service-silent` / `email:part-silent` | the email service, or the part that sends, hasn't reported in for 5 minutes | `docker compose --profile comm ps`, then its logs |
| `email:sending-paused` | Amazon refused the last emails because the whole account is paused, and has accepted none since | the account in the Amazon SES console |
| `email:sign-in-waiting` / `email:email-waiting` | sign-in or workspace email has waited 15 minutes or more, or sign-in email ran out of time before it could leave | Platform admin › Email health; sender logs |
| `email:state-unreadable` | the CRM's database user may not read the email service's own tables (`comm`), so it can't tell whether the service runs | the database rights of the CRM's user; Platform admin › Email health |
| `email:limit-near` | 95% or more of the emails allowed in 24 hours are used | Platform admin › Email health; hold back campaigns |
| `dead-letters-24h>20` | many jobs failed for good in 24 h | Platform admin › Module health |
| `metric:<name>:unreadable`, `db:unreadable`, `redis:unreadable`, `metrics:unavailable` | the check couldn't read a number (treated as a problem, never as healthy) | the service in question |

**Lines in the web container's log worth knowing** (since release B of the audit, no alert of their own):

| Line | Meaning |
|---|---|
| `signed_out_ceiling` | one connection sent more requests in a minute than somebody without a sign-in may; it got 429. Many such lines: [UNDER_ATTACK.md](UNDER_ATTACK.md) |
| `SLOW_REQUEST` | a route on the shared frame took over 2 seconds; the line has the address without ids and the time |

**Switching the email service off on purpose:** its last heartbeats stay in the table `comm.service_heartbeat`, so `email:service-silent` keeps coming, and Super Admins get a notice every 24 hours, until it runs again or those rows are removed. Expect it for a planned stop; for good, remove the rows (a production database change: the owner's approval first).

## 5. Sentry (errors inside the app)

**What is sent.** Errors of the web server, the worker and the browser, when `SENTRY_DSN_WEB` / `SENTRY_DSN_WORKER` are set. No cookies, request bodies, IP addresses or console lines; the person only as an id. Since the release after `sha-5f881b7` (task B3-3) the texts of an error are masked too, before they leave: email addresses become `[email]`, phone numbers (8 or more digits) `[phone]`, long tokens `[token]`, and the part of a web address after `?` is left out, because a search for a name is in it. Record ids, dates, status codes and constraint names stay readable. **A name inside an error's own text can't be recognised**, so it isn't masked. Code: `src/lib/log-redaction.ts` (`redactPersonalData`, `redactSentryEvent`); test: `tests/error-reporting-scrub.test.ts`. The server's own log lines aren't changed by this; they stay on the server.

**Alert rules (owner, once, in Sentry's website; about 10 minutes).** For each of the two projects (web, worker): Alerts › Create alert › Issues, then two rules, both sent by email to the people who get the Better Stack alerts (D4):

| Rule | When | Repeat |
|---|---|---|
| New error | a new issue is created, or a resolved one comes back | at most once every 30 minutes per issue |
| Many errors | one issue is seen more than 20 times in 10 minutes (or the nearest time Sentry offers) | at most once every 60 minutes per issue |

Use Sentry's "Send test notification" on each rule and note the date in `docs/LEDGER.md`.

**Also check in each project's settings, under Security & Privacy:** "Data Scrubber" and "Prevent Storing of IP Addresses" are on. They are a second net; the masking above doesn't depend on them.

## 6. Not built yet (phase B B3)

- B3-4 Caddy access logs with 180-day shipping to S3 (CERT-In).
- B3-5 incident and breach runbook.

See `docs/crm/BACKLOG.md` §3.
