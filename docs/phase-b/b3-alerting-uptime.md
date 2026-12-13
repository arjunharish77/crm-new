# Phase B: Section B3, alerting, uptime and logs

> **Plan only.** Nothing in this file has been built. Index: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md). "Amended after owner decision" blocks override the text below them.

## Section summary

Today nothing tells anyone that the CRM is down, the worker has stalled, the disk is filling, a certificate is expiring or last night's backup failed. Sentry reports exceptions, and only when a DSN is set. This section adds:
- an **external** uptime monitor that also receives heartbeats from the server, so a dead server still raises an alarm;
- a 5-minute server check that sends one heartbeat when everything is within limits, and a failure with a short reason when it isn't;
- a restart of web or worker after they stay unhealthy;
- privacy-safe Sentry;
- HTTP access logs kept 180 days in India (CERT-In);
- an incident and breach runbook.

**Design principle: alerts are delivered by the monitor, not by the server.** The server only pings heartbeat URLs. If the server is dead, the heartbeat stops and the monitor alerts by itself. No SMTP or WhatsApp credentials are needed on the VPS for alerts. The monitoring service is **owner decision D3**, and where alerts go is **D4** (index §6).

**Findings re-checked against the current code (2026-12-13):**

| Finding | Still true? | Evidence |
|---|---|---|
| OPS-3: no alerting beyond Sentry; Sentry optional | **Yes.** `settings-check.ts` only warns when `SENTRY_DSN_WEB`/`_WORKER` are missing. No uptime check, heartbeat alert, disk, database, certificate or backup-age alerting exists. | `src/lib/server/settings-check.ts:29-30`; `src/lib/server/error-reporting.ts` |
| Unhealthy containers aren't restarted | **Yes.** `restart: unless-stopped` doesn't act on a failing healthcheck. Healthchecks exist on web (`/api/health`) and worker (heartbeat file < 2 min). | `deploy/vps/docker-compose.yml` |
| OPS-8: exception messages reach Sentry unscrubbed | **Yes.** `scrubEvent` removes cookies, bodies, query strings, headers and console breadcrumbs, but not `exception.values[].value` or `message`. PostgreSQL unique-violation and provider errors can contain emails and phone numbers. Sentry is US-hosted (LEGAL-12). | `src/lib/server/error-reporting.ts` (`scrubEvent`) |
| LEGAL-9: no HTTP access logs; nothing kept 180 days; no breach runbook | **Yes.** The Caddyfile has no `log` directive. Container logs are local only, and rotation was manual until B2-2. `docs/` has no breach or CERT-In runbook. | `deploy/vps/caddy/Caddyfile`; `/usr/bin/grep -rli "CERT-In\|breach" docs` → plans only |
| **Already done:** a health summary for Docker and deploys | `/api/health` returns `status` (`ok` / `degraded` / `down`), `database`, `redis`, `worker` (heartbeat freshness for 4 queue classes) and `version`, with 503 when the database is down. Platform-admin detail lives at `/api/platform-admin/health`. Reused, not changed. | `src/app/api/health/route.ts`, `src/lib/server/system-health.ts` (`healthSummary`, `workerHeartbeats`, `queueCounts`, `failedJobsLastDay`) |
| **Already done:** in-app platform-admin alerts | The A03 durable platform-alert outbox (`DomainEventOutbox`, job `notifications.processPlatformAlerts`) delivers in-app notifications to platform admins for usage and trial events. B3 **reuses it only by measuring its backlog**. It doesn't add new event types (Communications owns that contract). | `src/lib/server/platform-alert-outbox.ts`; [B04 design](../communications-phase-0/B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) |
| **Already done:** request ids in logs and Sentry | Kept. | `src/proxy.ts` (`requestIdFor`) |
| **Already done:** Docker log rotation | **Done by B2-2** (`x-logging` on every service). | B2-2 |

**Effort:** about 2.5 developer-days, plus about 1 hour of owner time for B3-0.

**Order:** B3-0 (owner) and B3-1 can start together. B3-2 needs B3-1. B3-3 and B3-5 are independent. B3-4 needs B1-1 (the S3 CLI) and B2-2 (log driver).

**Task list**
- B3-0 Owner setup: the monitor account, HTTP checks, heartbeats and alert routes (no code)
- B3-1 `scripts/ops/ops-metrics.ts`: queue, outbox and worker numbers with a threshold check (OPS-3)
- B3-2 `ops-check.sh`: 5-minute host check, heartbeat, and a restart after repeated unhealthy checks (OPS-3)
- B3-3 Sentry: scrub personal data from exception text, plus alert rules (OPS-8)
- B3-4 Caddy access logs, plus nightly shipping of access and app logs to S3 for 180 days; clock-sync check (LEGAL-9)
- B3-5 Incident and breach runbook (LEGAL-9)

---

### Task B3-0: Owner setup: monitor, checks, heartbeats, alert routes (no code)

**Why:** The monitor lives outside the VPS by design. Only the owner can create the account and choose who gets woken up.

**Steps (written by the implementer into `docs/runbooks/MONITORING.md` §1; the owner runs them; the account per D3, the routes per D4):**

| Monitor | Type | Target / period | Alert when |
|---|---|---|---|
| App up | HTTP keyword | `https://app.unnatify.com/api/health`, every 1 min, from an India/Asia region if offered | status ≠ 200, or the body lacks `"status":"ok"` for 3 checks |
| App TLS | SSL expiry | `app.unnatify.com` and `api.unnatify.com` | under 14 days |
| Ops check | Heartbeat | from B3-2, period 5 min, grace 10 min | missed, or a `/fail` ping (the body carries the reason) |
| Nightly backup | Heartbeat | from B1-2, period 24 h, grace 3 h | missed or `/fail` |
| Weekly restore test | Heartbeat | from B1-3, period 7 d, grace 12 h | missed or `/fail` |
| Website up (optional) | HTTP | `https://unnatividya.com/api/health` | owner's choice. It's read-only and doesn't touch the website |

The heartbeat URLs go into `deploy/vps/.env.backup` (`BACKUP_HEARTBEAT_URL`, `RESTORE_HEARTBEAT_URL`) and `deploy/vps/.env.ops` (`OPS_HEARTBEAT_URL`; mode `0600`, git-ignored by `.env*`). **Never paste them into chat.**

**Sentry (if the DSNs are set):**
- an alert rule "new issue" plus "issue frequency > 20 in 10 min", for both projects, to the D4 route;
- data region: note where the project lives; LEGAL-12 lists it as a sub-processor.

**Verify (owner):** pause the ops-check heartbeat for 15 minutes, or stop its cron, and confirm the alert arrives on the D4 route. Then resume it.

---

### Task B3-1: `scripts/ops/ops-metrics.ts`, queue, outbox and worker numbers with a threshold check (fixes: OPS-3)

**Why:**
- A stuck worker silently stops campaigns, imports and scheduled reports.
- A growing outbox means messages aren't leaving.

These numbers already exist inside the app (`system-health.ts`), but nothing outside the app reads them. The host check needs them **without** opening a new HTTP endpoint.

**Files:**
- Create: `scripts/ops/ops-metrics.ts`. It runs inside the **worker** container (`docker compose exec -T worker node_modules/.bin/tsx scripts/ops/ops-metrics.ts`), which already has `DATABASE_URL` and `REDIS_URL` and resolves `@/` imports through `tsx`, exactly as `scripts/worker.ts` does. It prints **one JSON line** and exits 0. Breaching a threshold isn't an error for this script; B3-2 decides.
- Create: `src/lib/server/ops-thresholds.ts`, a pure function plus defaults, unit-testable.
- Create: `tests/ops-thresholds.test.ts`.
- Read only: `src/lib/server/system-health.ts`. Import `workerHeartbeats`, `queueCounts` and `failedJobsLastDay`; don't change them.

**Interfaces:**
- **Output shape:**

  ```json
  {"worker":"ok","queues":{"realtime":{"waiting":0,"active":0,"delayed":0,"failed":0},…},
   "deadLetters24h":0,"outboxOverdue":0,"webhookOutboxOverdue":0,"platformAlertBacklog":0,
   "checkedAt":"…"}
  ```

- **Counts only. No row content, tenant name or recipient is ever selected.** The queries use `queryOneAsSystem` (a cross-tenant count, as `failedJobsLastDay` already does):
  - `outboxOverdue`: `CommunicationOutbox` rows `QUEUED` with a send time more than 15 minutes ago. **The implementer confirms the current column names in the latest migrations; Communications changed this table in 0165.**
  - `webhookOutboxOverdue`: the A3-10b automation webhook outbox (migration `0155_automation_webhook_outbox.sql`), rows due more than 15 minutes ago.
  - `platformAlertBacklog`: `DomainEventOutbox` rows of type `crm.platform_admin_notification.requested` in a non-final status older than 10 minutes. This uses the 0166 index.
- `evaluateOpsThresholds(metrics, thresholds = DEFAULT_OPS_THRESHOLDS)` → `{ ok: boolean, breaches: string[] }`. Each breach is a short reason with no personal data, such as `worker:stale`, `queue:operational:waiting>500`, `outbox:overdue>50`.
- **Defaults** (they live in code, so a change is reviewed):
  - worker not `ok`;
  - any queue `waiting > 500`, or `failed > 50`;
  - `deadLetters24h > 20`;
  - `outboxOverdue > 50`;
  - `webhookOutboxOverdue > 50`;
  - `platformAlertBacklog > 25`.

- [ ] **Step 1: failing test.** `tests/ops-thresholds.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { DEFAULT_OPS_THRESHOLDS, evaluateOpsThresholds } from "@/lib/server/ops-thresholds";

const healthy = {
  worker: "ok",
  queues: { realtime: { waiting: 0, active: 1, delayed: 0, failed: 0 }, operational: { waiting: 3, active: 0, delayed: 2, failed: 0 }, heavy: { waiting: 0, active: 0, delayed: 0, failed: 0 }, ml: { waiting: 0, active: 0, delayed: 0, failed: 0 } },
  deadLetters24h: 0, outboxOverdue: 0, webhookOutboxOverdue: 0, platformAlertBacklog: 0,
};

describe("ops thresholds (OPS-3)", () => {
  it("passes a healthy system", () => {
    expect(evaluateOpsThresholds(healthy)).toEqual({ ok: true, breaches: [] });
  });
  it("treats an unreadable number as a breach, never as healthy", () => {
    expect(evaluateOpsThresholds({ ...healthy, queues: { ...healthy.queues, ml: null }, outboxOverdue: null }).breaches)
      .toEqual(["queue:ml:unreadable", "metric:outboxOverdue:unreadable"]);
  });
  it("flags a stale worker", () => {
    expect(evaluateOpsThresholds({ ...healthy, worker: "stale" }).breaches).toContain("worker:stale");
  });
  it("flags a queue backlog with the queue name and no record data", () => {
    const result = evaluateOpsThresholds({ ...healthy, queues: { ...healthy.queues, operational: { waiting: 900, active: 0, delayed: 0, failed: 0 } } });
    expect(result.breaches).toEqual([`queue:operational:waiting>${DEFAULT_OPS_THRESHOLDS.queueWaiting}`]);
  });
  it("flags overdue outbox messages", () => {
    expect(evaluateOpsThresholds({ ...healthy, outboxOverdue: 51 }).breaches).toContain("outbox:overdue>50");
  });
});
```

  Run it. It fails: the module doesn't exist.

- [ ] **Step 2: implement** the threshold module, then the script. Wrap each query in a timeout, as `system-health.ts` does. A failed query yields `null` for that number, plus the breach `metric:<name>:unreadable`.
- [ ] **Step 3:** run the script against a **disposable migrated database** (index recipe) with a local Redis, or with `REDIS_URL` unset, in which case the worker shows as `unknown` and `queues` as null. Check the JSON shape.

**Verify:**
```zsh
npx vitest run tests/ops-thresholds.test.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  npx tsx scripts/ops/ops-metrics.ts
npx tsc --noEmit -p . --incremental false
```

**Manual check:** none (no UI).

---

### Task B3-2: `ops-check.sh`, 5-minute host check, heartbeat, and a restart after repeated unhealthy checks (fixes: OPS-3)

**Why:** Disk, memory, container health, PostgreSQL connections, long transactions, Redis memory and clock sync are only visible from the host. Turning them into one heartbeat keeps the monitor simple. A guarded restart covers the "hung but not crashed" case.

**Files:**
- Create: `deploy/vps/scripts/ops-check.sh` (bash, 3.2-compatible).
- Create: `deploy/vps/ops.env.example`, documenting `OPS_HEARTBEAT_URL` and optional overrides for `OPS_DISK_WARN_PCT` (80), `OPS_MEM_MIN_AVAILABLE_MB` (750), `OPS_DB_CONN_MAX_PCT` (80), `OPS_LONG_TX_SECONDS` (300) and `OPS_RESTART_AFTER` (3). Use this name, because `.env.ops.example` would be git-ignored.
- Create: `tests/ops-check-script.test.ts`, using `tests/helpers/shell-stubs.ts`.

**Interfaces:**
- Run by cron every 5 minutes: `*/5 * * * * root /opt/unnatify-crm/deploy/vps/scripts/ops-check.sh >> /var/log/unnatify-ops-check.log 2>&1`.
- State file `deploy/vps/backups/.ops-state`, holding a count of consecutive unhealthy checks per service. It sits in the git-ignored backups folder.
- **Checks**, each producing a breach string when it fails:
  1. `df -P /` and Docker's data root (`docker info -f '{{.DockerRootDir}}'`): `disk:<mount>:<pct>%` above the warning level.
  2. `MemAvailable` in `/proc/meminfo` under the minimum: `memory:available<…MB`.
  3. `docker compose ps --format '{{.Service}} {{.Health}}'` for postgres, redis, web, worker and caddy: a service not `healthy` (or not running) gives `container:<svc>:<state>`.
  4. PostgreSQL, through `docker compose exec -T postgres psql -U "${POSTGRES_ADMIN_USER:-$POSTGRES_USER}" -At`:
     - connections over `max_connections` × limit → `db:connections:<pct>%`;
     - `count(*) from pg_stat_activity where state <> 'idle' and xact_start < now() - interval '<n> seconds'` above 0 → `db:long-transactions:<n>`.
  5. Redis `used_memory` / `maxmemory` over 80% → `redis:memory:<pct>%`.
  6. `timedatectl show -p NTPSynchronized --value` ≠ `yes` → `clock:not-synchronised` (CERT-In requires synchronised clocks; chrony is installed by the runbook).
  7. B3-1's metrics: `docker compose exec -T worker node_modules/.bin/tsx scripts/ops/ops-metrics.ts`, then evaluate its JSON. The script prints the B3-1 breaches; to avoid parsing JSON in bash, add a `--check` flag to `ops-metrics.ts` that prints breaches one per line and exits 1 when any exist. **Add that flag in B3-1.**
- **Restart rule:** only for `web` and `worker`. After `OPS_RESTART_AFTER` consecutive `unhealthy` results, run `docker compose restart <svc>` **once**, record `restarted:<svc>` as a breach so a human hears about it, and reset the count. **Never restart postgres, redis or caddy automatically.** Don't mount the Docker socket into any container; the restart runs on the host.
- **Heartbeat:**
  - no breaches → `curl -fsS -m 10 --retry 2 "$OPS_HEARTBEAT_URL"`;
  - breaches → `curl … --data-raw "<breaches joined by ; , max 1 KB>" "$OPS_HEARTBEAT_URL/fail"`.
  - Always exit 0 when the heartbeat was sent, so cron doesn't spam mail.

- [ ] **Step 1: failing test.** `tests/ops-check-script.test.ts`, with stubs for `docker`, `df`, `curl` and `timedatectl`. `/proc/meminfo` can't be faked, so read it through `OPS_MEMINFO_FILE` (default `/proc/meminfo`), and point it at a temp file in the test. The cases:
  - all healthy → exactly one `curl` call, to the URL without `/fail`;
  - disk at 91% → a `/fail` call whose body contains `disk:/:91%`;
  - worker `unhealthy` on 3 consecutive runs → a `docker compose restart worker` call on the 3rd run and not before; `postgres unhealthy` never triggers a restart call;
  - a missing `OPS_HEARTBEAT_URL` → exit 2 with "OPS_HEARTBEAT_URL is required".

  Run it. It fails.

- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/ops-check-script.test.ts
bash -n deploy/vps/scripts/ops-check.sh
```

**Manual check (operator, deploy B-1):**
- run the script by hand: the monitor shows a green ping;
- run `fallocate -l <size> /tmp/fill` to push the disk over the warning level for one run: a red alert arrives on the D4 route; then `rm /tmp/fill`;
- install the cron line.

---

### Task B3-3: Sentry: scrub personal data from exception text; alert rules (fixes: OPS-8)

**Why:** Errors are the main alert signal from inside the app, but their text can carry a student's email or phone number to a US service. The fix belongs in the one `beforeSend` hook that web and worker already share.

**Files:**
- Modify: `src/lib/server/error-reporting.ts`. Extend `scrubEvent` to redact, in `event.message`, `event.exception.values[].value` and `event.extra` string values:
  - email addresses → `[email]`;
  - phone-like digit runs of 8 or more (with optional `+`, spaces or dashes) → `[phone]`;
  - long base64/hex tokens of 32 or more characters → `[token]`;
  - `Bearer …` → `Bearer [token]`.

  Export the pure `redactPersonalData(text: string): string`.
- Modify: the browser Sentry configuration, **only if** it doesn't already call `scrubEvent`. Find it with `/usr/bin/grep -rln "Sentry.init\|@sentry/nextjs" src instrumentation* sentry* 2>/dev/null`. If the browser goes through the project-locked tunnel (`src/app/api/monitoring/route.ts`), redact there instead.
- Create: `tests/error-reporting-scrub.test.ts`.
- Modify: `docs/runbooks/MONITORING.md` §Sentry (alert rules from B3-0).

- [ ] **Step 1: failing test.**

```ts
import { describe, expect, it } from "vitest";
import { redactPersonalData, scrubEvent } from "@/lib/server/error-reporting";

describe("Sentry personal-data scrubbing (OPS-8)", () => {
  it("redacts emails, phone numbers and tokens in text", () => {
    const text = 'duplicate key value violates unique constraint "Lead_email_key": (email)=(priya.k@example.in) phone +91 98765 43210 token 3f9a0c1e2b7d4e6f8a9b0c1d2e3f4a5b';
    expect(redactPersonalData(text)).toBe('duplicate key value violates unique constraint "Lead_email_key": (email)=([email]) phone [phone] token [token]');
  });
  it("scrubs exception values and the message", () => {
    const event: any = { message: "send to a@b.co failed", exception: { values: [{ type: "Error", value: "SMTP 550 rcpt <a@b.co>" }] } };
    const out = scrubEvent(event);
    expect(out.message).toBe("send to [email] failed");
    expect(out.exception.values[0].value).toBe("SMTP 550 rcpt <[email]>");
  });
  it("keeps ids, request ids and short numbers readable", () => {
    expect(redactPersonalData("lead 7c1d… request req_12345 status 503")).toBe("lead 7c1d… request req_12345 status 503");
  });
});
```

  Run it. It fails: `redactPersonalData` doesn't exist.

- [ ] **Step 2: implement.** Keep every existing scrub step and the `dataCollection` options unchanged.

**Verify:**
```zsh
npx vitest run tests/error-reporting-scrub.test.ts
npx vitest run   # full suite: other tests import error-reporting
npx eslint src/lib/server/error-reporting.ts tests/error-reporting-scrub.test.ts
```

**Manual check:** with a test DSN set locally, throw an error containing an email from a scratch route. Sentry shows `[email]`. Remove the scratch route afterwards.

---

### Task B3-4: Caddy access logs, plus 180-day log shipping to S3; clock-sync check (fixes: LEGAL-9 part)

**Why:**
- CERT-In's April 2022 directions require keeping ICT logs for 180 days in India and reporting certain incidents within 6 hours.
- Without access logs, the scope of a breach can't be measured, so every customer would have to be told.
- The backup bucket is already in Mumbai, with a `logs/` lifecycle of 180 days (B1-0), so no new provider is needed.

**Files:**
- Modify: `deploy/vps/caddy/Caddyfile`, **CRM site block only**. Add:

  ```caddy
  log {
      output file /data/logs/crm-access.log { roll_size 50MiB  roll_keep 10 }
      format filter {
          wrap json
          fields {
              request>uri query { delete * }   # no query strings: unsubscribe/public tokens and emails stay out of logs
              request>headers delete
              request>tls delete
          }
      }
  }
  ```

  It keeps the IP, method, path, status, duration and `X-Request-Id`. The `/data` volume (`caddy-data`) already exists. **The implementer checks the filter syntax against the pinned Caddy version** (`caddy validate`); `query` filter support may differ between 2.x minors. The website block is untouched.
- Create: `deploy/vps/scripts/ship-logs.sh`. Nightly, after the backup:
  - copy the rotated Caddy access logs out of the caddy container (`docker compose cp caddy:/data/logs/. <tmp>`);
  - collect `docker compose logs --no-color --since 24h web worker` into a file;
  - gzip, encrypt with `age` (the same recipient as the backups);
  - upload with `backup-s3.ts` to `logs/<YYYY-MM-DD>/`. This needs a `put-file <path> <key>` command; **add it in B1-1** if B3-4 is approved;
  - delete the local plaintext.
- Create: `tests/ship-logs-script.test.ts`, using the stub helper: encryption comes before upload, and no plaintext is left after a failed upload.
- Modify: `docs/runbooks/REBUILD_ON_NEW_HOST.md` (B1-4): install chrony. `ops-check.sh` already checks sync (B3-2).

**Interfaces:**
- Cron: `0 22 * * * root …/ship-logs.sh` (03:30 IST).
- Heartbeat: a separate, optional `LOGS_HEARTBEAT_URL` (add a matching monitor to B3-0's table), so a log-shipping failure and a backup result are reported apart.

- [ ] **Step 1: failing test** (ship-logs script ordering and cleanup), as described.
- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/ship-logs-script.test.ts
bash -n deploy/vps/scripts/ship-logs.sh
docker run --rm -v "$PWD/deploy/vps/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -e APP_DOMAIN=app.example.com -e API_DOMAIN=api.example.com -e UNNATIVIDYA_DOMAIN=example.org -e ACME_EMAIL=a@example.com caddy:<pinned tag> caddy validate --config /etc/caddy/Caddyfile   # if Docker is installed
```

**Manual check (operator, after the Caddy redeploy):**
- `docker compose exec caddy tail -n 3 /data/logs/crm-access.log` shows JSON lines with no `?query`;
- after one night, `logs/<date>/` exists in S3.

---

### Task B3-5: Incident and breach runbook (fixes: LEGAL-9 part)

**Why:** When something goes wrong, the first hours decide whether legal deadlines are met: CERT-In within 6 hours, and the Data Protection Board and affected people under the DPDP Rules. A one-page plan written now saves those hours.

**Files:**
- Create: `docs/runbooks/INCIDENT_AND_BREACH.md`, which the implementer drafts:
  1. **Severity table** mapping each B3 alert to a first action:
     - "App up" red → check `docker compose ps`, then logs;
     - "Nightly backup" red → rerun by hand, check S3 credentials;
     - "db:connections" → find the pool hog;
     - and so on.
  2. **Who decides:** the owner, plus a named deputy.
  3. **Evidence preservation:** snapshot logs to S3 `logs/incident-<date>/`; don't restart before copying logs, unless people are harmed.
  4. **CERT-In:** what counts as reportable; the 6-hour clock; the form and email (incident@cert-in.org.in; **the owner confirms the current address and form on cert-in.org.in**).
  5. **DPDP personal-data breach:** notify the Data Protection Board and each affected data principal, per the DPDP Rules as in force. Customers are the data fiduciaries for their leads, so Unnatify as processor notifies **each affected customer** without delay, as the DPA states (B4-1).
  6. **Customer notice template:** plain language, covering what happened, what data, what we did and what they should do. **The lawyer reviews it (D6).**
  7. **Afterwards:** a blameless review within 5 working days, recorded in the ledger.
- Modify: none.

- [ ] **Step 1:** draft it. **Step 2:** the owner reviews it; the lawyer reviews sections 5 and 6 together with the B4-1 documents.

**Verify:** the file exists, and every alert in B3-0's table has a row in section 1.

**Manual check:** the owner reads it once, end to end.
